# 移交资料（2026-11-27 换机交接）

一次「更换部署设备」时导出的东西：线上现状说明、两个尚未合入的补丁、
以及当时的数据库备份（备份未入库，见下）。

- `部署变更声明.md` — 服务端现状、本机已上线的事项、未完成事项、换机步骤、
  PVF 发布流程 runbook、回退路径。**已脱敏**：主机地址写作 `<SERVER_HOST>`，
  GM 登录密钥写作 `<GM_LOGIN_KEY>`，网盘应用凭据写作 `<BAIDU_APP_KEY>` / `<BAIDU_UK>`。
  真实值不在仓库里，只存在于现场部署记录与本机凭据。
- `0001-gateway-baidudelivery-renew-tokens-via-official-Baid.patch`
  — 百度令牌续期改走官方 `openapi.baidu.com`，`api.oplist.org` 作为回退。
  对应提交 `de864b8`。
- `0002-gm-add-PVF-online-update-and-welfare-automation-page.patch`
  — GM 的 PVF 上传更新页与福利自动化页。对应提交 `bce50c9`。
  这个补丁按文档说明用 `git apply` 而不是 `git am`。

两个补丁的内容后来都已进入主线（`950102f`、`48c68ae` 一带），此处保留原始导出件，
便于回溯当时发给接手人的到底是什么。

## 未入库的内容

`dnf_local` 数据库备份（`handover/backups/dnf_local-before-newserver-20261128-081020.sql.gz`）
含账号、角色、背包等玩家数据，**刻意不放进公开仓库**。它留在原设备的
`F:\90CN1\handover\backups\`，需要时从那里取。

同理，`documents` 里的发布步骤涉及服务器地址与密钥，执行前先从现场记录取真实值。