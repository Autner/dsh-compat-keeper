/**
 * 工作台环境快照采集、跨机路径模板化、安全围栏与 4 步恢复引擎（零外部依赖）
 *
 * 严格遵循精简定稿方案：
 *   - 仅备份非敏感配置：
 *     1. core：profile 四件套（package.json 含启停与顺序、cordis.patch.yml、compatibility.json、pnpm-workspace.yaml）+ 个人技能库（~/.agents/skills、~/.dsh/skills）
 *     2. plugin-data（可选）：dsh-purge/tuning.json、storages/workspace.json、~/.mnemon/documents
 *     3. extraPaths（免代码自定义目录）：三种预设模式（scripts-config / all-small / custom），云端以 custom/<ruleId>/ 脱敏存储
 *   - 永久排除一切登录态、Token、API Key、SSH 私钥、.npmrc、大文件与聊天记录
 *   - 每次恢复前自动落盘 pre-restore 备份并更新独立零依赖离线救援脚本 ~/.dsh/plugin-guard/rescue.mjs
 */
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectFilePath, MAX_SCAN_FILE_BYTES, scanSnapshotFiles } from './secret-scanner.js'
import { ensureDir, readJsonSafe, writeFileAtomic, writeJsonAtomic } from './storage.js'
import {
  diffThreeWay,
  digestFileContent,
  mergeCordisPatchYml,
  mergeProfilePackageJson,
  preserveUnresolvedDeletions,
} from './sync-merge.js'

export const SNAPSHOT_SCHEMA_VERSION = 1
export const MAX_TOTAL_SNAPSHOT_BYTES = 10 * 1024 * 1024 // 10 MB
export const MAX_CUSTOM_FILES_PER_RULE = 200

export const SCRIPTS_CONFIG_EXTS = new Set([
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.ps1', '.bat', '.cmd', '.vbs', '.sh', '.bash', '.zsh',
  '.md', '.txt', '.css', '.html', '.svg',
])

export const DEFAULT_SNAPSHOT_CONFIG = Object.freeze({
  includeCore: true,
  includePluginData: false,
  extraPaths: [],
})

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/')
}

function foldCase(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p)
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return null
  }
}

function isInsideDir(childAbs, rootAbs) {
  const rel = path.relative(foldCase(rootAbs), foldCase(childAbs))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * 目标写入安全围栏（防路径穿越 + 防 symlink / Windows junction 写穿）
 */
export function checkSafeWriteTarget(rootDir, absTarget) {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedTarget = path.resolve(absTarget)
  if (!isInsideDir(resolvedTarget, resolvedRoot)) {
    return '目标路径超出授权根目录'
  }
  try {
    if (fs.lstatSync(resolvedTarget).isSymbolicLink()) {
      return '目标文件是符号链接，已拒绝覆盖'
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') return `无法检查目标路径 (${err.code})`
  }
  // 逐段检查 root 之内所有已存在的祖先目录是否包含符号链接/junction
  const rel = path.relative(resolvedRoot, resolvedTarget)
  const segs = rel.split(/[\\/]+/).filter(Boolean)
  let cur = resolvedRoot
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i])
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        return `祖先目录包含符号链接 (${segs[i]})，已拒绝写入`
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') break
      return `无法检查父目录 (${err.code})`
    }
  }
  // 用最近存在的祖先 realpath 二次校验真实落点
  const projectReal = p => {
    const tail = []
    let c = p
    while (true) {
      const real = realpathOrNull(c)
      if (real !== null) return tail.length ? path.join(real, ...tail.reverse()) : real
      const parent = path.dirname(c)
      if (parent === c) return null
      tail.push(path.basename(c))
      c = parent
    }
  }
  const rootReal = projectReal(resolvedRoot) || resolvedRoot
  const parentReal = projectReal(path.dirname(resolvedTarget))
  if (!parentReal || !isInsideDir(parentReal, rootReal)) {
    return '目标真实落点越出根目录'
  }
  return null
}

/**
 * 跨进程文件操作锁（仅当 PID 确定不存在 ESRCH 时回收死锁，绝不误踢活锁）
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

export async function withOpLock(guardDir, operation, fn) {
  ensureDir(guardDir)
  const lockPath = path.join(guardDir, 'sync.lock.json')
  const guardDirLock = `${lockPath}.guard`
  let acquiredGuard = false
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.mkdirSync(guardDirLock)
      acquiredGuard = true
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      await new Promise(r => setTimeout(r, 25))
    }
  }
  if (!acquiredGuard) {
    throw new Error('另一项同步或恢复操作正在进行，请稍候再试')
  }

  const token = randomUUID()
  try {
    if (fs.existsSync(lockPath)) {
      const existing = readJsonSafe(lockPath, null)
      if (existing && isPidAlive(Number(existing.pid))) {
        throw new Error(`另一项操作「${existing.operation || '同步'}」(PID ${existing.pid}) 正在运行中`)
      }
    }
    writeJsonAtomic(lockPath, { pid: process.pid, token, operation, startedAt: new Date().toISOString() })
  } finally {
    try { fs.rmSync(guardDirLock, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  try {
    return await fn()
  } finally {
    try {
      const cur = readJsonSafe(lockPath, null)
      if (cur && cur.token === token) fs.unlinkSync(lockPath)
    } catch { /* ignore */ }
  }
}

