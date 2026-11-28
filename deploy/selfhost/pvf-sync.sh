#!/usr/bin/env bash
# pvf-sync.sh - publish Script.pvf and/or DNF.exe to the launcher delivery chain.
#
# The GM upload only replaces /data/assets/Script.pvf and rebuilds the server
# indexes. It does NOT touch the launcher chain (Baidu Pan artifact, hub blob,
# signed publication, approved profile). This script closes that gap:
#
#   upload to Baidu Pan -> register artifact -> stage content blob
#   -> advance publication + approved profile -> restart gateway -> verify
#
# Usage:
#   pvf-sync.sh [path/to/Script.pvf] [options]
#   pvf-sync.sh --exe /data/assets/DNF.exe [options]
#   pvf-sync.sh [path/to/Script.pvf] --exe /data/assets/DNF.exe [options]
#
# Options:
#   --exe <path>           also publish this DNF.exe (keeps ExeSha256 in sync)
#   --no-pvf               leave the Script.pvf entry untouched
#   --exe-fs-id <id>       fs_id of an EXE already on Baidu Pan (with --skip-upload)
#   --dry-run              print the plan, change nothing
#   --skip-upload          reuse artifacts already on Baidu Pan (needs --fs-id)
#   --fs-id <id>           fs_id returned by a previous PVF upload
#   --version-label <v>    override the content version label (default: bump vNNN-YYYYMMDD)
#   --quick                skip the full download verification
#   --no-restart           write the state but leave the gateway running
#   --help                 show this help
#
# Exit codes: 0 ok / already current, 1 failure (state restored), 2 bad usage.
#
# Notes:
#   * Publishing files that are already current is a no-op. PVF and EXE are
#     checked independently, so `--exe` alone republishes only the EXE.
#   * profile.PvfSha256 and profile.ExeSha256 must equal the matching entry in
#     content.files; the launcher rejects the bundle with "content does not match
#     this server's EXE/PVF fingerprint" otherwise. Both are written here.
#   * The uploaded PVF must match what the game server actually runs when you
#     want the GM/gateway management hashes updated too; a mismatch is reported
#     and those two fields are left alone.
#   * Every touched JSON file keeps a timestamped .bak-<sha8>-<stamp> copy.

set -euo pipefail
umask 077

HUB_DIR="${PVF_SYNC_HUB_DIR:-/data/hub}"
PROFILE_FILE="${PVF_SYNC_PROFILE_FILE:-/data/private/player-profile.json}"
ARTIFACTS_FILE="${PVF_SYNC_ARTIFACTS_FILE:-/data/private/baidu-artifacts.json}"
GATEWAY_JSON="${PVF_SYNC_GATEWAY_JSON:-/opt/purplemagic/runtime/selfhost/gateway.json}"
SERVICE_JSON="${PVF_SYNC_SERVICE_JSON:-/opt/purplemagic/runtime/selfhost/service.json}"
UPLOADER="${PVF_SYNC_UPLOADER:-/data/build/tools/baidu_upload.py}"
REMOTE_DIR="${PVF_SYNC_REMOTE_DIR:-/apps/dnf90/content}"
SERVICE="${PVF_SYNC_SERVICE:-purplemagic-gateway}"
HEALTH_TIMEOUT="${PVF_SYNC_HEALTH_TIMEOUT:-30}"

PVF=""
EXE=""
DRY_RUN=0
SKIP_UPLOAD=0
FS_ID=""
EXE_FS_ID=""
VERSION_LABEL=""
QUICK=0
NO_RESTART=0
NO_PVF=0

die() { printf 'pvf-sync: %s\n' "$*" >&2; exit 1; }
say() { printf '[pvf-sync] %s\n' "$*"; }

usage() {
	awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
	exit 0
}

