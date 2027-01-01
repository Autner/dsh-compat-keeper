<p align="center">
  <img src="./assets/logo.svg" alt="DSH Compat Keeper" width="120" height="120" />
</p>

<h1 align="center">dsh-compat-keeper</h1>

<p align="center">
  <strong>A compatibility keeper for DeepSeek Harness plugins — read-only by default.</strong><br/>
  Audit installed plugins against the running DeepSeek Harness, apply version exemptions only when you ask, pause / resume plugins, update across versions with rollback, import / export local manifests, and optionally back up your plugin list to a private GitHub repository.
</p>

<p align="center">
  <a href="#english">English</a> · <a href="#中文">中文</a>
</p>

---

## English

`@autner/dsh-compat-keeper` (formerly `@autner/dsh-plugin-guard`) is a DeepSeek Harness (DSH) desktop plugin. It adds a **Compat Status** tab to the Plugins page and shows a small status dot next to each installed plugin. It does not ship any dependency and does not modify DSH configuration files on its own.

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
- **Local manifest import & export (`.md` / `.json` / `.txt`).** Export your installed plugins as `plugins.md` or structured `plugins.json` directly from the **Compat Status** tab. Import a local file or paste a hand-written list (Markdown bullets, numbered lists, bare package names, or JSON): the parser previews valid plugins, installed vs. missing counts, and flags unrecognized lines with line numbers before installing anything.
- **Optional private GitHub sync of `plugins.md`.** Push the list of installed plugins to a private repository you own (default `<you>/dsh-plugin-config`; public repositories are refused). On another machine, pull the list and install the missing plugins. Authorization is either GitHub OAuth Device Flow (`scope=repo`, no client secret) or a pasted Personal Access Token.
- **Fail-closed self-check.** If the plugin cannot read `app.asar` or the profile manifest layout changed, it reports a red banner with a diagnostic brief and locks all configuration writes.
- **Restart helper.** A button schedules a desktop restart on Windows, macOS and Linux so changes take effect without closing the app by hand.

### Manifest format (`plugins.md` / `plugins.json` / `.txt`)

Both **Import local manifest** and **Pull from GitHub** use the same parser (`parsePluginsManifest`). You can export a file directly from the **Compat Status** tab or write one by hand:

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
  - **Ignored automatically**: blank lines, headings (`#`), blockquotes (`>`), horizontal rules (`---`), code fences, HTML comments, table dividers, `(无)` / `none`, trailing italic notes like `*(本机当前已暂停)*`, inline `# ...` / `// ...` comments after whitespace, `@autner/dsh-compat-keeper` itself, `@deepseek-ai/*` built-ins, and duplicates.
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

In DeepSeek Harness open **Plugins → Add plugin** and enter the package name:

```text
@autner/dsh-compat-keeper
```

or install from GitHub:

```text
github:Autner/dsh-compat-keeper
```

Restart DeepSeek Harness, then open **Plugins → Compat Status** (兼容状态). If a version was published less than 24 hours ago and pnpm picks an older one, pin the exact version with `@autner/dsh-compat-keeper@x.y.z`.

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
- The plugin never runs `git`; it only talks to GitHub over HTTPS.

### Uninstall and rollback

- Remove `@autner/dsh-compat-keeper` through DSH's plugin manager and restart.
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

`@autner/dsh-compat-keeper`（原名 `@autner/dsh-plugin-guard`）是一个 DeepSeek Harness（DSH）桌面端插件，在「插件」页新增「🛡 兼容状态」总览页，并在插件列表每一行右侧显示状态圆点。插件本身**零运行时依赖**，**默认只读体检，不主动改写 DSH 配置**。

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
- **本地清单导入与导出（`.md` / `.json` / `.txt`）**：在「兼容状态」页可直接导出 `plugins.md` 或结构化的 `plugins.json`。也可以选择本机文件或直接粘贴手写清单（支持 Markdown 列表、编号列表、纯包名或 JSON）；导入前先解析预览已安装与缺失条目，并按行号标出无法识别的行，确认后再执行批量安装。
- **可选的私有 GitHub 清单同步（`plugins.md`）**：把本机已启用插件清单推送到你 GitHub 账号下的私有仓库（默认 `<你>/dsh-plugin-config`，拒绝公开仓库）；换机后可拉取清单并安装缺失插件。授权方式为 GitHub 官方 OAuth Device Flow（`scope=repo`，无 Client Secret）或粘贴 Personal Access Token。
- **Fail-Closed 自检**：若无法读取 `app.asar` 或 profile 清单结构变化，顶部亮红条并给出诊断简报，同时锁定全部配置写入。
- **一键重启桌面端**：Windows / macOS / Linux 均支持，重启后配置生效。