/**
 * 规范化用户配置的 extraPaths 规则
 */
export function slugifyRuleId(name, fallbackIndex = 1) {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  if (ascii) return ascii
  const hash = createHash('sha256').update(String(name || `rule-${fallbackIndex}`)).digest('hex').slice(0, 6)
  return `dir-${hash}`
}

export function normalizeSnapshotConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const includeCore = src.includeCore !== false
  const includePluginData = src.includePluginData === true
  const rawList = Array.isArray(src.extraPaths) ? src.extraPaths : []
  const seenIds = new Set()
  const extraPaths = []

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const rootPath = typeof item.rootPath === 'string' ? item.rootPath.trim() : ''
    if (!rootPath) continue
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : path.basename(rootPath) || `自定义目录 ${i + 1}`
    let id = typeof item.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(item.id.trim())
      ? item.id.trim()
      : slugifyRuleId(name, i + 1)
    while (seenIds.has(id)) id = `${id}-${i + 1}`
    seenIds.add(id)

    const mode = ['scripts-config', 'all-small', 'custom'].includes(item.mode) ? item.mode : 'scripts-config'
    const includeExts = Array.isArray(item.includeExts)
      ? item.includeExts.map(e => String(e || '').trim().toLowerCase()).filter(Boolean).map(e => (e.startsWith('.') ? e : `.${e}`))
      : []
    const excludeNames = Array.isArray(item.excludeNames)
      ? item.excludeNames.map(e => String(e || '').trim().toLowerCase()).filter(Boolean)
      : []

    extraPaths.push({ id, name, rootPath, mode, includeExts, excludeNames })
  }

  return { includeCore, includePluginData, extraPaths }
}

function matchesCustomFilter(relPosix, size, rule) {
  if (size > MAX_SCAN_FILE_BYTES) return { keep: false, reason: '超过 1 MB 上限' }
  const sec = inspectFilePath(relPosix)
  if (sec.blocked) return { keep: false, reason: sec.reason }

  const parts = relPosix.toLowerCase().split('/')
  const base = parts[parts.length - 1]
  const ext = path.extname(base)

  if (rule.mode === 'scripts-config') {
    // 默认跳过常见大数据/引擎/权重子目录
    if (parts.some(p => p === 'engine' || p === 'models' || p === 'weights' || p === 'dist-binaries')) {
      return { keep: false, reason: '脚本与配置模式跳过二进制/引擎目录' }
    }
    if (!SCRIPTS_CONFIG_EXTS.has(ext)) {
      return { keep: false, reason: `脚本与配置模式跳过 ${ext || '无后缀'} 文件` }
    }
    return { keep: true }
  }

  if (rule.mode === 'custom') {
    for (const ex of rule.excludeNames || []) {
      const cleaned = ex.replace(/\/+$/, '')
      if (!cleaned) continue
      if (cleaned.startsWith('.') ? base.endsWith(cleaned) : parts.some(p => p === cleaned)) {
        return { keep: false, reason: `命中自定义排除项 (${ex})` }
      }
    }
    if (rule.includeExts && rule.includeExts.length > 0 && !rule.includeExts.includes(ext)) {
      return { keep: false, reason: `不在自定义包含后缀内 (${ext || '无后缀'})` }
    }
    return { keep: true }
  }

  // all-small
  return { keep: true }
}

