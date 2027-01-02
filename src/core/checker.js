/**
 * 核心体检、自动通行证续签（compatibility.json）、隔离暂停、自动复活与 plugins.md 生成引擎
 */
import fs from 'node:fs'
import path from 'node:path'
import { hasBuiltinSpecifier } from './asar.js'
import { evaluateUnmetRequirements, isExactSemver } from './semver.js'
import {
  loadGuardSettings,
  loadGuardState,
  readJsonSafe,
  saveGuardState,
  writeFileAtomic,
  writeJsonAtomic,
} from './storage.js'

import {isSelfPkg} from './identity.js'

function safeGetService(ctx, name) {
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

function pkgNameFromSpecifier(specifier) {
  if (typeof specifier !== 'string' || !specifier.trim()) return null
  const s = specifier.trim()
  if (s.startsWith('@')) {
    const parts = s.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : s
  }
  return s.split('/')[0]
}

/**
 * 检查运行期 Cordis Loader 的真实 Fiber 状态，识别卡在「等待依赖 (PENDING)」或「启动异常 (FAILED)」的第三方插件
 */
export function collectRuntimeFiberIssues(hostContext) {
  const byPkg = new Map()
  const loader = safeGetService(hostContext, 'loader')
  if (!loader || typeof loader.entries !== 'function') return byPkg

  let entries = []
  try {
    entries = [...loader.entries()]
  } catch {
    return byPkg
  }

  for (const entry of entries) {
    if (!entry || entry.disabled || entry.options?.group) continue
    const pkgName = pkgNameFromSpecifier(entry.options?.name)
    if (!pkgName || pkgName.startsWith('@deepseek-ai/') || isSelfPkg(pkgName)) continue
    const fiber = entry.fiber
    if (!fiber || typeof fiber.state !== 'number') continue

    // Cordis FiberState: 0=PENDING, 1=LOADING, 2=ACTIVE, 3=FAILED, 4=DISPOSED, 5=UNLOADING
    if (fiber.state === 0) {
      const injectMap = fiber.inject && typeof fiber.inject === 'object' ? fiber.inject : {}
      const missingServices = []
      const renameHints = []
      for (const svc of Object.keys(injectMap)) {
        const hasStore = Boolean(fiber._store && fiber._store[svc])
        const hasCtx = safeGetService(fiber.ctx, svc) !== undefined
        if (!hasStore && !hasCtx) {
          missingServices.push(svc)
          // 探测常见的命名空间迁移（例如 timer -> std:timer 或反之）
          if (!svc.includes(':') && safeGetService(hostContext, `std:${svc}`) !== undefined) {
            renameHints.push(`${svc} → std:${svc}`)
          } else if (svc.startsWith('std:') && safeGetService(hostContext, svc.slice(4)) !== undefined) {
            renameHints.push(`${svc} → ${svc.slice(4)}`)
          }
        }
      }

      const prev = byPkg.get(pkgName)
      if (!prev || prev.phase !== 'failed') {
        const mergedMissing = [...new Set([...(prev?.missingServices || []), ...missingServices])]
        const mergedHints = [...new Set([...(prev?.renameHints || []), ...renameHints])]
        byPkg.set(pkgName, {
          phase: 'pending',
          entryId: entry.id || pkgName,
          missingServices: mergedMissing,
          renameHints: mergedHints,
        })
      }
    } else if (fiber.state === 3) {
      const errObj = fiber._error
      const errMsg = errObj instanceof Error
        ? errObj.message
        : errObj
        ? String(errObj)
        : '插件启动阶段抛出未捕获异常'
      byPkg.set(pkgName, {
        phase: 'failed',
        entryId: entry.id || pkgName,
        error: errMsg.slice(0, 300),
        missingServices: [],
        renameHints: [],
      })
    }
  }

  return byPkg
}

/**
 * 扫描文本中引用的 @deepseek-ai/* 模块名（仅静态提取未注释、未 disabled 的行）
 */
export function extractPatchDeepseekSpecifiers(ymlText) {
  const results = []
  const lines = String(ymlText || '').replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*#/.test(line)) continue
    const m = line.match(/^\s*(?:-\s*)?name:\s*['"]?(@deepseek-ai\/[a-zA-Z0-9._/-]+)['"]?\s*$/)
    if (!m) continue
    const spec = m[1]
    // 检查紧邻后几行同缩进级别是否显式写了 disabled: true
    const indent = line.match(/^(\s*)/)[1].length
    let isDisabled = false
    for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
      const next = lines[j]
      if (!next.trim() || /^\s*#/.test(next)) continue
      const nextIndent = next.match(/^(\s*)/)[1].length
      if (nextIndent < indent || (nextIndent === indent && /^\s*-/.test(next))) break
      if (/^\s*disabled:\s*true\b/.test(next)) {
        isDisabled = true
        break
      }
    }
    if (!isDisabled) results.push(spec)
  }
  return [...new Set(results)]
}

/**
 * 静态扫描插件入口 JS 文件对 @deepseek-ai/* 的直接 import / require
 */
function extractJsDeepseekSpecifiers(pkgDir, manifest) {
  const specs = new Set()
  const candidates = []
  if (typeof manifest.main === 'string') candidates.push(manifest.main)
  if (manifest.exports && typeof manifest.exports === 'object') {
    const dot = manifest.exports['.']
    if (typeof dot === 'string') candidates.push(dot)
    else if (dot && typeof dot.default === 'string') candidates.push(dot.default)
  }
  for (const rel of [...new Set(candidates)]) {
    const full = path.join(pkgDir, rel)
    try {
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
      if (fs.statSync(full).size > 2 * 1024 * 1024) continue
      const code = fs.readFileSync(full, 'utf8')
      for (const m of code.matchAll(/(?:from\s+|import\s*\(|require\s*\()\s*['"](@deepseek-ai\/[a-zA-Z0-9._/-]+)['"]/g)) {
        specs.add(m[1])
      }
    } catch { /* ignore */ }
  }
  return [...specs]
}

/**
 * 读取插件的本地化展示名称（用于在「我的」列表行匹配并显示圆点标记）
 */
function extractDisplayNames(pkgDir, manifest) {
  // Keep all aliases for search and status dots. Choose the Chinese label by locale,
  // not by shared Han characters or the filesystem's directory order.
  const names = new Set()
  const titles = new Map()
  function add(value, locale = 'default') {
    if (typeof value !== 'string' || !value.trim()) return
    const title = value.trim()
    names.add(title)
    if (!titles.has(locale)) titles.set(locale, title)
  }
  for (const field of [manifest?.dsh?.title, manifest?.displayName]) {
    if (field && typeof field === 'object') {
      for (const [locale, value] of Object.entries(field)) add(value, locale.toLowerCase().replaceAll('_', '-'))
    } else add(field)
  }
  const localeDirs = ['locale', 'locales']
  for (const ld of localeDirs) {
    const dir = path.join(pkgDir, ld)
    if (!fs.existsSync(dir)) continue
    try {
      for (const fn of fs.readdirSync(dir)) {
        if (!fn.toLowerCase().endsWith('.json')) continue
        const locale = fn.slice(0, -5).toLowerCase().replaceAll('_', '-')
        const j = readJsonSafe(path.join(dir, fn), null)
        if (!j || typeof j !== 'object') continue
        for (const cand of [j.meta?.title, j.title, j.name, j.meta?.name]) {
          add(cand, locale)
        }
      }
    } catch { /* ignore */ }
  }
  const english = ['en', 'en-us', 'en-gb', ...[...titles.keys()].filter(tag => tag.startsWith('en-')).sort()]
  const enTitle = english.map(tag => titles.get(tag)).find(Boolean)
  const chinese = ['zh-cn', 'zh-hans-cn', 'zh-hans', 'zh', 'zh-sg', 'zh-hant', 'zh-tw', 'zh-hk']
  return {
    displayNames: [...names],
    zhTitle: chinese.map(tag => titles.get(tag)).find(Boolean),
    enTitle,
    defaultTitle: enTitle || titles.get('default'),
  }
}

/**
 * 检查某个插件的静态契约（对照当前真实 app.asar 内置模块表）
 */
function staticContractCheck(pkgName, pkgDir, manifest, builtinPackages, userPatchText) {
  const missing = new Set()

  // 1. 检查插件自带的 cordis.patch.yml
  const bundlePatchRel = manifest.dsh?.bundle?.patch
  if (typeof bundlePatchRel === 'string') {
    const patchFull = path.join(pkgDir, bundlePatchRel)
    if (fs.existsSync(patchFull)) {
      const yml = fs.readFileSync(patchFull, 'utf8')
      // 若该插件声明了某个 preset-* 且用户的 cordis.patch.yml 已经按同 id 永久覆盖了它，则以用户覆盖为准
      const declaredPresetIds = [...yml.matchAll(/^\s*-\s*id:\s*(preset-[a-zA-Z0-9_-]+)/gm)].map(m => m[1])
      const allPresetsOverridden = declaredPresetIds.length > 0 && declaredPresetIds.every(pid =>
        new RegExp(`^\\s*-\\s*id:\\s*${pid}\\b`, 'm').test(userPatchText || '')
      )
      if (!allPresetsOverridden) {
        for (const spec of extractPatchDeepseekSpecifiers(yml)) {
          if (!hasBuiltinSpecifier(builtinPackages, spec)) missing.add(spec)
        }
      }
    }
  }

  // 2. 检查入口 JS 的直接内置依赖导入
  for (const spec of extractJsDeepseekSpecifiers(pkgDir, manifest)) {
    if (!hasBuiltinSpecifier(builtinPackages, spec)) missing.add(spec)
  }

  return [...missing]
}

/**
 * 生成干净、跨设备可移植的 plugins.md 清单（不含任何本机路径）
 * npm 插件直接写包名，不再重复写两遍；GitHub / URL 来源插件单独分组附带安装地址。
 */
export function generatePluginsMarkdown(pkgManifest, quarantineMap = {}) {
  const bundles = new Set(pkgManifest?.dsh?.profile?.bundles || [])
  const deps = pkgManifest?.dependencies || {}
  const lines = [
    '# DeepSeek Harness 插件清单 (plugins.md)',
    '',
    '> 由 `dsh-environment-manager` 自动维护 · 不含任何本机路径 · 换新电脑后可在「环境管理」页一键恢复',
    '',
  ]

  const allNames = [...new Set([...bundles, ...Object.keys(quarantineMap)])]
    .filter(n => !n.startsWith('@deepseek-ai/') && !isSelfPkg(n))
    .sort((a, b) => a.localeCompare(b))

  const npmList = []
  const externalList = []
  for (const name of allNames) {
    const rawSpec = deps[name] || ''
    const note = quarantineMap[name] ? ' *(本机当前已暂停)*' : ''
    if (rawSpec.startsWith('github:') || rawSpec.startsWith('git+https://') || rawSpec.startsWith('https://')) {
      externalList.push(`- \`${name}\` — \`${rawSpec}\`${note}`)
    } else {
      npmList.push(`- \`${name}\`${note}`)
    }
  }

  lines.push('## 已启用第三方插件（npm）')
  if (npmList.length === 0) lines.push('- (无)')
  else lines.push(...npmList)

  if (externalList.length > 0) {
    lines.push('', '## 已启用第三方插件（GitHub / 链接来源）', ...externalList)
  }

  lines.push('')
  return lines.join('\n')
}

/**
 * 校验 npm 包名（支持 unscoped 与 @scope/name，禁止以 -/./_ 开头、禁止空白与路径穿越）
 */
export function isValidNpmPackageName(name) {
  if (typeof name !== 'string') return false
  const s = name.trim()
  if (!s || s.length > 214 || s.includes('..') || /\s/.test(s)) return false
  return /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(s)
}

/**
 * 校验插件安装来源（npm 包名/带版本、github:owner/repo[#ref]、https:// 或 git+https://）
 */
export function isValidInstallSpec(spec) {
  if (typeof spec !== 'string') return false
  const s = spec.trim()
  if (!s || s.length > 512 || /\s/.test(s) || s.startsWith('-')) return false

  if (s.startsWith('github:')) {
    const rest = s.slice('github:'.length)
    return /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:#[a-zA-Z0-9._/-]+)?$/.test(rest) && !rest.includes('..')
  }

  if (s.startsWith('git+https://') || s.startsWith('https://')) {
    try {
      const u = new URL(s.startsWith('git+') ? s.slice(4) : s)
      return u.protocol === 'https:' && Boolean(u.hostname)
    } catch {
      return false
    }
  }

  const atIdx = s.startsWith('@') ? s.indexOf('@', 1) : s.indexOf('@')
  if (atIdx > 0) {
    const pkg = s.slice(0, atIdx)
    const ver = s.slice(atIdx + 1)
    if (!isValidNpmPackageName(pkg)) return false
    return /^[a-zA-Z0-9][a-zA-Z0-9._^~+-]*$/.test(ver)
  }

  return isValidNpmPackageName(s)
}

function stripTokenWrappers(raw) {
  let s = String(raw || '').trim()
  // Markdown link [label](url) -> url when label is just URL or text
  const mdLink = s.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/)
  if (mdLink) s = mdLink[2].trim()
  if ((s.startsWith('`') && s.endsWith('`')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim()
  }
  return s
}

function extractNameFromNpmSpec(spec) {
  const s = String(spec || '').trim()
  const atIdx = s.startsWith('@') ? s.indexOf('@', 1) : s.indexOf('@')
  return atIdx > 0 ? s.slice(0, atIdx) : s
}

function inferNameFromGithubSpec(spec) {
  const rest = String(spec || '').slice('github:'.length)
  const repoPart = rest.split('#')[0].split('/')[1] || ''
  return repoPart.replace(/\.git$/i, '').toLowerCase()
}

function splitManifestLine(body) {
  // 1. 显式分隔符：— / —— / | / -> / => / 带空白的 --
  const sepPatterns = [
    /\s*——\s*/,
    /\s*—\s*/,
    /\s*\|\s*/,
    /\s*->\s*/,
    /\s*=>\s*/,
    /\s+--\s+/,
  ]
  for (const re of sepPatterns) {
    const m = body.match(re)
    if (m && m.index !== undefined) {
      const left = body.slice(0, m.index).trim()
      const right = body.slice(m.index + m[0].length).trim()
      if (left && right) return [left, right]
    }
  }

  // 2. Markdown 链接写成 `[pkg-name](https://...)`
  const mdLink = body.match(/^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/)
  if (mdLink) {
    const label = stripTokenWrappers(mdLink[1])
    if (isValidNpmPackageName(label)) return [label, mdLink[2].trim()]
  }

  // 3. 空白分隔且第二段为外部来源（github: / git+https:// / https://）
  const wsMatch = body.match(/^(\S+)\s+(`?(?:github:|git\+https:\/\/|https:\/\/)\S+`?)$/)
  if (wsMatch) {
    return [wsMatch[1], wsMatch[2]]
  }

  return [body]
}

function normalizeManifestEntry(rawName, rawSpec) {
  const nameToken = stripTokenWrappers(rawName)
  const specToken = rawSpec !== undefined ? stripTokenWrappers(rawSpec) : undefined

  if (specToken !== undefined) {
    if (!isValidNpmPackageName(nameToken)) {
      return { ok: false, reason: `包名格式无效（${nameToken || '空'}）` }
    }
    if (!isValidInstallSpec(specToken)) {
      return { ok: false, reason: `安装来源或版本格式无效（${specToken || '空'}）` }
    }
    return { ok: true, name: nameToken, spec: specToken }
  }

  // 单段条目：支持 pkg、pkg@version、github:owner/repo[#ref]
  if (nameToken.startsWith('github:')) {
    if (!isValidInstallSpec(nameToken)) {
      return { ok: false, reason: `GitHub 来源格式无效（${nameToken}）` }
    }
    const inferred = inferNameFromGithubSpec(nameToken)
    if (!isValidNpmPackageName(inferred)) {
      return { ok: false, reason: `无法从 ${nameToken} 推断有效包名，请写成「包名 — ${nameToken}」` }
    }
    return { ok: true, name: inferred, spec: nameToken }
  }

  if (nameToken.startsWith('https://') || nameToken.startsWith('git+https://')) {
    return { ok: false, reason: 'URL 来源缺少包名，请写成「包名 — https://...」' }
  }

  const pkgName = extractNameFromNpmSpec(nameToken)
  if (!isValidNpmPackageName(pkgName) || !isValidInstallSpec(nameToken)) {
    return { ok: false, reason: '不是有效的插件包名或安装来源' }
  }
  return { ok: true, name: pkgName, spec: nameToken }
}

/**
 * 生成结构化、跨设备可移植的 plugins.json 清单（不含任何本机路径）
 */
export function generatePluginsJson(pkgManifest, quarantineMap = {}) {
  const bundles = new Set(pkgManifest?.dsh?.profile?.bundles || [])
  const deps = pkgManifest?.dependencies || {}

  const allNames = [...new Set([...bundles, ...Object.keys(quarantineMap)])]
    .filter(n => !n.startsWith('@deepseek-ai/') && !isSelfPkg(n))
    .sort((a, b) => a.localeCompare(b))

  const plugins = allNames.map(name => {
    const rawSpec = deps[name] || ''
    const isExternal = rawSpec.startsWith('github:') || rawSpec.startsWith('git+https://') || rawSpec.startsWith('https://')
    return {
      name,
      spec: isExternal ? rawSpec : name,
      sourceType: isExternal ? 'external' : 'npm',
      paused: Boolean(quarantineMap[name]),
    }
  })

  return {
    format: 'dsh-compat-keeper-manifest',
    version: 1,
    generatedAt: new Date().toISOString(),
    plugins,
  }
}

/**
 * 容错多格式插件清单解析器：支持 Markdown（含手写变体）、JSON、纯文本每行一个包名。
 * 严格校验提取出的包名与来源；无法识别的行绝不静默丢弃或盲目安装，而是记录行号与原因返回。
 */
export function parsePluginsManifest(rawText, { formatHint } = {}) {
  const normalized = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const trimmed = normalized.trim()
  const hint = typeof formatHint === 'string' ? formatHint.toLowerCase().trim() : ''

  if (!trimmed) {
    return { format: hint === 'json' ? 'json' : 'markdown', items: [], invalidLines: [], totalLines: lines.length }
  }

  const looksJson = hint === 'json' || (!hint && (trimmed.startsWith('{') || trimmed.startsWith('[')))
  if (looksJson) {
    let parsedJson
    try {
      parsedJson = JSON.parse(trimmed)
    } catch (err) {
      return {
        format: 'json',
        items: [],
        invalidLines: [{
          line: 1,
          text: trimmed.split('\n')[0].slice(0, 120),
          reason: `JSON 语法错误：${err instanceof Error ? err.message : String(err)}`,
        }],
        totalLines: lines.length,
      }
    }

    const list = Array.isArray(parsedJson)
      ? parsedJson
      : (parsedJson && typeof parsedJson === 'object' && Array.isArray(parsedJson.plugins))
      ? parsedJson.plugins
      : null

    if (!list) {
      return {
        format: 'json',
        items: [],
        invalidLines: [{
          line: 1,
          text: trimmed.slice(0, 120),
          reason: 'JSON 结构不支持：根级应为插件数组，或包含 plugins 数组的对象',
        }],
        totalLines: lines.length,
      }
    }

    const items = []
    const invalidLines = []
    const seen = new Set()

    for (let i = 0; i < list.length; i++) {
      const entry = list[i]
      let res
      if (typeof entry === 'string') {
        res = normalizeManifestEntry(entry)
      } else if (entry && typeof entry === 'object' && typeof entry.name === 'string') {
        const hasSpec = typeof entry.spec === 'string' && entry.spec.trim().length > 0
        res = hasSpec ? normalizeManifestEntry(entry.name, entry.spec) : normalizeManifestEntry(entry.name)
      } else {
        invalidLines.push({
          line: i + 1,
          text: JSON.stringify(entry).slice(0, 120),
          reason: `第 ${i + 1} 项格式无效：应为字符串或包含 name 字段的对象`,
        })
        continue
      }

      if (!res.ok) {
        invalidLines.push({
          line: i + 1,
          text: (typeof entry === 'string' ? entry : JSON.stringify(entry)).slice(0, 120),
          reason: `第 ${i + 1} 项：${res.reason}`,
        })
        continue
      }
      if (isSelfPkg(res.name) || res.name.startsWith('@deepseek-ai/')) continue
      if (seen.has(res.name)) continue
      seen.add(res.name)
      items.push({ name: res.name, spec: res.spec })
    }

    return { format: 'json', items, invalidLines, totalLines: lines.length }
  }

  // Markdown / 纯文本逐行容错解析
  let hasMarkdownSyntax = hint === 'md' || hint === 'markdown'
  const items = []
  const invalidLines = []
  const seen = new Set()

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const lineNo = i + 1
    // 去掉尾部斜体注释 *(...)* 以及空白后的行尾注释 # ... 或 // ...（保留 github:owner/repo#sha 与 https://）
    const cleaned = rawLine
      .replace(/\s*\*\(.*?\)\*\s*$/, '')
      .replace(/\s+#.*$/, '')
      .replace(/\s+\/\/.*$/, '')
      .trim()

    if (!cleaned) continue
    if (/^#{1,6}\s+/.test(cleaned) || /^>/.test(cleaned) || /^([-*_])\1{2,}\s*$/.test(cleaned) || /^```/.test(cleaned)) {
      hasMarkdownSyntax = true
      continue
    }
    if (/^<!--.*-->$/.test(cleaned) || /^\|?[\s:-]+\|[\s|:-]*$/.test(cleaned)) {
      hasMarkdownSyntax = true
      continue
    }

    let body = cleaned
    const listPrefix = body.match(/^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/)
    if (listPrefix) {
      hasMarkdownSyntax = true
      body = body.slice(listPrefix[0].length).trim()
    }
    if (body.includes('`')) hasMarkdownSyntax = true

    if (!body) continue
    if (/^[（(]\s*无\s*[）)]$/.test(body) || /^none$/i.test(body) || body === '无') continue

    const parts = splitManifestLine(body)
    const res = parts.length >= 2
      ? normalizeManifestEntry(parts[0], parts[1])
      : normalizeManifestEntry(parts[0])

    if (!res.ok) {
      invalidLines.push({
        line: lineNo,
        text: rawLine.trim().slice(0, 120),
        reason: res.reason,
      })
      continue
    }

    if (isSelfPkg(res.name) || res.name.startsWith('@deepseek-ai/')) continue
    if (seen.has(res.name)) continue
    seen.add(res.name)
    items.push({ name: res.name, spec: res.spec })
  }

  return {
    format: hint === 'text' && !hasMarkdownSyntax ? 'text' : hasMarkdownSyntax ? 'markdown' : 'text',
    items,
    invalidLines,
    totalLines: lines.length,
  }
}

/**
 * 解析 plugins.md 清单（向后兼容入口，内部复用容错多格式解析器）
 */
export function parsePluginsMarkdown(mdText) {
  return parsePluginsManifest(mdText, { formatHint: 'markdown' }).items
}

function pkgNameFromCompatKey(compatKey) {
  if (typeof compatKey !== 'string') return null
  const idx = compatKey.lastIndexOf('@')
  if (idx <= 0) return null
  return compatKey.slice(0, idx)
}

/**
 * 读取/修改 compatibility.json（带备份 + 原子写）
 * 当为某插件新版本写入当前 DSH 通行证时，同时自动清理同一插件旧版本的残留通行证。
 */
export function syncCompatibilityFile(profileDir, runtimeVersion, desiredBridgedKeys, removeKeys, { dryRun = false } = {}) {
  const compatPath = path.join(profileDir, 'compatibility.json')
  const current = readJsonSafe(compatPath, {}) || {}
  const next = {}
  let changed = false
  let newlyGranted = 0

  for (const [k, v] of Object.entries(current)) {
    if (Array.isArray(v)) next[k] = [...v]
  }

  const desiredSet = new Set(desiredBridgedKeys)
  const desiredPkgs = new Set(desiredBridgedKeys.map(pkgNameFromCompatKey).filter(Boolean))

  // 0. 若某插件升级到了新版本（例如 1.3.0 -> 1.3.1），自动清理旧版本在当前 DSH 下的残留通行证
  for (const existingKey of Object.keys(next)) {
    if (desiredSet.has(existingKey)) continue
    const pkg = pkgNameFromCompatKey(existingKey)
    if (!pkg || !desiredPkgs.has(pkg)) continue
    const filtered = next[existingKey].filter(v => v !== runtimeVersion)
    if (filtered.length !== next[existingKey].length) {
      changed = true
      if (filtered.length === 0) delete next[existingKey]
      else next[existingKey] = filtered
    }
  }

  // 1. 为每个通过体检的跨版插件写入当前精确 DSH 版本通行证
  for (const key of desiredBridgedKeys) {
    const arr = Array.isArray(next[key]) ? next[key] : []
    if (!arr.includes(runtimeVersion)) {
      arr.push(runtimeVersion)
      next[key] = arr
      changed = true
      newlyGranted++
    }
  }

  // 2. 清理已原生兼容或已暂停插件的当前版本通行证
  for (const key of removeKeys) {
    if (!Array.isArray(next[key])) continue
    const filtered = next[key].filter(v => v !== runtimeVersion)
    if (filtered.length !== next[key].length) {
      changed = true
      if (filtered.length === 0) delete next[key]
      else next[key] = filtered
    }
  }

  if (changed && !dryRun) {
    const sorted = {}
    for (const k of Object.keys(next).sort()) sorted[k] = next[k]
    writeJsonAtomic(compatPath, sorted, { backup: true })
  }
  return { changed, newlyGranted }
}

/**
 * 从 package.json 的 dsh.profile.bundles 中安全停用或重新启用某个插件（保留 dependencies 与全部配置）
 */
function setBundleEnabled(profileDir, pkgName, enabled) {
  if(isSelfPkg(pkgName))throw Error('环境管理器不能更改自身的启停状态')
  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJsonSafe(pkgPath, null)
  if (!pkg || !Array.isArray(pkg.dsh?.profile?.bundles)) {
    throw new Error('无法读取 profile package.json 的 bundles 列表')
  }
  const bundles = pkg.dsh.profile.bundles
  const exists = bundles.includes(pkgName)
  if (enabled && !exists) {
    bundles.push(pkgName)
    writeJsonAtomic(pkgPath, pkg, { backup: true })
    return true
  }
  if (!enabled && exists) {
    pkg.dsh.profile.bundles = bundles.filter(b => b !== pkgName)
    writeJsonAtomic(pkgPath, pkg, { backup: true })
    return true
  }
  return false
}

/**
 * 往 pnpm-workspace.yaml 的 minimumReleaseAgeExclude 添加精确版本豁免（解决刚发不满24小时被降级的问题）
 */
export function addReleaseAgeExclude(profileDir, exactSpec) {
  const wsPath = path.join(profileDir, 'pnpm-workspace.yaml')
  if (!fs.existsSync(wsPath)) {
    throw new Error(`未找到 ${wsPath}`)
  }
  const cleaned = String(exactSpec || '').trim()
  if (!cleaned || !cleaned.includes('@') || /[\r\n]/.test(cleaned)) {
    throw new Error('请输入带精确版本号的包名，例如 my-dsh-plugin@1.2.0')
  }
  const raw = fs.readFileSync(wsPath, 'utf8').replace(/\r\n/g, '\n')
  const entryLine = cleaned.startsWith('@') ? `  - '${cleaned}'` : `  - ${cleaned}`
  if (raw.includes(cleaned)) return { changed: false, entry: cleaned }

  let updated
  if (/^minimumReleaseAgeExclude:\s*$/m.test(raw)) {
    updated = raw.replace(/^minimumReleaseAgeExclude:\s*$/m, `minimumReleaseAgeExclude:\n${entryLine}`)
  } else {
    updated = raw.trimEnd() + `\nminimumReleaseAgeExclude:\n${entryLine}\n`
  }
  writeFileAtomic(wsPath, updated, { backup: true })
  return { changed: true, entry: cleaned }
}

/**
 * 主体检与自动同步入口
 */
export async function runFullAudit({
  profileDir,
  guardDir,
  selfCheck,
  hostContext = null,
  writeChanges = true,
  inspectRuntimeFibers = false,
}) {
  const prevState = loadGuardState(guardDir)

  // Fail-closed：自检失败时绝对不写任何配置文件
  if (!selfCheck || !selfCheck.ok || !selfCheck.runtime) {
    const failedState = {
      ...prevState,
      lastRunAt: new Date().toISOString(),
      selfCheck: {
        ok: false,
        checkedAt: selfCheck?.checkedAt || new Date().toISOString(),
        checks: selfCheck?.checks || [],
        failed: selfCheck?.failed || [],
        brief: selfCheck?.brief || '自检失败',
      },
      pendingRestart: false,
    }
    saveGuardState(guardDir, failedState)
    return failedState
  }

  const { runtimeVersion, builtinPackages } = selfCheck.runtime
  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJsonSafe(pkgPath, {}) || {}
  const enabledBundles = new Set(pkg.dsh?.profile?.bundles || [])
  const deps = pkg.dependencies || {}
  const userPatchPath = path.join(profileDir, 'cordis.patch.yml')
  const userPatchText = fs.existsSync(userPatchPath) ? fs.readFileSync(userPatchPath, 'utf8') : ''

  const quarantine = { ...(prevState.quarantine || {}) }
  const runtimeErrors = { ...(prevState.runtimeErrors || {}) }
  const updates = { ...(prevState.updates || {}) }
  const previousVersions = { ...(prevState.previousVersions || {}) }

  // 收集当前运行时预设异常（如在宿主内且 agentPresets 可用，使用 ctx.get 安全读取）
  const brokenPresets = []
  try {
    const ap = safeGetService(hostContext, 'agentPresets')
    if (ap && typeof ap.compositionInventory === 'function') {
      const inv = await ap.compositionInventory()
      for (const item of inv || []) {
        if (item.broken) {
          brokenPresets.push({ id: item.id, name: item.name || item.id, reason: String(item.broken) })
        }
      }
    }
  } catch { /* ignore optional runtime service */ }

  // 仅在运行稳定后（例如启动 10 秒复检或手动重新体检）采集 Cordis 等待依赖/启动失败状态，避免启动瞬间误报
  const runtimeFiberIssues = inspectRuntimeFibers ? collectRuntimeFiberIssues(hostContext) : new Map()

  // 要体检的目标：全部已安装的第三方及本地链接插件（含主动停用与隔离暂停），不再遗漏未启用的依赖
  const targetNames = [...new Set([
    ...Object.keys(deps).filter(d => !d.startsWith('@deepseek-ai/') && !isSelfPkg(d)),
    ...[...enabledBundles].filter(b => !b.startsWith('@deepseek-ai/') && !isSelfPkg(b)),
    ...Object.keys(quarantine).filter(q => Object.hasOwn(deps, q)),
  ])].sort((a, b) => a.localeCompare(b))

  const granted=readJsonSafe(path.join(profileDir,'compatibility.json'),{})||{}
  const desiredBridgedKeys = []
  const removeCompatKeys = []
  let pendingDisables = 0
let pendingEnables = 0
const pluginResults = []
  // 同一宿主进程内保留待重启提示；若宿主 PID 已变化说明刚刚完成重启，重置为 false
  const sameHostProcess = prevState.lastHostPid !== undefined && prevState.lastHostPid === process.pid
  let needRestart = sameHostProcess ? Boolean(prevState.pendingRestart) : false

  for (const name of targetNames) {
    const pkgDir = path.join(profileDir, 'node_modules', ...name.split('/'))
    const manifest = readJsonSafe(path.join(pkgDir, 'package.json'), null)
    const installedVer = manifest?.version || '0.0.0'
    const compatKey = isExactSemver(installedVer) ? `${name}@${installedVer}` : null
    const declared = manifest?.engines?.dsh
      ? `engines.dsh: ${manifest.engines.dsh}`
      : Object.keys(manifest?.peerDependencies || {}).some(k => k === '@deepseek-ai/dsh' || k.startsWith('@deepseek-ai/dsh-'))
      ? 'peerDependencies 限定'
      : '无版本上限'

    // 1. 自动复活判定：如果插件之前被暂停，但磁盘上已更新到了新版本，清除旧暂停记录重审
    const qRec = quarantine[name]
    if (qRec && qRec.version && qRec.version !== installedVer) {
      delete quarantine[name]
      if (writeChanges) {
        setBundleEnabled(profileDir, name, true)
        enabledBundles.add(name)
        needRestart = true
      }
    }

    const activeQ = quarantine[name]
    const unmet = manifest ? evaluateUnmetRequirements(manifest, runtimeVersion) : {}
    const versionMismatch = Object.keys(unmet).length > 0
    const missingModules = manifest
      ? staticContractCheck(name, pkgDir, manifest, builtinPackages, userPatchText)
      : []

    let status = 'native'
    let compatStatus = 'native'
    let pauseKind = null
    let issueKind = null
    let missingServices = []
    let renameHints = []
    let reason = `原生兼容当前 DSH ${runtimeVersion}，无需任何干预。`
    const fiberIssue = runtimeFiberIssues.get(name) || null
    const isUserDisabled = !enabledBundles.has(name) && !activeQ

    if (isUserDisabled) {
      // 用户主动停用的插件：照常做静态兼容性体检（重新启用前即可知道能否兼容），不自动启用、不改写配置
      status = 'disabled'
      if (!manifest) {
        compatStatus = 'missing'
        reason = `已主动停用 · 本地 node_modules 中未找到 ${name} 的安装目录。`
      } else if (missingModules.length > 0) {
        compatStatus = 'incompatible'
        reason = `已主动停用 · 静态体检发现引用了当前 DSH ${runtimeVersion} 已移除的内置模块：${missingModules.join('、')}（重新启用前需更新）。`
      } else if (versionMismatch) {
        compatStatus = 'bridged'
        const reqStr = Object.entries(unmet).map(([k, v]) => `${k} (${v})`).join(', ')
        reason = `已主动停用 · 静态体检通过（仅版本声明过旧：${reqStr}，重新启用时可自动跨版放行）。`
      } else {
        compatStatus = 'native'
        reason = `已主动停用 · 静态体检通过，原生兼容当前 DSH ${runtimeVersion}。`
      }
    } else if (!manifest) {
      status = 'paused'
      compatStatus = 'missing'
      pauseKind = 'auto'
      reason = `本地 node_modules 中未找到 ${name} 的安装目录，已暂停。`
    } else if (activeQ && activeQ.kind === 'manual') {
      status = 'paused'
      compatStatus = missingModules.length > 0 ? 'incompatible' : versionMismatch ? 'bridged' : 'native'
      pauseKind = 'manual'
      reason = activeQ.reason || '你手动标记为使用中存在小 bug，已暂时停用（保留配置，插件发新版时自动复查）。'
      if (compatKey) removeCompatKeys.push(compatKey)
    } else if (missingModules.length > 0) {
      status = 'paused'
      compatStatus = 'incompatible'
      pauseKind = 'auto'
      reason = writeChanges
        ? `静态体检发现引用了当前 DSH ${runtimeVersion} 已移除的内置模块：${missingModules.join('、')}。已自动暂停保护软件稳定。`
        : `静态体检发现引用了当前 DSH ${runtimeVersion} 已移除的内置模块：${missingModules.join('、')}。建议暂停该插件；当前为只读体检，尚未改动任何配置。`
      quarantine[name] = {
        version: installedVer,
        kind: 'auto',
        reason,
        at: new Date().toISOString(),
        dshVersion: runtimeVersion,
      }
      if (enabledBundles.has(name)) {
        if (writeChanges) {
          setBundleEnabled(profileDir, name, false)
          needRestart = true
        } else {
          pendingDisables++
        }
      }
      if (compatKey) removeCompatKeys.push(compatKey)
    } else if (fiberIssue && fiberIssue.phase === 'pending') {
      delete quarantine[name]
      status = 'issue'
      compatStatus = 'incompatible'
      issueKind = 'pending-deps'
      missingServices = fiberIssue.missingServices || []
      renameHints = fiberIssue.renameHints || []
      const missStr = missingServices.length > 0 ? `缺少底层服务：${missingServices.join('、')}` : '所需底层服务未就绪'
      const hintStr = renameHints.length > 0 ? `（疑似服务改名：${renameHints.join('；')}）` : ''
      reason = `启动卡在「等待依赖」，${missStr}${hintStr}。插件未实际运行，可先暂停或复制诊断给 AI 修复。`
      if (versionMismatch && compatKey) desiredBridgedKeys.push(compatKey)
    } else if (fiberIssue && fiberIssue.phase === 'failed') {
      delete quarantine[name]
      status = 'issue'
      compatStatus = 'incompatible'
      issueKind = 'failed'
      reason = `启动加载失败（运行异常）：${fiberIssue.error}。可先暂停或复制诊断给 AI 修复。`
      if (versionMismatch && compatKey) desiredBridgedKeys.push(compatKey)
    } else if (versionMismatch) {
      // 版本号过时，但静态与运行态体检均通过 → 跨版放行！
      delete quarantine[name]
      status = 'bridged'
      compatStatus = 'bridged'
      const reqStr = Object.entries(unmet).map(([k, v]) => `${k} (${v})`).join(', ')
      reason = writeChanges
        ? `仅版本号声明过旧（要求 ${reqStr}），静态体检通过，已自动签发 ${runtimeVersion} 通行证放行。`
        : `仅版本号声明过旧（要求 ${reqStr}），静态体检通过，可签发 ${runtimeVersion} 通行证放行。当前为只读体检，尚未写入 compatibility.json。`
      if(!writeChanges&&granted[compatKey]?.includes?.(runtimeVersion))reason='当前版本已获得兼容许可；运行情况以启动检查为准。'
      if (compatKey) desiredBridgedKeys.push(compatKey)
      if (!enabledBundles.has(name)) {
        if (writeChanges) {
          setBundleEnabled(profileDir, name, true)
          needRestart = true
        } else {
          pendingEnables++
        }
      }
    } else {
      delete quarantine[name]
      status = 'native'
      compatStatus = 'native'
      if (compatKey) removeCompatKeys.push(compatKey)
    }

    const rtErr = runtimeErrors[name] || null
    // 若磁盘上已经更新到了检测到的最新版本，则自动清除该插件的待更新提醒
    if (updates[name] && updates[name].latest === installedVer) {
      delete updates[name]
    }
    const prevRec = previousVersions[name]
    const previousVersion = prevRec?.version && prevRec.version !== installedVer ? prevRec.version : null

    pluginResults.push({
      id: name,
      version: installedVer,
      ...(manifest ? extractDisplayNames(pkgDir, manifest) : { displayNames: [] }),
      declared,
      source: deps[name] || 'npm',
      enabled: enabledBundles.has(name),
      needsApproval:status==='bridged'&&!writeChanges&&(!compatKey||!Array.isArray(granted[compatKey])||!granted[compatKey].includes(runtimeVersion)),
      status, // native | bridged | disabled | paused | issue
      compatStatus, // native | bridged | incompatible | missing
      pauseKind,
      issueKind,
      reason,
      missingModules,
      missingServices,
      renameHints,
      availableUpdate: updates[name] || null,
      previousVersion,
      runtimeErrorCount: rtErr?.count || 0,
      lastRuntimeError: rtErr?.lastMessage || null,
    })
  }

  let newlyGranted = 0
  let pendingCompatChanges = 0
  if (writeChanges) {
    const syncRes = syncCompatibilityFile(profileDir, runtimeVersion, desiredBridgedKeys, removeCompatKeys)
    newlyGranted = syncRes.newlyGranted
    if (newlyGranted > 0) needRestart = true
  } else {
    // 只读体检：模拟一次写入，告诉界面还有多少项修复尚未应用
    const dryRes = syncCompatibilityFile(profileDir, runtimeVersion, desiredBridgedKeys, removeCompatKeys, { dryRun: true })
    if (dryRes.changed) pendingCompatChanges = 1
  }
  const pendingFixes = writeChanges ? 0 : (pendingCompatChanges + pendingDisables + pendingEnables)

  // 生成最新 plugins.md 落盘
  const latestPkg = readJsonSafe(pkgPath, pkg) || pkg
  const pluginsMd = generatePluginsMarkdown(latestPkg, quarantine)
  writeFileAtomic(path.join(guardDir, 'plugins.md'), pluginsMd)

  // 统一四态计数：启用 + 主动停用 + 隔离暂停 + 异常 = 全部已安装插件总数
  const summary = {
    total: pluginResults.length,
    active: pluginResults.filter(p => p.status === 'native' || p.status === 'bridged').length,
    disabled: pluginResults.filter(p => p.status === 'disabled').length,
    quarantined: pluginResults.filter(p => p.status === 'paused').length,
    broken: pluginResults.filter(p => p.status === 'issue').length,
    native: pluginResults.filter(p => p.status === 'native').length,
    bridged: pluginResults.filter(p => p.status === 'bridged').length,
  }

  // 阶段 4 恢复后重启自检：若上次恢复后刚刚重启，检查恢复的插件是否全部健康加载。
  // 注意：启动 0 秒首轮体检（inspectRuntimeFibers=false）只能看到静态错误，必须等 10 秒运行态复检
  // （inspectRuntimeFibers=true）采集过 Cordis Fiber 状态且全部无误后，才将留底备份标为 verified 并清除待检项。
  let pendingRestoreVerification = prevState.pendingRestoreVerification || null
  const restoredInDifferentProcess = pendingRestoreVerification
    ? (pendingRestoreVerification.restoredInPid !== undefined
      ? pendingRestoreVerification.restoredInPid !== process.pid
      : !sameHostProcess)
    : false
  if (pendingRestoreVerification && restoredInDifferentProcess) {
    const failedAfterRestore = pluginResults
      .filter(p => p.needsApproval||p.status === 'issue' || (p.status === 'paused' && p.pauseKind === 'auto'))
      .map(p => ({ id: p.id, reason: p.reason }))
    if (failedAfterRestore.length > 0) {
      pendingRestoreVerification = {
        ...pendingRestoreVerification,
        checkedAfterRestart: true,
        failedPlugins: failedAfterRestore,
      }
    } else if (inspectRuntimeFibers) {
      try {
        const metaPath = path.join(guardDir, 'backup', pendingRestoreVerification.backupId, 'backup-meta.json')
        const meta = readJsonSafe(metaPath, null)
        if (meta && meta.owner === 'keeper-v2') {
          meta.verified = true
          meta.verifiedAt = new Date().toISOString()
          writeJsonAtomic(metaPath, meta)
        }
      } catch { /* ignore */ }
      pendingRestoreVerification = null
    }
  }

  // 生成可读体检报告 report.md（兜底：哪怕界面看不到，直接读文件一目了然）
  const reportLines = [
    `# DSH 环境管理器体检报告 (${runtimeVersion})`,
    `> 体检时间：${new Date().toISOString()} · 共 ${summary.total} 个插件（启用 ${summary.active} · 主动停用 ${summary.disabled} · 隔离暂停 ${summary.quarantined} · 异常 ${summary.broken}）`,
    '',
    ...pluginResults.map(p => {
      const icon = (p.status === 'paused' || p.status === 'issue') ? '🔴' : p.status === 'disabled' ? '⚪' : p.status === 'bridged' ? '🟡' : '🟢'
      return `- ${icon} **${p.id}@${p.version}**：${p.reason}`
    }),
    '',
  ]
  writeFileAtomic(path.join(guardDir, 'report.md'), reportLines.join('\n'))

  const nextState = {
    version: 1,
    lastRunAt: new Date().toISOString(),
    lastHostPid: process.pid,
    lastDshVersion: runtimeVersion,
    selfCheck: {
      ok: true,
      checkedAt: selfCheck.checkedAt,
      checks: selfCheck.checks,
      failed: [],
      brief: null,
    },
    pendingRestart: needRestart,
    pendingRestartCount: newlyGranted || prevState.pendingRestartCount || 0,
    appliedThisRun: writeChanges,
    pendingFixes,
    summary,
    pendingRestoreVerification,
    settings: loadGuardSettings(guardDir),
    quarantine,
    runtimeErrors,
    updates,
    previousVersions,
    plugins: pluginResults,
    presets: brokenPresets,
  }
  saveGuardState(guardDir, nextState)
  return nextState
}

export function pausePluginManual({ profileDir, guardDir, pkgName, reason }) {
  const state = loadGuardState(guardDir)
  const item = (state.plugins || []).find(p => p.id === pkgName)
  const ver = item?.version || '0.0.0'
  const dshVer = state.lastDshVersion || 'unknown'

  setBundleEnabled(profileDir, pkgName, false)
  if (isExactSemver(ver) && isExactSemver(dshVer)) {
    syncCompatibilityFile(profileDir, dshVer, [], [`${pkgName}@${ver}`])
  }

  state.quarantine = state.quarantine || {}
  state.quarantine[pkgName] = {
    version: ver,
    kind: 'manual',
    reason: reason || '用户在使用中发现小 bug，手动暂停（保留配置，发新版自动复查）。',
    at: new Date().toISOString(),
    dshVersion: dshVer,
  }
  state.pendingRestart = true
  saveGuardState(guardDir, state)
  return state
}

export function resumePluginManual({ profileDir, guardDir, pkgName }) {
  const state = loadGuardState(guardDir)
  if (state.quarantine) delete state.quarantine[pkgName]
  if (state.runtimeErrors) delete state.runtimeErrors[pkgName]
  setBundleEnabled(profileDir, pkgName, true)
  state.pendingRestart = true
  saveGuardState(guardDir, state)
  return state
}

export function dismissRollbackRecord({ guardDir, pkgName }) {
  const state = loadGuardState(guardDir)
  if (state.previousVersions && Object.hasOwn(state.previousVersions, pkgName)) {
    delete state.previousVersions[pkgName]
  }
  if (Array.isArray(state.plugins)) {
    state.plugins = state.plugins.map(p => (p.id === pkgName ? { ...p, previousVersion: null } : p))
  }
  saveGuardState(guardDir, state)
  return state
}

export function recordRuntimeError({ guardDir, pkgName, message }) {
  const state = loadGuardState(guardDir)
  state.runtimeErrors = state.runtimeErrors || {}
  const prev = state.runtimeErrors[pkgName] || { count: 0, lastMessage: '', lastAt: null }
  state.runtimeErrors[pkgName] = {
    count: prev.count + 1,
    lastMessage: String(message || 'Unknown error').slice(0, 300),
    lastAt: new Date().toISOString(),
  }
  saveGuardState(guardDir, state)
  return state.runtimeErrors[pkgName]
}

export function buildPluginBrief(state, pkgName) {
  const p = (state.plugins || []).find(x => x.id === pkgName)
  if (!p) return `未在当前体检记录中找到插件 ${pkgName}。`
  const statusText = p.status === 'paused'
    ? '🔴 已暂停'
    : p.status === 'issue'
    ? (p.issueKind === 'pending-deps' ? '🔴 等待依赖（底层服务缺失）' : '🔴 启动异常')
    : p.status === 'disabled'
    ? '⚪ 主动停用'
    : p.status === 'bridged'
    ? '🟡 跨版放行'
    : '🟢 原生兼容'
  return [
    '# DSH 插件兼容修复诊断简报',
    `- 当前 DSH 版本：${state.lastDshVersion || '未知'}`,
    `- 问题插件：${p.id}@${p.version}（来源：${p.source}）`,
    `- 插件版本声明：${p.declared}`,
    `- 当前状态：${statusText}`,
    `- 体检说明：${p.reason}`,
    ...(p.missingModules?.length ? [`- 缺失的内置模块：${p.missingModules.join(', ')}`] : []),
    ...(p.missingServices?.length ? [`- 缺失的底层 Cordis 服务：${p.missingServices.join(', ')}`] : []),
    ...(p.renameHints?.length ? [`- 疑似服务改名对照：${p.renameHints.join(', ')}`] : []),
    ...(p.runtimeErrorCount > 0 ? [`- 运行期捕获错误（${p.runtimeErrorCount} 次）：${p.lastRuntimeError}`] : []),
    `- 请求：请帮我检查 ${p.id} 在 DSH ${state.lastDshVersion} 下的不兼容原因并给出修复方案。`,
  ].join('\n')
}
