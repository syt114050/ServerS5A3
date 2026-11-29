# 构建 DNF90 客户端更新器
#
# 服务器地址与证书指纹在编译期注入，源码里不出现真实值。
#   $env:MANIFEST = "https://<host>:8443/launcher/client-update.json"
#   $env:PIN      = "<网关自签证书的 SHA256 指纹，小写十六进制>"
#   .\build.ps1
#
# 两个变量都可以不设：此时产物必须用 --manifest 指定清单，TLS 走系统根证书。

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$manifest = if ($env:MANIFEST) { $env:MANIFEST } else { '' }
$pin      = if ($env:PIN)      { $env:PIN }      else { '' }

if (-not $manifest) {
    Write-Warning '未设置 MANIFEST，产物不带默认清单地址，运行时须用 --manifest 指定。'
}
if (-not $pin) {
    Write-Warning '未设置 PIN，产物不固定证书指纹，TLS 走系统根证书校验。'
}

$env:CGO_ENABLED = '0'
$env:GOOS        = 'windows'
$env:GOARCH      = 'amd64'

$ldflags = "-s -w -X main.defaultManifest=$manifest -X main.certificatePin=$pin"
$out     = 'dist\DNF90客户端更新器.exe'
New-Item -ItemType Directory -Force -Path dist | Out-Null

go build -trimpath -ldflags $ldflags -o $out .
if ($LASTEXITCODE -ne 0) { throw "go build 失败（$LASTEXITCODE）" }

$hash = (Get-FileHash -Algorithm SHA256 $out).Hash.ToLower()
"$hash  DNF90客户端更新器.exe" | Set-Content -Encoding ascii -NoNewline "$out.sha256"

Write-Host ''
Write-Host "产物：$out"
Write-Host "SHA256：$hash"
Write-Host "大小：$([math]::Round((Get-Item $out).Length / 1MB, 1)) MB"