function isProbablyBinary(buf) {
  const len = Math.min(buf.length, 4096)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

/**
 * 扫描单个自定义目录或文件（用于前端实时预览和快照采集）
 */
export function scanCustomPathRule(rule) {
  const rootPath = path.resolve(String(rule?.rootPath || ''))
  if (!rule?.rootPath || !fs.existsSync(rootPath)) {
    return {
      ok: false,
      exists: false,
      error: `路径不存在：${rule?.rootPath || '(空)'}`,
      files: [],
      skipped: [],
      totalBytes: 0,
    }
  }

  const stat = fs.lstatSync(rootPath)
  if (stat.isSymbolicLink()) {
    return { ok: false, exists: true, error: '不支持直接绑定符号链接目录', files: [], skipped: [], totalBytes: 0 }
  }

  const files = []
  const skipped = []
  let totalBytes = 0

  if (stat.isFile()) {
    const base = path.basename(rootPath)
    const check = matchesCustomFilter(base, stat.size, rule)
    if (!check.keep) {
      skipped.push({ rel: base, reason: check.reason })
    } else {
      const buf = fs.readFileSync(rootPath)
      if (isProbablyBinary(buf)) {
        skipped.push({ rel: base, reason: '跳过二进制文件' })
      } else {
        files.push({ rel: base, absPath: rootPath, size: buf.length, content: buf.toString('utf8') })
        totalBytes += buf.length
      }
    }
    return { ok: true, exists: true, isSingleFile: true, rootPath, files, skipped, totalBytes }
  }

  const walk = (dirAbs, relPrefix) => {
    let entries
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (files.length >= MAX_CUSTOM_FILES_PER_RULE) break
      const childAbs = path.join(dirAbs, ent.name)
      const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      if (ent.isSymbolicLink()) {
        skipped.push({ rel: relPosix, reason: '跳过符号链接' })
        continue
      }
      if (ent.isDirectory()) {
        const dirCheck = inspectFilePath(`${relPosix}/__probe__`)
        if (dirCheck.blocked) {
          skipped.push({ rel: `${relPosix}/`, reason: dirCheck.reason })
          continue
        }
        const lowerDir = ent.name.toLowerCase()
        if (rule.mode === 'scripts-config' && (lowerDir === 'engine' || lowerDir === 'models' || lowerDir === 'weights')) {
          skipped.push({ rel: `${relPosix}/`, reason: '脚本与配置模式跳过二进制/模型目录' })
          continue
        }
        if (rule.mode === 'custom' && (rule.excludeNames || []).some(ex => ex.replace(/\/+$/, '') === lowerDir)) {
          skipped.push({ rel: `${relPosix}/`, reason: '命中自定义排除目录' })
          continue
        }
        walk(childAbs, relPosix)
        continue
      }
      if (!ent.isFile()) continue
      let st
      try { st = fs.statSync(childAbs) } catch { continue }
      const check = matchesCustomFilter(relPosix, st.size, rule)
      if (!check.keep) {
        skipped.push({ rel: relPosix, reason: check.reason })
        continue
      }
      let buf
      try { buf = fs.readFileSync(childAbs) } catch { continue }
      if (isProbablyBinary(buf)) {
        skipped.push({ rel: relPosix, reason: '跳过二进制文件' })
        continue
      }
      files.push({ rel: relPosix, absPath: childAbs, size: buf.length, content: buf.toString('utf8') })
      totalBytes += buf.length
    }
  }

  walk(rootPath, '')
  return { ok: true, exists: true, isSingleFile: false, rootPath, files, skipped, totalBytes }
}

/**
 * 跨电脑路径模板化：将本机绝对路径（含正斜杠/反斜杠两种写法）转为占位符
 */
