#!/usr/bin/env bash
# PVF 部署：校验 -> 备份 -> 原子替换 -> 更新配置哈希（含网关管理代次） -> 重建索引
#            -> 重启游戏服 -> 同步登录器分发链 -> 重启网关（一次） -> 重启 GM
# 上传一次即完成全链路：游戏端、索引、GM、网关、登录器分发清单。
#
# 仅供 GM 服务以 sudo 调用，路径与动作全部固定在脚本内：
#   pvf-deploy <候选文件> <期望 sha256>
# 候选文件必须位于 /data/pvf-staging/，sha256 必须为 64 位小写十六进制。
set -uo pipefail

STATE=/data/pvf-deploy-state.json
LOG_DIR=/data/pvf-deploy-logs
LOCK=/data/pvf-deploy.lock
GMTOOL=/opt/purplemagic/bin/gmtool
INDEXER_JSON=/opt/purplemagic/runtime/selfhost/indexer.json
SERVICE_JSON=/opt/purplemagic/runtime/selfhost/service.json
GATEWAY_JSON=/opt/purplemagic/runtime/selfhost/gateway.json
LAUNCHER_SYNC=/opt/purplemagic/bin/launcher-sync
PROFILE_JSON=/data/purplemagic-input/profile.json

# PVF 的三个使用位置，缺一不可
TARGETS=(
  /data/assets/Script.pvf
  /data/src/ServerS5A3/runtime/docker/server/data/dnf/Script.pvf
  /data/src/ServerS5A3/runtime/docker/data/Script.pvf
)

SRC=${1:-}
WANT_SHA=${2:-}
# 索引与 PVF 强绑定：pvf.bin 头部记录来源摘要，items.json 记录来源校验值。
# 换了 PVF 却不重建，GM 启动时会在 OpenDisk 与物品索引加载处校验失败并退出，
# 所以这里固定重建，不再提供「跳过索引」的开关。

mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/deploy-$(date +%Y%m%d-%H%M%S).log"
STAMP=$(date +%Y%m%d-%H%M%S)

state_write() { # phase status progress message
  python3 - "$STATE" "$PHASE" "$STATUS" "$PROGRESS" "$MESSAGE" "$SRC_SHA" "$SRC_SIZE" "$PREV_SHA" "$PREV_SIZE" "$LOG" "$BACKUP_DIR" "$STARTED_AT" "$(date -Is)" <<'PY'
import json,sys
path,phase,status,progress,message,sha,size,prev_sha,prev_size,log,backup,started,updated=sys.argv[1:14]
with open(path,"w",encoding="utf-8") as f:
    json.dump({"phase":phase,"status":status,"progress":int(progress),"message":message,
               "sha256":sha,"size":int(size or 0),"previousSha256":prev_sha,"previousSize":int(prev_size or 0),
               "logPath":log,"backupDir":backup,"startedAt":started,"updatedAt":updated},f,ensure_ascii=False)
PY
  # GM 进程以 purple 身份运行，需要能继续写入排队状态
  chown purple:purple "$STATE" 2>/dev/null || true
  chmod 640 "$STATE" 2>/dev/null || true
}

fail() {
  MESSAGE=$1
  STATUS=failed
  [ "$PROGRESS" -lt 100 ] || PROGRESS=99
  state_write
  echo "FAILED: $1" | tee -a "$LOG"
  # 替换阶段之前失败时无需回滚；替换之后失败保留新文件并提示可回滚
  if [ "$ROLLBACK_ARMED" = "1" ] && [ -n "$BACKUP_DIR" ]; then
    echo "rollback_hint: $BACKUP_DIR/Script.pvf" | tee -a "$LOG"
  fi
  exit 1
}

exec 9>"$LOCK" || exit 1
flock -n 9 || { echo "another deploy is running" >&2; exit 1; }

