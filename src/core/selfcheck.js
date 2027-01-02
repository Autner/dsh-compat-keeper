/**
 * 启动自检模块（Fail-Closed 设计）：
 * 每次启动先检查自身依赖的 DSH 文件结构与运行环境是否仍然完好。
 * 一旦任何关键自检项失败：主动停用全部自动写入操作，并生成可直接发给 AI 的修复诊断简报。
 */
import fs from 'node:fs'
import path from 'node:path'
import { inspectDshRuntime } from './asar.js'
import { isExactSemver } from './semver.js'
import { readJsonSafe } from './storage.js'

export function runSelfCheck({ profileDir, asarPath, hostContext } = {}) {
  const checks = []
  let runtime = null

  // 1. 检查 app.asar 与 DSH 版本解析
  runtime = inspectDshRuntime(asarPath)
  if (!runtime.ok) {
    checks.push({ id: 'asar-runtime', ok: false, message: runtime.error })
  } else if (!isExactSemver(runtime.runtimeVersion)) {
    checks.push({
      id: 'asar-runtime',
      ok: false,
      message: `解析出的 DSH 版本 "${runtime.runtimeVersion}" 不是规范 SemVer，可能无法写入 compatibility.json`,
    })
  } else if (runtime.builtinCount < 10) {
    checks.push({
      id: 'asar-runtime',
      ok: false,
      message: `DSH 运行时内置包数量异常（仅找到 ${runtime.builtinCount} 个 @deepseek-ai/* 包），DSH 打包目录结构可能已变更`,
    })
  } else {
    checks.push({
      id: 'asar-runtime',
      ok: true,
      message: `已读取 DSH ${runtime.runtimeVersion}（内置 ${runtime.builtinCount} 个 @deepseek-ai/* 模块${runtime.layout === 'unpacked' ? '，解包目录模式' : ''}）`,
    })
  }

  // 2. 检查 profile package.json 结构
  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJsonSafe(pkgPath, null)
  if (!pkg || typeof pkg !== 'object') {
    checks.push({ id: 'profile-manifest', ok: false, message: `无法读取或解析 ${pkgPath}` })
  } else if (!Array.isArray(pkg.dsh?.profile?.bundles) || !pkg.dependencies || typeof pkg.dependencies !== 'object') {
    checks.push({
      id: 'profile-manifest',
      ok: false,
      message: 'profile package.json 缺少 dsh.profile.bundles 数组或 dependencies 对象（DSH profile 格式可能已变更）',
    })
  } else {
    checks.push({
      id: 'profile-manifest',
      ok: true,
      message: `profile 清单结构正常（${pkg.dsh.profile.bundles.length} 个已启用 bundle）`,
    })
  }

  // 3. 检查 compatibility.json 格式（不存在视作可新建）
  const compatPath = path.join(profileDir, 'compatibility.json')
  if (fs.existsSync(compatPath)) {
    const compat = readJsonSafe(compatPath, null)
    if (!compat || typeof compat !== 'object' || Array.isArray(compat)) {
      checks.push({ id: 'compatibility-file', ok: false, message: `${compatPath} 不是合法 JSON 对象` })
    } else {
      checks.push({ id: 'compatibility-file', ok: true, message: 'compatibility.json 格式正常' })
    }
  } else {
    checks.push({ id: 'compatibility-file', ok: true, message: 'compatibility.json 尚未创建（将在需要时安全生成）' })
  }

  // 4. 如在宿主内运行，检查 HTTP 路由注册能力（通过 ctx.get 安全读取，不触发 Cordis inject 代理抛错）
  if (hostContext) {
    let conn = null
    try {
      conn = typeof hostContext.get === 'function' ? hostContext.get('connection') : hostContext.connection
    } catch { conn = null }
    const hasFetchReg = typeof conn?.fetch?.register === 'function'
    checks.push({
      id: 'host-routes',
      ok: hasFetchReg,
      message: hasFetchReg
        ? '宿主 HTTP 路由通道 (connection.fetch.register) 正常'
        : '宿主当前未就绪或不再提供 connection.fetch.register',
    })
  }

  const failed = checks.filter(c => !c.ok)
  const ok = failed.length === 0
  return {
    ok,
    checkedAt: new Date().toISOString(),
    runtimeVersion: runtime?.ok ? runtime.runtimeVersion : null,
    asarPath: runtime?.asarPath || null,
    checks,
    failed,
    runtime: runtime?.ok ? runtime : null,
    brief: ok ? null : buildSelfCheckBrief({ runtimeVersion: runtime?.runtimeVersion, checks }),
  }
}

export function buildSelfCheckBrief({ runtimeVersion, checks }) {
  const failedLines = (checks || [])
    .filter(c => !c.ok)
    .map(c => `- [FAIL] ${c.id}: ${c.message}`)
    .join('\n')

  return [
    '# dsh-environment-manager 自检失败诊断（请帮我适配新版 DSH 并更新插件）',
    `- 当前检测到的 DSH 版本：${runtimeVersion || '未知'}`,
    `- Node 版本：${process.version} (${process.platform}/${process.arch})`,
    '- 失败的自检项：',
    failedLines || '- (未知异常)',
    '- 已执行的安全措施：本插件已主动停用全部自动修改（未写入 compatibility.json / package.json）。',
    '- 插件仓库：https://github.com/Autner/dsh-environment-manager',
    '- 请求：请根据上述失败项帮我修复 dsh-environment-manager 适配当前版本 DSH。',
  ].join('\n')
}