export function buildPathReplacements({ homeDir, dshHome, extraPaths = [] }) {
  const pairs = []
  for (const r of extraPaths || []) {
    if (r?.id && r?.rootPath) {
      pairs.push({ token: `{{EXTRA:${r.id}}}`, abs: path.resolve(r.rootPath) })
    }
  }
  if (dshHome) pairs.push({ token: '{{DSH_HOME}}', abs: path.resolve(dshHome) })
  if (homeDir) pairs.push({ token: '{{USER_HOME}}', abs: path.resolve(homeDir) })
  // 最长前缀优先，避免 {{USER_HOME}} 抢先替换掉 {{DSH_HOME}} 或 {{EXTRA:...}}
  pairs.sort((a, b) => b.abs.length - a.abs.length)
  return pairs
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function encodePortableText(text, replacements) {
  let out = String(text ?? '')
  const flags = process.platform === 'win32' ? 'gi' : 'g'
  for (const { token, abs } of replacements || []) {
    const winForm = abs.replace(/\//g, '\\')
    const posixForm = abs.replace(/\\/g, '/')
    if (winForm) out = out.replace(new RegExp(escapeRegExp(winForm), flags), token)
    if (posixForm && posixForm !== winForm) out = out.replace(new RegExp(escapeRegExp(posixForm), flags), token)
  }
  return out
}

export function decodePortableText(text, { homeDir, dshHome, extraPathMap = {} }) {
  let out = String(text ?? '')
  const sep = process.platform === 'win32' ? '\\' : '/'
  const resolveVal = (token, rawTarget, preferPosix) => {
    const norm = preferPosix ? toPosix(path.resolve(rawTarget)) : path.resolve(rawTarget)
    return norm
  }

  // link: 协议与 JSON 字段通常更适合正斜杠；普通 Windows 路径跟随当前平台
  const replaceToken = (token, targetAbs) => {
    if (!targetAbs) return
    const reLink = new RegExp(`(link:[^\\s"']*)${escapeRegExp(token)}`, 'g')
    out = out.replace(reLink, (_, pfx) => `${pfx}${resolveVal(token, targetAbs, true)}`)
    out = out.replace(new RegExp(escapeRegExp(token), 'g'), () => resolveVal(token, targetAbs, sep === '/'))
  }

  for (const [ruleId, targetPath] of Object.entries(extraPathMap || {})) {
    if (targetPath) replaceToken(`{{EXTRA:${ruleId}}}`, targetPath)
  }
  if (dshHome) replaceToken('{{DSH_HOME}}', dshHome)
  if (homeDir) replaceToken('{{USER_HOME}}', homeDir)
  return out
}

function collectTextTree(baseDir, snapPrefix, maxFiles = 150) {
  const out = []
  if (!baseDir || !fs.existsSync(baseDir)) return out
  const walk = (dir, rel) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (out.length >= maxFiles) break
      if (ent.isSymbolicLink()) continue
      const abs = path.join(dir, ent.name)
      const relPosix = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        const chk = inspectFilePath(`${relPosix}/__probe__`)
        if (chk.blocked) continue
        walk(abs, relPosix)
        continue
      }
      if (!ent.isFile()) continue
      const chk = inspectFilePath(relPosix)
      if (chk.blocked) continue
      let st
      try { st = fs.statSync(abs) } catch { continue }
      if (st.size > MAX_SCAN_FILE_BYTES) continue
      let buf
      try { buf = fs.readFileSync(abs) } catch { continue }
      if (isProbablyBinary(buf)) continue
      out.push({ path: `${snapPrefix}/${relPosix}`, content: buf.toString('utf8'), size: buf.length })
    }
  }
  walk(baseDir, '')
  return out
}

/**
 * 采集本机当前完整环境快照（只读、零副作用）
 */
export function collectLocalSnapshot({
  dshHome,
  profileDir,
  guardDir,
  snapshotConfig,
  dshVersion = 'unknown',
  homeDir = os.homedir(),
}) {
  const cfg = normalizeSnapshotConfig(snapshotConfig)
  const replacements = buildPathReplacements({ homeDir, dshHome, extraPaths: cfg.extraPaths })
  const files = []
  const skipped = []
  const includedModules = []
  const customRulesMeta = []

  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJsonSafe(pkgPath, {}) || {}
  const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  const enabledSet = new Set(bundles)
  const pausedPlugins = Object.keys(deps)
    .filter(name => !name.startsWith('@deepseek-ai/') && name !== '@autner/dsh-compat-keeper' && !enabledSet.has(name))
    .sort()

  // 1. core 模块：profile 四件套 + 用户级技能库
  if (cfg.includeCore) {
    includedModules.push('core')

    const profileFiles = ['package.json', 'cordis.patch.yml', 'compatibility.json', 'pnpm-workspace.yaml']
    for (const fname of profileFiles) {
      const fp = path.join(profileDir, fname)
      if (!fs.existsSync(fp)) continue
      const raw = fs.readFileSync(fp, 'utf8')
      const portable = (fname === 'cordis.patch.yml' || fname === 'package.json')
        ? encodePortableText(raw, replacements)
        : raw
      files.push({
        path: `snapshot/profile/${fname}`,
        content: portable,
        size: Buffer.byteLength(portable, 'utf8'),
      })
    }

    // 个人技能库（双根：~/.agents/skills 与 ~/.dsh/skills）
    const agentsSkillsDir = path.join(homeDir, '.agents', 'skills')
    const dshSkillsDir = path.join(dshHome, 'skills')
    files.push(...collectTextTree(agentsSkillsDir, 'snapshot/skills/agents'))
    files.push(...collectTextTree(dshSkillsDir, 'snapshot/skills/dsh'))
  }

  // 2. plugin-data 模块（可选：仅非敏感插件配置与长期记忆文档）
  if (cfg.includePluginData) {
    includedModules.push('plugin-data')
    const curatedSingleFiles = [
      { abs: path.join(dshHome, 'dsh-purge', 'tuning.json'), snap: 'snapshot/plugin-data/dsh-purge/tuning.json' },
      { abs: path.join(dshHome, 'storages', 'workspace.json'), snap: 'snapshot/plugin-data/storages/workspace.json' },
    ]
    for (const item of curatedSingleFiles) {
      if (!fs.existsSync(item.abs)) continue
      const st = fs.statSync(item.abs)
      if (st.size > MAX_SCAN_FILE_BYTES) continue
      const raw = encodePortableText(fs.readFileSync(item.abs, 'utf8'), replacements)
      files.push({ path: item.snap, content: raw, size: Buffer.byteLength(raw, 'utf8') })
    }
    const mnemonDocs = path.join(homeDir, '.mnemon', 'documents')
    files.push(...collectTextTree(mnemonDocs, 'snapshot/plugin-data/mnemon/documents'))
  }

  // 3. extraPaths 自定义目录
  for (const rule of cfg.extraPaths) {
    const scan = scanCustomPathRule(rule)
    customRulesMeta.push({
      id: rule.id,
      name: rule.name,
      mode: rule.mode,
      sourcePathHint: encodePortableText(rule.rootPath, [{ token: '{{USER_HOME}}', abs: path.resolve(homeDir) }]),
      isSingleFile: Boolean(scan.isSingleFile),
      exists: scan.exists,
      fileCount: scan.files.length,
      totalBytes: scan.totalBytes,
      skippedCount: scan.skipped.length,
      error: scan.error || null,
    })
    if (!scan.ok) continue
    includedModules.push(`custom:${rule.id}`)
    for (const f of scan.files) {
      files.push({
        path: `snapshot/custom/${rule.id}/${f.rel}`,
        content: f.content,
        size: f.size,
      })
    }
    for (const s of scan.skipped.slice(0, 30)) {
      skipped.push({ path: `${rule.name}/${s.rel}`, reason: s.reason })
    }
  }

  // 体积总上限保护
  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0)
  const overSizeLimit = totalBytes > MAX_TOTAL_SNAPSHOT_BYTES

  // 全量零凭据安全扫描（第二道闸）
  const secretFindings = scanSnapshotFiles(files)

  // 生成规范化 digests 与 manifest.json
  const digests = {}
  const fileEntries = []
  for (const f of files) {
    const sha = digestFileContent(f.path, f.content)
    digests[f.path] = sha
    fileEntries.push({ path: f.path, size: f.size, sha256: sha })
  }

  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    dshVersion,
    platform: process.platform,
    includedModules,
    bundleOrder: bundles,
    pausedPlugins,
    customRules: customRulesMeta,
    totalFiles: files.length,
    totalBytes,
    files: fileEntries,
  }

  return {
    manifest,
    files,
    digests,
    secretFindings,
    skipped,
    totalBytes,
    overSizeLimit,
  }
}

