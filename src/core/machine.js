import { parseCordisPatchBlocks } from './sync-merge.js'

// Device-only settings: never use a remote proxy range, even from old snapshots.
export const notice = '换机提醒：不迁移 TUN 网段。如果使用 TUN 并由代理分配临时地址，普通网站可能被当作内网拦截，浏览器能打开但 DSH 读取正文失败。请在代理软件核对 fake-ip-range，再到「免费搜索 → 抓取与性能 → 网页抓取 → 额外允许的网段」按本机填写。未用此功能请留空。'

const stripComment = l => String(l).replace(/\s+#.*$/, '').trimEnd()
const indentOf = l => l.match(/^ */)[0].length
const isComment = l => /^\s*#/.test(l)

/**
 * Split the machine-local TUN allow-list out of a cordis.patch.yml.
 * Returns the cleaned text, the held lines, and the parent key line they belonged to (anchor),
 * so keepTun can put them back at the same place instead of guessing.
 */
export function separateTun(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n'), out = [], held = []
  let anchor
  for (let i = 0; i < lines.length; i++) {
    const m = /^([ ]*)['"]?allowFakeIpCidrs['"]?\s*:\s*(.*)$/.exec(lines[i])
    if (!m) { out.push(lines[i]); continue }
    if (held.length) throw Error('多处网段配置，停止处理，请在本机核对')
    const width = m[1].length
    for (let j = out.length - 1; j >= 0; j--) {
      const l = out[j]
      if (!l.trim() || isComment(l)) continue
      if (indentOf(l) < width) { anchor = stripComment(l); break }
    }
    held.push(lines[i])
    if (!m[2] || m[2].startsWith('#')) {
      while (i + 1 < lines.length) {
        const l = lines[i + 1], n = indentOf(l)
        if (l.trim() && n <= width && !(n === width && /^- /.test(l.trim()))) break
        held.push(lines[++i])
      }
    } else if (!/^\[[^\]]*\]\s*(?:#.*)?$/.test(m[2])) throw Error('请核对本机网段写法，未上传')
  }
  const clean = out.join('\n')
  if (out.some(l => !isComment(l) && /allowFakeIpCidrs/i.test(l))) throw Error('检测到无法拆分的本机网段，停止同步')
  return { clean, held, anchor }
}

/**
 * Put the machine-local TUN lines back under the same parent key inside the web-search-free row.
 * Refuses (throws) rather than writing YAML whose structure it cannot guarantee.
 */
export function keepTun(text, held, anchor) {
  if (!held.length) return text
  const want = anchor === undefined ? '  config:' : anchor
  if (!/:$/.test(want)) throw Error('不能安全保留本机网段，已停止写入')
  if (indentOf(held[0]) <= indentOf(want)) throw Error('不能安全保留本机网段，已停止写入')
  const lines = text.split('\n')
  let inSearch = false
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s/.test(lines[i])) inSearch = /^-\s+id:\s*['"]?web-search-free['"]?\s*(#.*)?$/.test(lines[i])
    if (inSearch && stripComment(lines[i]) === want) {
      lines.splice(i + 1, 0, ...held)
      return lines.join('\n')
    }
  }
  throw Error('不能安全保留本机网段，已停止写入')
}

// =========================================================================
// 细粒度 llm-pi-ai 提供方拆分 / 合并（支持只暂缓或单独补回某个本地模型提供方，
// 不影响同一 llm-pi-ai 块内的其他自定义模型提供方）
// =========================================================================

/**
 * 解析一个 `- id: llm-pi-ai` 块里的所有 `providers.<providerId>` 子块。
 */
export function parseLlmProviders(llmBlockText) {
  const lines = String(llmBlockText ?? '').replace(/\r\n/g, '\n').split('\n')
  const providers = []
  let provHeaderIdx = -1
  let provHeaderIndent = -1
  let inlineEmptyProviders = false

  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s+)providers:\s*(\{\s*\}\s*)?(#.*)?$/.exec(lines[i])
    if (m) {
      provHeaderIdx = i
      provHeaderIndent = m[1].length
      inlineEmptyProviders = Boolean(m[2])
      break
    }
  }
  if (provHeaderIdx < 0 || inlineEmptyProviders) {
    return { providers, provHeaderIdx, provHeaderIndent, inlineEmptyProviders, lines }
  }

  let i = provHeaderIdx + 1
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || isComment(line)) { i++; continue }
    const ind = indentOf(line)
    if (ind <= provHeaderIndent) break
    const pm = /^(\s+)['"]?([A-Za-z0-9._-]+)['"]?:\s*(#.*)?$/.exec(line)
    if (!pm) { i++; continue }
    const pIndent = pm[1].length
    const id = pm[2]
    const start = i
    let end = i + 1
    while (end < lines.length) {
      const next = lines[end]
      if (!next.trim() || isComment(next)) { end++; continue }
      if (indentOf(next) <= pIndent) break
      end++
    }
    // 尾部空行与夹在两个提供方之间的顶部注释不归入上一个提供方，防止合并/拆分时注释串位
    while (end > start + 1 && (!lines[end - 1].trim() || (isComment(lines[end - 1]) && indentOf(lines[end - 1]) <= pIndent))) {
      end--
    }
    providers.push({ id, start, end, indent: pIndent, text: lines.slice(start, end).join('\n') })
    i = end
  }
  return { providers, provHeaderIdx, provHeaderIndent, inlineEmptyProviders, lines }
}