while [ $# -gt 0 ]; do
	case "$1" in
	--exe) shift; EXE="${1:-}" ;;
	--exe-fs-id) shift; EXE_FS_ID="${1:-}" ;;
	--no-pvf) NO_PVF=1 ;;
	--dry-run) DRY_RUN=1 ;;
	--skip-upload) SKIP_UPLOAD=1 ;;
	--fs-id) shift; FS_ID="${1:-}" ;;
	--version-label) shift; VERSION_LABEL="${1:-}" ;;
	--quick) QUICK=1 ;;
	--no-restart) NO_RESTART=1 ;;
	--help|-h) usage ;;
	-*) die "unknown option $1" ;;
	*) [ -z "$PVF" ] || die "only one PVF path is accepted"; PVF="$1" ;;
	esac
	shift
done

if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" != 0 ]; then
	die "run as root (it rewrites hub state and restarts the gateway)"
fi

PVF="${PVF:-/data/assets/Script.pvf}"
[ -f "$PVF" ] || die "PVF not found: $PVF"
if [ -n "$EXE" ]; then
	[ -f "$EXE" ] || die "EXE not found: $EXE"
fi
[ "$NO_PVF" = 0 ] || [ -n "$EXE" ] || die "--no-pvf requires --exe"
[ -f "$PROFILE_FILE" ] || die "approved profile not found: $PROFILE_FILE"
[ -f "$ARTIFACTS_FILE" ] || die "artifact map not found: $ARTIFACTS_FILE"
[ -f "$GATEWAY_JSON" ] || die "gateway config not found: $GATEWAY_JSON"
[ -d "$HUB_DIR" ] || die "hub data dir not found: $HUB_DIR"
[ -f "$HUB_DIR/state.json" ] || die "publication state not found: $HUB_DIR/state.json"
if [ "$SKIP_UPLOAD" = 1 ] && [ -z "$FS_ID" ] && [ -z "$EXE_FS_ID" ]; then
	die "--skip-upload requires --fs-id (and --exe-fs-id for the EXE)"
fi

SHA=$(sha256sum "$PVF" | cut -d' ' -f1)
SIZE=$(stat -c %s "$PVF")
SHORT=${SHA:0:8}
EXE_SHA=""
EXE_SIZE=0
EXE_SHORT=""
if [ -n "$EXE" ]; then
	EXE_SHA=$(sha256sum "$EXE" | cut -d' ' -f1)
	EXE_SIZE=$(stat -c %s "$EXE")
	EXE_SHORT=${EXE_SHA:0:8}
fi
STAMP=$(date +%Y%m%d-%H%M%S)

# What is published right now?
read -r CUR_SHA CUR_EXE_SHA CUR_SEQ <<<"$(python3 - "$HUB_DIR/state.json" <<'PY'
import json, sys
pub = json.load(open(sys.argv[1]))["published"]
files = {f["Path"]: f for f in pub["content"]["files"]}
print(pub["profile"]["PvfSha256"], files.get("DNF.exe", {}).get("Sha256", "-"), pub["sequence"])
PY
)"

HAS_ARTIFACT=$(python3 -c 'import json,sys;print(1 if sys.argv[2] in json.load(open(sys.argv[1])) else 0)' "$ARTIFACTS_FILE" "$SHA")
HAS_BLOB=0
if [ -f "$HUB_DIR/content-blobs/$SHA" ]; then
	HAS_BLOB=1
fi
HAS_EXE_ARTIFACT=0
HAS_EXE_BLOB=0
if [ -n "$EXE" ]; then
	HAS_EXE_ARTIFACT=$(python3 -c 'import json,sys;print(1 if sys.argv[2] in json.load(open(sys.argv[1])) else 0)' "$ARTIFACTS_FILE" "$EXE_SHA")
	if [ -f "$HUB_DIR/content-blobs/$EXE_SHA" ]; then
		HAS_EXE_BLOB=1
	fi
fi

# Decide per artifact what still needs publishing.
DO_PVF=1
if [ "$CUR_SHA" = "$SHA" ] && [ "$HAS_ARTIFACT" = 1 ] && [ "$HAS_BLOB" = 1 ]; then
	DO_PVF=0