/**
 * 写入独立零依赖离线救援脚本 ~/.dsh/plugin-guard/rescue.mjs
 * 万一跨机恢复后 DSH 无法启动，终端运行一行 `node ~/.dsh/plugin-guard/rescue.mjs` 即可退回恢复前状态。
 */
export function ensureRescueScript(guardDir, profileDir) {
  ensureDir(guardDir)
  const rescuePath = path.join(guardDir, 'rescue.mjs')
  const script = `#!/usr/bin/env node
// dsh-compat-keeper 离线应急自救脚本（零外部依赖）
// 用法：node "${toPosix(rescuePath)}" [备份目录名]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const guardDir = path.dirname(fileURLToPath(import.meta.url))
const backupsRoot = path.join(guardDir, 'restore-backups')
const defaultProfileDir = ${JSON.stringify(profileDir)}

if (!fs.existsSync(backupsRoot)) {
  console.error('未找到恢复前备份目录：', backupsRoot)
  process.exit(1)
}
const dirs = fs.readdirSync(backupsRoot).filter(d => fs.statSync(path.join(backupsRoot, d)).isDirectory()).sort().reverse()
if (dirs.length === 0) {
  console.error('没有可用的恢复前备份点。')
  process.exit(1)
}
const targetName = process.argv[2] || dirs[0]
const srcDir = path.join(backupsRoot, targetName)
const metaPath = path.join(srcDir, 'backup-meta.json')
const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {}
const profileDir = meta.profileDir || defaultProfileDir

const files = ['package.json', 'cordis.patch.yml', 'compatibility.json', 'pnpm-workspace.yaml']
let restored = 0
for (const f of files) {
  const src = path.join(srcDir, f)
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(profileDir, f))
    console.log('✓ 已还原', f)
    restored++
  }
}
console.log(\`\\n应急回滚完成（备份点：\${targetName}，共还原 \${restored} 个文件）。请重新启动 DeepSeek Harness。\`)
`
  writeFileAtomic(rescuePath, script)
  return rescuePath
}

/**
 * 恢复前自动将 profile 核心 4 文件原样留底到 ~/.dsh/plugin-guard/restore-backups/<timestamp>/
 */
