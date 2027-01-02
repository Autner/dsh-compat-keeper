# Changelog

## 0.7.0 — 2027-01-02 · GitHub

- 中文为默认界面语言。点击右上角的翻译图标或语言名称即可切换到英语，选择保存在本机。
- 插件名按语言匹配，保留多语言搜索。修复备份范围选项重叠、侧栏与窗口标题栏冲突、窄窗口换行和深色模式下的可读性问题。
- 默认 README 改为中文，新增英文版及两种语言的环境总览、备份范围实测截图。沿用旧版备份格式。此版本未发布到 npm。

- Added a Chinese/English language picker with a translation icon and a locally saved preference. Chinese is the default.
- Fixed plugin title selection, overlapping backup options, title-bar clearance, narrow layouts and dark mode contrast. Multilingual search remains available.
- Added separate Chinese and English guides with screenshots from DSH. The backup format is unchanged. GitHub only; not published to npm.

## 0.6.0-rc.1 — GitHub source preview / 源码预览版（未发布到 npm）

- 仓库更名为 Autner/dsh-environment-manager。沿用旧版数据目录、接口及清单格式，保留本机管理器的启停状态。
- 正式图标更换为「晴空蓝」，界面与资源包统一使用透明图标，附 SVG 和 25 种尺寸的 PNG。
- 自救按编号执行，未指定编号只列出留底；先保护现场，撤销失败项不再参与清理。
- 区分跳过与删除，推送前重新核对文件；记忆原文和摘要可明确同步删除及撤销。
- 已保存 WebDAV 账号手动连接尊重自动连接偏好；定时存档遗失或损坏时补建。
- Windows 本机连接保管、WebDAV 自动重连和可选防覆盖验证；分位置记录，旧版另存和历史分页。
- 只读恢复体检、可撤销的文件回退、待放行识别、离线包、记忆原文选项和逐项比较。
- 修正路径标点、跳过统计；增加定时本机存档、更新前留档、保留预览、锁定及备注。

- Renamed to @autner/dsh-environment-manager. Existing npm installs are not automatically migrated. Keep only one manager active; v1 manifests and the local data directory remain compatible.

## 0.4.0 — 2026-12-30

- **Renamed to `dsh-compat-keeper` (`@autner/dsh-compat-keeper`)** to distinguish this compatibility & version-management plugin from security-audit `dsh-plugin-guard` plugins in the ecosystem.
  - Preserves the existing local state directory (`~/.dsh/plugin-guard/`), backup suffix (`.bak-plugin-guard`), and internal `/api/plugin-guard/*` routes so existing users upgrading from `@autner/dsh-plugin-guard` keep all local state, settings, rollback records, and GitHub sync config seamlessly.
  - Manifest parser continues to accept both `dsh-compat-keeper-manifest` and legacy `dsh-plugin-guard-manifest` JSON exports and skips both old and new package names automatically.
- Added a subtle, non-intrusive **`★ 觉得好用？点个 Star`** button in the Compat Status header bar that opens the GitHub repository in the system browser (link-only; never touches any GitHub token).

## 0.3.1 — 2026-12-30

- Added a collapsible **Format guide** (`📖 格式说明`) toggle inside the **Import local manifest** panel so users can view supported `.md` / `.json` / `.txt` syntax directly in DSH.
- Added bilingual **Manifest format** documentation to `README.md`.

## 0.3.0 — 2026-12-30

- **Local manifest import and export (`.md` / `.json` / `.txt`).**
  - Added a **Import local manifest** panel in the Compat Status tab supporting both file selection (`<input type="file">`) and pasted text, with a preview step before installation.
  - Added one-click local export buttons for `plugins.md` and structured `plugins.json` (`GET /api/plugin-guard/export?format=md|json`).
- **Fault-tolerant multi-format manifest parser (`parsePluginsManifest`).**
  - Parses generated or hand-written Markdown lists (`-`, `*`, `+`, numbered, task lists, bare lines, separators `—` / `——` / `|` / `->` / `=>` / `--` / whitespace before URLs), plain text, and structured JSON (`plugins.json` or JSON arrays).
  - Strictly validates package names and install specs; unrecognized lines are reported with 1-based line numbers and reasons instead of being silently dropped or passed to pnpm.
  - Upgraded `POST /api/plugin-guard/github/pull` to use the same parser and report unrecognized lines, and added server-side entry validation on `POST /api/plugin-guard/github/restore`.
- New host routes: `POST /api/plugin-guard/import/preview` and `GET /api/plugin-guard/export`.

## 0.2.3 — 2026-12-29

- **Support unpacked `resources/app` DSH Desktop installations.** When DeepSeek Harness runs from an
  unpacked `resources/app` directory instead of `resources/app.asar` (for example after desktop
  bridge plugins such as `dsh-builtin-browser` unpack `app.asar` to `resources/app` and back up the
  archive as `app.asar.before-bridge`, or in unpacked desktop builds), `detectAsarPath` and
  `inspectDshRuntime` now detect and read `resources/app` cleanly while preserving Electron's
  precedence (`app.asar` wins when both exist).
- Fixed `process.argv` path parsing so `--frame-receiver-path .../app.asar.unpacked/...` is no
  longer truncated into a nonexistent `app.asar` path, and empty `resources/app` directories remain
  fail-closed.

## 0.2.2 — 2026-12-28

Behaviour changes for a smaller, explicit write surface:

- **Read-only by default.** Startup audits and "Re-check" no longer modify DSH configuration files
  unless the user clicks **Apply fixes** or enables **Auto-apply on startup** in the new settings
  (`~/.dsh/plugin-guard/settings.json`, `autoFix` defaults to `false`). Pending fixes are counted and
  shown (`pendingFixes` in the state / `⚠ N 项待应用的修复` in the UI).
- New host routes: `GET/POST /api/plugin-guard/settings`, and `POST /api/plugin-guard/recheck` now
  accepts `{ "apply": true }` to apply fixes explicitly (omitting `apply` follows the `autoFix`
  setting). Existing explicit user actions (pause, resume, install exact version, update/rollback)
  behave as before.
- **Removed the Git Credential Manager path.** `loginGithubViaBrowserGcm` (`git credential fill`)
  and the `POST /api/plugin-guard/github/browser-login` route are gone. GitHub authorization uses
  only the standard OAuth Device Flow (`https://github.com/login/device`) or a pasted token; the UI
  already only used these two.
- **Windows restart helper no longer uses `-EncodedCommand`.** It now writes a readable
  `dsh-plugin-guard-restart-<ts>.ps1` next to the `.cmd` in the temp directory and runs
  `powershell -File <script.ps1> -ExecutionPolicy Bypass`; the script content is plain text
  (WMI `Win32_Process.Create`).
- Wording: "跳过 24h 观察期" is now described as installing an exact version via pnpm's
  `minimumReleaseAgeExclude` (still user-triggered, still backed up).
- Added English documentation, a "what it reads / writes / when" table, network endpoint list,
  uninstall/restore notes, a GitHub Actions test workflow, and tests for the read-only default.
- `description` in `package.json` rewritten in English to match the actual feature set.

## 0.2.1 — 2026-12-26

- Scoped package `@autner/dsh-plugin-guard`, PNG icon, same-origin route guard, Trusted Publishing.

## 0.2.0

- Cross-version update checker, one-click updater, stale exemption cleanup, rollback.

## 0.1.x

- Initial release: compatibility audit, compatibility.json exemptions, quarantine and revive,
  private GitHub `plugins.md` sync.
