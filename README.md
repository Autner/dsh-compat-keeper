<p align="center">
  <img src="./assets/logo.svg" alt="DSH Environment Manager" width="120" height="120" />
</p>

<h1 align="center">dsh-environment-manager</h1>

<p align="center">
  <strong>An environment manager for DeepSeek Harness — read-only by default.</strong><br/>
  Audit installed plugins against the running DeepSeek Harness, apply version exemptions only when you ask, pause / resume plugins, update across versions with rollback, import / export local manifests, and optionally back up your plugin list to a private GitHub repository.
</p>

<p align="center">
  <a href="#english">English</a> · <a href="#中文">中文</a>
</p>

---

## 旧版本升级 / Upgrade

**当前 main 为 0.6.0-rc.1 源码预览版，尚未发布到 npm。** 仓库已从 `Autner/dsh-compat-keeper` 原地更名为 `Autner/dsh-environment-manager`。旧版 [v0.4.1](https://github.com/Autner/dsh-environment-manager/releases/tag/v0.4.1) 仍可获取。原仓库地址会转到新地址，**不是**旧版本固定地址。

- **继续用旧版**：无需改动现有安装。仓库改名不会把旧 npm 包自动换成新包。通过 GitHub 跟踪默认分支的用户，更新前请核对版本和包名。
- **切换到新版**：先备份当前 DSH 配置和 `~/.dsh/plugin-guard/`，保留旧版安装来源与版本号。停用旧管理器，再按下方 GitHub 安装说明添加新版。重启后确认只有一个「环境管理」标签，检查历史记录和恢复预览后再写入。不要同时启用两个管理器。
- **旧数据**：继续使用原数据目录、`/api/plugin-guard` 接口和原有清单格式。支持识别 `dsh-compat-keeper`、`dsh-plugin-guard` 及其 `@autner/` 包名；恢复时保留本机管理器的名称和启停状态。回退时先停用新版，再启用原版，必要时在 DSH 关闭后从升级前的备份还原。

**Source preview (0.6.0-rc.1), not published to npm.** Existing npm installs do not switch names automatically. The old GitHub URL follows the new repository, not a frozen release. For the previous version, use [v0.4.1](https://github.com/Autner/dsh-environment-manager/releases/tag/v0.4.1). Back up your DSH profile and `~/.dsh/plugin-guard/`, disable the previous manager, install the new one and restart. Keep only one manager active. The existing data directory, API routes and v1 manifest format are retained.

### 环境管理与 WebDAV

「晴空蓝」图标随插件打包，可离线使用。矢量原图为 `assets/logo.svg`，透明 PNG 为 `assets/icon-尺寸.png`（16、20、24、28、29、32、36、40、48、60、64、72、76、80、96、120、128、144、152、180、192、256、384、512、1024 像素）。界面内嵌同一份 SVG，不依赖外部图片地址。

- 插件管理：按需要处理、已暂停、已放行、正常、已停用分类，同类按包名排序。每页 10 项，可搜名称和包名；不改变 DSH 的加载顺序。
- 云端设置：选择 GitHub 或提前建好的私有 WebDAV HTTPS 目录。HTTP 仅限本机回环测试，连接不跟随重定向。Windows 可勾选「在此设备记住登录信息」和「启动后自动连接」。加密保存分开绑定 DSH 配置、地址与账号。自动连接只读，不上传或自动恢复；手动连接已保存账号不会自行开启自动连接。断开会停止自动连接，忘记仅清除本机记录。修改密码可重新填写同一地址和用户名。macOS/Linux 新登录仅本次有效。
- 连接仅检查目录。主动点「验证读写和防覆盖」才会写入并删除专用临时文件；失败时按提示清理。使用支持强版本标记和条件写入的网盘，先测试再使用。WebDAV 最新和历史文件均为未加密 JSON，限制合并后 10 MiB，不与其他工具通用。每页 10 份，旧记录缺失会提示。不要手动删除中间版本。来自历史版本时，可在确认与最新备份的差异后另存新版。
- 本机备份：按需导出 .dsh.gz，或选择可信包导入、核对后执行。压缩包不是加密保险箱；不包含已保存连接，不保证自选文本不含隐私。导出、导入无需网盘，安装缺少的插件可能需要网络。导入本地包不会改动云端同步进度。可在备份范围里另选记忆原文，恢复 memories.json 后确认记忆插件在本机兼容且已启用，重启后检查摘要；只备份文档不等于迁移全部记忆。
- 查看差异：可全部暂缓再逐项选择。未选或跳过的文件不算删除。记忆原文、摘要与偏好仅在明确选择「同步删除」后才留底并移除。可信本地插件可指定已有项目目录，核对名称、入口和版本并试装；环境管理器自身不重装。恢复后只读体检，修复需要另行确认。恢复前留底与独立搬家包不同：前者记录被改动的本机文件，撤销前先核对并保护当前文件，回退安装版本可能需要联网。离线命令应在退出 DSH 后使用，不带编号只列出可用留底，不修改文件。按配置、时间和编号核对后，在对应记录点「复制自救命令」，或在命令末尾加具体的 restore-… 留底编号。执行前会再保存当前文件；撤销失败的留底在重试成功前不能清理。
- 定时备份默认关闭，可选每 15 分钟、1 小时、24 小时；DSH 运行期间到期且有变化才写本机存档；最新一份丢失或损坏时，即使配置没变也会补建并标记旧记录。通过本插件发起单个或批量更新前先建一份。外部更新 DSH 或插件请手动先留一份。备份/清理规则只针对本机存档；保留最近 10 份和最近 6 个有存档的月份各一份、锁定项。可先看清理清单，再单次清理或开启自动清理，不清理网盘。
- 按 DSH 配置和备份目的地独立保存对照记录。旧版 WebDAV 只记住了位置指纹，需要首次重新连接。旧 GitHub 进度只在能匹配既有记录时复用，否则先拉取差异。

## English

`@autner/dsh-environment-manager` (previously `@autner/dsh-compat-keeper` and `@autner/dsh-plugin-guard`) is a DeepSeek Harness (DSH) desktop plugin. It adds an **Environment Manager** tab to the Plugins page and shows a small status dot next to each installed plugin. It does not ship any dependency and does not modify DSH configuration files on its own.

### What it does

- **Compatibility audit.** Reads the installed DSH runtime (`resources/app.asar`, or unpacked `resources/app` when `app.asar` is absent) to get the running DSH version and the list of built-in `@deepseek-ai/*` modules. For every installed third-party plugin it checks `engines.dsh` / `peerDependencies` (and `dsh` declarations), scans the plugin's `cordis.patch.yml` for references to built-in modules that no longer exist, and — about 10 seconds after startup, once DSH has settled — inspects Cordis runtime fibers to detect plugins stuck in "waiting for dependencies" or failed at startup.
- **Three-colour status.**
  - 🟢 **Native**: declared version range matches the running DSH and the plugin is healthy.
  - 🟡 **Version-exempted**: the only problem is an outdated `engines.dsh` range while the audit passes. With your confirmation, the plugin adds `"<pkg>@<version>": ["<DSH version>"]` to the profile's `compatibility.json` — DSH's version-exemption file. You can also drop or pause such a plugin instead.
  - 🔴 **Issue / paused**: references a removed built-in module, is stuck on a missing Cordis service, failed to start, or was paused by you.
- **Apply fixes only on request.** Audits are read-only by default. A card shows how many fixes are pending (`pendingFixes`); clicking **Apply fixes** (or enabling **Auto-apply on startup** in settings, off by default) writes them. Every write is atomic and keeps a `.bak-plugin-guard` backup.
- **Pause / resume.** Pausing removes the plugin from `dsh.profile.bundles` in the profile `package.json` but keeps it in `dependencies` and keeps all its configuration. A paused plugin is re-checked automatically when the installed version changes.
- **Cross-version update and rollback.** Queries npm for newer versions of installed plugins (including ones DSH's own updater blocks because of a declared version range), installs a chosen version, records the previous version, and lets you roll back with one click.
- **Install a just-published exact version.** pnpm may resolve a version published less than 24 hours ago to an older one. The "Install exact version" panel adds `<pkg>@<exact version>` to `minimumReleaseAgeExclude` in the profile `pnpm-workspace.yaml` (with backup) and installs that exact version. This only runs when you click it.
- **Local manifest import & export (`.md` / `.json` / `.txt`).** Export your installed plugins as `plugins.md` or structured `plugins.json` directly from the **Environment Manager** tab. Import a local file or paste a hand-written list (Markdown bullets, numbered lists, bare package names, or JSON): the parser previews valid plugins, installed vs. missing counts, and flags unrecognized lines with line numbers before installing anything.
- **Optional private GitHub sync of `plugins.md`.** Push the list of installed plugins to a private repository you own (default `<you>/dsh-plugin-config`; public repositories are refused). On another machine, pull the list and install the missing plugins. Authorization is either GitHub OAuth Device Flow (`scope=repo`, no client secret) or a pasted Personal Access Token.
- **Fail-closed self-check.** If the plugin cannot read `app.asar` or the profile manifest layout changed, it reports a red banner with a diagnostic brief and locks all configuration writes.
- **Restart helper.** A button schedules a desktop restart on Windows, macOS and Linux so changes take effect without closing the app by hand.

### Manifest format (`plugins.md` / `plugins.json` / `.txt`)

Both **Import local manifest** and **Pull from GitHub** use the same parser (`parsePluginsManifest`). You can export a file directly from the **Environment Manager** tab or write one by hand:

- **Markdown (`.md`) and plain text (`.txt`)**
  - List markers are optional: `- `, `* `, `+ `, `1. `, `1) `, `- [x] `, `- [ ] `, or bare lines. Surrounding backticks or quotes are stripped.
  - **Single token** (npm package or GitHub shorthand):
    ```markdown
    - `dshmarket`
    - @biliye/dsh-voice-call
    - dsh-ops@0.5.11
    - github:owner/repo
    - github:owner/repo#main
    ```
    npm packages without a version install `@latest`; a bare `github:owner/repo` uses `repo` as the package name.
  - **Name + explicit source or version**: separate with `—` (default export), `——`, `|`, `->`, `=>`, ` -- ` (spaces on both sides), whitespace before `github:` / `git+https://` / `https://`, or a Markdown link `[pkg](https://...)`:
    ```markdown
    - `dsh-purge-changer` — `github:LZ-jun/dsh-purge-changer#054e78bf`
    - dsh-purge-community | https://example.com/dsh-purge-community.tgz
    dsh-purge-changer github:LZ-jun/dsh-purge-changer
    ```
  - **Ignored automatically**: blank lines, headings (`#`), blockquotes (`>`), horizontal rules (`---`), code fences, HTML comments, table dividers, `(无)` / `none`, trailing italic notes like `*(本机当前已暂停)*`, inline `# ...` / `// ...` comments after whitespace, `@autner/dsh-environment-manager` itself, `@deepseek-ai/*` built-ins, and duplicates.
- **JSON (`.json`)** — accepts any of three shapes:
  - Exported manifest object: `{ "format": "dsh-compat-keeper-manifest", "version": 1, "plugins": [{ "name": "dshmarket", "spec": "dshmarket" }] }` (legacy `dsh-plugin-guard-manifest` exports are also accepted)
  - String array: `["dshmarket", "@biliye/dsh-voice-call", "dsh-ops@0.5.11"]`
  - Object array: `[{ "name": "dsh-purge-changer", "spec": "github:LZ-jun/dsh-purge-changer" }]` (`spec` defaults to `name` when omitted)
- **Validation**: package names must be valid npm names (no spaces, non-ASCII characters, or leading `-`). External specs only allow `github:`, `https://`, or `git+https://`, and a bare `https://...` URL must include an explicit package name. Unrecognized lines are listed with line numbers and reasons during preview and skipped.

### Requirements and compatibility

- DeepSeek Harness desktop app installed locally (the audit reads its `app.asar` and the bundled pnpm runtime).
- Node.js 22 or newer (DSH ships its own runtime; the plugin uses only Node built-ins).
- No runtime dependencies (`dependencies` is empty); no build step for the client.
- Developed and tested against DSH **0.4.0-rc.1** on Windows 11. macOS / Linux use the standard install locations (`/Applications/DeepSeek Harness.app`, `/opt/DeepSeek Harness`, AppImage, …). If the DSH runtime cannot be found, the self-check fails closed and nothing is written.

### Install

In DeepSeek Harness, open **Plugins → Add plugin** and enter the GitHub source:

```text
github:Autner/dsh-environment-manager
```

Restart DSH, then open **Plugins → Environment Manager** (环境管理). The npm name `@autner/dsh-environment-manager` is for a future release; use the GitHub source for this preview.

### What it reads and writes

**Reads:** DSH `app.asar` (version + built-in module names), the profile's `package.json`, `compatibility.json`, `pnpm-workspace.yaml`, `cordis.patch.yml`, installed plugins' `package.json` / `cordis.patch.yml` / `node_modules`, the plugin folder `~/.dsh/plugin-guard/`, Cordis runtime service state when the host exposes it, `https://registry.npmjs.org/` (only when you click "Check for updates" / update), and `https://api.github.com` (only after you connect GitHub).

**Writes:**

| Path | When | Backup |
| --- | --- | --- |
| `~/.dsh/plugin-guard/state.json`, `report.md`, `plugins.md`, `boot-diag.json`, `settings.json` | Every audit (internal state of this plugin only) | — |
| `<profile>/compatibility.json` | Only on **Apply fixes**, or on an audit when **Auto-apply on startup** is enabled (default: off) | `compatibility.json.bak-plugin-guard` |
| `<profile>/package.json` (`dsh.profile.bundles`) | Manual pause/resume, installing/updating, or **Apply fixes** | `package.json.bak-plugin-guard` |
| `<profile>/pnpm-workspace.yaml` (`minimumReleaseAgeExclude`) | Only when you install an exact version from the panel | `pnpm-workspace.yaml.bak-plugin-guard` |
| `~/.dsh/plugin-guard/github-auth.json` (mode `0600`) | When you connect GitHub | — |
| Temp dir: `dsh-plugin-guard-restart-<ts>.cmd` + `.ps1` | Only when you click **Restart** (Windows) | Temp files delete themselves |

On macOS / Linux the restart helper only runs an inline `/bin/sh -c` script with the same kill-and-relaunch steps; nothing is persisted.

### Network access

- `https://registry.npmjs.org/` — metadata lookups for installed plugins when you check for updates; package downloads happen through DSH's own bundled pnpm.
- GitHub (only if you connect it): `https://github.com/login/device/code` and `https://github.com/login/oauth/access_token` (OAuth Device Flow), `https://api.github.com` (verify the token, create/get a private repository, read/write `plugins.md` contents), and `https://github.com/settings/tokens/new` opened in your browser only when you click the button.
- No telemetry, no analytics, no other endpoints.

### Security notes

- Local HTTP routes live under `/api/plugin-guard/*` and require the custom header `x-dsh-plugin-guard: 1` plus same-origin `Sec-Fetch-Site` / `Origin` / `Referer` checks. `/restart` additionally requires a direct loopback connection and refuses forwarded or non-loopback requests.
- The self-check fails closed: when `app.asar` cannot be parsed or the profile format changed, all writes are disabled and a red banner explains why.
- Configuration writes are atomic (temp file + rename) and keep `.bak-plugin-guard` copies of the previous file.
- The GitHub token is stored only in `~/.dsh/plugin-guard/github-auth.json` with mode `0600` and is sent only to `api.github.com` (and `github.com` for the OAuth device flow).
- The GitHub OAuth Client ID embedded in the plugin is a public device-flow identifier (no client secret).
- On Windows the restart helper writes a readable `.cmd` and a readable `.ps1` to the temp directory and runs `powershell -File <script.ps1>`; it does not use encoded commands.
- GitHub sync uses HTTPS rather than invoking git. WebDAV sync uses its own destination and credentials.

### Uninstall and rollback

- Remove `@autner/dsh-environment-manager` through DSH's plugin manager and restart.
- To undo earlier applied fixes, restore `compatibility.json.bak-plugin-guard`, `package.json.bak-plugin-guard` or `pnpm-workspace.yaml.bak-plugin-guard` in the profile directory (remove the plugin entries from `dsh.profile.bundles` first if needed).
- Delete `~/.dsh/plugin-guard/` to remove all state, settings and any stored GitHub token.
- Uninstalling the plugin does not revert exemptions it already wrote into `compatibility.json`; edit or delete that file if you want a pristine state.

### Development

```bash
npm test
```

Tests run with `node --test`; the ones that need a locally installed DeepSeek Harness desktop runtime are reported as skipped on machines without it.

### License

[MIT](./LICENSE)

---

## 中文

`@autner/dsh-environment-manager`（原名 `@autner/dsh-compat-keeper`，更早为 `@autner/dsh-plugin-guard`）是一个 DeepSeek Harness（DSH）桌面端插件，在「插件」页新增「环境管理」总览页，并在插件列表每一行右侧显示状态圆点。插件本身**零运行时依赖**，**默认只读体检，不主动改写 DSH 配置**。

### 它能做什么

- **兼容性体检**：读取本机 DSH 运行时（`resources/app.asar`，或在解包布局下回退读取 `resources/app`），得到当前 DSH 版本与内置 `@deepseek-ai/*` 模块清单；逐个检查已安装第三方插件的 `engines.dsh` / `peerDependencies`（以及 `dsh` 声明），扫描插件 `cordis.patch.yml` 是否引用了已不存在的内置模块；启动约 10 秒后再检查 Cordis 运行态 fiber，识别卡在「等待依赖」或启动失败的插件。
- **三色状态**：
  - 🟢 **原生兼容**：版本声明匹配且运行正常；
  - 🟡 **跨版放行**：仅 `engines.dsh` 声明过旧而体检通过。经你确认后，向 profile 的 `compatibility.json` 写入 `"<包名>@<版本>": ["<DSH 版本>"]`（DSH 的版本豁免文件）；你也可以选择不签发而直接暂停；
  - 🔴 **异常 / 已暂停**：引用了已移除的内置模块、卡在缺失的 Cordis 服务、启动失败，或被你手动暂停。
- **修复需你确认**：体检默认只读，卡片会显示待应用修复数量（`pendingFixes`）。点击「✅ 应用修复」或在设置中打开「启动时自动应用修复」（默认关闭）才会写入；所有写入均为原子写入并保留 `.bak-plugin-guard` 备份。
- **暂停 / 恢复**：暂停会从 profile `package.json` 的 `dsh.profile.bundles` 移除该插件，保留 `dependencies` 与全部配置；该插件安装版本变化时会自动重新体检。也支持在「用着有小 bug，先暂停」后等新版本自动解除。
- **跨版更新与回退**：向你确认后查询 npm 上已安装插件的新版本（包括被 DSH 官网更新器按版本范围拦住的更新），安装指定版本，记录旧版本，并可一键回退。
- **即时安装指定精确版本**：若某个刚发布的版本被 pnpm 的 minimumReleaseAge 策略解析成旧版，可在面板中输入「包名@精确版本」，把它写入 profile `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`（写前备份）并安装该精确版本。仅在你手动点击时执行。
- **本地清单导入与导出（`.md` / `.json` / `.txt`）**：在「环境管理」页可直接导出 `plugins.md` 或结构化的 `plugins.json`。也可以选择本机文件或直接粘贴手写清单（支持 Markdown 列表、编号列表、纯包名或 JSON）；导入前先解析预览已安装与缺失条目，并按行号标出无法识别的行，确认后再执行批量安装。
- **可选的私有 GitHub 清单同步（`plugins.md`）**：把本机已启用插件清单推送到你 GitHub 账号下的私有仓库（默认 `<你>/dsh-plugin-config`，拒绝公开仓库）；换机后可拉取清单并安装缺失插件。授权方式为 GitHub 官方 OAuth Device Flow（`scope=repo`，无 Client Secret）或粘贴 Personal Access Token。
- **Fail-Closed 自检**：若无法读取 `app.asar` 或 profile 清单结构变化，顶部亮红条并给出诊断简报，同时锁定全部配置写入。
- **一键重启桌面端**：Windows / macOS / Linux 均支持，重启后配置生效。

### 清单格式说明（`plugins.md` / `plugins.json` / `.txt`）

**本地导入**与 **GitHub 云端拉取**共用同一套解析器（`parsePluginsManifest`）。你可以直接从「环境管理」页导出清单，也可以按以下规则手写：

- **Markdown（`.md`）与纯文本（`.txt`）**
  - 行首前缀可选：支持 `- `、`* `、`+ `、`1. `、`1) `、`- [x] ` / `- [ ] `，也可以不写前缀每行一个；包名外层的反引号或引号会自动去掉。
  - **单段写法**（npm 包或 GitHub 简写）：
    ```markdown
    - `dshmarket`
    - @biliye/dsh-voice-call
    - dsh-ops@0.5.11
    - github:owner/repo
    - github:owner/repo#main
    ```
    未指定版本的 npm 包在恢复时默认安装 `@latest`；单写 `github:owner/repo` 会以 `repo` 名称作为包名。
  - **两段写法**（包名 + 来源或版本）：分隔符支持 `—`（插件默认导出格式）、`——`、`|`、`->`、`=>`、` -- `（两侧带空格），也支持在 `github:` / `git+https://` / `https://` 前直接用空格分隔，或写成 Markdown 链接 `[包名](https://...)`：
    ```markdown
    - `dsh-purge-changer` — `github:LZ-jun/dsh-purge-changer#054e78bf`
    - dsh-purge-community | https://example.com/dsh-purge-community.tgz
    dsh-purge-changer github:LZ-jun/dsh-purge-changer
    ```
  - **自动忽略的内容**：空行、标题（`#`）、引用（`>`）、分割线（`---`）、代码块围栏、HTML 注释、表格分隔线、`(无)` / `none`、行尾 `*(...)*` 备注、空格后的 `# ...` / `// ...` 注释、本插件自身（`@autner/dsh-environment-manager`）、官方内置包（`@deepseek-ai/*`）以及重复条目。
- **JSON（`.json`）**，支持三种结构：
  - 插件导出对象：`{ "format": "dsh-compat-keeper-manifest", "version": 1, "plugins": [{ "name": "dshmarket", "spec": "dshmarket" }] }`（同时兼容旧版 `dsh-plugin-guard-manifest` 导出文件）
  - 字符串数组：`["dshmarket", "@biliye/dsh-voice-call", "dsh-ops@0.5.11"]`
  - 对象数组：`[{ "name": "dsh-purge-changer", "spec": "github:LZ-jun/dsh-purge-changer" }]`（`spec` 可省略，默认同 `name`）
- **校验规则**：包名需符合 npm 规范（不含空格、中文，不以 `-` 开头）；外部来源仅接受 `github:`、`https://`、`git+https://`，裸 `https://...` 链接必须配包名（`包名 — https://...`）。无法识别的行会在预览阶段按行号标出原因并跳过，不会静默忽略或盲目安装。

### 环境要求与兼容范围

- 本机已安装 DeepSeek Harness 桌面端（体检需读取其 `app.asar` 与内置 pnpm 运行时）。
- Node.js 22 及以上（DSH 自带运行时；本插件只使用 Node 内置模块）。
- 无运行时依赖（`dependencies` 为空），客户端无需构建。
- 在 Windows 11 + DSH **0.4.0-rc.1** 上开发与测试。macOS / Linux 使用标准安装路径（`/Applications/DeepSeek Harness.app`、`/opt/DeepSeek Harness`、AppImage 等）；找不到 DSH 运行时则自检失败并锁定写入。

### 安装

在 DeepSeek Harness 中打开 **插件 → 添加插件**，输入 GitHub 来源：

```text
github:Autner/dsh-environment-manager
```

重启 DeepSeek Harness，进入 **插件 → 环境管理**。当前预览版请使用上述 GitHub 来源；新包名 `@autner/dsh-environment-manager` 待 npm 发布后再使用。

### 读什么、写什么

**读取**：DSH `app.asar`（版本与内置模块名）、profile 的 `package.json` / `compatibility.json` / `pnpm-workspace.yaml` / `cordis.patch.yml`、已安装插件的 `package.json` / `cordis.patch.yml` / `node_modules`、插件自己的 `~/.dsh/plugin-guard/` 目录、宿主提供的 Cordis 运行态服务状态；仅在点击检查更新/更新时访问 `https://registry.npmjs.org/`，GitHub 和 WebDAV 仅访问已选择的服务；开启自动连接后会定期重试当前 WebDAV 目录。

**写入**：

| 路径 | 何时写入 | 备份 |
| --- | --- | --- |
| `~/.dsh/plugin-guard/state.json`、`report.md`、`plugins.md`、`boot-diag.json`、`settings.json` | 每次体检（仅本插件内部状态） | — |
| `<profile>/compatibility.json` | 仅点击「应用修复」，或已开启「启动时自动应用修复」（默认关闭）时的体检 | `compatibility.json.bak-plugin-guard` |
| `<profile>/package.json`（`dsh.profile.bundles`） | 手动暂停/恢复、安装/更新、应用修复 | `package.json.bak-plugin-guard` |
| `<profile>/pnpm-workspace.yaml`（`minimumReleaseAgeExclude`） | 仅在面板中点击安装指定精确版本 | `pnpm-workspace.yaml.bak-plugin-guard` |
| `~/.dsh/plugin-guard/device-*.json` | 连接选择、Windows 受保护的登录信息 | 不随迁移包传输 |
| `~/.dsh/plugin-guard/base-*.json` | 每个位置自己的进度 | 本机 |
| `~/.dsh/plugin-guard/backup/library-*/` | 手动、定时或插件更新前留档 | 本机 |
| 系统临时目录 `dsh-plugin-guard-restart-<ts>.cmd` + `.ps1` | 仅点击「⚡ 立即重启」时（Windows） | 临时文件自行删除 |

macOS / Linux 的重启辅助仅执行一段等价的内联 `/bin/sh -c`（结束旧进程并重新拉起），不落盘持久化文件。

### 网络访问

- `https://registry.npmjs.org/`：点击检查更新时查询已安装插件元数据；包下载由 DSH 自带 pnpm 完成。
- GitHub（仅在你主动连接后）：`https://github.com/login/device/code`、`https://github.com/login/oauth/access_token`（OAuth Device Flow）、`https://api.github.com`（校验令牌、创建/获取私有仓库、读写 `plugins.md`）；`https://github.com/settings/tokens/new` 只在你点击按钮时用浏览器打开。
- 没有遥测、统计或任何其他端点。

### 安全说明

- `/api/plugin-guard/*` 路由强制要求自定义头 `x-dsh-plugin-guard: 1`，并校验同源 `Sec-Fetch-Site` / `Origin` / `Referer`；`/restart` 额外要求本机 loopback 直连，拒绝转发与非本机请求。
- 自检 fail-closed：无法解析 `app.asar` 或 profile 结构变化时锁定全部写入，并在顶部红条给出原因。
- 配置写入均为原子写入（临时文件 + 重命名），并保留 `.bak-plugin-guard` 备份。
- 旧版 github-auth.json 可从云端设置迁移至 Windows 用户加密存储。GitHub 授权仅发往 `api.github.com`（Device Flow 阶段为 `github.com`）。
- 内置的 GitHub OAuth Client ID 是公开的设备流标识（无 Client Secret）。
- Windows 重启辅助在临时目录写入可读的 `.cmd` 与 `.ps1`，用 `powershell -File <script.ps1>` 执行，不使用编码命令。
- WebDAV 访问所选目录使用 GET、PROPFIND、PUT；仅主动测试写入时清理临时文件使用 DELETE。

### 卸载与还原

- 通过 DSH 插件管理卸载 `@autner/dsh-environment-manager` 并重启。
- 如需撤销已应用的修复：还原 profile 目录中的 `compatibility.json.bak-plugin-guard`、`package.json.bak-plugin-guard`、`pnpm-workspace.yaml.bak-plugin-guard`（必要时先清理 `dsh.profile.bundles` 中的插件条目）。
- 移除整个 plugin-guard 目录也会移除本机存档、撤销留底和连接。请勿把移除文件夹当作退出账号。
- 卸载插件不会自动撤销此前写入 `compatibility.json` 的豁免条目；如需完全干净，请手动编辑或删除该文件。

### 开发

```bash
npm test
```

测试使用 `node --test`；依赖本机 DeepSeek Harness 桌面运行时的用例在未安装 DSH 的机器上会显示为 skipped。

### 许可证

[MIT](./LICENSE)

### 本地模型迁移
将 uncensored-models 目录设为模型数据所在位置。直连 dsh-local-model-manager 仓库时，备份仅附带 package.json 和六个运行文件，不包含 Git 目录、模型权重或开发路径。空白设备选择模型目录后从该目录下的同名子目录加载，不要求还原源代码仓库。旧版 dsh-local-web-toggle 备份在导入时转换；已显式指定 modelsRoot 的开发机保留本机仓库，由仓库独立维护代码。未选择目录时可以暂缓，之后单独补回。模型权重和引擎需另行准备。
