/**
 * 规范化哈希、三方基线对比与结构化语义合并
 *
 * - canonicalJson + 统一 LF 换行摘要：消除 Windows/macOS 换行与 JSON 键序造成的假差异
 * - 三方基线对比：区分「本机改过」「远端改过」「双方冲突」，并按 includedModules 隔离防误删
 * - cordis.patch.yml 按顶层 `- id:` 行块语义三方合并（注释跟随行块，零 YAML 依赖）
 * - package.json 结构合并：dependencies 取并集，精确保留 bundles 顺序与按需停用状态
 */
import { createHash } from 'node:crypto'

export function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) out[k] = canonicalJson(value[k])
    return out
  }
  return value
}

export function normalizeTextForDigest(relPath, text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (String(relPath || '').toLowerCase().endsWith('.json')) {
    try {
      return `json\0${JSON.stringify(canonicalJson(JSON.parse(raw)))}`
    } catch { /* fall back to text */ }
  }
  return `text\0${raw}`
}

export function digestFileContent(relPath, content) {
  const hash = createHash('sha256')
  if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
    hash.update('bin\0')
    hash.update(content)
  } else {
    hash.update(normalizeTextForDigest(relPath, content), 'utf8')
  }
  return hash.digest('hex')
}

function own(obj, key) {
  return obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)
    ? obj[key]
    : undefined
}

/**
 * 判断 snapshot 路径属于哪个模块，防止选择性备份误删未包含模块
 */
export function moduleOfSnapshotPath(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/')
  if (p === 'snapshot/safety/rule.json' || p.startsWith('snapshot/profile/') || p.startsWith('snapshot/skills/')) return 'core'
  if (p.startsWith('snapshot/plugin-data/')) return 'plugin-data'
  if (p.startsWith('snapshot/custom/')) {
    const rest = p.slice('snapshot/custom/'.length)
    const ruleId = rest.split('/')[0] || ''
    return `custom:${ruleId}`
  }
  return 'other'
}

/**
 * 三方文件对比（base / local / remote）
 */
export function diffThreeWay({ base = null, local = {}, remote = {}, includedModules = null } = {}) {
  const scope = Array.isArray(includedModules) ? new Set(includedModules) : null
  const hasBase = Boolean(base && typeof base === 'object')
  const B = hasBase ? base : {}
  const L = local || {}
  const R = remote || {}
  const allKeys = [...new Set([...Object.keys(B), ...Object.keys(L), ...Object.keys(R)])].sort()

  const actions = []
  const counts = { import: 0, keep: 0, same: 0, conflict: 0, skip: 0, remoteDeleted: 0 }

  for (const key of allKeys) {
    const mod = moduleOfSnapshotPath(key)
    if (scope && !scope.has(mod)) {
      actions.push({ path: key, module: mod, action: 'skip', reason: '本次快照未包含该模块，保持本地不动' })
      counts.skip++
      continue
    }
    const b = own(B, key) ?? null
    const l = own(L, key) ?? null
    const r = own(R, key) ?? null

    if (!hasBase) {
      if (l === null && r !== null) {
        actions.push({ path: key, module: mod, action: 'import', reason: '云端新增，本地尚无' })
        counts.import++
      } else if (l !== null && r === null) {
        actions.push({ path: key, module: mod, action: 'keep', reason: '仅本机存在，保留本地' })
        counts.keep++
      } else if (l === r) {
        actions.push({ path: key, module: mod, action: 'same', reason: '内容一致' })
        counts.same++
      } else {
        actions.push({ path: key, module: mod, action: 'conflict', reason: '无同步基线且两边内容不同' })
        counts.conflict++
      }
      continue
    }

    if (l === r) {
      actions.push({ path: key, module: mod, action: 'same', reason: '内容一致' })
      counts.same++
      continue
    }
    const localChanged = l !== b
    const remoteChanged = r !== b
    if (!localChanged && remoteChanged) {
      if (r === null) {
        // 保守策略：恢复不自动删本地文件，但标记未决删除
        actions.push({ path: key, module: mod, action: 'keep', remoteDeleted: true, reason: '远端已移除，保守保留本地文件' })
        counts.keep++
        counts.remoteDeleted++
      } else {
        actions.push({ path: key, module: mod, action: 'import', reason: '仅云端更新，直接采用' })
        counts.import++
      }
    } else if (localChanged && !remoteChanged) {
      actions.push({ path: key, module: mod, action: 'keep', reason: '仅本机改动，保留本地' })
      counts.keep++
    } else {
      actions.push({ path: key, module: mod, action: 'conflict', reason: '两边均有改动' })
      counts.conflict++
    }
  }

  let state = 'in-sync'
  if (!hasBase) {
    state = (counts.import + counts.keep + counts.conflict) === 0 ? 'in-sync' : 'unbased'
  } else if (counts.conflict > 0 || (counts.import > 0 && counts.keep > 0)) {
    state = 'diverged'
  } else if (counts.import > 0) {
    state = 'remote-ahead'
  } else if (counts.keep > 0) {
    state = 'local-ahead'
  }

  return { state, hasBase, counts, actions }
}