/**
 * 从 `- id: llm-pi-ai` 块中移除指定的 providerId 集合，返回 { remainingBlock, removed }。
 * 若该块里不再剩任何提供方且 config 下无其他平级键，remainingBlock 为 null（整块移除）。
 */
export function splitLlmBlockByProviders(llmBlockText, removeIds) {
  const target = new Set(removeIds || [])
  if (!target.size) return { remainingBlock: llmBlockText, removed: [] }
  const { providers, provHeaderIdx, provHeaderIndent, lines } = parseLlmProviders(llmBlockText)
  if (!providers.length) return { remainingBlock: llmBlockText, removed: [] }

  const removed = providers.filter(p => target.has(p.id))
  if (!removed.length) return { remainingBlock: llmBlockText, removed: [] }
  if (removed.length === providers.length) {
    // 检查 config: 下是否还有除 providers: 以外的平级设置键（如 timeout 等）
    const dropRanges = [[provHeaderIdx, providers[providers.length - 1].end]]
    const restLines = lines.filter((_, idx) => !dropRanges.some(([s, e]) => idx >= s && idx < e))
    const hasOtherConfigKeys = restLines.some((l, idx) => {
      if (idx === 0 || !l.trim() || isComment(l)) return false
      if (/^\s*(?:id|name|disabled):\s/.test(l)) return false
      if (/^\s+config:\s*(#.*)?$/.test(l)) return false
      return indentOf(l) >= provHeaderIndent
    })
    return {
      remainingBlock: hasOtherConfigKeys ? restLines.join('\n') : null,
      removed: removed.map(p => ({ id: p.id, snippet: p.text })),
    }
  }

  const dropRanges = removed.map(p => [p.start, p.end])
  const keptLines = lines.filter((_, idx) => !dropRanges.some(([s, e]) => idx >= s && idx < e))
  return {
    remainingBlock: keptLines.join('\n'),
    removed: removed.map(p => ({ id: p.id, snippet: p.text })),
  }
}

/**
 * 把单个 provider 子块包装成独立的 `- id: llm-pi-ai` 块（用于按目录单独补回）。
 */
export function wrapProviderAsLlmBlock(providerSnippet) {
  return `- id: llm-pi-ai\n  config:\n    providers:\n${providerSnippet}`
}

/**
 * 将单个 provider 子块合并进已有的 `- id: llm-pi-ai` 块（同 id 替换，不存在则追加）。
 */
export function mergeProviderIntoLlmBlock(localLlmBlockText, providerId, providerSnippet) {
  const { providers, provHeaderIdx, provHeaderIndent, inlineEmptyProviders, lines } = parseLlmProviders(localLlmBlockText)
  const newLines = providerSnippet.split('\n')
  if (provHeaderIdx < 0) {
    const cfgIdx = lines.findIndex(l => /^\s+config:\s*(#.*)?$/.test(l))
    if (cfgIdx >= 0) {
      const cfgIndent = ' '.repeat(indentOf(lines[cfgIdx]) + 2)
      const out = [...lines.slice(0, cfgIdx + 1), `${cfgIndent}providers:`, ...newLines, ...lines.slice(cfgIdx + 1)]
      return out.join('\n')
    }
    const base = localLlmBlockText.replace(/\n+$/, '')
    return `${base}\n  config:\n    providers:\n${providerSnippet}`
  }
  if (inlineEmptyProviders) {
    const headerPrefix = `${' '.repeat(provHeaderIndent)}providers:`
    const out = [...lines.slice(0, provHeaderIdx), headerPrefix, ...newLines, ...lines.slice(provHeaderIdx + 1)]
    return out.join('\n')
  }
  const existing = providers.find(p => p.id === providerId)
  if (existing) {
    const out = [...lines.slice(0, existing.start), ...newLines, ...lines.slice(existing.end)]
    return out.join('\n')
  }
  const insertAt = providers.length ? providers[providers.length - 1].end : provHeaderIdx + 1
  const out = [...lines.slice(0, insertAt), ...newLines, ...lines.slice(insertAt)]
  return out.join('\n')
}

/**
 * 自动识别某个自定义目录在 cordis.patch.yml 中关联的配置块与本地模型提供方：
 *   1. 任何顶层块中引用了 {{EXTRA:<rule.id>}} -> 关联该块（如 insert:dsh-local-web-toggle）；
 *   2. 若目录包含本地模型特征文件（models_router.ini / slim_config.json / *.gguf 或 id=uncensored-models），
 *      自动关联 llm-pi-ai 中 baseURL 指向 127.0.0.1 / localhost 的提供方（细粒度到 provider:llm-pi-ai/<id>）。
 */
export function detectLinkedBlocks(rule, portablePatchText, { fileRelPaths = [] } = {}) {
  const found = []
  const ruleId = String(rule?.id || '').trim()
  if (!ruleId || !portablePatchText) return found

  const { rows } = parseCordisPatchBlocks(portablePatchText)
  const marker = `{{EXTRA:${ruleId}}}`
  for (const r of rows) {
    if (r.text.includes(marker) || (ruleId==='uncensored-models' && r.key==='insert:preset-local-model')) found.push(r.key)
  }

  const looksLikeLocalModelDir =
    ruleId === 'uncensored-models' ||
    (fileRelPaths || []).some(p => /(?:^|\/)(?:models_router\.ini|slim_config\.json)$/i.test(p) || /\.gguf$/i.test(p))

  if (looksLikeLocalModelDir) {
    const llmRow = rows.find(r => r.key === 'id:llm-pi-ai')
    if (llmRow) {
      const { providers } = parseLlmProviders(llmRow.text)
      for (const p of providers) {
        if (/baseURL:\s*['"]?https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(p.text)) {
          found.push(`provider:llm-pi-ai/${p.id}`)
        }
      }
    }
  }

  return [...new Set(found)]
}

/**
 * 将 cordis.patch.yml 按「本机已映射目录」拆分为可恢复部分与暂缓部分（deferred）。
 * 通用规则：
 *   - 任何块包含未映射的 {{EXTRA:<id>}} -> 整块暂缓；
 *   - 规则声明了 linkedBlocks（如 insert:xxx 或 provider:llm-pi-ai/<id>）且该规则未映射 ->
 *     整块或细粒度提供方暂缓（同一 llm-pi-ai 下的其他提供方不受影响）；
 *   - 兼容旧快照（无 linkedBlocks 字段时）：若 uncensored-models 未映射，仍暂缓 local-uncensored 提供方。
 */
export function splitUnmapped(text, map, rules = []) {
  const extraMap = map || {}
  const unmappedRowKeys = new Set()
  const unmappedLlmProviders = new Set()

  const ruleList = Array.isArray(rules) ? rules : []
  for (const r of ruleList) {
    if (!r?.id || extraMap[r.id]) continue
    for (const link of r.linkedBlocks || []) {
      if (link.startsWith('provider:llm-pi-ai/')) {
        unmappedLlmProviders.add(link.slice('provider:llm-pi-ai/'.length))
      } else if (link) {
        unmappedRowKeys.add(link)
      }
    }
  }
  // 兼容旧版快照（未记录 linkedBlocks）：保留对 uncensored-models -> local-uncensored 的兜底识别
  const hasExplicitModelLinks = ruleList.some(r => r?.id === 'uncensored-models' && Array.isArray(r.linkedBlocks))
  if (!extraMap['uncensored-models'] && !hasExplicitModelLinks) {
    unmappedLlmProviders.add('local-uncensored')
  }

  const { preamble, rows } = parseCordisPatchBlocks(text)
  const kept = []
  const deferred = []

  for (const r of rows) {
    const hasUnmappedPlaceholder = [...r.text.matchAll(/\{\{EXTRA:([^}]+)\}\}/g)].some(m => !extraMap[m[1]])
    const waitingPreset=r.key==='insert:preset-local-model' && !extraMap['uncensored-models'] &&
      (ruleList.some(x=>x.id==='uncensored-models') || /dsh-local-(model-manager|web-toggle)|local-uncensored:/.test(text))
    if (waitingPreset || hasUnmappedPlaceholder || unmappedRowKeys.has(r.key)) {
      deferred.push({ key: r.key, text: r.text })
      continue
    }
    if (r.key === 'id:agent-default-model' && unmappedLlmProviders.size > 0) {
      const prov = /(?:^|\n)\s+provider:\s*['"]?([A-Za-z0-9._-]+)['"]?\s*(?:#.*)?$/m.exec(r.text)?.[1]
      if (prov && unmappedLlmProviders.has(prov)) {
        deferred.push({ key: r.key, text: r.text })
        continue
      }
    }
    if (r.key === 'id:llm-pi-ai' && unmappedLlmProviders.size > 0) {
      const { remainingBlock, removed } = splitLlmBlockByProviders(r.text, unmappedLlmProviders)
      if (removed.length > 0) {
        for (const item of removed) {
          deferred.push({ key: `provider:llm-pi-ai/${item.id}`, text: item.snippet })
        }
        if (remainingBlock) kept.push({ ...r, text: remainingBlock })
        continue
      }
    }
    kept.push(r)
  }

  const body = kept.map(r => r.text).join('\n')
  return {
    text: `${preamble}${body}${body && !body.endsWith('\n') ? '\n' : ''}`,
    deferred,
  }
}

export function skipUnmapped(text, map, rules = []) {
  return splitUnmapped(text, map, rules).text
}

/**
 * 推送时把本机恢复期间暂缓的块/提供方重新拼回待上传的 cordis.patch.yml，
 * 避免没装本地模型的电脑把云端备份里的本地模型配置删掉。
 */
export function appendDeferredBlocks(text, deferred) {
  const entries = Object.entries(deferred || {})
  if (!entries.length) return { content: text, added: [] }

  const { preamble, rows } = parseCordisPatchBlocks(text)
  const presentKeys = new Set(rows.map(r => r.key))
  const outRows = rows.map(r => ({ ...r }))
  const added = []

  for (const [key, snippet] of entries) {
    if (key.startsWith('provider:llm-pi-ai/')) {
      const provId = key.slice('provider:llm-pi-ai/'.length)
      const llmIdx = outRows.findIndex(r => r.key === 'id:llm-pi-ai')
      if (llmIdx >= 0) {
        const { providers } = parseLlmProviders(outRows[llmIdx].text)
        if (!providers.some(p => p.id === provId)) {
          outRows[llmIdx].text = mergeProviderIntoLlmBlock(outRows[llmIdx].text, provId, snippet)
          added.push(key)
        }
      } else {
        outRows.push({ key: 'id:llm-pi-ai', text: wrapProviderAsLlmBlock(snippet) })
        presentKeys.add('id:llm-pi-ai')
        added.push(key)
      }
      continue
    }
    if (!presentKeys.has(key)) {
      outRows.push({ key, text: snippet })
      presentKeys.add(key)
      added.push(key)
    }
  }

  if (!added.length) return { content: text, added: [] }
  const body = outRows.map(r => r.text).join('\n')
  return { content: `${preamble}${body}${body && !body.endsWith('\n') ? '\n' : ''}`, added }
}
