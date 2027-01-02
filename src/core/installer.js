import {isSelfPkg} from './identity.js'
/**
 * 便携式插件安装与换机一键批量恢复引擎：
 * 直接复用 DeepSeek Harness 安装包内置的 node 与 pnpm.mjs，
 * 即使全新设备未全局安装 Node.js 或 pnpm 也能直接批量安装最新版本插件。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { readProfileLockPins } from './lockfile.js'
import { detectAsarPath } from './asar.js'
import { addReleaseAgeExclude, runFullAudit } from './checker.js'
import { runSelfCheck } from './selfcheck.js'
import { extractCommitSha, URL_SPEC_RE } from './lockfile.js'
import { compareSemver, evaluateUnmetRequirements } from './semver.js'
import { loadGuardState, readJsonSafe, saveGuardState, writeJsonAtomic } from './storage.js'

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
  if(isSelfPkg(name))throw Error('不能通过恢复任务安装环境管理器自身')
  const rawSpec = String(item?.spec || name).trim()
  if (!rawSpec) return ''
  // GitHub 链接或 URL 来源：保留原链接
  if (URL_SPEC_RE.test(rawSpec)) {
    return rawSpec
  }
  // npm 包：未指定版本时强制加 @latest，确保拉取最新版
  const hasExplicitVersion = rawSpec.startsWith('@')
    ? rawSpec.indexOf('@', 1) > 0
    : rawSpec.includes('@')
  return hasExplicitVersion ? rawSpec : `${rawSpec}@latest`
}

function runPnpmCommand({ profileDir, argsBase, bundled, timeoutMs = 120000, label = 'pnpm' }) {
  return new Promise((resolve, reject) => {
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
      reject(new Error(`${label} 超时（${Math.round(timeoutMs / 1000)} 秒）`))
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

function runPnpmAdd({ profileDir, spec, bundled, timeoutMs = 120000 }) {
  return runPnpmCommand({
    profileDir,
    argsBase: ['add', spec, '--save-exact', '--ignore-scripts', '--config.minimum-release-age=0'],
    bundled,
    timeoutMs,
    label: `安装 ${spec}`,
  })
}

/**
 * 恢复中途失败时，尽力卸载本次新装的插件，配合 package.json / pnpm-lock.yaml 回滚。
 */
