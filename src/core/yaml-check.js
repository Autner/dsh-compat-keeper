/**
 * 写入前 YAML 合法性检查：
 *   1. 首先拦截未解析的 {{EXTRA:...}} 占位符；
 *   2. 若本机 profile/node_modules 中可解析到 yaml / js-yaml（DSH 宿主自带，零新增外部依赖），
 *      优先使用真实 YAML 解析器校验（支持多行 `!!js |` 块标量、多行数组/字符串、带冒号引号键、空数组 `[]`）；
 *   3. 仅在无外部解析器的纯离线最小环境下回退到保守的零依赖结构校验。
 */
import { createRequire } from 'node:module'
import path from 'node:path'

function tryLoadExternalYamlParser(profileDir) {
  const bases = []
  if (profileDir) bases.push(path.join(profileDir, 'package.json'))
  bases.push(import.meta.url)

  for (const base of bases) {
    try {
      const req = createRequire(base)
      for (const modName of ['yaml', 'js-yaml']) {
        try {
          const mod = req(modName)
          if (typeof mod?.parse === 'function') {
            return text => mod.parse(text, { uniqueKeys: false })
          }
          if (typeof mod?.load === 'function') {
            return text => mod.load(text)
          }
        } catch { /* try next */ }
      }
    } catch { /* ignore */ }
  }
  return null
}

/**
 * 将 Cordis 特有的 `!!js` 标签转为标准 YAML 可解析形态：
 *   - 多行块标量 `key: !!js |` / `- !!js >` -> 保留块标量头 `key: |` / `- >`，使其下方缩进 JS 代码按标准多行字符串解析；
 *   - 单行表达式 `key: !!js expr` -> `key: "__cordis_js_expr__"`。
 */
export function neutralizeCordisTags(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      if (/:\s*!!js\s+[|>][+-]?\d*(?:\s+#.*)?$/.test(line)) {
        return line.replace(/(:\s*)!!js\s+/, '$1')
      }
      if (/^(\s*-\s*)!!js\s+[|>][+-]?\d*(?:\s+#.*)?$/.test(line)) {
        return line.replace(/^(\s*-\s*)!!js\s+/, '$1')
      }
      return line
        .replace(/:\s*!!js\s+.*$/, ': "__cordis_js_expr__"')
        .replace(/^(\s*-\s*)!!js\s+.*$/, '$1"__cordis_js_expr__"')
    })
    .join('\n')
}

function countFlowDelta(s) {
  let delta = 0
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inDouble) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'" && s[i + 1] === "'") { i++; continue }
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '#') break
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '[' || ch === '{') delta++
    else if (ch === ']' || ch === '}') delta--
  }
  return { delta, unclosedQuote: inSingle ? "'" : inDouble ? '"' : null }
}

/**
 * 零依赖保守结构校验（仅在无外部 yaml 解析器时作为兜底，避免对多行流式数组/引号键误报）。
 * @returns {string|null} 错误信息，null 表示通过
 */
export function checkCordisYamlStructure(text) {
  const norm = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (/\{\{EXTRA:[^}]+\}\}/.test(norm)) return '包含未解析的 {{EXTRA:...}} 路径占位符'

  const lines = norm.split('\n')
  let inBlockScalar = false
  let blockIndent = -1
  let flowDepth = 0
  let openMultilineQuote = null
  let sawTopArray = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!openMultilineQuote && !inBlockScalar && trimmed.startsWith('#')) continue

    const lead = /^([ \t]*)/.exec(line)?.[1] || ''
    const indent = lead.length

    if (inBlockScalar) {
      if (indent > blockIndent) continue
      inBlockScalar = false
      blockIndent = -1
    }

    if (openMultilineQuote) {
      const q = openMultilineQuote
      let closed = false
      for (let j = 0; j < line.length; j++) {
        if (q === '"' && line[j] === '\\') { j++; continue }
        if (q === "'" && line[j] === "'" && line[j + 1] === "'") { j++; continue }
        if (line[j] === q) { closed = !closed }
      }
      if (closed) openMultilineQuote = null
      continue
    }

    if (lead.includes('\t')) {
      return `第 ${i + 1} 行缩进包含 Tab 制表符（YAML 不允许用 Tab 缩进）`
    }

    if (flowDepth > 0) {
      const { delta } = countFlowDelta(trimmed)
      flowDepth = Math.max(0, flowDepth + delta)
      continue
    }

    if (indent === 0) {
      if (trimmed === '[]' || /^\[.*\]\s*(?:#.*)?$/.test(trimmed)) {
        sawTopArray = true
        continue
      }
      if (trimmed.startsWith('[')) {
        sawTopArray = true
        const { delta } = countFlowDelta(trimmed)
        flowDepth = Math.max(0, delta)
        continue
      }
      if (!/^-(?:\s|$)/.test(line)) {
        return `第 ${i + 1} 行顶层不是合法的 YAML 列表项：${trimmed.slice(0, 60)}`
      }
      sawTopArray = true
    }

    const noComment = trimmed.replace(/\s+#.*$/, '')
    if (/(?::\s*(?:!!js\s+)?|-\s*(?:!!js\s+)?)[|>][+-]?\d*$/.test(noComment)) {
      inBlockScalar = true
      // 若是 `- content: |`，其同级兄弟键缩进在 indent + 2，块内容必须 > indent + 2；但若仅 `- |`，块内容只需 > indent
      blockIndent = /^-\s+[^|>-]+:\s*(?:!!js\s+)?[|>]/.test(noComment) ? indent + 2 : indent
      continue
    }

    if (!/!!js\b/.test(line)) {
      const { delta, unclosedQuote } = countFlowDelta(trimmed)
      if (delta > 0) {
        flowDepth += delta
        continue
      }
      if (unclosedQuote) {
        openMultilineQuote = unclosedQuote
        continue
      }
    }

    // 既不是列表项、也不是合法键值（支持带引号且内部含冒号的键名，如 "std:timer": true），也不是多行普通标量续行
    const isListItem = /^-(?:\s|$)/.test(trimmed)
    const isKeyVal = /^(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|'')+'|[^:#"']+):(?:\s|$)/.test(trimmed)
    if (!isListItem && !isKeyVal && indent === 0) {
      return `第 ${i + 1} 行不是合法的 YAML 键或列表项：${trimmed.slice(0, 60)}`
    }
  }

  if (openMultilineQuote) return '存在未闭合的字符串引号'
  if (flowDepth > 0) return '存在未闭合的流式括号 ([] 或 {})'
  void sawTopArray
  return null
}

/**
 * 综合校验 YAML 内容（优先使用真实 YAML 解析器，无外部解析器时回落内置保守检查）。
 * @returns {{ ok: boolean, error?: string, parser: 'external'|'builtin' }}
 */
export function validateCordisYaml(text, profileDir = null) {
  const norm = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (/\{\{EXTRA:[^}]+\}\}/.test(norm)) {
    return { ok: false, error: '包含未解析的 {{EXTRA:...}} 路径占位符', parser: 'builtin' }
  }

  const parse = tryLoadExternalYamlParser(profileDir)
  if (parse) {
    try {
      const parsed = parse(neutralizeCordisTags(norm))
      if (parsed !== null && parsed !== undefined && !Array.isArray(parsed)) {
        return { ok: false, error: 'cordis.patch.yml 顶层必须是 YAML 数组', parser: 'external' }
      }
      return { ok: true, parser: 'external' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), parser: 'external' }
    }
  }

  const structErr = checkCordisYamlStructure(norm)
  if (structErr) return { ok: false, error: structErr, parser: 'builtin' }
  return { ok: true, parser: 'builtin' }
}
