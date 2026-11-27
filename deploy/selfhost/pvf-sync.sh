#!/usr/bin/env bash
# pvf-sync.sh - publish an approved Script.pvf to the launcher delivery chain.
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
#
# Options:
#   --dry-run              print the plan, change nothing
#   --skip-upload          reuse an artifact already on Baidu Pan (needs --fs-id)
#   --fs-id <id>           fs_id returned by a previous upload
#   --version-label <v>    override the content version label (default: bump vNNN-YYYYMMDD)
#   --quick                skip the full 128 MB download verification
#   --no-restart           write the state but leave the gateway running
#   --help                 show this help
#
# Exit codes: 0 ok / already current, 1 failure (state restored), 2 bad usage.
#
# Notes:
#   * Publishing the same PVF twice is a no-op.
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
DRY_RUN=0
SKIP_UPLOAD=0
FS_ID=""
VERSION_LABEL=""
QUICK=0
NO_RESTART=0

die() { printf 'pvf-sync: %s\n' "$*" >&2; exit 1; }
say() { printf '[pvf-sync] %s\n' "$*"; }

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

while [ $# -gt 0 ]; do
	case "$1" in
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
[ -f "$PROFILE_FILE" ] || die "approved profile not found: $PROFILE_FILE"
[ -f "$ARTIFACTS_FILE" ] || die "artifact map not found: $ARTIFACTS_FILE"
[ -f "$GATEWAY_JSON" ] || die "gateway config not found: $GATEWAY_JSON"
[ -d "$HUB_DIR" ] || die "hub data dir not found: $HUB_DIR"
[ -f "$HUB_DIR/state.json" ] || die "publication state not found: $HUB_DIR/state.json"
if [ "$SKIP_UPLOAD" = 1 ] && [ -z "$FS_ID" ]; then
	die "--skip-upload requires --fs-id"
fi

SHA=$(sha256sum "$PVF" | cut -d' ' -f1)
SIZE=$(stat -c %s "$PVF")
STAMP=$(date +%Y%m%d-%H%M%S)
SHORT=${SHA:0:8}

# What is published right now?
CUR_SHA=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["published"]["profile"]["PvfSha256"])' "$HUB_DIR/state.json")
CUR_SEQ=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["published"]["sequence"])' "$HUB_DIR/state.json")
HAS_ARTIFACT=$(python3 -c 'import json,sys;print(1 if sys.argv[2] in json.load(open(sys.argv[1])) else 0)' "$ARTIFACTS_FILE" "$SHA")
HAS_BLOB=0
[ -f "$HUB_DIR/content-blobs/$SHA" ] && HAS_BLOB=1

say "source      : $PVF"
say "sha256      : $SHA"
say "size        : $SIZE bytes"
say "published   : ${CUR_SHA:0:8} (sequence $CUR_SEQ)"
say "artifact    : $([ "$HAS_ARTIFACT" = 1 ] && echo present || echo missing)"
say "blob        : $([ "$HAS_BLOB" = 1 ] && echo present || echo missing)"

if [ "$CUR_SHA" = "$SHA" ] && [ "$HAS_ARTIFACT" = 1 ] && [ "$HAS_BLOB" = 1 ]; then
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
if [ "$SERVER_SHA" = "$SHA" ]; then
	say "game server : same file, management hashes will follow"
else
	say "game server : ${SERVER_SHA:0:8} differs - management/catalog hashes stay untouched"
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

if [ "$DRY_RUN" = 1 ]; then
	say "dry run: would upload to Baidu Pan as $REMOTE_PATH"
	say "dry run: would advance publication $CUR_SEQ -> $((CUR_SEQ + 1)) with $SHA"
	exit 0
fi

# ---------------------------------------------------------------- upload ----
if [ "$SKIP_UPLOAD" = 1 ]; then
	say "upload      : skipped, using fs_id $FS_ID"
else
	[ -x "$UPLOADER" ] || [ -f "$UPLOADER" ] || die "uploader not found: $UPLOADER"
	say "upload      : $REMOTE_PATH (this takes a few minutes for 128 MB)"
	UP_LOG=$(mktemp /tmp/pvf-sync-upload.XXXXXX)
	if ! python3 "$UPLOADER" put "$PVF" "$REMOTE_PATH" >"$UP_LOG" 2>&1; then
		tail -5 "$UP_LOG" >&2
		rm -f "$UP_LOG"
		die "upload failed"
	fi
	UP_JSON=$(tail -1 "$UP_LOG")
	rm -f "$UP_LOG"
	FS_ID=$(printf '%s' "$UP_JSON" | python3 -c 'import json,sys;d=json.load(sys.stdin);assert d.get("ok"),d;print(d["fs_id"])') ||
		die "upload did not return an fs_id: $UP_JSON"
	REMOTE_SIZE=$(printf '%s' "$UP_JSON" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("remote_size"))')
	[ "$REMOTE_SIZE" = "$SIZE" ] || die "remote size $REMOTE_SIZE != local $SIZE"
	say "upload      : ok fs_id=$FS_ID"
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
		[ -f "$dst" ] && cp -a "$dst" "$src"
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
DEST="$HUB_DIR/content-blobs/$SHA"
if [ "$HAS_BLOB" = 1 ]; then
	say "blob        : already staged"
else
	install -o purple -g purple -m 600 "$PVF" "$DEST"
	[ "$(stat -c %s "$DEST")" = "$SIZE" ] || { rollback; die "staged blob size mismatch"; }
	say "blob        : staged $DEST"
fi

# ----------------------------------------------------------- write state ----
if ! SHA="$SHA" SIZE="$SIZE" FSID="$FS_ID" REMOTE="$REMOTE_PATH" VERSION="$VERSION_LABEL" \
	SERVER_SHA="$SERVER_SHA" SYNC="1" python3 - "$ARTIFACTS_FILE" "$HUB_DIR/state.json" "$PROFILE_FILE" "$GATEWAY_JSON" <<'PY'