export function createPreRestoreBackup({ profileDir, guardDir }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupsRoot = path.join(guardDir, 'restore-backups')
  const destDir = path.join(backupsRoot, stamp)
  ensureDir(destDir)
  const copied = []
  for (const f of ['package.json', 'cordis.patch.yml', 'compatibility.json', 'pnpm-workspace.yaml']) {
    const src = path.join(profileDir, f)
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destDir, f))
      copied.push(f)
    }
  }
  writeJsonAtomic(path.join(destDir, 'backup-meta.json'), {
    createdAt: new Date().toISOString(),
    profileDir,
    files: copied,
  })
  // 只保留最近 10 份恢复前留底，防止磁盘膨胀
  try {
    const all = fs.readdirSync(backupsRoot).sort().reverse()
    for (const old of all.slice(10)) {
      fs.rmSync(path.join(backupsRoot, old), { recursive: true, force: true })
    }
  } catch { /* ignore */ }

  const rescueScript = ensureRescueScript(guardDir, profileDir)
  return { backupId: stamp, destDir, copied, rescueScript }
}

/**
 * 规划恢复方案（只读预览：三方对比 + cordis.patch.yml 按块冲突 + 缺失插件 + 自定义目录映射建议）
 */
export function planSnapshotRestore({
  dshHome,
  profileDir,
  guardDir,
  snapshotConfig,
  baseline,
  remoteManifest,
  remoteFilesMap,
  homeDir = os.homedir(),
}) {
  const cfg = normalizeSnapshotConfig(snapshotConfig)
  const localSnap = collectLocalSnapshot({ dshHome, profileDir, guardDir, snapshotConfig: cfg, homeDir })

  // 构建远端摘要映射
  const remoteDigests = {}
  for (const [p, content] of Object.entries(remoteFilesMap || {})) {
    if (!p.startsWith('snapshot/') || p === 'snapshot/manifest.json') continue
    remoteDigests[p] = digestFileContent(p, content)
  }

  const includedModules = Array.isArray(remoteManifest?.includedModules) ? remoteManifest.includedModules : null
  const diff = diffThreeWay({
    base: baseline?.files || null,
    local: localSnap.digests,
    remote: remoteDigests,
    includedModules,
  })

  // 1. 解析缺失插件与停用插件
  const localPkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
  const localDeps = localPkg.dependencies || {}
  let remotePkg = null
  const remotePkgRaw = remoteFilesMap['snapshot/profile/package.json']
  if (typeof remotePkgRaw === 'string') {
    try { remotePkg = JSON.parse(remotePkgRaw) } catch { remotePkg = null }
  }
  const missingPlugins = []
  const linkPlugins = []
  if (remotePkg?.dependencies) {
    for (const [name, spec] of Object.entries(remotePkg.dependencies)) {
      if (name === '@autner/dsh-compat-keeper' || name.startsWith('@deepseek-ai/')) continue
      if (Object.prototype.hasOwnProperty.call(localDeps, name)) continue
      const specStr = String(spec || '')
      if (specStr.startsWith('link:') || specStr.startsWith('file:')) {
        linkPlugins.push({ name, spec: specStr })
      } else {
        const installSpec = (specStr.startsWith('github:') || specStr.startsWith('git+https://') || specStr.startsWith('https://'))
          ? specStr
          : name
        missingPlugins.push({ name, spec: installSpec, declaredVersion: specStr })
      }
    }
  }

  // 2. cordis.patch.yml 按顶层 `- id:` 行块语义预合并，提取真正冲突块
  const localPatchPath = path.join(profileDir, 'cordis.patch.yml')
  const localPatchRaw = fs.existsSync(localPatchPath) ? fs.readFileSync(localPatchPath, 'utf8') : ''
  const replacements = buildPathReplacements({ homeDir, dshHome, extraPaths: cfg.extraPaths })
  const localPatchPortable = encodePortableText(localPatchRaw, replacements)
  const remotePatchPortable = typeof remoteFilesMap['snapshot/profile/cordis.patch.yml'] === 'string'
    ? remoteFilesMap['snapshot/profile/cordis.patch.yml']
    : null
  const basePatchPortable = typeof baseline?.cordisPatchBase === 'string' ? baseline.cordisPatchBase : null

  let patchMerge = { autoMerged: [], conflicts: [] }
  if (remotePatchPortable !== null) {
    patchMerge = mergeCordisPatchYml(basePatchPortable, localPatchPortable, remotePatchPortable)
  }

  // 3. 建议自定义目录的新电脑映射路径
  const localRuleById = new Map(cfg.extraPaths.map(r => [r.id, r]))
  const customMappings = (remoteManifest?.customRules || []).map(rm => {
    const existing = localRuleById.get(rm.id)
    const suggested = existing?.rootPath
      || decodePortableText(rm.sourcePathHint || '', { homeDir, dshHome })
      || ''
    return {
      id: rm.id,
      name: rm.name,
      mode: rm.mode || 'scripts-config',
      fileCount: rm.fileCount || 0,
      isSingleFile: Boolean(rm.isSingleFile),
      suggestedPath: suggested,
      enabledByDefault: Boolean(suggested),
    }
  })

  return {
    diff,
    missingPlugins,
    linkPlugins,
    pausedPlugins: Array.isArray(remoteManifest?.pausedPlugins) ? remoteManifest.pausedPlugins : [],
    patchAutoMergedCount: patchMerge.autoMerged.length,
    patchConflicts: patchMerge.conflicts,
    customMappings,
    remoteMeta: {
      capturedAt: remoteManifest?.capturedAt || null,
      dshVersion: remoteManifest?.dshVersion || null,
      totalFiles: remoteManifest?.totalFiles || Object.keys(remoteDigests).length,
      includedModules: includedModules || [],
    },
  }
}