### 清单格式说明（`plugins.md` / `plugins.json` / `.txt`）

**本地导入**与 **GitHub 云端拉取**共用同一套解析器（`parsePluginsManifest`）。你可以直接从「兼容状态」页导出清单，也可以按以下规则手写：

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
  - **自动忽略的内容**：空行、标题（`#`）、引用（`>`）、分割线（`---`）、代码块围栏、HTML 注释、表格分隔线、`(无)` / `none`、行尾 `*(...)*` 备注、空格后的 `# ...` / `// ...` 注释、本插件自身（`@autner/dsh-compat-keeper`）、官方内置包（`@deepseek-ai/*`）以及重复条目。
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

在 DeepSeek Harness 中打开 **插件 → 添加插件**，输入包名（推荐）：

```text
@autner/dsh-compat-keeper
```

或从 GitHub 安装：

```text
github:Autner/dsh-compat-keeper
```

重启 DeepSeek Harness，进入 **插件 → 兼容状态**。若刚发布的版本被 pnpm 解析为旧版本，可指定精确版本 `@autner/dsh-compat-keeper@x.y.z`。

### 读什么、写什么

**读取**：DSH `app.asar`（版本与内置模块名）、profile 的 `package.json` / `compatibility.json` / `pnpm-workspace.yaml` / `cordis.patch.yml`、已安装插件的 `package.json` / `cordis.patch.yml` / `node_modules`、插件自己的 `~/.dsh/plugin-guard/` 目录、宿主提供的 Cordis 运行态服务状态；仅在点击检查更新/更新时访问 `https://registry.npmjs.org/`，仅在连接 GitHub 后访问 `https://api.github.com`。

**写入**：

| 路径 | 何时写入 | 备份 |
| --- | --- | --- |
| `~/.dsh/plugin-guard/state.json`、`report.md`、`plugins.md`、`boot-diag.json`、`settings.json` | 每次体检（仅本插件内部状态） | — |
| `<profile>/compatibility.json` | 仅点击「应用修复」，或已开启「启动时自动应用修复」（默认关闭）时的体检 | `compatibility.json.bak-plugin-guard` |
| `<profile>/package.json`（`dsh.profile.bundles`） | 手动暂停/恢复、安装/更新、应用修复 | `package.json.bak-plugin-guard` |
| `<profile>/pnpm-workspace.yaml`（`minimumReleaseAgeExclude`） | 仅在面板中点击安装指定精确版本 | `pnpm-workspace.yaml.bak-plugin-guard` |
| `~/.dsh/plugin-guard/github-auth.json`（权限 `0600`） | 连接 GitHub 时 | — |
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
- GitHub 令牌仅保存在 `~/.dsh/plugin-guard/github-auth.json`（`0600`），仅发往 `api.github.com`（Device Flow 阶段为 `github.com`）。
- 内置的 GitHub OAuth Client ID 是公开的设备流标识（无 Client Secret）。
- Windows 重启辅助在临时目录写入可读的 `.cmd` 与 `.ps1`，用 `powershell -File <script.ps1>` 执行，不使用编码命令。
- 本插件不调用 `git`，只通过 HTTPS 与 GitHub 通信。

### 卸载与还原

- 通过 DSH 插件管理卸载 `@autner/dsh-compat-keeper` 并重启。
- 如需撤销已应用的修复：还原 profile 目录中的 `compatibility.json.bak-plugin-guard`、`package.json.bak-plugin-guard`、`pnpm-workspace.yaml.bak-plugin-guard`（必要时先清理 `dsh.profile.bundles` 中的插件条目）。
- 删除 `~/.dsh/plugin-guard/` 可清除全部状态、设置与已保存的 GitHub 令牌。
- 卸载插件不会自动撤销此前写入 `compatibility.json` 的豁免条目；如需完全干净，请手动编辑或删除该文件。

### 开发

```bash
npm test
```

测试使用 `node --test`；依赖本机 DeepSeek Harness 桌面运行时的用例在未安装 DSH 的机器上会显示为 skipped。

### 许可证

[MIT](./LICENSE)