import hashlib, json, os, sys

sha = os.environ["SHA"]
size = int(os.environ["SIZE"])
fs_id = int(os.environ.get("FSID") or 0)
if not fs_id:
    sys.exit("missing fs_id: pass --fs-id or let the uploader provide one")
remote = os.environ["REMOTE"]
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


# 1. Baidu artifact map (keyed by content sha256, read at gateway startup only).
art = json.load(open(artifacts_path))
art[sha] = {"fs_id": fs_id, "path": remote, "size": size}
save(artifacts_path, art)

# 2. Approved profile: must equal published.profile or the hub refuses to start.
prof = json.load(open(profile_path))
prof["PvfSha256"] = sha
save(profile_path, prof)

# 3. Publication state.
state = json.load(open(state_path))
pub = state["published"]
pub["profile"]["PvfSha256"] = sha
content = pub["content"]
content["version"] = version
entry = None
for f in content["files"]:
    if f["Path"] == "Script.pvf":
        entry = f
        break
if entry is None:
    entry = {"Path": "Script.pvf", "Length": size, "Sha256": sha,
             "Downloadable": True, "Compression": "", "BlobSha256": "", "BlobLength": 0}
    content["files"].append(entry)
entry["Length"] = size
entry["Sha256"] = sha
entry["Downloadable"] = True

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

# 4. Gateway management/catalog hashes, only when the game server runs this PVF.
if server_sha == sha:
    gw = json.load(open(gateway_path))
    mgmt = gw.get("management") or {}
    mgmt["pvfSha256"] = sha
    if isinstance(mgmt.get("catalog"), dict):
        mgmt["catalog"]["pvfSha256"] = sha
    gw["management"] = mgmt
    save(gateway_path, gw)

print("[pvf-sync] state       : sequence %d, content %s" % (pub["sequence"], version))
print("[pvf-sync] profile     : PvfSha256 updated")
if server_sha == sha:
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

VERIFY=$(python3 - "$SHA" "$CUR_SEQ" <<'PY'
import base64, json, re, sys
sha, expect_seq = sys.argv[1], int(sys.argv[2]) + 1
doc = json.load(open("/tmp/pvf-sync-bootstrap.json"))
payload = json.loads(base64.b64decode(doc["Payload"]))
content = payload["content"]
files = {f["Path"]: f for f in content["files"]}
hex64 = re.compile(r"^[0-9a-fA-F]{64}$")
problems = []
if payload["profile"]["PvfSha256"] != sha:
    problems.append("profile sha")
if files.get("Script.pvf", {}).get("Sha256") != sha:
    problems.append("content sha")
if payload["sequence"] != expect_seq:
    problems.append("sequence %s != %s" % (payload["sequence"], expect_seq))
# The launcher engine rejects these outright; catch them here instead of on a client.
if not hex64.match(content.get("sourcePayloadSha256") or ""):
    problems.append("sourcePayloadSha256 not a hash")
if int(content.get("sourceSequence") or 0) < 1:
    problems.append("sourceSequence < 1")
if not 2 <= len(content["files"]) <= 2000:
    problems.append("unexpected file count %d" % len(content["files"]))
if files.get("DNF.exe", {}).get("Sha256") != payload["profile"]["ExeSha256"]:
    problems.append("DNF.exe differs from profile")
print("seq=%s version=%s pvf=%s source=%s" % (payload["sequence"], content["version"],
                                               payload["profile"]["PvfSha256"][:8],
                                               content["sourceSequence"]))
print(";".join(problems))
PY
)
PROBLEMS=$(printf '%s' "$VERIFY" | tail -1)
[ -z "$PROBLEMS" ] || { say "verify      : $PROBLEMS"; rollback; die "publication mismatch"; }
say "verify      : $(printf '%s' "$VERIFY" | head -1)"

CODE=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 \
	-H 'X-DNF90-Bundle-Transport: baidu-v1' \
	-H 'User-Agent: pan.baidu.com' \
	"https://127.0.0.1:$PORT/blobs/$SHA")
case "$CODE" in
307) say "verify      : blob redirects to Baidu Pan (307)" ;;
200) say "verify      : blob served locally (200) - artifact map not used" ;;
*)   say "verify      : blob returned $CODE"; rollback; die "blob not reachable" ;;
esac

if [ "$QUICK" = 0 ]; then
	say "verify      : downloading $SIZE bytes through the delivery path"
	if ! curl -skL --max-time 600 \
		-H 'X-DNF90-Bundle-Transport: baidu-v1' \
		-H 'User-Agent: pan.baidu.com' \
		-o /tmp/pvf-sync-download.bin \
		"https://127.0.0.1:$PORT/blobs/$SHA"; then
		rm -f /tmp/pvf-sync-download.bin
		rollback
		die "download failed"
	fi
	DL_SHA=$(sha256sum /tmp/pvf-sync-download.bin | cut -d' ' -f1)
	DL_SIZE=$(stat -c %s /tmp/pvf-sync-download.bin)
	rm -f /tmp/pvf-sync-download.bin
	[ "$DL_SHA" = "$SHA" ] || { rollback; die "downloaded sha256 mismatch"; }
	[ "$DL_SIZE" = "$SIZE" ] || { rollback; die "downloaded size mismatch"; }
	say "verify      : downloaded bytes match sha256"
fi
rm -f /tmp/pvf-sync-bootstrap.json

say "done        : $SHORT is live (sequence $((CUR_SEQ + 1)))"
say "rollback    : cp -a <file>.bak-$SHORT-$STAMP <file> && systemctl restart $SERVICE"
