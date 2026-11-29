#!/usr/bin/env bash
# launcher-sync - 把登录器分发链（published）推进到游戏端正在运行的 PVF/EXE。
#
# 背景：GM 上传 PVF 只换游戏端文件 + 重建索引，不碰登录器链的 state.json，
# 导致「游戏端代次」与「登录器分发代次」不一致。本脚本补齐这一步，
# 现在也由 pvf-deploy 在部署末尾自动调用（--no-restart），上传即完成全链路。
#
# 用法：
#   launcher-sync [--pvf-sha <sha>] [--exe-sha <sha>] [--version-label <v>]
#                  [--dry-run] [--no-restart]
#   不带任何 sha 参数时，自动取 /data/assets/Script.pvf 与 DNF.exe 的实际哈希。
#
# 动作（全部可回滚）：
#   1. 复制 PVF/EXE 进 /data/hub/content-blobs/<sha>（本地分发，不依赖百度网盘）
#   2. 更新 state.json：profile 指纹 + content.files + version + sourceSequence
#      + 重算 sourcePayloadSha256 + 推进 sequence
#   3. 同步 player-profile.json 的 PvfSha256/ExeSha256
#   4. 可选重启 purplemagic-gateway 让新签名生效
#
# 签名由网关进程在每次 bootstrap 请求时实时生成（rsa PSS），本脚本不碰私钥。
set -euo pipefail
umask 077

HUB_DIR="/data/hub"
STATE_JSON="$HUB_DIR/state.json"
BLOB_DIR="$HUB_DIR/content-blobs"
PROFILE_FILE="/data/private/player-profile.json"
PVF_PATH="/data/assets/Script.pvf"
EXE_PATH="/data/assets/DNF.exe"
SERVICE="${LAUNCHER_SYNC_SERVICE:-purplemagic-gateway}"
# 进度状态文件：GM 页面的「登录器链同步」区块直接读它。脚本被 pvf-deploy 调用时
# 也写同一份，因此自动同步与手动同步在控制台看到的是同一条状态。
# 必须放在 purple 可写的目录（/data 本身是 root 755，purple 无法在其中建临时文件）。
STATE_FILE="${LAUNCHER_SYNC_STATE:-/data/gm/launcher-sync-state.json}"
STARTED_AT=$(date -Is)

PVF_SHA=""
EXE_SHA=""
VERSION_LABEL=""
DRY_RUN=0
NO_RESTART=0

die() { printf 'launcher-sync: %s\n' "$*" >&2; exit 1; }
say() { printf '[launcher-sync] %s\n' "$*"; }

# 写进度给 GM 控制台。状态文件可能由 root（pvf-deploy）或 purple（sudo 委托）创建，
# 统一改成 purple 可读，否则 GM 进程读不到会一直显示旧状态。
write_state() { # phase status progress message
  [ -n "$STATE_FILE" ] || return 0
  [ "$DRY_RUN" = "1" ] && return 0
  python3 - "$STATE_FILE" "$1" "$2" "$3" "$4" "$STARTED_AT" <<'PY' || true
import datetime,json,os,sys
path,phase,status,progress,message,started=sys.argv[1:7]
now=datetime.datetime.now().astimezone().isoformat(timespec="seconds")
data={"phase":phase,"status":status,"progress":int(progress),"message":message,
      "startedAt":started,"updatedAt":now}
tmp=path+".tmp"
with open(tmp,"w",encoding="utf-8") as f:
    json.dump(data,f,ensure_ascii=False,indent=2); f.write("\n")
os.replace(tmp,path)
PY
  chown purple:purple "$STATE_FILE" 2>/dev/null || true
  chmod 640 "$STATE_FILE" 2>/dev/null || true
}

DONE=0
trap 'rc=$?; if [ "$rc" -ne 0 ] && [ "$DONE" != "1" ]; then write_state failed failed 0 "同步失败，请查看脚本输出或部署日志"; fi' EXIT

while [ $# -gt 0 ]; do
  case "$1" in
    --pvf-sha) PVF_SHA="${2:-}"; shift 2 ;;
    --exe-sha) EXE_SHA="${2:-}"; shift 2 ;;
    --version-label) VERSION_LABEL="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    *) die "未知参数：$1" ;;
  esac
