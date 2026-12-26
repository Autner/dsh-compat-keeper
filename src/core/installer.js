/**
 * 便携式插件安装与换机一键批量恢复引擎：
 * 直接复用 DeepSeek Harness 安装包内置的 node 与 pnpm.mjs，
 * 即使全新设备未全局安装 Node.js 或 pnpm 也能直接批量安装最新版本插件。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { detectAsarPath } from './asar.js'
import { addReleaseAgeExclude, runFullAudit } from './checker.js'
import { runSelfCheck } from './selfcheck.js'
import { readJsonSafe, saveGuardState, writeJsonAtomic } from './storage.js'

/**
 * 自动探测本机 DSH 内置的 node 与 pnpm.mjs（兼容 Windows / macOS / Linux）
 */
export function detectBundledPnpm(explicitAsarPath) {
  let pnpmMjs = null
  let runtimeRoot = null

  // 1. 优先从宿主 process.argv 中直接读取 DSH 传入的 pnpm.mjs 路径
  for (const arg of process.argv || []) {
    if (typeof arg !== 'string') continue
    if (arg.endsWith('pnpm.mjs') && fs.existsSync(arg)) {
      pnpmMjs = arg
    }
    if (arg.endsWith('primary-runtime') && fs.existsSync(arg)) {
      runtimeRoot = arg
    }
  }

  // 2. 从 app.asar 所在的 resources 目录反推 runtime/primary-runtime
  const asarPath = detectAsarPath(explicitAsarPath)
  if (asarPath) {
    const resourcesDir = path.dirname(asarPath)
    if (!runtimeRoot) {
      const candidateRoot = path.join(resourcesDir, 'runtime', 'primary-runtime')
      if (fs.existsSync(candidateRoot)) runtimeRoot = candidateRoot
    }
    if (!pnpmMjs && runtimeRoot) {
      const candidatePnpm = path.join(runtimeRoot, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
      if (fs.existsSync(candidatePnpm)) pnpmMjs = candidatePnpm
    }
  }

  // 3. 查找 DSH 内置的 node 可执行文件
  let nodeBin = null
  if (runtimeRoot) {
    const exeName = process.platform === 'win32' ? 'node.exe' : 'node'
    const candidateNode = path.join(runtimeRoot, 'dependencies', 'node', 'bin', exeName)
    if (fs.existsSync(candidateNode)) nodeBin = candidateNode
  }

  if (nodeBin && pnpmMjs) {
    return { ok: true, mode: 'bundled', nodeBin, pnpmMjs }
  }
  return { ok: true, mode: 'system-pnpm', nodeBin: null, pnpmMjs: null }
}

/**
 * 将 plugins.md 里的条目规范化为安装最新版的目标 spec
 */
export function normalizeRestoreSpec(item) {
  const name = String(item?.name || '').trim()
  const rawSpec = String(item?.spec || name).trim()
  if (!rawSpec) return ''
  // GitHub 链接或 URL 来源：保留原链接（如含固定 commit hash 且要求最新版，可尝试去 hash 走默认分支，失败时回退原 spec）
  if (rawSpec.startsWith('github:') || rawSpec.startsWith('git+https://') || rawSpec.startsWith('https://')) {
    return rawSpec
  }
  // npm 包：未指定版本时强制加 @latest，确保拉取最新版
  const hasExplicitVersion = rawSpec.startsWith('@')
    ? rawSpec.indexOf('@', 1) > 0
    : rawSpec.includes('@')
  return hasExplicitVersion ? rawSpec : `${rawSpec}@latest`
}

function runPnpmAdd({ profileDir, spec, bundled, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const argsBase = ['add', spec, '--ignore-scripts', '--config.minimum-release-age=0']
    let cmd
    let args
    if (bundled.mode === 'bundled') {
      cmd = bundled.nodeBin
      args = [bundled.pnpmMjs, ...argsBase]
    } else {
      cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
      args = argsBase
    }

    const child = spawn(cmd, args, {
      cwd: profileDir,
      env: { ...process.env, CI: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error(`安装 ${spec} 超时（120 秒）`))
    }, timeoutMs)

    child.stdout.on('data', d => { stdout += d.toString('utf8') })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve({ stdout, stderr })
      } else {
        const msg = (stderr || stdout).trim().split('\n').slice(-4).join(' | ') || `pnpm 退出码 ${code}`
        reject(new Error(msg))
      }
    })
  })
}

function ensureBundleEnabledInManifest(profileDir, pkgName) {
  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJsonSafe(pkgPath, null)
  if (!pkg || !Array.isArray(pkg.dsh?.profile?.bundles)) return false
  if (!pkg.dsh.profile.bundles.includes(pkgName)) {
    pkg.dsh.profile.bundles.push(pkgName)
    writeJsonAtomic(pkgPath, pkg, { backup: true })
    return true
  }
  return false
}

