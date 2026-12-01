# Changelog

All notable changes to `agys` (`agy-account`) are documented in this file.

## [0.2.1] - 2026-12-01

### Fixed

- **修复额度查询缺失 `Gemini Models` 分组导致与客户端 UI 额度对不上的问题**：将 `retrieveUserQuotaSummary` 请求的 `User-Agent` 更新为与 Antigravity Desktop（`language_server --subclient_type hub`）一致的 `antigravity/hub/2.36.0 darwin/arm64`，避免 `daily-cloudcode-pa.googleapis.com` 过滤掉 `Gemini Models` 分组而回退显示 `Claude and GPT models` 额度，并补充单元测试校验。

## [0.2.0] - 2026-11-30

### Added

- **账号列表额度重置时间展示**：`agys ls`、`agys quota` 与 `agys use` 交互列表中均统一展示具体本地重置时间与倒计时（当天显示 `HH:mm / 倒计时`，跨天显示 `MM-DD HH:mm / 倒计时`）。
- **多组模型额度明细展开查看**：`agys quota`（及 `agys ls -d|--detail`、交互式主菜单「查看模型额度明细」）支持树形展开各账号所有模型分组（如 `Gemini Models`、`Claude and GPT models`）的剩余额度与重置时间；`agys quota --brief` 可切换为紧凑摘要模式。

### Improved

- **终端列对齐优化**：引入 ANSI 颜色码与中文字符宽度的可见宽度计算，`agys ls` 与 `agys use` 的别名、邮箱、`[当前]`/`[上次]`、`5h:` 与 `周:` 列自动对齐，并移除额度行尾冗余更新时间。

### Fixed

- **切号后旧进程回写 Keychain 与桌面端登录名残留**：`agys use` 改为先彻底退出 Antigravity Desktop 及 `language_server` 再写入新凭证并重启；切号时同步更新 `app_storage.json` 中的 `agy.onboarding.lastLoginUsername`；新增运行中 `agy` CLI 进程检测与提醒；交互切换列表默认光标停留在 `[当前]` 账号。

## [0.1.0] - 2026-11-24

### Added

- **Google OAuth2 + PKCE 一键添加账号**：`agys add` 直接拉起浏览器完成授权，自动识别邮箱并写入兼容官方 `go-keyring-base64:` 格式的 macOS Keychain 凭证，无需二次登录即可直接切换。
- **实时 5 小时 / 周额度查看**：`agys quota`、`agys ls` 与 `agys use` 按需查询 Google Cloud Code 5 小时与周剩余额度及重置倒计时，支持 OAuth Token 自动刷新。
- **循环交互式终端菜单**：运行 `agys` 进入零外部依赖的原生 TTY 交互菜单，支持方向键 `↑`/`↓`（或 `j`/`k`）选择与 `Esc`/`q` 返回。
- **双端联动与插件登录态隔离**：同步切换 `agy` CLI 与 Antigravity Desktop 登录态，支持 `--restart` 等待旧进程完全退出后再安全重启，并按服务粒度保护 `antigravity.plugins`（如 Google Drive / Docs）不被误删。
- **本地 AES-256-GCM 加密 Vault 与防误覆盖保护**：凭证快照加密存于 `~/.config/agy-account/`（`0700` / `0600`），主密钥由 macOS Keychain 托管；切换前自动备份未保存的新账号登录态为 `_auto_backup`。