fi
if [ "$NO_PVF" = 1 ]; then
	DO_PVF=0
fi
DO_EXE=0
if [ -n "$EXE" ]; then
	DO_EXE=1
	if [ "$CUR_EXE_SHA" = "$EXE_SHA" ] && [ "$HAS_EXE_ARTIFACT" = 1 ] && [ "$HAS_EXE_BLOB" = 1 ]; then
		DO_EXE=0
	fi
fi

say "published   : pvf ${CUR_SHA:0:8} / exe ${CUR_EXE_SHA:0:8} (sequence $CUR_SEQ)"
if [ "$NO_PVF" = 1 ]; then
	say "PVF         : $SHA ($SIZE bytes) -> skipped (--no-pvf)"
elif [ "$DO_PVF" = 1 ]; then
	say "PVF         : $SHA ($SIZE bytes) -> publish"
else
	say "PVF         : $SHA ($SIZE bytes) -> up-to-date"
fi
if [ -n "$EXE" ]; then
	if [ "$DO_EXE" = 1 ]; then
		say "EXE         : $EXE_SHA ($EXE_SIZE bytes) -> publish"
	else
		say "EXE         : $EXE_SHA ($EXE_SIZE bytes) -> up-to-date"
	fi
fi

if [ "$DO_PVF" = 0 ] && [ "$DO_EXE" = 0 ]; then
	say "already published; nothing to do"
	exit 0
fi

# Does the game server itself run this exact PVF? Only then may the management
# and catalog hashes follow, otherwise the GM would compare against the wrong file.
SERVER_SHA=""
GAME_PVF=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("pvfPath",""))' "$SERVICE_JSON" 2>/dev/null || true)
if [ -n "$GAME_PVF" ] && [ -f "$GAME_PVF" ]; then
	SERVER_SHA=$(sha256sum "$GAME_PVF" | cut -d' ' -f1)
fi
if [ "$DO_PVF" = 1 ]; then
	if [ "$SERVER_SHA" = "$SHA" ]; then
		say "game server : same PVF, management hashes will follow"
	else
		say "game server : ${SERVER_SHA:0:8} differs - management/catalog hashes stay untouched"
	fi
fi

# Version label: keep the existing "vNNN-YYYYMMDD" cadence when it matches.
if [ -z "$VERSION_LABEL" ]; then
	VERSION_LABEL=$(python3 - "$HUB_DIR/state.json" <<'PY'
import datetime, json, re, sys
cur = json.load(open(sys.argv[1]))["published"]["content"].get("version", "")
today = datetime.date.today().strftime("%Y%m%d")
m = re.fullmatch(r"v(\d{1,4})-(\d{8})", cur or "")
print("v%d-%s" % (int(m.group(1)) + 1, today) if m else "v%s" % today)
PY
)
fi
say "version     : $VERSION_LABEL"

REMOTE_PATH="$REMOTE_DIR/Script-$SHORT.pvf"
EXE_REMOTE_PATH=""
if [ -n "$EXE" ]; then
	EXE_REMOTE_PATH="$REMOTE_DIR/DNF-$EXE_SHORT.exe"
fi

if [ "$DRY_RUN" = 1 ]; then
	if [ "$DO_PVF" = 1 ]; then
		say "dry run: would upload PVF to Baidu Pan as $REMOTE_PATH"
	fi
	if [ "$DO_EXE" = 1 ]; then
		say "dry run: would upload EXE to Baidu Pan as $EXE_REMOTE_PATH"
	fi
	say "dry run: would advance publication $CUR_SEQ -> $((CUR_SEQ + 1)) as $VERSION_LABEL"
	exit 0
fi