PHASE=verify STATUS=running PROGRESS=2 MESSAGE="正在校验候选文件" ROLLBACK_ARMED=0
SRC_SHA="" SRC_SIZE="" PREV_SHA="" PREV_SIZE="" BACKUP_DIR="" STARTED_AT=$(date -Is)
state_write

[ -n "$SRC" ] && [ -n "$WANT_SHA" ] || fail "缺少候选文件或摘要"
case "$SRC" in /data/pvf-staging/*) ;; *) fail "候选文件必须位于 /data/pvf-staging/" ;; esac
case "$WANT_SHA" in *[!0-9a-f]*|"") fail "摘要格式无效" ;; esac
[ ${#WANT_SHA} -eq 64 ] || fail "摘要长度无效"
[ -f "$SRC" ] || fail "候选文件不存在"
SRC_SIZE=$(stat -c %s "$SRC")
[ "$SRC_SIZE" -gt 20000000 ] || fail "候选文件过小，不是完整 PVF"
[ "$SRC_SIZE" -lt 536870912 ] || fail "候选文件过大"
SRC_SHA=$(sha256sum "$SRC" | cut -d' ' -f1)
[ "$SRC_SHA" = "$WANT_SHA" ] || fail "候选文件摘要与声明不一致"

for t in "${TARGETS[@]}"; do
  [ -f "$t" ] || fail "目标 PVF 缺失：$t"
done
PREV_SHA=$(sha256sum "${TARGETS[0]}" | cut -d' ' -f1)
PREV_SIZE=$(stat -c %s "${TARGETS[0]}")

if [ "$SRC_SHA" = "$PREV_SHA" ]; then
  PHASE=done STATUS=done PROGRESS=100 MESSAGE="候选文件与当前版本一致，无需部署"
  state_write
  exit 0
fi

PHASE=backup PROGRESS=8 MESSAGE="正在备份当前版本"
state_write
BACKUP_DIR="/data/pvf-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
cp -p "${TARGETS[0]}" "$BACKUP_DIR/Script.pvf" || fail "备份 PVF 失败"
cp -p "$PROFILE_JSON" "$BACKUP_DIR/profile.json" 2>/dev/null || true
cp -p "$SERVICE_JSON" "$BACKUP_DIR/service.json" 2>/dev/null || true
cp -p "$GATEWAY_JSON" "$BACKUP_DIR/gateway.json" 2>/dev/null || true
cp -p "$INDEXER_JSON" "$BACKUP_DIR/indexer.json" 2>/dev/null || true
sha256sum "$BACKUP_DIR/Script.pvf" >> "$BACKUP_DIR/SHA256SUMS" 2>/dev/null || true

PHASE=replace PROGRESS=15 MESSAGE="正在替换 PVF"
state_write
ROLLBACK_ARMED=1
for t in "${TARGETS[@]}"; do
  cp "$SRC" "$t.tmp" && chmod 644 "$t.tmp" && mv -f "$t.tmp" "$t" || fail "替换失败：$t"
done
for t in "${TARGETS[@]}"; do
  [ "$(sha256sum "$t" | cut -d' ' -f1)" = "$SRC_SHA" ] || fail "替换后摘要不一致：$t"
done

PHASE=config PROGRESS=20 MESSAGE="正在更新配置中的 PVF 摘要"
state_write
python3 - "$PROFILE_JSON" "$SERVICE_JSON" "$GATEWAY_JSON" "$INDEXER_JSON" "$SRC_SHA" <<'PY' || fail "更新配置摘要失败"
import json,os,stat,sys
sha=sys.argv[-1]
for path in sys.argv[1:-1]:
    try:
        st=os.stat(path)
        with open(path,encoding="utf-8") as f: d=json.load(f)
    except FileNotFoundError:
        continue
    if "PvfSha256" in d: d["PvfSha256"]=sha
    if "pvfSha256" in d: d["pvfSha256"]=sha
    # service.json 的 gateway.pvfSha256 与 gateway.json 的 management.pvfSha256 /
    # management.catalog.pvfSha256 都是服务间握手的「代次」。只改游戏服不改网关，
    # GM 的每个经网关请求都会得到 403，并被翻译成「游戏网关与 PVF 代次不一致」。
    for key in ("gateway","management"):
        node=d.get(key)
        if not isinstance(node,dict): continue
        if "pvfSha256" in node: node["pvfSha256"]=sha
        if isinstance(node.get("catalog"),dict) and "pvfSha256" in node["catalog"]: node["catalog"]["pvfSha256"]=sha
    tmp=path+".tmp"
    with open(tmp,"w",encoding="utf-8") as f: json.dump(d,f,ensure_ascii=False,indent=2); f.write("\n")
    # 配置属主各不相同（service.json 是 root、gateway.json 是 purple），
    # os.replace 后必须还原权限，否则对应服务读不到配置直接起不来。
    if hasattr(os,"chown"): os.chown(tmp,st.st_uid,st.st_gid)
    os.chmod(tmp,stat.S_IMODE(st.st_mode))
    os.replace(tmp,path)
PY

PHASE=index-pvf PROGRESS=22 MESSAGE="正在重建 PVF 索引"
state_write
PVF_INDEX=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["pvfIndexPath"])' "$INDEXER_JSON")
ITEM_INDEX=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["itemIndexPath"])' "$INDEXER_JSON")
# 每份索引 50–215MB，只保留最近两份，避免反复更新把磁盘堆满
prune_indexes() {
  ls -1t "$@" 2>/dev/null | tail -n +3 | while IFS= read -r old; do rm -f -- "$old"; done
}
# 目录索引构建器拒绝覆盖已存在的文件，先挪到备份位置
[ -f "$PVF_INDEX" ] && mv -f "$PVF_INDEX" "$PVF_INDEX.prev-$STAMP"
prune_indexes "$PVF_INDEX".prev-*

# 离线索引器把 PVF 分块缓存从默认 8MB 放大到 512MB。构建过程在全归档里随机读，
# 缓存装不下工作集时会反复解压同一批分块（实测一次摘要读盘 49GB，耗时 18.5 分钟）；
# 放大后同样的构建约 40 秒。在线服务不设这个变量，内存占用维持原样。
export DNF90_PVF_CHUNK_MB=${DNF90_PVF_CHUNK_MB:-512}
INDEXER=/opt/purplemagic/bin/gmindexer

"$INDEXER" -config "$INDEXER_JSON" -mode pvf >>"$LOG" 2>&1 || fail "PVF 索引重建失败"

PHASE=index-quests PROGRESS=40 MESSAGE="正在重建任务索引"
state_write
"$INDEXER" -config "$INDEXER_JSON" -mode quests >>"$LOG" 2>&1 || fail "任务索引重建失败"

PHASE=index-items PROGRESS=60 MESSAGE="正在重建物品摘要"
state_write
"$INDEXER" -config "$INDEXER_JSON" -mode summary >>"$LOG" 2>&1 || fail "物品摘要重建失败"

# 三个文件都要能被 purple 身份的 GM 读到
chown purple:purple "$PVF_INDEX" "$ITEM_INDEX" 2>/dev/null || true
chmod 600 "$PVF_INDEX" "$ITEM_INDEX" 2>/dev/null || true
chown purple:purple "$(dirname "$ITEM_INDEX")"/quests-v1-*.bin 2>/dev/null || true
chmod 600 "$(dirname "$ITEM_INDEX")"/quests-v1-*.bin 2>/dev/null || true
prune_indexes "$(dirname "$ITEM_INDEX")"/quests-v1-*.bin

PHASE=restart PROGRESS=88 MESSAGE="正在重启游戏服务"
state_write
systemctl restart dnfbridge >>"$LOG" 2>&1 || fail "游戏服务重启失败"

PHASE=restart PROGRESS=94 MESSAGE="等待游戏服务加载 PVF"
state_write
ready=0
for _ in $(seq 1 60); do
  if ss -lnt 2>/dev/null | grep -q ":7001 "; then ready=1; break; fi
  sleep 3
done
[ "$ready" = "1" ] || fail "游戏服务未在 3 分钟内监听 7001"

# 登录器分发链（state.json / content-blobs / player-profile）必须跟着推进，
# 否则客户端拉到的还是旧包。放在网关重启之前，让下面那一次重启同时生效。
PHASE=launcher-sync PROGRESS=95 MESSAGE="正在同步登录器分发链"
state_write
SYNC_OK=1
if [ "${PVF_DEPLOY_SKIP_LAUNCHER_SYNC:-0}" = "1" ]; then
  echo "launcher-sync skipped (PVF_DEPLOY_SKIP_LAUNCHER_SYNC=1)" >>"$LOG"
elif [ -x "$LAUNCHER_SYNC" ]; then
  # 失败不回滚 PVF：游戏端已经就绪，同步链可以稍后在 GM 页面重试。
  if "$LAUNCHER_SYNC" --no-restart --pvf-sha "$SRC_SHA" >>"$LOG" 2>&1; then
    echo "launcher-sync ok" >>"$LOG"
  else
    SYNC_OK=0
    echo "launcher-sync failed; 可在 GM 页面重试" >>"$LOG"
  fi
else
  echo "launcher-sync not found at $LAUNCHER_SYNC; skipped" >>"$LOG"
fi

# 网关在启动时把 management.pvfSha256 读进内存，改配置不重启不生效；
# 必须等游戏服开始监听后再重启，否则网关的管理客户端会先撞上不可用的上游。
PHASE=restart PROGRESS=97 MESSAGE="正在重启游戏网关"
state_write
systemctl restart purplemagic-gateway >>"$LOG" 2>&1 || fail "游戏网关重启失败"
gw_ready=0
for _ in $(seq 1 30); do
  if ss -lnt 2>/dev/null | grep -q ":18444 "; then gw_ready=1; break; fi
  sleep 1
done
[ "$gw_ready" = "1" ] || fail "游戏网关未在 30 秒内监听 18444"

PHASE=done PROGRESS=100 MESSAGE="PVF 已部署，登录器链已同步，正在重启 GM 服务"
[ "$SYNC_OK" = "1" ] || MESSAGE="PVF 已部署；登录器链同步失败，请在 GM 页面点「重新同步登录器链」"
STATUS=done
state_write
echo "OK $SRC_SHA" | tee -a "$LOG"

# GM 是本脚本的父进程，直接 restart 会连同本脚本一起被杀（状态就会永远停在
# restart）。因此交给独立的 transient unit 延迟执行，让脚本先写完状态退出。
if ! systemd-run --quiet --collect --unit="pvf-gm-restart-$STAMP" --on-active=3 systemctl restart purplemagic-gm >>"$LOG" 2>&1; then
  echo "systemd-run unavailable; restarting GM directly" >>"$LOG"
  systemctl restart purplemagic-gm >>"$LOG" 2>&1 || true
fi

# 详情索引 item-details-v3-*.bin 是懒加载产物：缺失时控制台按请求实时投影，
# 只是单次查询慢一点。所以它不再挡在启动前面，等 GM 起来后再后台补建。
# GM 重启会清掉本脚本所在 cgroup 的子进程，因此必须交给独立的 transient unit。
prune_indexes "$(dirname "$ITEM_INDEX")"/item-details-v3-*.bin
if systemd-run --quiet --collect --unit="pvf-details-$STAMP" --on-active=90 \
    --setenv=DNF90_PVF_CHUNK_MB=512 \
    "$INDEXER" -config "$INDEXER_JSON" -mode details >>"$LOG" 2>&1; then
  echo "detail index scheduled in background" >>"$LOG"
else
  echo "detail index not scheduled; console will project details on demand" >>"$LOG"
fi
