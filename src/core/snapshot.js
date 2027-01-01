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
import {
  notice,
  separateTun,
  keepTun,
  splitUnmapped,
  detectLinkedBlocks,
  parseLlmProviders,
  mergeProviderIntoLlmBlock,
  wrapProviderAsLlmBlock,
} from './machine.js'
import { readProfileLockPins, buildPinnedInstallSpec, URL_SPEC_RE } from './lockfile.js'
import { validateCordisYaml } from './yaml-check.js'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspectFilePath, MAX_SCAN_FILE_BYTES, scanSnapshotFiles, scanLocalPaths } from './secret-scanner.js'
import { ensureDir, readJsonSafe, writeFileAtomic, writeJsonAtomic } from './storage.js'
import {
  diffThreeWay,
  digestFileContent,
  mergeCordisPatchYml, parseCordisPatchBlocks,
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
    const optionalOnNewMachine = typeof item.optionalOnNewMachine === 'boolean'
      ? item.optionalOnNewMachine
      : id === 'uncensored-models'
    const linkedBlocks = Array.isArray(item.linkedBlocks)
      ? [...new Set(item.linkedBlocks.map(s => String(s || '').trim()).filter(Boolean))]
      : null

    extraPaths.push({
      id,
      name,
      rootPath,
      mode,
      includeExts,
      excludeNames,
      optionalOnNewMachine,
      ...(linkedBlocks !== null ? { linkedBlocks } : {}),
    })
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

  let truncated=false
  const walk = (dirAbs, relPrefix) => {
    let entries
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (files.length >= MAX_CUSTOM_FILES_PER_RULE) {truncated=true;break}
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
  return { ok: !truncated, truncated, error:truncated?'目录超过 200 个文件，请缩小范围':null, exists: true, isSingleFile: false, rootPath, files, skipped, totalBytes }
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
    if (winForm.includes('\\')) out=out.replace(new RegExp(escapeRegExp(winForm.replaceAll('\\','\\\\')),flags),token+'{{JSON_PATH}}')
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

  // file:// URL、link: 协议与 JSON 字段分别使用对应合法格式；普通路径跟随当前平台分隔符
  const replaceToken = (token, targetAbs) => {
    if (!targetAbs) return
    out = out.replaceAll(token + '{{JSON_PATH}}', () => JSON.stringify(path.resolve(targetAbs)).slice(1, -1))
    const fileUrlBase = pathToFileURL(path.resolve(targetAbs)).href.replace(/\/$/, '')
    const reFileUrl = new RegExp(`file:\\/\\/\\/?${escapeRegExp(token)}`, 'gi')
    out = out.replace(reFileUrl, () => fileUrlBase)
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
      if (out.length >= maxFiles) throw Error('文件过多，未完整读取：'+snapPrefix)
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
      let raw = fs.readFileSync(fp, 'utf8')
      if(fname==='cordis.patch.yml')raw=separateTun(raw).clean
      const portable = (fname === 'cordis.patch.yml' || fname === 'package.json')
        ? encodePortableText(raw, replacements)
        : raw
      files.push({
        path: `snapshot/profile/${fname}`,
        content: portable,
        size: Buffer.byteLength(portable, 'utf8'),
      })
    }

    const guardFile=path.join(homeDir,'.cc-safety-net','rules','rule.json')
    if(fs.existsSync(guardFile) && fs.lstatSync(guardFile).isFile() && !checkSafeWriteTarget(homeDir,guardFile)){
      const content=fs.readFileSync(guardFile,'utf8')
      files.push({path:'snapshot/safety/rule.json',content,size:Buffer.byteLength(content)})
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
    const pref=path.join(homeDir,'.mnemon','runtime','USER.md')
    if(fs.existsSync(pref) && fs.lstatSync(pref).isFile() && !checkSafeWriteTarget(homeDir,pref)){
      const content=fs.readFileSync(pref,'utf8')
      files.push({path:'snapshot/plugin-data/mnemon/runtime/USER.md',content,size:Buffer.byteLength(content)})
    }
    const mnemonDocs = path.join(homeDir, '.mnemon', 'documents')
    files.push(...collectTextTree(mnemonDocs, 'snapshot/plugin-data/mnemon/documents'))
  }

  // 3. extraPaths 自定义目录
  const portablePatchItem = files.find(f => f.path === 'snapshot/profile/cordis.patch.yml')
  const portablePatchForDetect = portablePatchItem ? separateTun(portablePatchItem.content).clean : ''

  for (const rule of cfg.extraPaths) {
    const scan = scanCustomPathRule(rule)
    const detectedLinks = detectLinkedBlocks(rule, portablePatchForDetect, {
      fileRelPaths: scan.files.map(f => f.rel),
    })
    const linkedBlocks = Array.isArray(rule.linkedBlocks) ? rule.linkedBlocks : detectedLinks
    customRulesMeta.push({
      id: rule.id,
      name: rule.name,
      mode: rule.mode,
      sourcePathHint: '',
      includeExts: rule.includeExts,
      excludeNames: rule.excludeNames,
      optionalOnNewMachine: Boolean(rule.optionalOnNewMachine),
      linkedBlocks,
      detectedLinkedBlocks: detectedLinks,
      isSingleFile: Boolean(scan.isSingleFile),
      exists: scan.exists,
      fileCount: scan.files.length,
      totalBytes: scan.totalBytes,
      skippedCount: scan.skipped.length,
      error: scan.error ? '未完成扫描' : null,
    })
    if(scan.truncated)throw Error(scan.error+'：'+rule.name)
    if (!scan.ok) continue
    includedModules.push(`custom:${rule.id}`)
    for (const f of scan.files) {
      files.push({
        path: `snapshot/custom/${rule.id}/${f.rel}`,
        content: encodePortableText(f.content,replacements),
        size: f.size,
      })
    }
    for (const s of scan.skipped.slice(0, 30)) {
      skipped.push({ path: `${rule.name}/${s.rel}`, reason: s.reason })
    }
  }

  for(const item of files){
    if(/(?:^|\/)cordis\.patch\.ya?ml$/i.test(item.path))item.content=separateTun(item.content).clean
    item.size=Buffer.byteLength(item.content)
  }
  // 体积总上限保护
  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0)
  const overSizeLimit = totalBytes > MAX_TOTAL_SNAPSHOT_BYTES

  // 全量零凭据安全扫描（第二道闸）
  const secretFindings = scanSnapshotFiles(files)
  // 本机绝对路径（用户目录、DSH 目录）不得原样上传：既泄露本机信息，也无法在新电脑使用
  secretFindings.push(...scanLocalPaths(files, [homeDir, dshHome]))

  // 生成规范化 digests 与 manifest.json
  const digests = {}
  const fileEntries = []
  for (const f of files) {
    const sha = digestFileContent(f.path, f.content)
    digests[f.path] = sha
    fileEntries.push({ path: f.path, size: f.size, sha256: sha })
  }

  const pinnedSpecs = readProfileLockPins(profileDir, deps)

  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    dshVersion,
    platform: process.platform,
    includedModules,
    installedVersions:Object.fromEntries(Object.keys(deps).filter(k=>/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(k)).map(k=>[k,readJsonSafe(path.join(profileDir,'node_modules',k,'package.json'),{})?.version]).filter(([,v])=>v)),
    pinnedSpecs,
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
const pending=new Map()
function rescue(root,requested){
  const names=fs.readdirSync(root).filter(k=>/^restore-[\dTZ-]+-[a-f0-9]{8}$/.test(k)).sort().reverse()
  let id=requested
  if(!id){
    id=names.find(k=>{
      try{
        const m=JSON.parse(fs.readFileSync(path.join(root,k,'backup-meta.json'),'utf8'))
        return m&&m.owner==='keeper-v2'&&m.id===k&&m.complete===true&&!m.rolledBack
      }catch{return false}
    })||names[0]
  }
  if(!names.includes(id))throw Error('找不到本次备份')
  const folder=path.join(root,id)
  if(fs.lstatSync(folder).isSymbolicLink())throw Error('无效的备份目录')
  const meta=JSON.parse(fs.readFileSync(path.join(folder,'backup-meta.json'),'utf8'))
  if(meta.owner!=='keeper-v2'||meta.id!==id)throw Error('无效的备份')
  const work=meta.entries.map(({dest,hash,mode},i)=>{
    for(let p=dest;;p=path.dirname(p)){
      if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw Error('不能跨链接回退')
      if(p===path.dirname(p))break
    }
    const data=hash?fs.readFileSync(path.join(folder,String(i))):null
    if(data&&createHash('sha256').update(data).digest('hex')!==hash)throw Error('备份不完整')
    return {dest,data,mode}
  })
  for(const {dest,data,mode} of work.reverse()){
    if(data){
      fs.mkdirSync(path.dirname(dest),{recursive:true})
      fs.writeFileSync(dest,data,{mode})
      if(!fs.readFileSync(dest).equals(data))throw Error('回读不一致')
    }else if(fs.existsSync(dest))fs.unlinkSync(dest)
  }
  console.log('已还原',id,work.length)
  return id
}
export function ensureRescueScript(guardDir){
  const target=path.join(guardDir,'rescue.mjs')
  writeFileAtomic(target,`import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
${rescue.toString()}
rescue(path.join(path.dirname(fileURLToPath(import.meta.url)),'backup'),process.argv[2])
`)
  return target
}

/**
 * 进程内自动回滚：直接复用与 rescue.mjs 相同的逐字节校验与反向还原逻辑，
 * 把本次恢复覆盖/删除/新建的所有文件还原到恢复前状态。
 */
export function rollbackBackup(bakOrGuardDir, backupId = null) {
  let root
  let id
  if (bakOrGuardDir && typeof bakOrGuardDir === 'object' && bakOrGuardDir.destDir) {
    root = path.dirname(bakOrGuardDir.destDir)
    id = bakOrGuardDir.backupId
  } else {
    root = path.join(String(bakOrGuardDir), 'backup')
    id = backupId || undefined
  }
  for (const [k, v] of pending.entries()) {
    if (!id || v?.backupId === id || k === bakOrGuardDir) pending.delete(k)
  }
  const resolvedId = rescue(root, id)
  try {
    const metaPath = path.join(root, resolvedId, 'backup-meta.json')
    const meta = readJsonSafe(metaPath, null)
    if (meta && meta.owner === 'keeper-v2') {
      meta.rolledBack = true
      meta.rolledBackAt = new Date().toISOString()
      writeJsonAtomic(metaPath, meta)
    }
    return {
      ok: true,
      backupId: resolvedId,
      restoredCount: meta?.entries?.length || 0,
      installedPlugins: Array.isArray(meta?.installedPlugins) ? meta.installedPlugins : [],
    }
  } catch {
    return { ok: true, backupId: resolvedId || id || null, restoredCount: 0, installedPlugins: [] }
  }
}
function remember(bak,dest){
  if(bak.meta.entries.some(e=>e.dest===dest))return
  if(fs.existsSync(dest)&&!fs.lstatSync(dest).isFile())throw Error('不是普通文件：'+dest)
  const data=fs.existsSync(dest)?fs.readFileSync(dest):null
  if(data)fs.writeFileSync(path.join(bak.destDir,String(bak.meta.entries.length)),data,{mode:0o600,flag:'wx'})
  const hash=data?createHash('sha256').update(data).digest('hex'):null
  bak.meta.entries.push({dest,hash,mode:data?fs.statSync(dest).mode:undefined})
  writeJsonAtomic(path.join(bak.destDir,'backup-meta.json'),bak.meta)
}
export function createPreRestoreBackup({profileDir,guardDir}){
  const backupId='restore-'+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8)
  const destDir=path.join(guardDir,'backup',backupId)
  if(checkSafeWriteTarget(guardDir,destDir))throw Error('备份目录异常')
  fs.mkdirSync(destDir,{recursive:true,mode:0o700})
  const bak={backupId,destDir,meta:{id:backupId,owner:'keeper-v2',entries:[]}}
  for(const n of ['package.json','cordis.patch.yml','compatibility.json','pnpm-workspace.yaml','pnpm-lock.yaml'])remember(bak,path.join(profileDir,n))
  for(const n of ['snapshot-config.json','sync-baseline.json'])remember(bak,path.join(guardDir,n))
  bak.rescueScript=ensureRescueScript(guardDir)
  pending.set(guardDir,bak)
  return bak
}
export function finishBackup(bak){
  const root=path.dirname(bak.destDir)
  for(const [i,item] of bak.meta.entries.entries()){
    if(item.hash && createHash('sha256').update(fs.readFileSync(path.join(bak.destDir,String(i)))).digest('hex')!==item.hash)throw Error('留底不完整')
  }
  bak.meta.complete=true
  writeJsonAtomic(path.join(bak.destDir,'backup-meta.json'),bak.meta)
  const old=fs.readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink()&&/^restore-[\dTZ-]+-[a-f0-9]{8}$/.test(d.name)).map(d=>d.name).sort().reverse()
  let normal=0
  for(const id of old){
    const dir=path.join(root,id),m=readJsonSafe(path.join(dir,'backup-meta.json'),{})
    if(m?.owner!=='keeper-v2'||m.id!==id||!m.complete||m.pinned||m.verified||fs.existsSync(path.join(dir,'KEEP')))continue
    if(++normal<=10||dir===bak.destDir)continue
    const children=fs.readdirSync(dir,{withFileTypes:true})
    if(children.some(e=>!e.isFile()||!/^(\d+|backup-meta\.json)$/.test(e.name)))continue
    for(const e of children)fs.unlinkSync(path.join(dir,e.name))
    fs.rmdirSync(dir)
  }
}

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
      } else if (URL_SPEC_RE.test(specStr)) {
        const pin = remoteManifest?.pinnedSpecs?.[name] || null
        const pinnedSpec = pin ? buildPinnedInstallSpec(pin) : null
        const isPinned = Boolean(pin && (pin.commit || pin.integrity))
        missingPlugins.push({
          name,
          spec: isPinned ? (pinnedSpec || specStr) : specStr,
          declaredVersion: specStr,
          isUrlSource: true,
          pinned: isPinned,
          unpinned: !isPinned,
          expectedCommit: pin?.commit || null,
          expectedIntegrity: pin?.integrity || null,
          expectedVersion: pin?.version || remoteManifest?.installedVersions?.[name] || null,
        })
      } else {
        const exact = remoteManifest?.installedVersions?.[name] || specStr
        const installSpec = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(exact) ? `${name}@${exact}` : null
        missingPlugins.push({ name, spec: installSpec, declaredVersion: specStr, pinned: Boolean(installSpec) })
      }
    }
  }

  // 2. cordis.patch.yml 按顶层 `- id:` 行块语义预合并，提取真正冲突块
  const localPatchPath = path.join(profileDir, 'cordis.patch.yml')
  const localPatchRaw = fs.existsSync(localPatchPath) ? fs.readFileSync(localPatchPath, 'utf8') : ''
  const replacements = buildPathReplacements({ homeDir, dshHome, extraPaths: cfg.extraPaths })
  const localPatchPortable = encodePortableText(separateTun(localPatchRaw).clean, replacements)
  const remotePatchPortable = typeof remoteFilesMap['snapshot/profile/cordis.patch.yml'] === 'string'
    ? separateTun(remoteFilesMap['snapshot/profile/cordis.patch.yml']).clean
    : null
  const basePatchPortable = typeof baseline?.cordisPatchBase === 'string' ? separateTun(baseline.cordisPatchBase).clean : null

  let patchMerge = { autoMerged: [], conflicts: [] }
  let deferredPatchBlocks = []
  if (remotePatchPortable !== null) {
    // 预览与执行一致：依赖本机尚未选择目录的设置块/提供方单独列为「暂缓」，不计入合并/冲突
    const guess = Object.fromEntries(cfg.extraPaths.map(r => [r.id, r.rootPath]))
    const split = splitUnmapped(remotePatchPortable, guess, remoteManifest?.customRules || [])
    deferredPatchBlocks = split.deferred.map(d => d.key.replace(/^(?:id:|insert:|provider:llm-pi-ai\/)/, ''))
    patchMerge = mergeCordisPatchYml(basePatchPortable, localPatchPortable, split.text)
  }

  // 3. 建议自定义目录的新电脑映射路径
  const localRuleById = new Map(cfg.extraPaths.map(r => [r.id, r]))
  const customMappings = (remoteManifest?.customRules || []).map(rm => {
    const existing = localRuleById.get(rm.id)
    const suggested = existing?.rootPath || ''
    const isOptional = typeof rm.optionalOnNewMachine === 'boolean'
      ? rm.optionalOnNewMachine
      : rm.id === 'uncensored-models'
    return {
      id: rm.id,
      name: rm.name,
      mode: rm.mode || 'scripts-config',
      fileCount: rm.fileCount || 0,
      isSingleFile: Boolean(rm.isSingleFile),
      optionalOnNewMachine: isOptional,
      linkedBlocks: Array.isArray(rm.linkedBlocks) ? rm.linkedBlocks : [],
      suggestedPath: suggested,
      enabledByDefault: !isOptional && Boolean(suggested),
    }
  })

  // 4. 汇总需要用户确认的普通文件选择与「云端已删除」选择（全部默认保留本机，不自动删本地文件）
  const remoteDeletedPaths = new Set(
    (remoteManifest?.deletedFiles || []).map(d => d?.path).filter(Boolean)
  )
  const fileChoices = []
  const seenChoice = new Set()
  for (const a of diff.actions) {
    if (a.path === 'snapshot/profile/cordis.patch.yml' || a.action === 'skip' || a.action === 'same') continue
    if (a.remoteDeleted) {
      fileChoices.push({
        key: a.path,
        label: a.path,
        kind: 'remote-deleted',
        reason: '云端已删除此文件（默认保留本机；选「同步删除」会先留底再删）',
        chosen: null,
      })
      seenChoice.add(a.path)
      continue
    }
    if (a.action === 'keep') {
      // 无基线或仅本机存在但云端显式记录了删除墓碑的文件：给出可选删除提示
      if (remoteDeletedPaths.has(a.path) && localSnap.digests[a.path] && !Object.hasOwn(remoteFilesMap, a.path)) {
        fileChoices.push({
          key: a.path,
          label: a.path,
          kind: 'remote-deleted',
          reason: '云端已记录删除此文件（默认保留本机）',
          chosen: null,
        })
        seenChoice.add(a.path)
      }
      continue
    }
    if (
      (a.action === 'conflict' || a.path === 'snapshot/safety/rule.json' || a.path.startsWith('snapshot/custom/') || a.path.startsWith('snapshot/plugin-data/')) &&
      Object.hasOwn(remoteFilesMap, a.path)
    ) {
      const isBrandNewOptional = a.action === 'import' && a.path !== 'snapshot/safety/rule.json' && !localSnap.digests[a.path]
      fileChoices.push({
        key: a.path,
        label: a.path,
        kind: a.action === 'conflict' ? 'conflict' : 'optional',
        defaultChoice: isBrandNewOptional ? 'remote' : 'local',
        chosen: null,
      })
      seenChoice.add(a.path)
    }
  }
  // 额外检查：本地改过但云端已删除的文件（在 diff 中是 conflict 且 remoteFilesMap 中不存在）
  for (const a of diff.actions) {
    if (seenChoice.has(a.path)) continue
    if (a.action === 'conflict' && !Object.hasOwn(remoteFilesMap, a.path) && localSnap.digests[a.path]) {
      fileChoices.push({
        key: a.path,
        label: a.path,
        kind: 'remote-deleted',
        conflictWithLocalEdit: true,
        reason: '云端已删除此文件，但本机也有改动（默认保留本机）',
        chosen: null,
      })
      seenChoice.add(a.path)
    }
  }

  return {
    diff,
    missingPlugins,
    unpinnedPlugins: missingPlugins.filter(p => p.unpinned),
    linkPlugins,
    pausedPlugins: Array.isArray(remoteManifest?.pausedPlugins) ? remoteManifest.pausedPlugins : [],
    patchAutoMergedCount: patchMerge.autoMerged.length,
    machineNotice:notice,
    hasDeferredModels:customMappings.some(r=>r.id==='uncensored-models'),
    optionalDirectories: customMappings.filter(r => !r.isSingleFile),
    deferredPatchBlocks,
    oldGuard: /"win_bash"/.test(remoteFilesMap['snapshot/safety/rule.json']||'') && !/"ops_bash"/.test(remoteFilesMap['snapshot/safety/rule.json']||''),
    fileChoices,
    patchConflicts: patchMerge.conflicts.map(({localText,remoteText,...rest})=>rest),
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
/**
 * 通用「按目录单独补回」：只提取指定自定义目录的文件与它在 cordis.patch.yml 中关联的配置块/模型提供方，
 * 不动 DSH 的主题、其他插件与其他提供方设置。
 */
export function directorySubset(pulled, ruleId, targetPath) {
  const id = String(ruleId || '').trim()
  const file = 'snapshot/profile/cordis.patch.yml'
  if (!id || !targetPath || !pulled?.manifest?.includedModules?.includes('custom:' + id)) {
    throw Error('请先选择要补回的目录及本机目标路径')
  }
  const rules = (pulled.manifest.customRules || []).filter(r => r.id === id)
  if (rules.length !== 1) throw Error('存档里没有找到对应的目录规则：' + id)
  const rule = rules[0]
  const filesMap = Object.fromEntries(
    Object.entries(pulled.filesMap || {}).filter(([k]) => k.startsWith('snapshot/custom/' + id + '/'))
  )
  if (!Object.keys(filesMap).length) throw Error('存档里该目录没有可恢复的文件：' + (rule.name || id))

  // 提取该目录在 cordis.patch.yml 中关联的块（含细粒度 llm-pi-ai 提供方）
  const remotePatch = pulled.filesMap?.[file] || ''
  const linked = Array.isArray(rule.linkedBlocks) && rule.linkedBlocks.length > 0
    ? rule.linkedBlocks
    : detectLinkedBlocks(rule, remotePatch, { fileRelPaths: Object.keys(filesMap).map(k => k.slice(('snapshot/custom/' + id + '/').length)) })

  const linkedRowKeys = new Set(linked.filter(l => !l.startsWith('provider:llm-pi-ai/')))
  const linkedProviders = new Set(
    linked.filter(l => l.startsWith('provider:llm-pi-ai/')).map(l => l.slice('provider:llm-pi-ai/'.length))
  )

  const extractedRows = []
  const providerSnippets = {}
  const marker = `{{EXTRA:${id}}}`
  for (const r of parseCordisPatchBlocks(remotePatch).rows) {
    if (r.text.includes(marker) || linkedRowKeys.has(r.key)) {
      extractedRows.push(r.text)
      continue
    }
    if (r.key === 'id:agent-default-model' && linkedProviders.size > 0) {
      const prov = /(?:^|\n)\s+provider:\s*['"]?([A-Za-z0-9._-]+)['"]?\s*(?:#.*)?$/m.exec(r.text)?.[1]
      if (prov && linkedProviders.has(prov)) {
        extractedRows.push(r.text)
        continue
      }
    }
    if (r.key === 'id:llm-pi-ai' && linkedProviders.size > 0) {
      const { providers } = parseLlmProviders(r.text)
      for (const p of providers) {
        if (linkedProviders.has(p.id)) {
          providerSnippets[p.id] = p.text
        }
      }
    }
  }
  const providerEntries = Object.values(providerSnippets)
  if (providerEntries.length > 0) {
    extractedRows.push(wrapProviderAsLlmBlock(providerEntries.join('\n')))
  }
  if (extractedRows.length > 0) {
    filesMap[file] = extractedRows.join('\n') + '\n'
  }
  return {
    filesMap,
    manifest: {
      includedModules: [...(extractedRows.length > 0 ? ['core'] : []), 'custom:' + id],
      customRules: rules,
      _subsetProviderMerge: Object.keys(providerSnippets).length > 0 ? providerSnippets : null,
    },
  }
}

// 向后兼容旧名称：保留对「仅补回本地模型」的快捷调用
export function modelSubset(pulled, customPathMap) {
  const id = 'uncensored-models'
  if (!customPathMap?.[id] || !pulled?.manifest?.includedModules?.includes('custom:' + id)) {
    throw Error('请选择本地模型目录')
  }
  const rules = (pulled.manifest.customRules || []).filter(r => r.id === id)
  if (rules.length !== 1 || rules[0].isSingleFile) throw Error('存档里没有可用的模型目录')
  const sub = directorySubset(pulled, id, customPathMap[id])
  if (!sub.filesMap['snapshot/profile/cordis.patch.yml'] || !/local-uncensored:/.test(sub.filesMap['snapshot/profile/cordis.patch.yml'])) {
    throw Error('此存档没有当前方案的模型接口')
  }
  return sub
}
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
  skippedPlugins = [],
  includePluginData = true,
  homeDir = os.homedir(),
  builtinPackages = null,
  _beforeWrite = null,
}) {
  const cfg = normalizeSnapshotConfig(snapshotConfig)
  const plan=planSnapshotRestore({dshHome,profileDir,guardDir,snapshotConfig,baseline,remoteManifest,remoteFilesMap,homeDir})
  const decisions=new Map(plan.diff.actions.map(a=>[a.path,a.action]))
  const patchKey='snapshot/profile/cordis.patch.yml'
  const requestedFiles=remoteFilesMap
  remoteFilesMap=Object.fromEntries(Object.entries(remoteFilesMap).filter(([key])=>{
    let action=decisions.get(key)
    if(key.startsWith('snapshot/custom/') && action==='same'){
      const id=key.split('/')[2],old=cfg.extraPaths.find(x=>x.id===id)?.rootPath
      if(customPathMap[id]&&old&&path.resolve(old)!==path.resolve(customPathMap[id]))action='import'
    }
    if(key.startsWith('snapshot/custom/') && !customPathMap[key.split('/')[2]])return false
    // cordis.patch.yml 总是按块合并：文件级「本机已改」时，之前暂缓、现在已选择目录的块也要能补回
    if(key===patchKey)return true
    if(!action || action==='skip'||action==='keep'||action==='same'||conflictResolutions[key]==='local')return false
    if(key==='snapshot/safety/rule.json' && conflictResolutions[key]!=='remote')return false
    return action==='import'||key===patchKey||conflictResolutions[key]==='remote'
  }))
  const bak=pending.get(guardDir)||createPreRestoreBackup({profileDir,guardDir})
  pending.delete(guardDir)
  const queue=new Map()
  const stage=(dest,data)=>{
    const k=foldCase(path.resolve(dest))
    if(queue.has(k))throw Error('重复的还原目标')
    if(/\{\{EXTRA:[^}]+\}\}/.test(data))throw Error('存在未指定的路径')
    remember(bak,dest)
    queue.set(k,{dest,data,delete:false})
  }
  const stageDelete=(dest)=>{
    const k=foldCase(path.resolve(dest))
    if(queue.has(k))throw Error('重复的还原目标')
    if(!fs.existsSync(dest))return
    remember(bak,dest)
    queue.set(k,{dest,data:null,delete:true})
  }
  const written = []
  const deleted = []
  const skippedUnsafe = []
  const deferredPatchBlocks = {}
  const integrated = new Set()
  const explicitChoices = { ...conflictResolutions }

  // 先检查所有目标自定义路径的安全性（先规划后执行，拒绝 symlink/junction 逃逸）
  const activeExtraMap = Object.create(null)
  for (const [ruleId, targetPath] of Object.entries(customPathMap || {})) {
    const cleaned = String(targetPath || '').trim()
    if (!cleaned) continue
    if(!path.isAbsolute(cleaned)||cleaned===path.parse(cleaned).root)throw Error('请明确选择文件夹，不能指定磁盘根目录')
    if(fs.existsSync(cleaned)&&fs.lstatSync(cleaned).isSymbolicLink())throw Error('目标不能是链接')
    if(!remoteManifest?.customRules?.some(r=>r.id===ruleId)||!remoteManifest.includedModules?.includes('custom:'+ruleId))continue
    activeExtraMap[ruleId] = path.resolve(decodePortableText(cleaned, { homeDir, dshHome }))
    if(!Object.keys(remoteFilesMap).some(p=>p.startsWith('snapshot/custom/'+ruleId+'/')) && Object.keys(requestedFiles).some(p=>p.startsWith('snapshot/custom/'+ruleId+'/')))delete activeExtraMap[ruleId]
  }

  // 1. 还原 package.json 的精确 bundles 顺序与停用状态（合并已有 dependencies）
  const remotePkgRaw = remoteFilesMap['snapshot/profile/package.json']
  const deferredDependencies = []
  const deferredPackageDeps = {}
  const restoredDepSpecs = {}
  if (typeof remotePkgRaw === 'string') {
    const rawRemotePortablePkg = JSON.parse(remotePkgRaw)
    const origPortableDeps = { ...(rawRemotePortablePkg.dependencies || {}) }
    const origRemoteBundles = Array.isArray(remoteManifest?.bundleOrder)
      ? remoteManifest.bundleOrder
      : (Array.isArray(rawRemotePortablePkg?.dsh?.profile?.bundles) ? rawRemotePortablePkg.dsh.profile.bundles : [])
    const origRemotePaused = new Set(Array.isArray(remoteManifest?.pausedPlugins) ? remoteManifest.pausedPlugins : [])
    const skippedSet = new Set(Array.isArray(skippedPlugins) ? skippedPlugins : [])

    const decodedPkgRaw = decodePortableText(remotePkgRaw, { homeDir, dshHome, extraPathMap: activeExtraMap })
    const remotePkg = JSON.parse(decodedPkgRaw)
    // 依赖未选择目录的本地链接插件（如 link:{{EXTRA:dsh-bundle}}）及用户在预览中显式跳过的未锁定插件逐项暂缓
    for (const [n, v] of Object.entries(remotePkg.dependencies || {})) {
      const isUnmappedLink = /\{\{EXTRA:/.test(String(v))
      const isSkippedUnpinned = skippedSet.has(n)
      if (!isUnmappedLink && !isSkippedUnpinned) continue
      delete remotePkg.dependencies[n]
      if (isUnmappedLink) deferredDependencies.push(n)
      deferredPackageDeps[n] = {
        spec: String(origPortableDeps[n] ?? v),
        inBundles: origRemoteBundles.includes(n),
        paused: origRemotePaused.has(n),
        orderIndex: origRemoteBundles.indexOf(n),
      }
    }
    const localPkgPath = path.join(profileDir, 'package.json')
    const localPkg = readJsonSafe(localPkgPath, {}) || {}
    const mergedPkg = mergeProfilePackageJson(localPkg, remotePkg, {
      pausedPlugins: remoteManifest?.pausedPlugins || [],
      remoteBundleOrder: origRemoteBundles,
    })
    const provided = localPkg.dependencies || {}
    for (const n of Object.keys(mergedPkg.dependencies || {})) {
      if (!Object.hasOwn(provided, n)) {
        delete mergedPkg.dependencies[n]
      } else {
        mergedPkg.dependencies[n] = provided[n]
        if (Object.hasOwn(origPortableDeps, n) && provided[n] !== origPortableDeps[n]) {
          restoredDepSpecs[n] = {
            localSpec: provided[n],
            remoteSpec: origPortableDeps[n],
          }
        }
      }
    }
    const active = localPkg.dsh?.profile?.bundles || []
    // 官方 Bundle 随 DSH 本体提供，旧电脑启用过的（如语音输入、朗读）在新电脑也要恢复
    // 只启用本机 DSH 确实自带的官方 Bundle；未知版本的官方包保持原状
    mergedPkg.dsh.profile.bundles = mergedPkg.dsh.profile.bundles.filter(
      n => active.includes(n) || (n.startsWith('@deepseek-ai/') ? Boolean(builtinPackages?.has(n)) : Object.hasOwn(provided, n))
    )
    stage(localPkgPath, JSON.stringify(mergedPkg, null, 2) + '\n')
    integrated.add('snapshot/profile/package.json')
    written.push('profile/package.json')
  }

  // 2. 还原 cordis.patch.yml（按顶层 - id: 块语义合并 + 路径还原）
  const remotePatchPortable = remoteFilesMap['snapshot/profile/cordis.patch.yml']
  let finalPatchPortableForBase = null
  let mergedPatchKeys = null
  if (typeof remotePatchPortable === 'string') {
    const localPatchPath = path.join(profileDir, 'cordis.patch.yml')
    const localPatchRaw = fs.existsSync(localPatchPath) ? fs.readFileSync(localPatchPath, 'utf8') : ''
    const replacements = buildPathReplacements({ homeDir, dshHome, extraPaths: cfg.extraPaths })
    const localPatchPortable = encodePortableText(separateTun(localPatchRaw).clean, replacements)
    // 与预览同一口径：本机已配置的自定义目录视为已映射，只有本机确实没有的目录才暂缓
    const effectiveMap = {...Object.fromEntries(cfg.extraPaths.map(r=>[r.id,r.rootPath])),...activeExtraMap}
    const remoteSplit = splitUnmapped(separateTun(remotePatchPortable).clean, effectiveMap, remoteManifest?.customRules || [])
    for (const d of remoteSplit.deferred) deferredPatchBlocks[d.key] = d.text

    // 若是「按目录单独补回」且本机已有 id:llm-pi-ai 块（含其他提供方），先按提供方细粒度合并，不覆盖其他提供方
    let patchRemoteForMerge = remoteSplit.text
    const subsetProviders = remoteManifest?._subsetProviderMerge
    if (subsetProviders && Object.keys(subsetProviders).length > 0) {
      const localLlm = parseCordisPatchBlocks(localPatchPortable).rows.find(r => r.key === 'id:llm-pi-ai')
      if (localLlm) {
        let mergedLlmText = localLlm.text
        for (const [provId, snippet] of Object.entries(subsetProviders)) {
          mergedLlmText = mergeProviderIntoLlmBlock(mergedLlmText, provId, snippet)
        }
        const remParsed = parseCordisPatchBlocks(remoteSplit.text)
        const replacedRows = remParsed.rows.map(r => (r.key === 'id:llm-pi-ai' ? { ...r, text: mergedLlmText } : r))
        const body = replacedRows.map(r => r.text).join('\n')
        patchRemoteForMerge = `${remParsed.preamble}${body}${body && !body.endsWith('\n') ? '\n' : ''}`
      }
    }

    const merged = mergeCordisPatchYml(
      baseline?.cordisPatchBase ? separateTun(baseline.cordisPatchBase).clean : null,
      localPatchPortable,
      patchRemoteForMerge,
      {
        ...conflictResolutions,
        // 按目录单独补回的提供方已与本机其他提供方合并，采用合并后的 llm-pi-ai 块
        ...(subsetProviders && Object.keys(subsetProviders).length > 0 && conflictResolutions['id:llm-pi-ai'] !== 'local'
          ? { 'id:llm-pi-ai': 'remote' }
          : {}),
      }
    )
    // 新的三方基线 = 本次对齐过的云端版本（去掉本机暂缓的块），之后本机的改动才会被正确识别为「本机新改」
    finalPatchPortableForBase = remoteSplit.text
    mergedPatchKeys = new Set(parseCordisPatchBlocks(merged.content).rows.map(r => r.key))
    if (!merged.conflicts.some(c => c.chosen === null)) integrated.add(patchKey)
    const decodedPatch = decodePortableText(merged.content, { homeDir, dshHome, extraPathMap: {...Object.fromEntries(cfg.extraPaths.map(r=>[r.id,r.rootPath])),...activeExtraMap} })
    if(!/\{\{EXTRA:/.test(decodedPatch)){
      const lt=separateTun(localPatchRaw)
      const final=keepTun(decodedPatch,lt.held,lt.anchor)
      if(final!==localPatchRaw){stage(localPatchPath,final);written.push('profile/cordis.patch.yml')}
    }else skippedUnsafe.push({path:patchKey,reason:'本机路径未选择'})
  }

  // 3. 还原 compatibility.json 与 pnpm-workspace.yaml
  for (const fname of ['compatibility.json', 'pnpm-workspace.yaml']) {
    const content = remoteFilesMap[`snapshot/profile/${fname}`]
    if (typeof content !== 'string') continue
    stage(path.join(profileDir,fname),content)
    integrated.add(`snapshot/profile/${fname}`)
    written.push(`profile/${fname}`)
  }

  // 4. 还原用户级技能（~/.agents/skills 与 ~/.dsh/skills）
  const writeTreeEntry = (rootDir, relPosix, content, label) => {
    const sec = inspectFilePath(relPosix)
    if (sec.blocked || /(?:^|\/)\.\.?(?:\/|$)|[\\:]/.test(relPosix) || path.isAbsolute(relPosix)) {
      skippedUnsafe.push({ path: label, reason: sec.reason })
      return
    }
    if(fs.existsSync(rootDir)&&fs.lstatSync(rootDir).isSymbolicLink())throw Error('目标目录是链接')
    const targetAbs = path.join(rootDir, ...relPosix.split('/'))
    const unsafe = checkSafeWriteTarget(rootDir, targetAbs)
    if (unsafe) {
      skippedUnsafe.push({ path: label, reason: unsafe })
      return
    }
    if(fs.existsSync(targetAbs)&&(label.startsWith('snapshot/custom/')||label.startsWith('snapshot/plugin-data/'))&&conflictResolutions[label]!=='remote'){
      skippedUnsafe.push({path:label,reason:'目标已有文件，需明确选择云端'});return
    }
    stage(targetAbs,content)
    integrated.add(label)
    written.push(label)
  }

  for (const [snapPath, content] of Object.entries(remoteFilesMap || {})) {
    if (typeof content !== 'string') continue
    if(snapPath==='snapshot/safety/rule.json'){
      const rule=JSON.parse(content)
      if(!Array.isArray(rule.command_tools))throw Error('命令保护规则格式不完整')
      writeTreeEntry(homeDir,'.cc-safety-net/rules/rule.json',content,snapPath)
    }else if (snapPath.startsWith('snapshot/skills/agents/')) {
      const rel = snapPath.slice('snapshot/skills/agents/'.length)
      writeTreeEntry(path.join(homeDir, '.agents', 'skills'), rel, content, snapPath)
    } else if (snapPath.startsWith('snapshot/skills/dsh/')) {
      const rel = snapPath.slice('snapshot/skills/dsh/'.length)
      writeTreeEntry(path.join(dshHome, 'skills'), rel, content, snapPath)
    } else if (includePluginData && snapPath.startsWith('snapshot/plugin-data/')) {
      if(snapPath==='snapshot/plugin-data/mnemon/runtime/USER.md'){
        writeTreeEntry(homeDir,'.mnemon/runtime/USER.md',content,snapPath)
      }else if (snapPath === 'snapshot/plugin-data/dsh-purge/tuning.json') {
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
      const single=remoteManifest.customRules.find(r=>r.id===ruleId)?.isSingleFile
      const raw=/^(.+\/)?cordis\.patch\.ya?ml$/i.test(rel)?separateTun(content).clean:content
      const decoded=decodePortableText(raw,{homeDir,dshHome,extraPathMap:activeExtraMap})
      if(/\{\{EXTRA:/.test(decoded)){skippedUnsafe.push({path:snapPath,reason:'未映射'});continue}
      if(single && rel.includes('/'))throw Error('单个文件路径无效')
      const target=single?destRoot:path.join(destRoot,rel)
      let result=decoded
      if(/(?:^|\/)cordis\.patch\.ya?ml$/i.test(rel)&&fs.existsSync(target)){
        if(checkSafeWriteTarget(single?path.dirname(destRoot):destRoot,target))throw Error('不安全的设置目录')
        const lt=separateTun(fs.readFileSync(target,'utf8'))
        result=keepTun(decoded,lt.held,lt.anchor)
      }
      writeTreeEntry(single?path.dirname(destRoot):destRoot,single?path.basename(destRoot):rel,result,snapPath)
    }
  }

  // 4b. 处理用户在恢复预览中明确选择「同步删除」的云端已删文件（默认保留，只有显式选择 delete/remote 才先留底再删）
  const resolveLocalTargetForSnapPath = snapPath => {
    if (snapPath === 'snapshot/safety/rule.json') return { root: homeDir, rel: '.cc-safety-net/rules/rule.json' }
    if (snapPath.startsWith('snapshot/skills/agents/')) return { root: path.join(homeDir, '.agents', 'skills'), rel: snapPath.slice('snapshot/skills/agents/'.length) }
    if (snapPath.startsWith('snapshot/skills/dsh/')) return { root: path.join(dshHome, 'skills'), rel: snapPath.slice('snapshot/skills/dsh/'.length) }
    if (snapPath.startsWith('snapshot/plugin-data/')) {
      if (!includePluginData) return null
      if (snapPath === 'snapshot/plugin-data/mnemon/runtime/USER.md') return { root: homeDir, rel: '.mnemon/runtime/USER.md' }
      if (snapPath === 'snapshot/plugin-data/dsh-purge/tuning.json') return { root: path.join(dshHome, 'dsh-purge'), rel: 'tuning.json' }
      if (snapPath === 'snapshot/plugin-data/storages/workspace.json') return { root: path.join(dshHome, 'storages'), rel: 'workspace.json' }
      if (snapPath.startsWith('snapshot/plugin-data/mnemon/documents/')) return { root: path.join(homeDir, '.mnemon', 'documents'), rel: snapPath.slice('snapshot/plugin-data/mnemon/documents/'.length) }
      return null
    }
    if (snapPath.startsWith('snapshot/custom/')) {
      const rest = snapPath.slice('snapshot/custom/'.length)
      const slash = rest.indexOf('/')
      if (slash <= 0) return null
      const ruleId = rest.slice(0, slash)
      const rel = rest.slice(slash + 1)
      const destRoot = activeExtraMap[ruleId] || cfg.extraPaths.find(r => r.id === ruleId)?.rootPath
      if (!destRoot) return null
      const single = remoteManifest?.customRules?.find(r => r.id === ruleId)?.isSingleFile
        || (fs.existsSync(destRoot) && fs.lstatSync(destRoot).isFile())
      if (single) {
        if (rel.includes('/')) return null
        return { root: path.dirname(destRoot), rel: path.basename(destRoot) }
      }
      return { root: destRoot, rel }
    }
    return null
  }
  const confirmedRemoteDeletes = new Set()
  for (const fc of plan.fileChoices || []) {
    if (fc.kind !== 'remote-deleted') continue
    const pick = conflictResolutions[fc.key]
    if (pick !== 'delete' && pick !== 'remote') continue
    const loc = resolveLocalTargetForSnapPath(fc.key)
    if (!loc) continue
    if (/(?:^|\/)\.\.?(?:\/|$)|[\\:]/.test(loc.rel) || path.isAbsolute(loc.rel)) continue
    const targetAbs = path.join(loc.root, ...loc.rel.split('/'))
    if (checkSafeWriteTarget(loc.root, targetAbs)) continue
    if (fs.existsSync(targetAbs) && fs.lstatSync(targetAbs).isFile()) {
      stageDelete(targetAbs)
      deleted.push(fc.key)
      confirmedRemoteDeletes.add(fc.key)
    }
  }

  // 5. 把新映射的自定义目录合并进本机 snapshotConfig，方便下次本机直接推送
  const nextExtraPaths = [...cfg.extraPaths]
  for (const rm of remoteManifest?.customRules || []) {
    const mapped = activeExtraMap[rm.id]
    if (!mapped || !Object.keys(remoteFilesMap).some(k=>k.startsWith('snapshot/custom/'+rm.id+'/')) && Object.keys(requestedFiles).some(k=>k.startsWith('snapshot/custom/'+rm.id+'/'))) continue
    const idx = nextExtraPaths.findIndex(x => x.id === rm.id)
    const entry = {
      id: rm.id,
      name: rm.name || rm.id,
      rootPath: mapped,
      mode: rm.mode || 'scripts-config',
      includeExts: rm.includeExts||[],
      excludeNames: rm.excludeNames||[],
      optionalOnNewMachine: typeof rm.optionalOnNewMachine === 'boolean' ? rm.optionalOnNewMachine : rm.id === 'uncensored-models',
      ...(Array.isArray(rm.linkedBlocks) ? { linkedBlocks: rm.linkedBlocks } : {}),
    }
    if (idx >= 0) nextExtraPaths[idx] = { ...nextExtraPaths[idx], ...entry }
    else nextExtraPaths.push(entry)
  }
  const updatedConfig = normalizeSnapshotConfig({
    ...cfg,
    includePluginData: cfg.includePluginData || (includePluginData && written.some(k=>k.startsWith('snapshot/plugin-data/'))),
    extraPaths: nextExtraPaths,
  })

  // 阶段 1：写入前全量内存演练与格式校验（不改任何本机文件）
  const patch=queue.get(foldCase(path.resolve(profileDir,'cordis.patch.yml')))
  if(patch && !patch.delete){
    const ymlCheck = validateCordisYaml(patch.data, profileDir)
    if (!ymlCheck.ok) throw Error('还原后的 cordis.patch.yml 语法校验失败，已中止写入：' + ymlCheck.error)
    for(const m of patch.data.matchAll(/^\s*name:\s*["']?([^'"\r\n]+?\.m?js)['"]?\s*$/gm)){
      let cand = m[1]
      if (/^file:\/\//i.test(cand)) {
        try { cand = fileURLToPath(cand) } catch { continue }
      }
      if(path.isAbsolute(cand)&&!fs.existsSync(cand)&&!queue.has(foldCase(path.resolve(cand))))throw Error('请先准备配置所需的本地脚本：'+path.basename(cand))
    }
  }
  for(const item of queue.values()){
    if (item.delete) continue
    const { dest, data } = item
    if (/(?:^|[\\/])cordis\.patch\.ya?ml$/i.test(dest)) {
      const ymlCheck = validateCordisYaml(data, profileDir)
      if (!ymlCheck.ok) throw Error('还原后的 YAML 语法校验失败（' + path.basename(dest) + '）：' + ymlCheck.error)
    }
    if(!/\.json$/i.test(dest))continue
    try{JSON.parse(data.replace(/^\uFEFF/,''))}catch{throw Error('还原后的 JSON 格式无效：'+path.basename(dest))}
  }

  // 阶段 3：事务化写入/删除，任何一步失败立即进程内自动回滚全部已改动文件
  let writeIdx = 0
  try {
    for (const item of queue.values()) {
      if (typeof _beforeWrite === 'function') _beforeWrite(item, writeIdx)
      writeIdx++
      if (item.delete) {
        if (fs.existsSync(item.dest)) fs.unlinkSync(item.dest)
        continue
      }
      writeFileAtomic(item.dest, item.data)
      if (fs.readFileSync(item.dest, 'utf8') !== item.data) throw Error('还原回读不一致：' + path.basename(item.dest))
    }
  } catch (writeErr) {
    try { rollbackBackup(bak) } catch { /* leave backup intact for offline rescue */ }
    throw writeErr
  }
  // 重新采集一次本机摘要作为新的三方同步基线
  const postSnap = collectLocalSnapshot({ dshHome, profileDir, guardDir, snapshotConfig: updatedConfig, homeDir })
  // 只有本次真正写入、内容相同、或用户明确选择「保留本机」的文件才算已同步；
  // 默认未选、暂缓或被跳过的文件保持旧基线，下次推送会要求先核对，不会把云端更新的版本无声覆盖。
  const nextBaseFiles = {...baseline?.files}
  for (const dp of confirmedRemoteDeletes) delete nextBaseFiles[dp]
  for(const [p,c] of Object.entries(requestedFiles)){
    if(!p.startsWith('snapshot/')||p==='snapshot/manifest.json'||typeof c!=='string')continue
    if(integrated.has(p)||decisions.get(p)==='same'||explicitChoices[p]==='local')nextBaseFiles[p]=digestFileContent(p,c)
  }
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
    cordisPatchBase: finalPatchPortableForBase ?? baseline?.cordisPatchBase ?? null,
    // 暂缓集合按本次存档重建：另一台电脑删掉的块不会被再次带回
    deferredPatchBlocks: mergedPatchKeys
      ? Object.fromEntries(Object.entries(deferredPatchBlocks).filter(([k]) => !mergedPatchKeys.has(k)))
      : (baseline?.deferredPatchBlocks || {}),
    deferredPackageDeps: integrated.has('snapshot/profile/package.json')
      ? deferredPackageDeps
      : (baseline?.deferredPackageDeps || {}),
    restoredDepSpecs: integrated.has('snapshot/profile/package.json')
      ? restoredDepSpecs
      : (baseline?.restoredDepSpecs || {}),
  }

  return {
    backup:bak,
    written,
    deleted,
    skippedUnsafe,
    deferredDependencies,
    deferredPatchBlocks: Object.keys(deferredPatchBlocks),
    updatedConfig,
    nextBaseline,
  }
}

/**
 * 在对比本机快照与云端基线、生成推送预览或执行推送前，将本机恢复时暂缓的设置块与依赖项原样拼回内存快照：
 *   1. 解决恢复后因暂缓块/锁定版本串差异导致立刻误报「N 处改动待推送」的问题；
 *   2. 确保未装本地模型/未映射某目录的电脑推送时，不会把旧电脑的 link: 插件或暂缓模型配置从云端抹掉。
 */
export function applyBaselineDeferredToSnapshot(snap, baseline, { appendDeferredBlocksFn = null } = {}) {
  if (!snap || !baseline) return snap

  // 1. 拼回 cordis.patch.yml 中暂缓的块/提供方
  if (appendDeferredBlocksFn && baseline.deferredPatchBlocks && Object.keys(baseline.deferredPatchBlocks).length > 0) {
    const patchFile = snap.files.find(f => f.path === 'snapshot/profile/cordis.patch.yml')
    if (patchFile) {
      const kept = appendDeferredBlocksFn(patchFile.content, baseline.deferredPatchBlocks)
      if (kept.added.length > 0) {
        patchFile.content = kept.content
        patchFile.size = Buffer.byteLength(kept.content, 'utf8')
        const sha = digestFileContent(patchFile.path, patchFile.content)
        snap.digests[patchFile.path] = sha
        const entry = snap.manifest.files.find(x => x.path === patchFile.path)
        if (entry) { entry.sha256 = sha; entry.size = patchFile.size }
      }
    }
  }

  // 2. 拼回 package.json 中暂缓的依赖（如未映射目录的 link:{{EXTRA:...}}）并还原未改动依赖的原始版本声明串
  const hasDeferredDeps = baseline.deferredPackageDeps && Object.keys(baseline.deferredPackageDeps).length > 0
  const hasRestoredSpecs = baseline.restoredDepSpecs && Object.keys(baseline.restoredDepSpecs).length > 0
  if (hasDeferredDeps || hasRestoredSpecs) {
    const pkgFile = snap.files.find(f => f.path === 'snapshot/profile/package.json')
    if (pkgFile) {
      try {
        const pkg = JSON.parse(pkgFile.content)
        let touched = false
        pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
        const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : []

        if (hasRestoredSpecs) {
          for (const [name, rec] of Object.entries(baseline.restoredDepSpecs)) {
            if (rec && Object.hasOwn(pkg.dependencies, name) && pkg.dependencies[name] === rec.localSpec && rec.remoteSpec) {
              pkg.dependencies[name] = rec.remoteSpec
              touched = true
            }
          }
        }

        if (hasDeferredDeps) {
          const deferredEntries = Object.entries(baseline.deferredPackageDeps)
            .sort((a, b) => (a[1]?.orderIndex ?? 9999) - (b[1]?.orderIndex ?? 9999))
          for (const [name, info] of deferredEntries) {
            if (!info || Object.hasOwn(pkg.dependencies, name)) continue
            pkg.dependencies[name] = info.spec
            touched = true
            if (info.inBundles && !bundles.includes(name)) {
              const idx = typeof info.orderIndex === 'number' && info.orderIndex >= 0
                ? Math.min(info.orderIndex, bundles.length)
                : bundles.length
              bundles.splice(idx, 0, name)
            }
          }
        }

        if (touched) {
          if (pkg.dsh?.profile && Array.isArray(pkg.dsh.profile.bundles)) {
            pkg.dsh.profile.bundles = bundles
          }
          const nextContent = `${JSON.stringify(pkg, null, 2)}\n`
          pkgFile.content = nextContent
          pkgFile.size = Buffer.byteLength(nextContent, 'utf8')
          const sha = digestFileContent(pkgFile.path, nextContent)
          snap.digests[pkgFile.path] = sha
          const entry = snap.manifest.files.find(x => x.path === pkgFile.path)
          if (entry) { entry.sha256 = sha; entry.size = pkgFile.size }
          snap.manifest.bundleOrder = bundles
          const enabledSet = new Set(bundles)
          snap.manifest.pausedPlugins = Object.keys(pkg.dependencies)
            .filter(n => !n.startsWith('@deepseek-ai/') && n !== '@autner/dsh-compat-keeper' && !enabledSet.has(n))
            .sort()
        }
      } catch { /* ignore malformed package.json */ }
    }
  }

  snap.totalBytes = snap.files.reduce((sum, f) => sum + (f.size || 0), 0)
  snap.manifest.totalBytes = snap.totalBytes
  return snap
}
