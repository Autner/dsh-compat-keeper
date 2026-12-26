# dsh-plugin-guard

**DeepSeek Harness 无版本限制插件守护**：自动体检跨版插件、自动续签精确版本通行证、三色状态标记、坏插件自动隔离暂停、跳过 24h 观察期安装新版，以及私有 GitHub 仓库一键同步 `plugins.md`。

## 核心特性

- **无版本上限 + 零外部依赖**：不声明 `engines.dsh` 与 `@deepseek-ai/dsh*` peer 限制，DSH 升级后永不因版本锁死。
- **启动自检（Fail-Closed）**：每次启动先检查自身能否正确读取本机 `app.asar` 与 profile 结构；一旦未来 DSH 大改版导致自检失败，立刻显式红条报错、主动停止全部自动写入，并生成「给 AI 的修复诊断简报」。
- **实时本机体检 + 自动续签通行证**：
  - 直接读取本机当前安装的 `app.asar` 内置模块表，静态校验所有已启用第三方插件与 Agent 预设；
  - **🟢 原生兼容**：版本号直接匹配当前 DSH；
  - **🟡 跨版放行**：仅版本号声明过旧、体检通过 → 自动写入当前 DSH 的精确版本 `compatibility.json` 通行证并提示「立即重启」；
  - **🔴 已暂停**：引用了已移除的内置模块或你手动点过「用着有小 bug，先暂停」→ 保留配置暂停隔离，等插件发新版自动复查恢复。
- **方案 A 私有清单同步（`plugins.md`）**：
  - 工具代码保持公开（方便社区插件市场收录）；
  - 在 **「插件 → 兼容状态」** 提供两种 GitHub 授权方式：
    1. **🌐 跳转浏览器登录授权**：点击按钮直接拉起浏览器进入 GitHub 官方登录与授权页面（优先通过本机 Git Credential Manager OAuth 零配置完成，同时提供标准 OAuth Device Flow 设备码登录备用）；
    2. **🔑 粘贴授权令牌（Token）**：支持直接粘贴 Personal Access Token（附一键跳转 GitHub 网页生成 Token 按钮）；
  - 授权后可一键将个人 `plugins.md` 推送到你账号下的私有仓库（默认 `<你的用户名>/dsh-my-plugins`，Private），换新电脑时一键拉取恢复。
- **跳过 24 小时新版本观察期**：一键将指定 `包名@版本` 加入 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`，解决刚发布不满 24 小时的适配新版被降级安装的问题。

## 安装方式

在 DeepSeek Harness 中打开 **插件 → 添加插件**，输入以下任意一种：

```text
github:Autner/dsh-plugin-guard
```

或完整仓库地址：

```text
https://github.com/Autner/dsh-plugin-guard
```

安装完成后重启 DeepSeek Harness，前往 **插件 → 兼容状态** 即可查看全部插件的 🟢 / 🟡 / 🔴 状态与 GitHub 同步入口。

## 开发与测试

```bash
npm test
```