export async function removePluginsBestEffort({ profileDir, names = [] }) {
  const valid = [...new Set((names || []).filter(n => typeof n === 'string' && !isSelfPkg(n) && PLUGIN_NAME_RE.test(n)))]
  if (!valid.length) return { removed: [], errors: [] }
  const bundled = detectBundledPnpm()
  const removed = []
  const errors = []
  for (const name of valid) {
    try {
      await runPnpmCommand({
        profileDir,
        argsBase: ['remove', name, '--ignore-scripts'],
        bundled,
        timeoutMs: 60000,
        label: `卸载 ${name}`,
      })
      if (fs.lstatSync(path.join(profileDir,'node_modules',name),{throwIfNoEntry:false})) throw Error('撤销后插件仍然存在')
      removed.push(name)
    } catch (err) {
      errors.push({ name, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { removed, errors }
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
 * 安装单个指定版本插件（把 包名@精确版本 写入 pnpm-workspace.yaml 的 minimumReleaseAgeExclude + 启用 bundle；由用户手动触发）
 */
export async function installSinglePlugin({ profileDir, guardDir, spec, hostContext }) {
  const cleaned = String(spec || '').trim()
  if(isSelfPkg(cleaned.replace(/(@[^@/]+)$/,'')))throw Error('请单独升级环境管理器')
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

/**
 * 仅安装缺失插件包到 node_modules + package.json dependencies（不改动 bundles 顺序，供快照恢复步骤 2 调用）
 */
const PLUGIN_NAME_RE = /^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*$/i

/**
 * 判断一个 URL/GitHub 插件项是否已锁定精确提交号或完整性校验值。
 */
export function isPinnedUrlItem(item) {
  const spec = String(item?.spec || '')
  if (!URL_SPEC_RE.test(spec)) return false
  return Boolean(item?.expectedCommit || item?.expectedIntegrity || extractCommitSha(spec))
}

/**
 * 恢复前检查每个待补装插件的来源：
 *   - npm 插件必须是确切版本号；
 *   - URL/GitHub 插件必须带有精确提交号或完整性校验值；旧备份未锁定时，须由用户在预览中明确选择
 *     'latest'（安装最新版）或 'skip'（跳过此插件），否则停止安装。
 * @returns {{ toInstall: Array, skipped: string[] }}
 */
export function checkRestoreSpecs(items, { unpinnedChoices = {} } = {}) {
  const toInstall = []
  const skipped = []
  for (const it of items || []) {
    if (isSelfPkg(it?.name) || !PLUGIN_NAME_RE.test(String(it?.name || ''))) throw Error('插件名无效，已停止自动安装：' + it?.name)
    const spec = String(it.spec || '')
    if (URL_SPEC_RE.test(spec)) {
      if (isPinnedUrlItem(it)) {
        toInstall.push(it)
        continue
      }
      const choice = unpinnedChoices?.[it.name]
      if (choice === 'skip') {
        skipped.push(it.name)
        continue
      }
      if (choice === 'latest') {
        toInstall.push(it)
        continue
      }
      throw Error('无法锁定链接插件原版（未记录提交号或校验值），请在预览中选择「安装最新版」或「跳过」：' + it.name)
    }
    if (!spec.startsWith(it.name + '@') || !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(spec.slice(it.name.length + 1))) {
      throw Error('不能确定原版，已停止自动安装：' + it.name)
    }
    toInstall.push(it)
  }
  return { toInstall, skipped }
}

/**
 * 补装后核对：
 *   - npm 来源必须版本完全一致；
 *   - URL/GitHub 来源核对包名、原版本号，并在有锁定信息时比对新写入的 pnpm-lock.yaml 中的提交号与完整性校验值。
 */
export function verifyInstalledSpec(item, installedPkg, { lockPins = null } = {}) {
  if(item?.localRoot){
    if(installedPkg?.name!==item.name||installedPkg?.version!==item.expectedVersion)throw Error('本地插件版本不符')
    return
  }
  const spec = String(item?.spec || '')
  if (URL_SPEC_RE.test(spec)) {
    if (installedPkg?.name !== item.name) throw Error('安装来源与插件名不一致')
    if (item.expectedVersion && installedPkg?.version && installedPkg.version !== item.expectedVersion) {
      throw Error(`链接插件版本不一致（期望 ${item.expectedVersion}，实际 ${installedPkg.version}）`)
    }
    const wantCommit = (item.expectedCommit || extractCommitSha(spec) || '').toLowerCase()
    const wantIntegrity = item.expectedIntegrity || null
    if ((wantCommit || wantIntegrity) && lockPins) {
      const actualPin = lockPins[item.name]
      if (!actualPin) throw Error(`安装后未在 pnpm-lock.yaml 中找到锁定记录：${item.name}`)
      if (wantCommit && (!actualPin.commit || actualPin.commit.toLowerCase() !== wantCommit)) {
        throw Error(`Git 提交号不一致（期望 ${wantCommit.slice(0, 8)}，实际 ${(actualPin.commit || '缺失').slice(0, 8)}）`)
      }
      if (wantIntegrity && (!actualPin.integrity || actualPin.integrity !== wantIntegrity)) {
        throw Error(`安装包内容校验值不一致（可能已被上游替换）：${item.name}`)
      }
    }
    return
  }
  if (item.name + '@' + installedPkg?.version !== spec) throw Error('版本不一致')
}

// Only use exact npm versions from the locally recomputed plan. Never treat
// an unverified URL, link, missing installation or source change as an upgrade.
export function versionSwaps(issues, choices = {}) {
  const result=[]
  for(const issue of issues) {
    const name=issue.name
    const pick=Object.hasOwn(choices,name) ? choices[name] : null
    if(pick==='local') continue
    if(pick!=='strict') throw Error('请先选择保留本机版本或严格使用备份版本：'+name)
    if(!issue.canReplace || !PLUGIN_NAME_RE.test(name) || name.startsWith('@deepseek-ai/') ||
       isSelfPkg(name))throw Error('此来源不能安全替换，请保留本机版本：'+name)
    const original={name,spec:name+'@'+issue.local}
    const target={name,spec:name+'@'+issue.cloud}
    checkRestoreSpecs([original,target])
    result.push({...target,original})
  }
  for(const name of Object.keys(choices))if(choices[name]==='strict'&&!result.some(x=>x.name===name))
    throw Error('待替换的插件已变化，请重新预览：'+name)
  return result
}

export async function restoreReplaced(profileDir, originals, install = installPluginSpecOnly) {
  const errors=[]
  for(const item of [...originals].reverse()) {
    try {
      await install({profileDir,item})
      verifyInstalledSpec(item,readJsonSafe(path.join(profileDir,'node_modules',item.name,'package.json'),null))
    } catch(e){errors.push({name:item.name,error:String(e.message||e)})}
  }
  return errors
}

export async function stageRestoreInstalls(items, install = installPluginSpecOnly) {
  if (!items.length) return
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-preview-'))
  try {
    fs.writeFileSync(path.join(profileDir,'package.json'), '{"name":"keeper-preview","private":true}')
    for (const item of items) await install({ profileDir, item })
    const { dependencies = {} } = JSON.parse(fs.readFileSync(path.join(profileDir,'package.json'),'utf8'))
    const lockPins = readProfileLockPins(profileDir, dependencies)
    for (const item of items) {
      const file = path.join(profileDir,'node_modules',item.name,'package.json')
      verifyInstalledSpec(item, JSON.parse(fs.readFileSync(file,'utf8')), { lockPins })
    }
  } finally {
    fs.rmSync(profileDir, { recursive:true, force:true, maxRetries:3 })
  }
}

export async function installPluginSpecOnly({ profileDir, item }) {
  const spec = normalizeRestoreSpec(item)
  if (!spec) throw new Error('无效的插件安装源')
  const bundled = detectBundledPnpm()
  await runPnpmAdd({ profileDir, spec, bundled })
  return { name: item.name, spec }
}

/**
 * 检查已安装的 npm 第三方插件在 npm 官方源上是否有新版本（特别是新版声明仍低于当前 DSH、被官方更新器拦截的跨版更新）
 */
export async function checkCrossVersionUpdates({
  profileDir,
  guardDir,
  hostContext = null,
  fetchImpl = fetch,
}) {
  const selfCheck = runSelfCheck({ profileDir, hostContext })
  let state = loadGuardState(guardDir)
  if (!state.plugins || state.plugins.length === 0 || !state.lastDshVersion) {
    state = await runFullAudit({ profileDir, guardDir, selfCheck, hostContext, writeChanges: false })
  }
  const runtimeVersion = selfCheck.runtimeVersion || state.lastDshVersion || '0.0.0'
  const npmPlugins = (state.plugins || []).filter(p => {
    if (isSelfPkg(p.id)) return false
    const src = String(p.source || '').trim()
    return !URL_SPEC_RE.test(src) && !/^(?:link:|file:|workspace:|git\+)/i.test(src)
  })

  const found = {}
  const concurrency = 6
  let cursor = 0

  async function worker() {
    while (cursor < npmPlugins.length) {
      const p = npmPlugins[cursor++]
      try {
        const url = `https://registry.npmjs.org/${encodeURIComponent(p.id)}/latest`
        const res = await fetchImpl(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'dsh-environment-manager' },
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) continue
        const meta = await res.json()
        const latest = typeof meta?.version === 'string' ? meta.version.trim() : null
        if (!latest || compareSemver(latest, p.version) <= 0) continue

        const unmet = evaluateUnmetRequirements(meta, runtimeVersion)
        const blockedByOfficial = Object.keys(unmet).length > 0
        const declared = meta?.engines?.dsh
          ? `engines.dsh: ${meta.engines.dsh}`
          : Object.keys(meta?.peerDependencies || {}).some(k => k === '@deepseek-ai/dsh' || k.startsWith('@deepseek-ai/dsh-'))
          ? 'peerDependencies 限定'
          : '无版本上限'

        found[p.id] = {
          current: p.version,
          latest,
          declared,
          blockedByOfficial,
          checkedAt: new Date().toISOString(),
        }
      } catch { /* ignore individual registry timeout */ }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, npmPlugins.length) }, () => worker()))

  state.updates = found
  state.plugins = (state.plugins || []).map(p => ({
    ...p,
    availableUpdate: found[p.id] || null,
  }))
  saveGuardState(guardDir, state)

  const totalUpdates = Object.keys(found).length
  const crossBlockedCount = Object.values(found).filter(u => u.blockedByOfficial).length
  return {
    checkedCount: npmPlugins.length,
    totalUpdates,
    crossBlockedCount,
    updates: found,
    state,
  }
}

/**
 * 跨版更新单个插件到指定版本（或回退到更新前版本）：
 * 安装用户选定的精确版本（用户显式点击触发；把 包名@版本 加入 pnpm minimumReleaseAgeExclude），记录上一版本供随时回退，装完立刻体检并续签新版通行证。
 */
export async function updatePluginToVersion({
  profileDir,
  guardDir,
  pkgName,
  targetVersion = 'latest',
  hostContext = null,
  isRollback = false,
}) {
  const name = String(pkgName || '').trim()
  if (isSelfPkg(name))throw Error('请单独升级环境管理器')
  if (!name) throw new Error('缺少插件名')

  const pkgDir = path.join(profileDir, 'node_modules', ...name.split('/'))
  const beforeManifest = readJsonSafe(path.join(pkgDir, 'package.json'), null)
  const fromVersion = beforeManifest?.version || null
  const beforeProfilePkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
  const wasInBundles = Array.isArray(beforeProfilePkg?.dsh?.profile?.bundles) && beforeProfilePkg.dsh.profile.bundles.includes(name)
  const prevGuard = loadGuardState(guardDir)
  const wasQuarantined = Boolean(prevGuard?.quarantine?.[name])

  const ver = String(targetVersion || 'latest').trim()
  const spec = `${name}@${ver}`
  if (ver !== 'latest') {
    try { addReleaseAgeExclude(profileDir, spec) } catch { /* ignore */ }
  }

  const bundled = detectBundledPnpm()
  await runPnpmAdd({ profileDir, spec, bundled })
  // 仅当插件原本已启用或是被隔离暂停时才写入 bundles；用户主动停用（disabled）的插件更新后保持停用
  if (wasInBundles || wasQuarantined) {
    ensureBundleEnabledInManifest(profileDir, name)
  }

  const afterManifest = readJsonSafe(path.join(pkgDir, 'package.json'), null)
  const toVersion = afterManifest?.version || ver

  const curState = loadGuardState(guardDir)
  curState.previousVersions = curState.previousVersions || {}
  if (isRollback) {
    delete curState.previousVersions[name]
  } else if (fromVersion && fromVersion !== toVersion) {
    curState.previousVersions[name] = {
      version: fromVersion,
      updatedAt: new Date().toISOString(),
    }
  }
  if (curState.updates?.[name] && curState.updates[name].latest === toVersion) {
    delete curState.updates[name]
  }
  saveGuardState(guardDir, curState)

  const selfCheck = runSelfCheck({ profileDir, hostContext })
  const state = await runFullAudit({ profileDir, guardDir, selfCheck, hostContext, writeChanges: true })
  state.pendingRestart = true
  saveGuardState(guardDir, state)

  return { pkgName: name, fromVersion, toVersion, isRollback, state }
}

/**
 * 一键批量跨版更新全部被官方更新器拦截的插件（支持前端实时进度轮询 + 每项自动记录回退版本）
 */
export function startBatchCrossUpdateJob({ profileDir, guardDir, items, hostContext = null }) {
  if (activeRestoreJob.running) {
    throw new Error('当前已有安装或更新任务正在运行，请等待完成。')
  }
  const list = Array.isArray(items) ? items.filter(it => it && it.id && it.version) : []
  if (list.length === 0) {
    throw new Error('没有需要跨版更新的插件。')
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

  ;(async () => {
    try {
      for (const item of list) {
        const spec = `${item.id}@${item.version}`
        activeRestoreJob.current = `正在跨版更新 ${spec}`
        try {
          await updatePluginToVersion({
            profileDir,
            guardDir,
            pkgName: item.id,
            targetVersion: item.version,
            hostContext,
            isRollback: false,
          })
          activeRestoreJob.succeeded.push({ name: item.id, spec })
        } catch (err) {
          activeRestoreJob.failed.push({
            name: item.id,
            spec,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        activeRestoreJob.done++
      }

      activeRestoreJob.summary = `跨版更新完成：成功 ${activeRestoreJob.succeeded.length}/${activeRestoreJob.total} 个，失败 ${activeRestoreJob.failed.length} 个（已自动续签新版通行证并保留旧版回退记录）。请点击「立即重启」生效。`
    } catch (err) {
      activeRestoreJob.summary = `跨版更新过程出现异常：${err instanceof Error ? err.message : String(err)}`
    } finally {
      activeRestoreJob.current = null
      activeRestoreJob.running = false
      activeRestoreJob.finishedAt = new Date().toISOString()
    }
  })()

  return getRestoreJobStatus()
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