export function preserveUnresolvedDeletions(nextBaseFiles, prevBaseFiles, diffActions) {
  if (!prevBaseFiles || !Array.isArray(diffActions)) return nextBaseFiles
  for (const act of diffActions) {
    if (act.remoteDeleted && own(prevBaseFiles, act.path) !== undefined && own(nextBaseFiles, act.path) === undefined) {
      nextBaseFiles[act.path] = prevBaseFiles[act.path]
    }
  }
  return nextBaseFiles
}

// =========================================================================
// cordis.patch.yml 按顶层 `- id:` 行块语义三方合并（零 YAML 依赖）
// =========================================================================

function hashShort(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex').slice(0, 10)
}

export function parseCordisPatchBlocks(text) {
  const norm = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = norm.split('\n')
  const preambleLines = []
  const rows = []
  let pending = []
  let current = null
  let started = false

  const flush = () => {
    if (!current) return
    while (current.lines.length > 0 && /^\s*$/.test(current.lines[current.lines.length - 1])) {
      current.lines.pop()
    }
    current.text = current.lines.join('\n')
    rows.push(current)
    current = null
  }

  for (const line of lines) {
    if (/^-(\s|$)/.test(line)) {
      flush()
      started = true
      current = { lines: [...pending, line], key: '', id: null, text: '' }
      pending = []
      continue
    }
    if (current) {
      if (/^\s*$/.test(line) || /^\s/.test(line)) {
        current.lines.push(line)
      } else {
        flush()
        pending.push(line)
      }
      continue
    }
    if (!started) preambleLines.push(line)
    else if (/^\s*#/.test(line) || /^\s*$/.test(line)) pending.push(line)
    else preambleLines.push(line)
  }
  flush()

  for (const row of rows) {
    const idMatch = /(?:^|\n)-\s*id:\s*['"]?([^\s'"#]+)/.exec(row.text)
    if (idMatch) {
      row.id = idMatch[1]
      row.key = `id:${idMatch[1]}`
    } else {
      const insertIdMatch = /(?:^|\n)\s+-\s*id:\s*['"]?([^\s'"#]+)/.exec(row.text)
      if (insertIdMatch && /(?:^|\n)-\s*insert:/.test(row.text)) {
        row.id = `insert:${insertIdMatch[1]}`
        row.key = `insert:${insertIdMatch[1]}`
      } else {
        row.id = null
        row.key = `anon:${hashShort(row.text.replace(/\s+/g, ' ').trim())}`
      }
    }
  }

  const hasPreamble = preambleLines.some(l => l.trim())
  const preamble = hasPreamble ? `${preambleLines.join('\n').replace(/\n+$/, '')}\n` : ''
  return { preamble, rows }
}

function indexBlocks(rows) {
  const map = new Map()
  const dup = new Map()
  for (const row of rows) {
    const c = (dup.get(row.key) || 0) + 1
    dup.set(row.key, c)
    map.set(c === 1 ? row.key : `${row.key}#${c}`, row)
  }
  return map
}

/**
 * 合并 cordis.patch.yml
 * @param {string|null} baseText
 * @param {string} localText
 * @param {string} remoteText
 * @param {Record<string, 'local'|'remote'>} resolutions 用户对冲突块的选择（默认保留 local 或按参数指定）
 */
export function mergeCordisPatchYml(baseText, localText, remoteText, resolutions = {}) {
  const local = parseCordisPatchBlocks(localText)
  const remote = parseCordisPatchBlocks(remoteText)
  const ancestor = baseText != null ? parseCordisPatchBlocks(baseText) : { preamble: '', rows: [] }

  const baseMap = indexBlocks(ancestor.rows)
  const localMap = indexBlocks(local.rows)
  const remoteMap = indexBlocks(remote.rows)

  const orderedKeys = [
    ...baseMap.keys(),
    ...localMap.keys().filter(k => !baseMap.has(k)),
    ...remoteMap.keys().filter(k => !baseMap.has(k)),
  ]
  const seen = new Set()
  const mergedRows = []
  const autoMerged = []
  const conflicts = []

  for (const key of orderedKeys) {
    if (seen.has(key)) continue
    seen.add(key)
    const b = baseMap.get(key)
    const l = localMap.get(key)
    const r = remoteMap.get(key)
    const label = key.replace(/^(?:id:|insert:)/, '')

    if ((resolutions[key]==='local'||resolutions[key]==='skip') && l?.text!==r?.text) {
      if(l)mergedRows.push(l)
      conflicts.push({key,label,localText:l?.text,remoteText:r?.text,chosen:resolutions[key]==='local'?'local':null})
      continue
    }
    if (l && r) {
      if (l.text === r.text) {
        mergedRows.push(l)
      } else if (resolutions[key]==='remote' && b && r.text===b.text) {
        mergedRows.push(r)
        autoMerged.push({key,label,source:'remote'})
      } else if (b && l.text === b.text) {
        mergedRows.push(r)
        autoMerged.push({ key, label, source: 'remote' })
      } else if (b && r.text === b.text) {
        mergedRows.push(l)
        autoMerged.push({ key, label, source: 'local' })
      } else {
        const pick = resolutions[key] === 'remote' ? 'remote' : resolutions[key] === 'local' ? 'local' : null
        conflicts.push({
          key,
          label,
          localText: l.text,
          remoteText: r.text,
          chosen: pick,
        })
        mergedRows.push(pick === 'remote' ? r : l)
      }
      continue
    }
    if (l) {
      // 若 base 里有、remote 删了、local 没改，仍保守保留或以 remote 为准？
      // 对明确 disabled 块，这里保守保留 local，避免误丢本机配置
      mergedRows.push(l)
    } else if (r) {
      mergedRows.push(r)
      autoMerged.push({ key, label, source: 'remote-added' })
    }
  }

  const preamble = local.preamble || remote.preamble || ''
  const body = mergedRows.map(r => r.text).join('\n')
  const content = `${preamble}${body}${body && !body.endsWith('\n') ? '\n' : ''}`
  return { content, autoMerged, conflicts }
}

/**
 * 合并 profile package.json：
 * 1. dependencies 取并集（保留本地已有，补充远端缺失）
 * 2. 精确应用远端记录的 bundles 顺序，同时尊重 pausedPlugins（停用插件不放回 bundles）
 */
export function mergeProfilePackageJson(localPkg, remotePkg, { pausedPlugins = [], remoteBundleOrder = null } = {}) {
  const local = localPkg && typeof localPkg === 'object' ? structuredClone(localPkg) : {}
  const remote = remotePkg && typeof remotePkg === 'object' ? remotePkg : {}
  const pausedSet = new Set(pausedPlugins || [])

  const mergedDeps = { ...(local.dependencies || {}) }
  for (const [k, v] of Object.entries(remote.dependencies || {})) {
    if (!Object.prototype.hasOwnProperty.call(mergedDeps, k)) {
      mergedDeps[k] = v
    }
  }
  const sortedDeps = {}
  for (const k of Object.keys(mergedDeps).sort()) sortedDeps[k] = mergedDeps[k]
  local.dependencies = sortedDeps

  const localBundles = Array.isArray(local.dsh?.profile?.bundles) ? local.dsh.profile.bundles : []
  const targetOrder = Array.isArray(remoteBundleOrder)
    ? remoteBundleOrder
    : (Array.isArray(remote.dsh?.profile?.bundles) ? remote.dsh.profile.bundles : [])

  const nextBundles = []
  const addUnique = id => {
    if (!id || nextBundles.includes(id)) return
    // 官方包始终保留；第三方包若在停用列表里则跳过（留在 dependencies 中保持停用状态）
    if (!id.startsWith('@deepseek-ai/') && pausedSet.has(id)) return
    // 第三方包必须存在于 dependencies 中才加入 bundles
    if (!id.startsWith('@deepseek-ai/') && !Object.prototype.hasOwnProperty.call(sortedDeps, id)) return
    nextBundles.push(id)
  }

  // 先按远端精确顺序放入官方包 + 已启用第三方包（保留 dsh-better-sidebar -> dsh-remote-ssh 等依赖顺序）
  for (const b of targetOrder) addUnique(b)
  // 再补上本地独有的官方包或本地新装的第三方包
  for (const b of localBundles) addUnique(b)

  local.dsh = local.dsh || {}
  local.dsh.profile = { ...(local.dsh.profile || {}), bundles: nextBundles }
  return local
}
