/**
 * 本地持久化与原子写入工具（写前自动备份、绝不损坏用户配置）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function resolveDshHome(overrideHome) {
  return overrideHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function resolveProfileDir(dshHome, profileName = 'desktop') {
  return path.join(dshHome, 'profiles', profileName)
}

export function resolveGuardDir(dshHome) {
  return path.join(dshHome, 'plugin-guard')
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function writeFileAtomic(filePath, content, { backup = false, mode } = {}) {
  ensureDir(path.dirname(filePath))
  if (backup && fs.existsSync(filePath)) {
    const bakPath = `${filePath}.bak-plugin-guard`
    try {
      fs.copyFileSync(filePath, bakPath)
    } catch { /* ignore backup error */ }
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmpPath, content, mode ? { encoding: 'utf8', mode } : 'utf8')
  try {
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    // Windows 下偶发被杀软/索引短暂占用时回退为复制覆盖并清理临时文件
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      try { fs.copyFileSync(tmpPath, filePath) }
      finally { try { fs.unlinkSync(tmpPath) } catch { /* ignore */ } }
    } else {
      try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      throw err
    }
  }
}

export function writeJsonAtomic(filePath, data, opts = {}) {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2) + '\n', opts)
}

export function loadGuardState(guardDir) {
  return readJsonSafe(path.join(guardDir, 'state.json'), {
    version: 1,
    lastRunAt: null,
    lastDshVersion: null,
    selfCheck: null,
    pendingRestart: false,
    pendingRestartCount: 0,
    quarantine: {}, // { [pkgName]: { version, kind: 'auto'|'manual', reason, at, dshVersion } }
    runtimeErrors: {}, // { [pkgName]: { count, lastMessage, lastAt } }
    plugins: [],
    presets: [],
  })
}

export function saveGuardState(guardDir, state) {
  writeJsonAtomic(path.join(guardDir, 'state.json'), state)
}

/**
 * 守护设置（仅保存在本机 ~/.dsh/plugin-guard/settings.json）
 *   autoFix: 是否允许在启动体检时自动改写 DSH 官方配置文件
 *            （compatibility.json / profile package.json / pnpm-workspace.yaml）。
 *            默认 false：启动体检只读，任何改写都要用户点击「应用修复」或手动打开开关。
 */
export const DEFAULT_GUARD_SETTINGS = Object.freeze({ autoFix: false })

export function loadGuardSettings(guardDir) {
  const raw = readJsonSafe(path.join(guardDir, 'settings.json'), {}) || {}
  return { ...DEFAULT_GUARD_SETTINGS, autoFix: raw.autoFix === true }
}

export function saveGuardSettings(guardDir, patch = {}) {
  const current = loadGuardSettings(guardDir)
  const next = { ...current }
  if (typeof patch.autoFix === 'boolean') next.autoFix = patch.autoFix
  writeJsonAtomic(path.join(guardDir, 'settings.json'), next)
  return next
}

export function loadGithubAuth(guardDir) {
  return readJsonSafe(path.join(guardDir, 'github-auth.json'), null)
}

export function saveGithubAuth(guardDir, auth) {
  writeJsonAtomic(path.join(guardDir, 'github-auth.json'), auth, { mode: 0o600 })
}

export function clearGithubAuth(guardDir) {
  const fp = path.join(guardDir, 'github-auth.json')
  try {
    if (fs.existsSync(fp)) fs.unlinkSync(fp)
  } catch { /* ignore */ }
}

export function loadSnapshotConfig(guardDir) {
  return readJsonSafe(path.join(guardDir, 'snapshot-config.json'), {
    includeCore: true,
    includePluginData: false,
    extraPaths: [],
  })
}

export function saveSnapshotConfig(guardDir, config) {
  writeJsonAtomic(path.join(guardDir, 'snapshot-config.json'), config)
  return config
}

export function loadSyncBaseline(guardDir) {
  return readJsonSafe(path.join(guardDir, 'sync-baseline.json'), null)
}

export function saveSyncBaseline(guardDir, baseline) {
  writeJsonAtomic(path.join(guardDir, 'sync-baseline.json'), baseline)
  return baseline
}