/**
 * 安装单个指定版本插件（绕过 24 小时观察期 + 启用 bundle + 立刻体检放行）
 */
export async function installSinglePlugin({ profileDir, guardDir, spec, hostContext }) {
  const cleaned = String(spec || '').trim()
  if (!cleaned) throw new Error('插件名不能为空')

  // 若包含精确版本号，顺手写入 minimumReleaseAgeExclude
  if (cleaned.includes('@') && !cleaned.startsWith('github:') && !cleaned.startsWith('https://')) {
    try { addReleaseAgeExclude(profileDir, cleaned) } catch { /* ignore */ }
  }

  const bundled = detectBundledPnpm()
  await runPnpmAdd({ profileDir, spec: cleaned, bundled })

  // 推断包名并启用 bundle
  const pkgName = cleaned.startsWith('github:') || cleaned.startsWith('https://')
    ? null
    : cleaned.startsWith('@')
    ? cleaned.slice(0, cleaned.indexOf('@', 1) > 0 ? cleaned.indexOf('@', 1) : cleaned.length)
    : cleaned.split('@')[0]

  if (pkgName) ensureBundleEnabledInManifest(profileDir, pkgName)

  const selfCheck = runSelfCheck({ profileDir, hostContext })
  const state = await runFullAudit({ profileDir, guardDir, selfCheck, hostContext, writeChanges: true })
  state.pendingRestart = true
  saveGuardState(guardDir, state)
  return { spec: cleaned, pkgName, state }
}

/**
 * 全局批量恢复任务状态（支持前端轮询实时进度）
 */
let activeRestoreJob = {
  running: false,
  total: 0,
  done: 0,
  current: null,
  succeeded: [],
  failed: [],
  startedAt: null,
  finishedAt: null,
  summary: null,
}

export function getRestoreJobStatus() {
  return { ...activeRestoreJob }
}

export function startBatchRestoreJob({ profileDir, guardDir, items, hostContext }) {
  if (activeRestoreJob.running) {
    throw new Error('当前已有批量恢复任务正在运行，请等待完成。')
  }
  const list = Array.isArray(items) ? items.filter(it => it && it.name) : []
  if (list.length === 0) {
    throw new Error('没有需要恢复安装的缺失插件。')
  }

  activeRestoreJob = {
    running: true,
    total: list.length,
    done: 0,
    current: null,
    succeeded: [],
    failed: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    summary: null,
  }

  const bundled = detectBundledPnpm()

  // 后台异步逐个安装：单个失败不中断其余插件，全部装完后自动跑一次体检并补签通行证
  ;(async () => {
    try {
      for (const item of list) {
        const spec = normalizeRestoreSpec(item)
        activeRestoreJob.current = `${item.name} (${spec})`
        try {
          await runPnpmAdd({ profileDir, spec, bundled })
          ensureBundleEnabledInManifest(profileDir, item.name)
          activeRestoreJob.succeeded.push({ name: item.name, spec })
        } catch (err) {
          activeRestoreJob.failed.push({
            name: item.name,
            spec,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        activeRestoreJob.done++
      }

      // 全部装完后自动执行一次体检：给版本号过时但体检通过的旧插件自动写 compatibility.json 通行证
      activeRestoreJob.current = '正在执行全量兼容性体检并自动签发通行证…'
      const selfCheck = runSelfCheck({ profileDir, hostContext })
      const state = await runFullAudit({ profileDir, guardDir, selfCheck, hostContext, writeChanges: true })
      if (activeRestoreJob.succeeded.length > 0) {
        state.pendingRestart = true
        saveGuardState(guardDir, state)
      }
      const bridged = (state.plugins || []).filter(p => p.status === 'bridged').length
      const paused = (state.plugins || []).filter(p => p.status === 'paused').length
      activeRestoreJob.summary = `恢复完成：成功安装 ${activeRestoreJob.succeeded.length}/${activeRestoreJob.total} 个，失败 ${activeRestoreJob.failed.length} 个；自动放行 ${bridged} 个跨版插件，隔离 ${paused} 个异常插件。请点击「立即重启」生效。`
    } catch (err) {
      activeRestoreJob.summary = `恢复过程出现异常：${err instanceof Error ? err.message : String(err)}`
    } finally {
      activeRestoreJob.current = null
      activeRestoreJob.running = false
      activeRestoreJob.finishedAt = new Date().toISOString()
    }
  })()

  return getRestoreJobStatus()
}