done

# 未显式给哈希时，按游戏端实际文件计算。
if [ -z "$PVF_SHA" ]; then
  [ -f "$PVF_PATH" ] || die "找不到 $PVF_PATH"
  PVF_SHA=$(sha256sum "$PVF_PATH" | awk '{print $1}')
fi
if [ -z "$EXE_SHA" ]; then
  [ -f "$EXE_PATH" ] && EXE_SHA=$(sha256sum "$EXE_PATH" | awk '{print $1}')
fi
case "$PVF_SHA" in *[!0-9a-fA-F]*|"") die "PVF 摘要格式无效" ;; esac
[ ${#PVF_SHA} -eq 64 ] || die "PVF 摘要长度无效"
if [ -n "$EXE_SHA" ]; then
  case "$EXE_SHA" in *[!0-9a-fA-F]*|"") die "EXE 摘要格式无效" ;; esac
  [ ${#EXE_SHA} -eq 64 ] || die "EXE 摘要长度无效"
fi
PVF_SHA=$(printf '%s' "$PVF_SHA" | tr 'A-F' 'a-f')
[ -n "$EXE_SHA" ] && EXE_SHA=$(printf '%s' "$EXE_SHA" | tr 'A-F' 'a-f')

[ -f "$STATE_JSON" ] || die "找不到 $STATE_JSON"
[ -f "$PROFILE_FILE" ] || die "找不到 $PROFILE_FILE"
[ -d "$BLOB_DIR" ] || die "找不到 $BLOB_DIR"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# 用 Python 算出完整的新 state/profile，写入临时目录，供 dry-run 与实跑共用。
LAUNCHER_SYNC_EXE_SHA="$EXE_SHA" LAUNCHER_SYNC_PVF_SHA="$PVF_SHA" \
LAUNCHER_SYNC_VERSION_LABEL="$VERSION_LABEL" LAUNCHER_SYNC_WORK="$WORK" \
python3 - "$STATE_JSON" "$PROFILE_FILE" "$PVF_PATH" "$EXE_PATH" <<'PY'
import json, os, sys, hashlib, datetime, re

state_path, profile_path, pvf_path, exe_path = sys.argv[1:5]
pvf_sha = os.environ["LAUNCHER_SYNC_PVF_SHA"]
exe_sha = os.environ.get("LAUNCHER_SYNC_EXE_SHA", "") or None
version_label = os.environ.get("LAUNCHER_SYNC_VERSION_LABEL", "") or None
work = os.environ["LAUNCHER_SYNC_WORK"]

state = json.load(open(state_path, encoding="utf-8"))
profile = json.load(open(profile_path, encoding="utf-8"))
pub = state["published"]

old_pvf = pub["profile"].get("PvfSha256", "")
old_exe = pub["profile"].get("ExeSha256", "")
old_version = (pub.get("content") or {}).get("version", "")

files = []
pvf_len = os.path.getsize(pvf_path)
files.append({"Path": "Script.pvf", "Length": pvf_len, "Sha256": pvf_sha,
              "Downloadable": True, "Compression": "", "BlobSha256": "", "BlobLength": 0})
if exe_sha:
    exe_len = os.path.getsize(exe_path)
    files.append({"Path": "DNF.exe", "Length": exe_len, "Sha256": exe_sha,
                  "Downloadable": True, "Compression": "", "BlobSha256": "", "BlobLength": 0})
files.sort(key=lambda f: f["Path"])

if not version_label:
    m = re.match(r"^v(\d+)-", old_version)
    n = int(m.group(1)) + 1 if m else 1
    version_label = "v%d-%s" % (n, datetime.date.today().strftime("%Y%m%d"))

h = hashlib.sha256()
for f in files:
    h.update(("%s\n%d\n%s\n" % (f["Path"], f["Length"], f["Sha256"].lower())).encode("utf-8"))
source_payload = h.hexdigest()

content = pub.get("content") or {}
src_seq = int(content.get("sourceSequence", 0)) + 1

new_content = {
    "version": version_label,
    "sourceId": content.get("sourceId", "local-approved"),
    "channel": content.get("channel", "stable"),
    "sourceSequence": src_seq,
    "sourcePayloadSha256": source_payload,
    "endpoint": content.get("endpoint", pub["profile"].get("ApiUrl", "")),
    "certificateSha256": content.get("certificateSha256", pub["profile"].get("CertificateSha256", "")),
    "files": files,
}

pub["profile"]["PvfSha256"] = pvf_sha
if exe_sha:
    pub["profile"]["ExeSha256"] = exe_sha
pub["content"] = new_content
pub["sequence"] = int(pub.get("sequence", 0)) + 1
state["published"] = pub
state.setdefault("sourceSequences", {})["local-approved"] = src_seq
state.setdefault("sourceDigests", {})["local-approved"] = source_payload

profile["PvfSha256"] = pvf_sha
if exe_sha:
    profile["ExeSha256"] = exe_sha

# 幂等判断：指纹与文件清单都未变化才算最新。只比指纹会漏掉
# 「profile 已推进但 content.files 缺项」的坏状态（2026-11-29：清单只剩
# Script.pvf，登录器按 files>=2 的规则拒绝整份发布，回退旧缓存后要求下载
# 已下线的 PVF，表现为「请先完成客户端资源更新」）。
def _sig(items):
    return sorted((f.get("Path", ""), int(f.get("Length", 0) or 0), (f.get("Sha256") or "").lower()) for f in items)
same_files = _sig(content.get("files") or []) == _sig(files)
changed = (pvf_sha != old_pvf) or (exe_sha and exe_sha != old_exe) or not same_files

with open(os.path.join(work, "new_state.json"), "w", encoding="utf-8") as f:
    json.dump(state, f, ensure_ascii=False, indent=2); f.write("\n")
with open(os.path.join(work, "new_profile.json"), "w", encoding="utf-8") as f:
    json.dump(profile, f, ensure_ascii=False, indent=2); f.write("\n")

summary = {
    "changed": changed,
    "oldPvf": old_pvf, "newPvf": pvf_sha,
    "oldExe": old_exe, "newExe": exe_sha or old_exe,
    "oldVersion": old_version, "newVersion": version_label,
    "sequence": pub["sequence"], "sourceSequence": src_seq,
    "sourcePayloadSha256": source_payload, "files": files,
}
with open(os.path.join(work, "summary.json"), "w", encoding="utf-8") as f:
    json.dump(summary, f, ensure_ascii=False, indent=2); f.write("\n")
PY

# 发布目录：网关的 release_dir（/data/releases 是指向 selfhost/releases 的软链）。
# 客户端更新器从这个目录取 /launcher/client-update.json。
RELEASE_DIR="${LAUNCHER_SYNC_RELEASE_DIR:-/data/releases}"

# 生成客户端更新清单：只收录 content.files 里登记过、且源文件摘要仍一致的文件。
# MD5 供更新器预检（一致即跳过），SHA256 用于下载后强校验。
write_client_manifest() {
  [ "$DRY_RUN" = "1" ] && return 0
  [ -d "$RELEASE_DIR" ] || { say "更新清单  : 跳过（$RELEASE_DIR 不存在）"; return 0; }
  python3 - "$STATE_JSON" "$PVF_PATH" "$EXE_PATH" "$WORK/client-update.json" <<'PY' || { say "更新清单  : 生成失败（不影响发布）"; return 0; }
import datetime, hashlib, json, os, sys
state_path, pvf_path, exe_path, out_path = sys.argv[1:5]
state = json.load(open(state_path, encoding="utf-8"))
pub = state["published"]; content = pub.get("content") or {}
sources = {"Script.pvf": pvf_path, "DNF.exe": exe_path}
def digests(path):
    m = hashlib.md5(); s = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            m.update(chunk); s.update(chunk)
    return m.hexdigest(), s.hexdigest()
files = []
for item in content.get("files") or []:
    src = sources.get(item.get("Path"))
    if not src or not os.path.isfile(src):
        continue
    size = os.path.getsize(src)
    if size != int(item.get("Length", -1)):
        print("skip %s: size mismatch" % item.get("Path"), file=sys.stderr); continue
    md5, sha = digests(src)
    if sha != (item.get("Sha256") or "").lower():
        print("skip %s: sha256 mismatch" % item.get("Path"), file=sys.stderr); continue
    files.append({"path": item["Path"], "size": size, "md5": md5,
                  "sha256": sha, "url": "/blobs/" + sha})
doc = {"version": content.get("version", ""),
       "generatedAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
       "baseUrl": pub["profile"]["ApiUrl"].rstrip("/"),
       "files": files}
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(doc, f, ensure_ascii=False, indent=2); f.write("\n")
print("manifest files: %d" % len(files))
PY
  install -o purple -g purple -m 0644 "$WORK/client-update.json" "$RELEASE_DIR/client-update.json" \
    || { say "更新清单  : 写入失败（不影响发布）"; return 0; }
  say "更新清单  : $RELEASE_DIR/client-update.json ($(python3 -c "import json;print(len(json.load(open('$RELEASE_DIR/client-update.json'))['files']))") 个文件)"
}

summary=$(python3 -c "import json;d=json.load(open('$WORK/summary.json'));print(json.dumps(d))")

write_state verify running 10 "校验游戏端 PVF 与已发布清单"
say "当前发布  : pvf ${PVF_SHA:0:16} / exe ${EXE_SHA:+${EXE_SHA:0:16}}"
if ! python3 -c "import json,sys;sys.exit(0 if json.load(open('$WORK/summary.json'))['changed'] else 1)"; then
  say "已是最新，无需同步"
  write_client_manifest
  write_state done done 100 "已是最新，无需同步"
  DONE=1
  exit 0
fi

say "将推进    : $(python3 -c "import json;d=json.load(open('$WORK/summary.json'));print('v %s -> %s (seq %s)'%(d['oldVersion'],d['newVersion'],d['sequence']))")"

if [ "$DRY_RUN" = "1" ]; then
  say "dry run：不会做任何改动"
  exit 0
fi

STAMP=$(date +%Y%m%d-%H%M%S)
SHA8=${PVF_SHA:0:8}

# 1) 放本地 blob（幂等：已存在且大小一致就跳过）。
say "staging blobs"
write_state stage running 40 "写入分发 blob"
install -o purple -g purple -m 0644 "$PVF_PATH" "$BLOB_DIR/$PVF_SHA"
if [ -n "$EXE_SHA" ] && [ -f "$EXE_PATH" ]; then
  install -o purple -g purple -m 0644 "$EXE_PATH" "$BLOB_DIR/$EXE_SHA"
fi

# 2) 备份 + 原子替换 state.json 与 profile。
say "backing up and applying"
write_state apply running 70 "更新分发清单与玩家配置"
cp -a "$STATE_JSON" "$STATE_JSON.bak-$SHA8-$STAMP"
cp -a "$PROFILE_FILE" "$PROFILE_FILE.bak-$SHA8-$STAMP"

apply() { # src dst
  local src="$1" dst="$2" tmp
  tmp=$(mktemp)
  cp "$src" "$tmp" && chmod --reference="$dst" "$tmp" 2>/dev/null || true
  chown --reference="$dst" "$tmp" 2>/dev/null || true
  mv "$tmp" "$dst"
}
apply "$WORK/new_state.json" "$STATE_JSON"
apply "$WORK/new_profile.json" "$PROFILE_FILE"
write_client_manifest

# 3) 重启网关让新签名生效。
if [ "$NO_RESTART" = "0" ]; then
  say "restarting $SERVICE"
  write_state restart running 85 "重启网关"
  systemctl restart "$SERVICE" || { say "网关重启失败（状态已写入，可稍后手动重启）"; }
fi

newver=$(python3 -c "import json;print(json.load(open('$WORK/summary.json'))['newVersion'])")
write_state done done 100 "登录器链已推进到 $newver（pvf ${PVF_SHA:0:8}）"
DONE=1
say "完成：登录器链已推进到 $PVF_SHA（version $newver）"
