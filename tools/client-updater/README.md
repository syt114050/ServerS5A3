# DNF90 客户端更新器

从玩家网关拉取 `client-update.json`，按清单里的 MD5 逐个比对本地文件，一致就跳过，
不一致才下载；下载完成校验 MD5（清单带 SHA256 时一并校验），旧文件改名备份后原子替换。

只依赖 Go 标准库，交叉编译为单文件 exe，直接丢进客户端目录运行。

## 与登录器内建更新的分工

| | 登录器内容更新 | 本更新器 |
|---|---|---|
| 触发时机 | 登录前自动 | 手动/独立运行 |
| 校验 | SHA256 | MD5 预检 + SHA256 复核 |
| 断点续传 | 有 | 有（按 `.part` 文件续传） |
| 适用 | 正常玩家 | 客户端被改坏、登录器起不来、需要单独补文件 |

清单由服务端 `launcher-sync` 生成（`deploy/selfhost/launcher-sync.sh` 的 `write_client_manifest`），
只收录 `state.json` 中 `content.files` 且 SHA256 与本地 `/data/assets/` 一致的文件。

## 构建

服务器地址与证书指纹不写进仓库，编译期注入：

```powershell
$env:MANIFEST = "https://<host>:8443/launcher/client-update.json"
$env:PIN      = "<网关自签证书的 SHA256 指纹，小写十六进制>"
.\build.ps1
```

产物 `dist/DNF90客户端更新器.exe` 与 `dist/DNF90客户端更新器.exe.sha256`。

Linux/macOS 上交叉编译：

```sh
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath \
  -ldflags "-s -w -X main.defaultManifest=$MANIFEST -X main.certificatePin=$PIN" \
  -o dist/DNF90客户端更新器.exe .
```

两个值都不注入也能编译，此时：清单地址必须用 `--manifest` 传入，
TLS 退回系统根证书校验（不会跳过校验）。

获取证书指纹：

```sh
openssl x509 -in gateway.crt -noout -fingerprint -sha256 | tr -d ':' | cut -d= -f2 | tr 'A-F' 'a-f'
```

## 用法

```
DNF90客户端更新器.exe                 # 在客户端目录双击即可
DNF90客户端更新器.exe --check         # 只检查，有待更新时退出码 2
DNF90客户端更新器.exe --dir "D:\Game\client"
DNF90客户端更新器.exe --file Script.pvf
DNF90客户端更新器.exe --manifest https://host:8443/launcher/client-update.json
```

| 参数 | 说明 |
|---|---|
| `--dir` | 客户端目录；不填则用 exe 所在目录、其父目录、当前目录依次探测 |
| `--manifest` | 清单地址；覆盖编译期注入值 |
| `--check` | 只比对不下载，有待更新时退出码 2 |
| `--file` | 只处理指定文件，逗号分隔 |
| `--timeout` | 清单请求超时，默认 60s |
| `--no-pause` | 结束后不等待回车 |

退出码：`0` 已是最新或更新成功，`1` 失败，`2` `--check` 发现待更新。

## 行为约定

- 只接受 HTTPS；`127.0.0.1` / `localhost` 放行，便于本地调试。
- 清单文件数为 0 或超过 2000 时直接停止，避免误删客户端。
- 清单路径拒绝绝对路径、盘符与 `..`，不允许跳出客户端目录。
- 替换前把旧文件改名为 `<文件名>.bak-<时间戳>`，同一文件只保留最近 2 份。
- 旧文件被占用（游戏或登录器没退）时报错并保留 `.part`，下次运行续传。