<p align="center">
  <img src="./assets/logo.svg" alt="DSH Plugin Guard" width="120" height="120" />
</p>

<h1 align="center">dsh-plugin-guard</h1>

<p align="center">
  <strong>DeepSeek Harness 无版本限制插件守护</strong><br/>
  跨版自动体检放行 · 缺失依赖红灯预警 · 故障自动隔离与发版复活 · 跳过 24h 观察期 · 私有 GitHub 清单换机一键恢复
</p>

---

## 核心特性

- **无版本上限 + 零外部依赖**：不声明 `engines.dsh` 与 `@deepseek-ai/dsh*` peer 限制，纯 Node.js 原生实现，DSH 升级后永不因版本号锁死。
- **启动自检（Fail-Closed）**：每次启动先校验能否正常读取本机 `app.asar` 与 profile 配置结构；若未来 DSH 底层架构大变导致自检失败，立刻显式红条告警、主动锁定全部写入，并生成可直接发给 AI 的修复诊断简报。
- **静态 + 运行态双重体检与三色标记**：
  - **🟢 原生兼容**：版本声明匹配当前 DSH 且运行正常；
  - **🟡 跨版放行**：仅版本号声明过旧、体检通过 → 自动写入当前 DSH 精确版本 `compatibility.json` 通行证并提示重启；
  - **🔴 异常 / 已暂停**：
    - 静态扫描发现引用已移除的 `@deepseek-ai/*` 内置模块 → 自动安全隔离（保留全部配置，发新版自动复活）；
    - 运行态（启动稳定后）自动识别卡在 **「等待依赖」**（精确指出缺失的 Cordis 服务名与疑似改名对照，如 `timer → std:timer`）或 **「启动异常」** 的插件，在列表行、详情页与总览页统一亮红灯，支持一键暂停与复制 AI 诊断简报；
    - 支持在使用中发现小 bug 时手动点「用着有小 bug，先暂停」，等插件作者发新版后自动解除暂停重新体检。
- **原生融合 UI**：
  - 「我的 → 已安装」每行插件右侧显示 🟢 / 🟡 / 🔴 状态圆点；
  - 插件详情页展示兼容状态徽章、说明卡与操作按钮；
  - 「插件 → 兼容状态」总览页一站式筛选、体检、同步与安装；
  - 跨平台「⚡ 立即重启」桌面端（支持 Windows / macOS / Linux）。
- **私有 GitHub 仓库清单同步与换机一键恢复（`plugins.md`）**：
  - 提供两种授权方式，完全跨平台且**无需安装 Git**：
    1. **🌐 两步浏览器授权登录**：通过 GitHub 官方 OAuth Device Flow，先展示 8 位一次性授权码与清晰指引，一键复制并打开默认浏览器确认，后台自动轮询完成绑定；
    2. **🔑 粘贴授权令牌（Token）**：支持直接粘贴具备 `repo` 权限的 Personal Access Token；
  - 强制同步到你 GitHub 账号下的**私有仓库**（默认 `<你的用户名>/dsh-my-plugins`，拒绝写入公开仓库保护隐私）；
  - 换新电脑安装本插件后，登录 GitHub 拉取 `plugins.md`，**无需本机预装 Node.js / pnpm**（自动复用 DSH 内置运行时），一键批量拉取安装全部缺失插件的最新版本并自动体检放行。
- **跨版一键更新 + 一键回退旧版**：
  - 点击「🔍 检查跨版更新」自动找出“作者发了新版但版本号声明仍旧、被官方更新器拦住”的插件；
  - 支持单个或一键批量跨版更新到最新版本，更新完立刻自动体检、**续签新版通行证并清理旧版残留通行证**；
  - 更新前自动记录上一版本号，万一新版不如旧版稳，详情页与总览页均支持 **「↩ 一键回退到更新前版本」**。
- **跳过 24 小时新版本观察期**：一键将指定 `包名@版本` 加入 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 并立即安装，解决刚发布不满 24 小时的适配新版被 pnpm 降级的问题。

## 安装方式

在 DeepSeek Harness 中打开 **插件 → 添加插件**，输入 npm 包名（推荐，自动走镜像秒装）：

```text
@autner/dsh-plugin-guard
```

或从 GitHub 仓库安装：

```text
github:Autner/dsh-plugin-guard
```

安装完成后重启 DeepSeek Harness，前往 **插件 → 兼容状态** 即可使用。

## 隐私与安全说明

- 所有状态文件、备份与 GitHub 授权凭证仅保存在本机 `~/.dsh/plugin-guard/` 目录（凭证文件权限 `0600`），绝不上传到任何第三方服务器。
- 宿主 `/api/plugin-guard/*` 路由强制执行同源校验（校验自定义头 `x-dsh-plugin-guard`、`Sec-Fetch-Site`、`Origin` 与 `Referer`），`/restart` 接口额外限制仅本机 loopback 直连，防止第三方网页跨站调用。
- 每次修改 `compatibility.json`、`package.json` 或 `pnpm-workspace.yaml` 前都会自动备份 `.bak-plugin-guard` 并原子写入。
- 内置的 OAuth `Client ID` 为公开设备流标识（无 `Client Secret`），仅用于在用户明确点击授权时向 GitHub 官方发起登录。

## 开发与测试

```bash
npm test
```

## License

[MIT](./LICENSE)