# ---------------------------------------------------------------- upload ----
# Echoes "<fs_id> <remote_size>" for one artifact.
upload_one() {
	local src=$1 remote=$2 label=$3 log json
	log=$(mktemp /tmp/pvf-sync-upload.XXXXXX)
	if ! python3 "$UPLOADER" put "$src" "$remote" >"$log" 2>&1; then
		tail -5 "$log" >&2
		rm -f "$log"
		die "$label upload failed"
	fi
	json=$(tail -1 "$log")
	rm -f "$log"
	printf '%s %s\n' \
		"$(printf '%s' "$json" | python3 -c 'import json,sys;d=json.load(sys.stdin);assert d.get("ok"),d;print(d["fs_id"])' ||
			die "$label upload did not return an fs_id: $json")" \
		"$(printf '%s' "$json" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("remote_size"))')"
}

if [ "$DO_PVF" = 1 ]; then
	if [ "$SKIP_UPLOAD" = 1 ] && [ -n "$FS_ID" ]; then
		say "upload      : PVF skipped, using fs_id $FS_ID"
	elif [ "$SKIP_UPLOAD" = 1 ]; then
		die "--skip-upload needs --fs-id for the PVF"
	else
		say "upload      : PVF -> $REMOTE_PATH (slow part for a 128 MB file)"
		UP_OUT=$(upload_one "$PVF" "$REMOTE_PATH" PVF)
		FS_ID=${UP_OUT%% *}
		REMOTE_SIZE=${UP_OUT##* }
		[ "$REMOTE_SIZE" = "$SIZE" ] || die "remote PVF size $REMOTE_SIZE != local $SIZE"
		say "upload      : PVF ok fs_id=$FS_ID"
	fi
fi

if [ "$DO_EXE" = 1 ]; then
	if [ "$SKIP_UPLOAD" = 1 ]; then
		[ -n "$EXE_FS_ID" ] || die "--skip-upload needs --exe-fs-id for the EXE"
		say "upload      : EXE skipped, using fs_id $EXE_FS_ID"
	else
		say "upload      : EXE -> $EXE_REMOTE_PATH"
		UP_OUT=$(upload_one "$EXE" "$EXE_REMOTE_PATH" EXE)
		EXE_FS_ID=${UP_OUT%% *}
		REMOTE_SIZE=${UP_OUT##* }
		[ "$REMOTE_SIZE" = "$EXE_SIZE" ] || die "remote EXE size $REMOTE_SIZE != local $EXE_SIZE"
		say "upload      : EXE ok fs_id=$EXE_FS_ID"
	fi
fi

# ------------------------------------------------------------ backup all ----
BACKUPS=()
backup() {
	local f=$1
	local b="$f.bak-$SHORT-$STAMP"
	cp -a "$f" "$b"
	BACKUPS+=("$f:$b")
}

rollback() {
	local item src dst
	for item in "${BACKUPS[@]}"; do
		src=${item%%:*}
		dst=${item#*:}
		if [ -f "$dst" ]; then
			cp -a "$dst" "$src"
		fi
	done
	say "state restored from backup"
	if [ "$NO_RESTART" = 0 ]; then
		systemctl restart "$SERVICE" >/dev/null 2>&1 || true
	fi
}

for f in "$ARTIFACTS_FILE" "$HUB_DIR/state.json" "$PROFILE_FILE" "$GATEWAY_JSON"; do
	backup "$f"
done
say "backup      : suffix .bak-$SHORT-$STAMP"

# ------------------------------------------------------------ stage blob ----
# The delivery endpoint only serves blobs the publication references, and it
# reads the file from content-blobs before falling back to Baidu Pan.
stage_blob() {
	local src=$1 sha=$2 size=$3 label=$4 dst="$HUB_DIR/content-blobs/$2"
	if [ -f "$dst" ]; then
		say "blob        : $label already staged"
		return 0
	fi
	install -o purple -g purple -m 600 "$src" "$dst"
	if [ "$(stat -c %s "$dst")" != "$size" ]; then
		rollback
		die "staged $label blob size mismatch"
	fi
	say "blob        : $label staged $dst"
}

if [ "$DO_PVF" = 1 ]; then
	stage_blob "$PVF" "$SHA" "$SIZE" PVF
fi
if [ "$DO_EXE" = 1 ]; then
	stage_blob "$EXE" "$EXE_SHA" "$EXE_SIZE" EXE
fi

# ----------------------------------------------------------- write state ----
if ! SHA="$SHA" SIZE="$SIZE" FSID="$FS_ID" REMOTE="$REMOTE_PATH" VERSION="$VERSION_LABEL" \
	SERVER_SHA="$SERVER_SHA" DO_PVF="$DO_PVF" \
	EXE_SHA="$EXE_SHA" EXE_SIZE="$EXE_SIZE" EXE_FSID="$EXE_FS_ID" EXE_REMOTE="$EXE_REMOTE_PATH" DO_EXE="$DO_EXE" \
	python3 - "$ARTIFACTS_FILE" "$HUB_DIR/state.json" "$PROFILE_FILE" "$GATEWAY_JSON" <<'PY'
import hashlib, json, os, sys

on = lambda k: os.environ.get(k, "0") == "1"
sha, size = os.environ["SHA"], int(os.environ["SIZE"])
fs_id, remote = int(os.environ.get("FSID") or 0), os.environ["REMOTE"]
exe_sha, exe_size = os.environ.get("EXE_SHA", ""), int(os.environ.get("EXE_SIZE") or 0)
exe_fs_id, exe_remote = int(os.environ.get("EXE_FSID") or 0), os.environ.get("EXE_REMOTE", "")
do_pvf, do_exe = on("DO_PVF"), on("DO_EXE")
version = os.environ["VERSION"]
server_sha = os.environ.get("SERVER_SHA", "")
artifacts_path, state_path, profile_path, gateway_path = sys.argv[1:5]


def save(path, obj, indent=2):
    st = os.stat(path)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=indent)
    os.chown(tmp, st.st_uid, st.st_gid)
    os.chmod(tmp, st.st_mode)
    os.replace(tmp, path)


art = json.load(open(artifacts_path))
prof = json.load(open(profile_path))
state = json.load(open(state_path))
pub = state["published"]
content = pub["content"]


def upsert(name, sha, size, fs_id, remote):
    if not fs_id:
        sys.exit("missing fs_id for %s: pass --fs-id/--exe-fs-id or let the uploader provide one" % name)
    entry = next((f for f in content["files"] if f["Path"] == name), None)
    if entry is None:
        entry = {"Path": name, "Length": size, "Sha256": sha,
                 "Downloadable": True, "Compression": "", "BlobSha256": "", "BlobLength": 0}
        content["files"].append(entry)
    entry["Length"] = size
    entry["Sha256"] = sha
    entry["Downloadable"] = True
    art[sha] = {"fs_id": fs_id, "path": remote, "size": size}


if do_pvf:
    upsert("Script.pvf", sha, size, fs_id, remote)
    # Approved profile and published profile must agree or the hub refuses to start.
    prof["PvfSha256"] = sha
    pub["profile"]["PvfSha256"] = sha
if do_exe:
    upsert("DNF.exe", exe_sha, exe_size, exe_fs_id, exe_remote)
    # The launcher rejects the bundle when this drifts from content.files["DNF.exe"].
    prof["ExeSha256"] = exe_sha
    pub["profile"]["ExeSha256"] = exe_sha

save(artifacts_path, art)
save(profile_path, prof)

content["version"] = version

# The launcher rejects a publication whose source digest is not a 64-char hash
# ("content source configuration is invalid") and rejects a changed payload
# under an unchanged sourceSequence ("content source rollback"). Derive a
# deterministic digest over the file list and advance the source sequence.
digest = hashlib.sha256()
for f in sorted(content["files"], key=lambda x: x["Path"]):
    digest.update(("%s\n%d\n%s\n" % (f["Path"], f["Length"], f["Sha256"].lower())).encode())
content["sourcePayloadSha256"] = digest.hexdigest()
content["sourceSequence"] = int(content.get("sourceSequence") or 1) + 1
source_id = content.get("sourceId") or "local-approved"
state.setdefault("sourceSequences", {})[source_id] = content["sourceSequence"]
state.setdefault("sourceDigests", {})[source_id] = content["sourcePayloadSha256"]

pub["sequence"] = int(pub.get("sequence", 0)) + 1
save(state_path, state, indent=None)

# Gateway management/catalog hashes follow the PVF only, and only when the game
# server actually runs that file; otherwise the GM would compare the wrong one.
if do_pvf and server_sha == sha:
    gw = json.load(open(gateway_path))
    mgmt = gw.get("management") or {}
    mgmt["pvfSha256"] = sha
    if isinstance(mgmt.get("catalog"), dict):
        mgmt["catalog"]["pvfSha256"] = sha
    gw["management"] = mgmt
    save(gateway_path, gw)

print("[pvf-sync] state       : sequence %d, content %s" % (pub["sequence"], version))
if do_pvf:
    print("[pvf-sync] profile     : PvfSha256 = %s" % sha[:12])
if do_exe:
    print("[pvf-sync] profile     : ExeSha256 = %s" % exe_sha[:12])
if do_pvf and server_sha == sha:
    print("[pvf-sync] gateway     : management/catalog hashes updated")
PY
then
	rollback
	die "state update failed"
fi

# -------------------------------------------------------------- restart ----
PORT=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("listen","0.0.0.0:8443").rsplit(":",1)[1])' "$GATEWAY_JSON")
if [ "$NO_RESTART" = 1 ]; then
	say "restart     : skipped (--no-restart)"
	exit 0
fi
say "restart     : $SERVICE"
systemctl restart "$SERVICE"

up=0
for _ in $(seq 1 "$HEALTH_TIMEOUT"); do
	if systemctl is-active --quiet "$SERVICE" && ss -lnt | grep -q ":$PORT "; then
		up=1
		break
	fi
	sleep 1
done
if [ "$up" != 1 ]; then
	journalctl -u "$SERVICE" -n 8 --no-pager 2>/dev/null >&2 || true
	rollback
	die "gateway did not come back on :$PORT"
fi
say "restart     : active on :$PORT"

# --------------------------------------------------------------- verify ----
if ! curl -sk --max-time 10 "https://127.0.0.1:$PORT/launcher/v2/bootstrap.json" >/tmp/pvf-sync-bootstrap.json; then
	rollback
	die "bootstrap request failed"
fi

EXPECT_PVF=""
EXPECT_EXE=""
if [ "$DO_PVF" = 1 ]; then
	EXPECT_PVF="$SHA"
fi
if [ "$DO_EXE" = 1 ]; then
	EXPECT_EXE="$EXE_SHA"
fi

VERIFY=$(python3 - "$CUR_SEQ" "$EXPECT_PVF" "$EXPECT_EXE" <<'PY'
import base64, json, re, sys
expect_seq = int(sys.argv[1]) + 1
expect_pvf, expect_exe = sys.argv[2], sys.argv[3]
doc = json.load(open("/tmp/pvf-sync-bootstrap.json"))
payload = json.loads(base64.b64decode(doc["Payload"]))
content = payload["content"]
files = {f["Path"]: f for f in content["files"]}
profile = payload["profile"]
hex64 = re.compile(r"^[0-9a-fA-F]{64}$")
problems = []
if payload["sequence"] != expect_seq:
    problems.append("sequence %s != %s" % (payload["sequence"], expect_seq))
# The launcher engine rejects these outright; catch them here instead of on a client.
if files.get("Script.pvf", {}).get("Sha256") != profile.get("PvfSha256"):
    problems.append("Script.pvf differs from profile")
if files.get("DNF.exe", {}).get("Sha256") != profile.get("ExeSha256"):
    problems.append("DNF.exe differs from profile")
if expect_pvf and profile.get("PvfSha256") != expect_pvf:
    problems.append("profile PvfSha256 not updated")
if expect_exe and profile.get("ExeSha256") != expect_exe:
    problems.append("profile ExeSha256 not updated")
if not hex64.match(profile.get("PvfSha256") or ""):
    problems.append("profile PvfSha256 not a hash")
if not hex64.match(profile.get("ExeSha256") or ""):
    problems.append("profile ExeSha256 not a hash")
if not hex64.match(content.get("sourcePayloadSha256") or ""):
    problems.append("sourcePayloadSha256 not a hash")
if int(content.get("sourceSequence") or 0) < 1:
    problems.append("sourceSequence < 1")
if not 2 <= len(content["files"]) <= 2000:
    problems.append("unexpected file count %d" % len(content["files"]))
for f in content["files"]:
    if not hex64.match(f.get("Sha256") or ""):
        problems.append("%s has no sha256" % f["Path"])
print("seq=%s version=%s pvf=%s exe=%s source=%s" % (
    payload["sequence"], content["version"], profile["PvfSha256"][:8],
    profile["ExeSha256"][:8], content["sourceSequence"]))
print(";".join(problems))
PY
)
PROBLEMS=$(printf '%s' "$VERIFY" | tail -1)
[ -z "$PROBLEMS" ] || { say "verify      : $PROBLEMS"; rollback; die "publication mismatch"; }
say "verify      : $(printf '%s' "$VERIFY" | head -1)"

# Exercise the same path the launcher uses: the capability header makes the
# gateway hand out a Baidu Pan redirect instead of the local file.
verify_blob() {
	local sha=$1 size=$2 label=$3 code
	code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 \
		-H 'X-DNF90-Bundle-Transport: baidu-v1' \
		-H 'User-Agent: pan.baidu.com' \
		"https://127.0.0.1:$PORT/blobs/$sha")
	case "$code" in
	307) say "verify      : $label redirects to Baidu Pan (307)" ;;
	200) say "verify      : $label served locally (200) - artifact map not used" ;;
	*) say "verify      : $label returned $code"; rollback; die "$label not reachable" ;;
	esac
	if [ "$QUICK" = 0 ]; then
		say "verify      : downloading $label ($size bytes) through the delivery path"
		if ! curl -skL --max-time 600 \
			-H 'X-DNF90-Bundle-Transport: baidu-v1' \
			-H 'User-Agent: pan.baidu.com' \
			-o /tmp/pvf-sync-download.bin \
			"https://127.0.0.1:$PORT/blobs/$sha"; then
			rm -f /tmp/pvf-sync-download.bin
			rollback
			die "$label download failed"
		fi
		local dl_sha dl_size
		dl_sha=$(sha256sum /tmp/pvf-sync-download.bin | cut -d' ' -f1)
		dl_size=$(stat -c %s /tmp/pvf-sync-download.bin)
		rm -f /tmp/pvf-sync-download.bin
		[ "$dl_sha" = "$sha" ] || { rollback; die "$label downloaded sha256 mismatch"; }
		[ "$dl_size" = "$size" ] || { rollback; die "$label downloaded size mismatch"; }
		say "verify      : $label downloaded bytes match sha256"
	fi
}

if [ "$DO_PVF" = 1 ]; then
	verify_blob "$SHA" "$SIZE" PVF
fi
if [ "$DO_EXE" = 1 ]; then
	verify_blob "$EXE_SHA" "$EXE_SIZE" EXE
fi
rm -f /tmp/pvf-sync-bootstrap.json

say "done        : live at sequence $((CUR_SEQ + 1)), $VERSION_LABEL"
say "rollback    : cp -a <file>.bak-$SHORT-$STAMP <file> && systemctl restart $SERVICE"
