/**
 * 零依赖解析 pnpm-lock.yaml，为 URL / GitHub 来源插件提取精确提交号与完整性校验值（integrity），
 * 让换机恢复也能锁定原版，不再漂移到上游最新版或被静默替换的同名压缩包。
 */
import fs from 'node:fs'
import path from 'node:path'

export const URL_SPEC_RE = /^(?:github:|git\+https:\/\/|https:\/\/|http:\/\/)/i
const COMMIT_40_RE = /(?:#|\/tar\.gz\/|\/archive\/|@)([0-9a-f]{40})(?:$|[&#/?])/i

function stripQuotes(s) {
  const t = String(s || '').trim()
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1)
  }
  return t
}

/**
 * 从 resolved URL / spec 中提取 40 位 Git commit SHA（若有）。
 */
export function extractCommitSha(str) {
  const m = COMMIT_40_RE.exec(String(str || ''))
  return m ? m[1].toLowerCase() : null
}

/**
 * 从 pnpm-lock.yaml 文本中提取所有 URL/GitHub 依赖的精确锁定信息。
 * 支持 pnpm v9 / v10 / v11 的 importers['.'].dependencies 与 packages 段落。
 *
 * @param {string} lockText pnpm-lock.yaml 原文
 * @param {Record<string, string>} dependencies package.json 的 dependencies
 * @returns {Record<string, { spec: string, resolved: string, commit: string|null, integrity: string|null, tarball: string|null, version: string|null }>}
 */
export function parsePnpmLockPins(lockText, dependencies = {}) {
  const pins = {}
  const urlDeps = Object.entries(dependencies || {}).filter(([, spec]) => URL_SPEC_RE.test(String(spec || '').trim()))
  if (!lockText || urlDeps.length === 0) return pins

  const wanted = new Map(urlDeps.map(([name, spec]) => [name, String(spec).trim()]))
  const lines = String(lockText).replace(/\r\n/g, '\n').split('\n')

  // 1. 解析 importers -> '.' -> dependencies 下的 specifier 与 version（resolved）
  const importerResolved = new Map()
  let section = null
  let inRootImporter = false
  let inImporterDeps = false
  let currentDep = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue
    const indent = line.match(/^ */)[0].length

    if (indent === 0) {
      section = line.replace(/:.*$/, '').trim()
      inRootImporter = false
      inImporterDeps = false
      currentDep = null
      continue
    }

    if (section === 'importers') {
      if (indent === 2) {
        const key = stripQuotes(line.replace(/:.*$/, ''))
        inRootImporter = key === '.'
        inImporterDeps = false
        currentDep = null
      } else if (inRootImporter && indent === 4) {
        const key = stripQuotes(line.replace(/:.*$/, ''))
        inImporterDeps = key === 'dependencies' || key === 'optionalDependencies'
        currentDep = null
      } else if (inImporterDeps && indent === 6) {
        const key = stripQuotes(line.replace(/:.*$/, ''))
        currentDep = wanted.has(key) ? key : null
      } else if (currentDep && indent === 8) {
        const m = /^\s*version:\s*(.+?)\s*$/.exec(line)
        if (m) importerResolved.set(currentDep, stripQuotes(m[1]))
      }
    }
  }

  // 2. 解析 packages 段落中的 resolution（integrity / tarball）与 version
  const pkgMeta = new Map() // key = pkgKey (e.g. name@resolved)
  let inPackages = false
  let curPkgKey = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue
    const indent = line.match(/^ */)[0].length
    if (indent === 0) {
      inPackages = line.replace(/:.*$/, '').trim() === 'packages'
      curPkgKey = null
      continue
    }
    if (!inPackages) continue
    if (indent === 2) {
      // packages 下的键可能是带引号的 'pkg@https://...' 或无引号的 pkg@https://...
      const rawKey = line.trim().replace(/:$/, '')
      curPkgKey = stripQuotes(rawKey)
      continue
    }
    if (!curPkgKey) continue
    if (indent === 4) {
      const resMatch = /^\s*resolution:\s*\{(.+)\}\s*$/.exec(line)
      if (resMatch) {
        const body = resMatch[1]
        const integrity = /(?:^|,)\s*integrity:\s*([^\s,}]+)/.exec(body)?.[1] || null
        const tarball = /(?:^|,)\s*tarball:\s*([^\s,}]+)/.exec(body)?.[1] || null
        const subPath = /(?:^|,)\s*path:\s*([^\s,}]+)/.exec(body)?.[1] || null
        const prev = pkgMeta.get(curPkgKey) || {}
        pkgMeta.set(curPkgKey, {
          ...prev,
          integrity: integrity ? stripQuotes(integrity) : prev.integrity || null,
          tarball: tarball ? stripQuotes(tarball) : prev.tarball || null,
          subPath: subPath ? stripQuotes(subPath) : prev.subPath || null,
        })
      } else {
        const verMatch = /^\s*version:\s*(.+?)\s*$/.exec(line)
        if (verMatch) {
          const prev = pkgMeta.get(curPkgKey) || {}
          pkgMeta.set(curPkgKey, { ...prev, version: stripQuotes(verMatch[1]) })
        }
      }
    }
  }

  for (const [name, spec] of wanted.entries()) {
    const resolved = importerResolved.get(name) || null
    if (!resolved) continue
    const cleanResolved = resolved.replace(/\([^)]*\)$/, '')
    const meta = pkgMeta.get(`${name}@${cleanResolved}`) || pkgMeta.get(`${name}@${resolved}`) || {}
    const commit = extractCommitSha(cleanResolved) || extractCommitSha(meta.tarball) || extractCommitSha(spec)
    const integrity = meta.integrity || null
    if (!commit && !integrity) continue
    pins[name] = {
      spec,
      resolved: cleanResolved,
      commit,
      integrity,
      tarball: meta.tarball || null,
      version: meta.version || null,
    }
  }

  return pins
}

/**
 * 从指定 profileDir 的 pnpm-lock.yaml 读取 URL/GitHub 插件锁定表。
 */
export function readProfileLockPins(profileDir, dependencies = {}) {
  const lockPath = path.join(profileDir, 'pnpm-lock.yaml')
  if (!fs.existsSync(lockPath)) return {}
  try {
    return parsePnpmLockPins(fs.readFileSync(lockPath, 'utf8'), dependencies)
  } catch {
    return {}
  }
}

/**
 * 将锁定记录转为 pnpm add 可直接安装的精确 spec。
 * - github:owner/repo#path:/sub + commit -> github:owner/repo#<commit>&path:/sub（优先）
 *   或直接使用 codeload tarball（已在 pnpm-lock.yaml 验证可安装）。
 * - https://...tgz -> 原 URL（配合 integrity 校验）。
 */
export function buildPinnedInstallSpec(pin) {
  if (!pin) return null
  const spec = String(pin.spec || '').trim()
  const resolved = String(pin.resolved || '').trim()
  if (spec.startsWith('github:') && pin.commit) {
    const [repoPart, hashPart = ''] = spec.slice('github:'.length).split('#')
    const pathParam = hashPart
      .split('&')
      .map(s => s.trim())
      .find(s => s.startsWith('path:'))
    return pathParam
      ? `github:${repoPart}#${pin.commit}&${pathParam}`
      : `github:${repoPart}#${pin.commit}`
  }
  return resolved || spec || null
}
