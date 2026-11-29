#!/bin/sh
# 构建 DNF90 客户端更新器（交叉编译到 Windows amd64）
#
#   MANIFEST=https://<host>:8443/launcher/client-update.json \
#   PIN=<证书 SHA256 指纹> ./build.sh
#
# 两个变量都可以不设：此时产物必须用 --manifest 指定清单，TLS 走系统根证书。
set -eu
cd "$(dirname "$0")"

MANIFEST=${MANIFEST:-}
PIN=${PIN:-}
OUT=dist/DNF90客户端更新器.exe

[ -n "$MANIFEST" ] || echo "警告：未设置 MANIFEST，产物不带默认清单地址。" >&2
[ -n "$PIN" ] || echo "警告：未设置 PIN，产物不固定证书指纹。" >&2

mkdir -p dist
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 \
	go build -trimpath \
	-ldflags "-s -w -X main.defaultManifest=$MANIFEST -X main.certificatePin=$PIN" \
	-o "$OUT" .

# 统一成「hash  文件名」两列，不保留 sha256sum 的路径与 * 前缀。
if command -v sha256sum >/dev/null 2>&1; then
	sum=$(sha256sum "$OUT" | cut -d' ' -f1)
else
	sum=$(shasum -a 256 "$OUT" | cut -d' ' -f1)
fi
printf '%s  %s\n' "$sum" "$(basename "$OUT")" > "$OUT.sha256"

echo "产物：$OUT"
echo "SHA256：$sum"