/**
 * 执行恢复写入（不包含 pnpm 插件安装，插件安装由上层 4 步任务编排器调用）
 */
export function writeRestoredSnapshotFiles({
  dshHome,
  profileDir,
  guardDir,
  snapshotConfig,
  baseline,
  remoteManifest,
  remoteFilesMap,
  conflictResolutions = {},
  customPathMap = {},
  includePluginData = true,
  homeDir = os.homedir(),
}) {
  const cfg = normalizeSnapshotConfig(snapshotConfig)
  const written = []
  const skippedUnsafe = []

  // 先检查所有目标自定义路径的安全性（先规划后执行，拒绝 symlink/junction 逃逸）
  const activeExtraMap = {}
  for (const [ruleId, targetPath] of Object.entries(customPathMap || {})) {
    const cleaned = String(targetPath || '').trim()
    if (!cleaned) continue
    activeExtraMap[ruleId] = path.resolve(decodePortableText(cleaned, { homeDir, dshHome }))
  }

  // 1. 还原 package.json 的精确 bundles 顺序与停用状态（合并已有 dependencies）
  const remotePkgRaw = remoteFilesMap['snapshot/profile/package.json']
  if (typeof remotePkgRaw === 'string') {
    const decodedPkgRaw = decodePortableText(remotePkgRaw, { homeDir, dshHome, extraPathMap: activeExtraMap })
    const remotePkg = JSON.parse(decodedPkgRaw)
    const localPkgPath = path.join(profileDir, 'package.json')
    const localPkg = readJsonSafe(localPkgPath, {}) || {}
    const mergedPkg = mergeProfilePackageJson(localPkg, remotePkg, {
      pausedPlugins: remoteManifest?.pausedPlugins || [],
      remoteBundleOrder: remoteManifest?.bundleOrder || remotePkg?.dsh?.profile?.bundles || [],
    })
    writeJsonAtomic(localPkgPath, mergedPkg, { backup: true })
    written.push('profile/package.json')
  }

  // 2. 还原 cordis.patch.yml（按顶层 - id: 块语义合并 + 路径还原）
  const remotePatchPortable = remoteFilesMap['snapshot/profile/cordis.patch.yml']
  let finalPatchPortableForBase = null
  if (typeof remotePatchPortable === 'string') {
    const localPatchPath = path.join(profileDir, 'cordis.patch.yml')
    const localPatchRaw = fs.existsSync(localPatchPath) ? fs.readFileSync(localPatchPath, 'utf8') : ''
    const replacements = buildPathReplacements({ homeDir, dshHome, extraPaths: cfg.extraPaths })
    const localPatchPortable = encodePortableText(localPatchRaw, replacements)
    const merged = mergeCordisPatchYml(
      baseline?.cordisPatchBase || null,
      localPatchPortable,
      remotePatchPortable,
      conflictResolutions
    )
    finalPatchPortableForBase = merged.content
    const decodedPatch = decodePortableText(merged.content, { homeDir, dshHome, extraPathMap: activeExtraMap })
    writeFileAtomic(localPatchPath, decodedPatch, { backup: true })
    written.push('profile/cordis.patch.yml')
  }

  // 3. 还原 compatibility.json 与 pnpm-workspace.yaml
  for (const fname of ['compatibility.json', 'pnpm-workspace.yaml']) {
    const content = remoteFilesMap[`snapshot/profile/${fname}`]
    if (typeof content !== 'string') continue
    writeFileAtomic(path.join(profileDir, fname), content, { backup: true })
    written.push(`profile/${fname}`)
  }

  // 4. 还原用户级技能（~/.agents/skills 与 ~/.dsh/skills）
  const writeTreeEntry = (rootDir, relPosix, content, label) => {
    const sec = inspectFilePath(relPosix)
    if (sec.blocked && sec.category === 'secret') {
      skippedUnsafe.push({ path: label, reason: sec.reason })
      return
    }
    const targetAbs = path.join(rootDir, ...relPosix.split('/'))
    const unsafe = checkSafeWriteTarget(rootDir, targetAbs)
    if (unsafe) {
      skippedUnsafe.push({ path: label, reason: unsafe })
      return
    }
    writeFileAtomic(targetAbs, content)
    written.push(label)
  }

  for (const [snapPath, content] of Object.entries(remoteFilesMap || {})) {
    if (typeof content !== 'string') continue
    if (snapPath.startsWith('snapshot/skills/agents/')) {
      const rel = snapPath.slice('snapshot/skills/agents/'.length)
      writeTreeEntry(path.join(homeDir, '.agents', 'skills'), rel, content, snapPath)
    } else if (snapPath.startsWith('snapshot/skills/dsh/')) {
      const rel = snapPath.slice('snapshot/skills/dsh/'.length)
      writeTreeEntry(path.join(dshHome, 'skills'), rel, content, snapPath)
    } else if (includePluginData && snapPath.startsWith('snapshot/plugin-data/')) {
      if (snapPath === 'snapshot/plugin-data/dsh-purge/tuning.json') {
        const decoded = decodePortableText(content, { homeDir, dshHome, extraPathMap: activeExtraMap })
        writeTreeEntry(path.join(dshHome, 'dsh-purge'), 'tuning.json', decoded, snapPath)
      } else if (snapPath === 'snapshot/plugin-data/storages/workspace.json') {
        const decoded = decodePortableText(content, { homeDir, dshHome, extraPathMap: activeExtraMap })
        writeTreeEntry(path.join(dshHome, 'storages'), 'workspace.json', decoded, snapPath)
      } else if (snapPath.startsWith('snapshot/plugin-data/mnemon/documents/')) {
        const rel = snapPath.slice('snapshot/plugin-data/mnemon/documents/'.length)
        writeTreeEntry(path.join(homeDir, '.mnemon', 'documents'), rel, content, snapPath)
      }
    } else if (snapPath.startsWith('snapshot/custom/')) {
      const rest = snapPath.slice('snapshot/custom/'.length)
      const slash = rest.indexOf('/')
      if (slash <= 0) continue
      const ruleId = rest.slice(0, slash)
      const rel = rest.slice(slash + 1)
      const destRoot = activeExtraMap[ruleId]
      if (!destRoot) continue // 未授权映射的新电脑目录一律 Fail-Closed 跳过
      writeTreeEntry(destRoot, rel, content, snapPath)
    }
  }

  // 5. 把新映射的自定义目录合并进本机 snapshotConfig，方便下次本机直接推送
  const nextExtraPaths = [...cfg.extraPaths]
  for (const rm of remoteManifest?.customRules || []) {
    const mapped = activeExtraMap[rm.id]
    if (!mapped) continue
    const idx = nextExtraPaths.findIndex(x => x.id === rm.id)
    const entry = {
      id: rm.id,
      name: rm.name || rm.id,
      rootPath: mapped,
      mode: rm.mode || 'scripts-config',
      includeExts: [],
      excludeNames: [],
    }
    if (idx >= 0) nextExtraPaths[idx] = { ...nextExtraPaths[idx], rootPath: mapped }
    else nextExtraPaths.push(entry)
  }
  const updatedConfig = normalizeSnapshotConfig({
    ...cfg,
    includePluginData: cfg.includePluginData || (includePluginData && (remoteManifest?.includedModules || []).includes('plugin-data')),
    extraPaths: nextExtraPaths,
  })

  // 重新采集一次本机摘要作为新的三方同步基线
  const postSnap = collectLocalSnapshot({ dshHome, profileDir, guardDir, snapshotConfig: updatedConfig, homeDir })
  const nextBaseFiles = { ...postSnap.digests }
  if (baseline?.files && Array.isArray(remoteManifest?.includedModules)) {
    const prevPlanDiff = diffThreeWay({
      base: baseline.files,
      local: postSnap.digests,
      remote: Object.fromEntries(
        Object.entries(remoteFilesMap || {})
          .filter(([p]) => p.startsWith('snapshot/') && p !== 'snapshot/manifest.json')
          .map(([p, c]) => [p, digestFileContent(p, c)])
      ),
      includedModules: remoteManifest.includedModules,
    })
    preserveUnresolvedDeletions(nextBaseFiles, baseline.files, prevPlanDiff.actions)
  }

  const nextBaseline = {
    version: 1,
    updatedAt: new Date().toISOString(),
    files: nextBaseFiles,
    cordisPatchBase: finalPatchPortableForBase ?? postSnap.files.find(f => f.path === 'snapshot/profile/cordis.patch.yml')?.content ?? null,
  }

  return {
    written,
    skippedUnsafe,
    updatedConfig,
    nextBaseline,
  }
}
