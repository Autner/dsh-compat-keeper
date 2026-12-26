/**
 * 零依赖 SemVer 解析与区间匹配（对齐 DSH 的 includePrerelease: true 语义）
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

export function parseSemver(input) {
  if (typeof input !== 'string') return null
  const m = input.trim().match(SEMVER_RE)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [],
    build: m[5] ? m[5].split('.') : [],
    raw: input.trim(),
  }
}

export function isExactSemver(input) {
  const p = parseSemver(input)
  if (!p) return false
  const core = `${p.major}.${p.minor}.${p.patch}`
  const pre = p.prerelease.length ? `-${p.prerelease.join('.')}` : ''
  const build = p.build.length ? `+${p.build.join('.')}` : ''
  return input === `${core}${pre}${build}`
}

export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a
  const pb = typeof b === 'string' ? parseSemver(b) : b
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const av = aPre[i]
    const bv = bPre[i]
    if (av === bv) continue
    const aNum = typeof av === 'number'
    const bNum = typeof bv === 'number'
    if (aNum && bNum) return av - bv
    if (aNum) return -1
    if (bNum) return 1
    return String(av).localeCompare(String(bv))
  }
  return 0
}

function parsePartial(str) {
  const cleaned = str.trim().replace(/^v/, '')
  const full = parseSemver(cleaned)
  if (full) return full
  const parts = cleaned.split('.')
  const major = parts[0] && /^\d+$/.test(parts[0]) ? Number(parts[0]) : 0
  const minor = parts[1] && /^\d+$/.test(parts[1]) ? Number(parts[1]) : 0
  const patch = parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : 0
  return { major, minor, patch, prerelease: [], build: [] }
}

function matchComparator(ver, comp) {
  const token = comp.trim()
  if (!token || token === '*' || token === 'x' || token === 'X') return true

  if (token.startsWith('^')) {
    const base = parsePartial(token.slice(1))
    if (compareSemver(ver, base) < 0) return false
    let upper
    if (base.major > 0) upper = { major: base.major + 1, minor: 0, patch: 0, prerelease: [0] }
    else if (base.minor > 0) upper = { major: 0, minor: base.minor + 1, patch: 0, prerelease: [0] }
    else upper = { major: 0, minor: 0, patch: base.patch + 1, prerelease: [0] }
    return compareSemver(ver, upper) < 0
  }

  if (token.startsWith('~')) {
    const base = parsePartial(token.slice(1))
    if (compareSemver(ver, base) < 0) return false
    const upper = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [0] }
    return compareSemver(ver, upper) < 0
  }

  const m = token.match(/^(>=|<=|>|<|=)\s*(.+)$/)
  if (m) {
    const [, op, targetStr] = m
    const target = parsePartial(targetStr)
    const cmp = compareSemver(ver, target)
    if (op === '>=') return cmp >= 0
    if (op === '<=') return cmp <= 0
    if (op === '>') return cmp > 0
    if (op === '<') return cmp < 0
    if (op === '=') return cmp === 0
  }

  const exact = parseSemver(token)
  if (exact) return compareSemver(ver, exact) === 0
  return false
}

/**
 * 匹配 DSH `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`
 */
export function satisfiesRange(versionStr, rangeStr) {
  if (typeof rangeStr !== 'string' || rangeStr.trim() === '') return false
  const ver = parseSemver(versionStr)
  if (!ver) return false

  const trimmed = rangeStr.trim()
  if (['*', 'workspace:*', 'workspace:^', 'workspace:~'].includes(trimmed)) return true

  const orParts = trimmed.split('||')
  for (const part of orParts) {
    const clause = part.trim()
    if (!clause) continue
    // 支持连字符区间 "a - b"
    const hyphen = clause.match(/^([^\s]+)\s+-\s+([^\s]+)$/)
    if (hyphen) {
      if (matchComparator(ver, `>=${hyphen[1]}`) && matchComparator(ver, `<=${hyphen[2]}`)) return true
      continue
    }
    // 合并操作符与版本号间的空格（如 ">= 0.3.0"）
    const normalized = clause.replace(/(>=|<=|>|<|=)\s+/g, '$1')
    const tokens = normalized.split(/\s+/).filter(Boolean)
    if (tokens.length > 0 && tokens.every(tok => matchComparator(ver, tok))) {
      return true
    }
  }
  return false
}

/**
 * 与 DSH `dsh-app-boot` 完全一致的版本需求评估
 */
export function evaluateUnmetRequirements(manifest, runtimeVersion) {
  if (!manifest || typeof manifest !== 'object') return {}
  const engines = manifest.engines && typeof manifest.engines === 'object' ? manifest.engines : {}
  if (Object.hasOwn(engines, 'dsh') && typeof engines.dsh === 'string') {
    return satisfiesRange(runtimeVersion, engines.dsh) ? {} : { 'engines.dsh': engines.dsh }
  }
  const peers = manifest.peerDependencies && typeof manifest.peerDependencies === 'object' ? manifest.peerDependencies : {}
  const unmet = {}
  for (const [name, range] of Object.entries(peers)) {
    if (typeof range !== 'string') continue
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    if (!satisfiesRange(runtimeVersion, range)) {
      unmet[name] = range
    }
  }
  return unmet
}
