/**
 * 写入前 YAML 合法性检查：
 *   1. 若本机 profile/node_modules 中可解析到 yaml / js-yaml（零新增外部依赖），优先用真实解析器校验；
 *   2. 始终同时运行内置零依赖结构校验（拦截制表符缩进、未闭合引号、空键名、顶层缩进错位、残留占位符等），
 *      确保绝不会把 DSH 读不了的 cordis.patch.yml 写到磁盘。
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
 * 将 Cordis 特有的 `!!js ...` 自定义标签替换为占位字符串，以便标准 YAML 解析器检查语法与缩进结构。
 */
function neutralizeCordisTags(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.replace(/:\s*!!js\s+.*$/, ': "__cordis_js_expr__"').replace(/^(\s*-\s*)!!js\s+.*$/, '$1"__cordis_js_expr__"'))
    .join('\n')
}

/**
 * 零依赖结构校验：专门捕获 cordis.patch.yml 常见的写入破坏形态。
 * @returns {string|null} 错误信息，null 表示通过
 */
export function checkCordisYamlStructure(text) {
  const norm = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (/\{\{EXTRA:[^}]+\}\}/.test(norm)) return '包含未解析的 {{EXTRA:...}} 路径占位符'

  const lines = norm.split('\n')
  let inBlockScalar = false
  let blockIndent = -1
  // 维护当前缩进栈：记录每个缩进层是 mapping 还是 sequence
  const stack = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const leadMatch = /^([ \t]*)/.exec(line)
    const lead = leadMatch ? leadMatch[1] : ''
    const indent = lead.length

    if (inBlockScalar) {
      if (indent > blockIndent) continue
      inBlockScalar = false
      blockIndent = -1
    }

    if (lead.includes('\t')) {
      return `第 ${i + 1} 行缩进包含 Tab 制表符（YAML 不允许用 Tab 缩进）`
    }

    // 顶层（indent === 0）必须是以 `- ` 开头的数组项（cordis.patch.yml 是顶层 YAML 数组）
    if (indent === 0 && !/^-(?:\s|$)/.test(line)) {
      return `第 ${i + 1} 行顶层不是合法的 YAML 列表项：${trimmed.slice(0, 60)}`
    }

    // 弹出比当前更深的缩进层级
    while (stack.length > 0 && stack[stack.length - 1].indent > indent) {
      stack.pop()
    }

    // 检查不合理的缩进跳回（既不是已有缩进层级，又不是列表项下的嵌套）
    if (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (indent > top.indent && top.type === 'scalar') {
        return `第 ${i + 1} 行缩进错位（不能挂在标量值下方）：${trimmed.slice(0, 60)}`
      }
    }

    // 判定当前行是否开启多行块标量（| 或 >）
    const noComment = trimmed.replace(/\s+#.*$/, '')
    if (/(?::\s*|-\s*)[|>][+-]?\d*$/.test(noComment)) {
      inBlockScalar = true
      blockIndent = indent
      stack.push({ indent, type: 'block' })
      continue
    }

    // 简单引号平衡检查（仅限单行纯键值，忽略 !!js）
    if (!/!!js\b/.test(line)) {
      const valMatch = /^[^:#"']+(?::\s+)(.+)$/.exec(trimmed)
      if (valMatch) {
        const val = valMatch[1].trim()
        if ((val.startsWith('"') && !/"(?:\s*#.*)?$/.test(val.slice(1))) ||
            (val.startsWith("'") && !/'(?:\s*#.*)?$/.test(val.slice(1)))) {
          return `第 ${i + 1} 行存在未闭合的字符串引号`
        }
      }
    }

    // 判定当前行类型并压栈
    if (/^-\s/.test(trimmed) || trimmed === '-') {
      const afterDash = trimmed.slice(1).trim()
      if (afterDash && /^[A-Za-z0-9_"'./@-]+\s*:/.test(afterDash)) {
        // 如 `- id: web-search-free`：列表项在 indent，其内部键在 indent + 2
        stack.push({ indent, type: 'seq' })
        stack.push({ indent: indent + 2, type: 'map' })
      } else {
        stack.push({ indent, type: afterDash ? 'scalar' : 'seq' })
      }
    } else if (/^[^:]+:\s*(#.*)?$/.test(trimmed)) {
      stack.push({ indent, type: 'map' })
    } else if (/^[^:]+:\s+.+$/.test(trimmed)) {
      stack.push({ indent, type: 'scalar' })
    } else {
      // 既不是列表项也不是键值对，且不在多行块标量内
      return `第 ${i + 1} 行不是合法的 YAML 键或列表项：${trimmed.slice(0, 60)}`
    }
  }
  return null
}

/**
 * 综合校验 YAML 内容（先跑内置结构检查，再尝试本机真实 YAML 解析器）。
 * @returns {{ ok: boolean, error?: string, parser: 'external'|'builtin' }}
 */
export function validateCordisYaml(text, profileDir = null) {
  const structErr = checkCordisYamlStructure(text)
  if (structErr) return { ok: false, error: structErr, parser: 'builtin' }

  const parse = tryLoadExternalYamlParser(profileDir)
  if (!parse) return { ok: true, parser: 'builtin' }

  try {
    const parsed = parse(neutralizeCordisTags(text))
    if (parsed !== null && parsed !== undefined && !Array.isArray(parsed)) {
      return { ok: false, error: 'cordis.patch.yml 顶层必须是 YAML 数组', parser: 'external' }
    }
    return { ok: true, parser: 'external' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), parser: 'external' }
  }
}
