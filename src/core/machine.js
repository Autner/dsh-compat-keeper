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
  // Comments may mention the key; only real settings must be gone.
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

const needsUnmapped = (blockText, map) =>
  [...blockText.matchAll(/\{\{EXTRA:([^}]+)\}\}/g)].some(m => !map[m[1]]) ||
  (!map['uncensored-models'] && /(?:^|\n)\s*local-uncensored:\s*(?:\n|$)/.test(blockText))

/**
 * Split top-level rows into those restorable on this machine and those that depend on a
 * directory the user has not mapped (deferred). Leading comments travel with their row.
 */
export function splitUnmapped(text, map) {
  const { preamble, rows } = parseCordisPatchBlocks(text)
  const kept = [], deferred = []
  for (const r of rows) (needsUnmapped(r.text, map) ? deferred : kept).push(r)
  const body = kept.map(r => r.text).join('\n')
  return {
    text: `${preamble}${body}${body && !body.endsWith('\n') ? '\n' : ''}`,
    deferred: deferred.map(r => ({ key: r.key, text: r.text })),
  }
}
export function skipUnmapped(text, map) {
  return splitUnmapped(text, map).text
}

/**
 * Re-attach rows this machine deferred at restore time (e.g. the local-model interface on a
 * laptop without models) so a later push from this machine does not drop them from the backup.
 */
export function appendDeferredBlocks(text, deferred) {
  const present = new Set(parseCordisPatchBlocks(text).rows.map(r => r.key))
  const missing = Object.entries(deferred || {}).filter(([key]) => !present.has(key))
  if (!missing.length) return { content: text, added: [] }
  const base = text && !text.endsWith('\n') ? text + '\n' : text
  return { content: base + missing.map(([, t]) => t).join('\n') + '\n', added: missing.map(([k]) => k) }
}
