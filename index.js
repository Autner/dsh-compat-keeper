/**
 * dsh-environment-manager 宿主入口（零强依赖、无版本限制、启动自检优先）
 */
import fs from 'node:fs'
import path from 'node:path'
import { runFullAudit } from './src/core/checker.js'
import { runSelfCheck } from './src/core/selfcheck.js'
import { ensureDir, loadGuardState, loadGuardSettings, resolveDshHome, resolveGuardDir, resolveProfileDir } from './src/core/storage.js'
import { installGuardRoutes } from './src/host/routes.js'

export const name = 'dsh-environment-manager'
// 故意不声明硬性 inject，避免 DSH 未来内部服务更名导致本插件卡死在 never started
export const inject = []

function writeBootDiag(guardDir, data) {
  try {
    ensureDir(guardDir)
    fs.writeFileSync(
      path.join(guardDir, 'boot-diag.json'),
      JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...data }, null, 2),
      'utf8'
    )
  } catch { /* ignore */ }
}

function safeGet(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
  } catch { /* ignore */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

function resolveActiveProfileDir(ctx) {
  try {
    const pc = safeGet(ctx, 'profileContext')
    if (pc && typeof pc.dir === 'string' && pc.dir.length > 0) return pc.dir
    if (pc && typeof pc.profileDir === 'string' && pc.profileDir.length > 0) return pc.profileDir
  } catch { /* ignore */ }
  const dshHome = resolveDshHome()
  return resolveProfileDir(dshHome, 'desktop')
}

export function apply(ctx) {
  const logger = ctx?.logger || console
  const profileDir = resolveActiveProfileDir(ctx)
  const dshHome = path.resolve(profileDir, '..', '..')
  const guardDir = resolveGuardDir(dshHome)
  writeBootDiag(guardDir, { stage: 'apply-enter', profileDir, guardDir })

  // 1. 注册 HTTP 路由（若 connection 尚未就绪则延迟监听）
  let disposeRoutes = () => {}
  let routesMounted = false
  const tryMountRoutes = scope => {
    if (routesMounted) return
    const conn = safeGet(scope, 'connection')
    if (!conn?.fetch?.register) return
    routesMounted = true
    disposeRoutes = installGuardRoutes(scope, { profileDir, guardDir, logger })
  }
  if (safeGet(ctx, 'connection')?.fetch?.register) {
    tryMountRoutes(ctx)
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], scope => {
      tryMountRoutes(scope)
      // connection 就绪后补跑一次体检，确保 host-routes 自检通过
      void executeAudit('connection-ready', scope)
    })
  }

  // 2. 启动立即执行一次「自检 + 静态体检 + 自动续签 compatibility.json」
  const executeAudit = async (stage, scope = ctx) => {
    try {
      const selfCheck = runSelfCheck({ profileDir, hostContext: scope })
      // 默认只读体检：只有用户在设置里打开 autoFix 才会在启动阶段改写 DSH 官方配置
      // A restore may request review on the next launch. Do not expand the
      // confirmed write set by applying unrelated automatic repairs on boot.
      const autoFix = !loadGuardState(guardDir).pendingRestoreVerification && loadGuardSettings(guardDir).autoFix
      const state = await runFullAudit({
        profileDir,
        guardDir,
        selfCheck,
        hostContext: scope,
        writeChanges: autoFix === true,
        inspectRuntimeFibers: stage === 'runtime-10s',
      })
      if (!state.selfCheck?.ok) {
        writeBootDiag(guardDir, { stage, ok: false, failed: state.selfCheck?.failed })
        logger.warn?.(`[dsh-environment-manager] (${stage}) 自检失败，已停用自动改写：`, state.selfCheck?.failed)
      } else {
        const bridged = state.plugins.filter(p => p.status === 'bridged').length
        const paused = state.plugins.filter(p => p.status === 'paused').length
        const issues = state.plugins.filter(p => p.status === 'issue').length
        writeBootDiag(guardDir, { stage, ok: true, dsh: state.lastDshVersion, bridged, paused, issues, pendingRestart: state.pendingRestart, pendingFixes: state.pendingFixes || 0, mode: autoFix ? 'auto-fix' : 'read-only' })
        logger.info?.(`[dsh-environment-manager] (${stage}) 体检完成：DSH ${state.lastDshVersion}，跨版放行 ${bridged}，异常 ${issues}，已暂停 ${paused}`)
      }
    } catch (err) {
      writeBootDiag(guardDir, { stage, error: err instanceof Error ? err.stack || err.message : String(err) })
      logger.warn?.(`[dsh-environment-manager] (${stage}) 体检异常：`, err)
    }
  }

  void executeAudit('startup')

  // 3. 启动 10 秒后再做一次运行态复检（收集 agentPresets 等延迟就绪的服务状态）
  const timer = setTimeout(() => {
    void executeAudit('runtime-10s')
  }, 10000)
  if (typeof timer.unref === 'function') timer.unref()

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      clearTimeout(timer)
      disposeRoutes()
    }, 'dsh-environment-manager cleanup')
  }
}
