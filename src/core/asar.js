/**
 * 零依赖 DSH 运行时只读解析器 —— 直接读取本机当前安装的 DeepSeek Harness
 * `resources/app.asar`（打包态）或 `resources/app`（解包目录态，如部分桌面构建或
 * `dsh-builtin-browser` 等桌面桥接插件解包后的布局），
 * 获取精确 DSH 运行时版本号与内置 @deepseek-ai/* 模块和子路径导出表。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function pushResourcesRuntimeCandidates(candidates, resourcesDir) {
  if (!resourcesDir) return
  // 与 Electron 加载优先级一致：存在 app.asar 时优先读取，不存在时回退到解包后的 resources/app 目录
  candidates.push(path.join(resourcesDir, 'app.asar'))
  candidates.push(path.join(resourcesDir, 'app'))
}

function isAsarPath(targetPath) {
  return typeof targetPath === 'string' && path.basename(targetPath).toLowerCase() === 'app.asar'
}

function isValidRuntimeCandidate(candidate) {
  try {
    if (!candidate || !fs.existsSync(candidate)) return false
    const st = fs.statSync(candidate)
    if (st.isFile()) return true
    if (!st.isDirectory()) return false
    // 在 Electron 进程内，app.asar 会被虚拟文件系统映射为目录 (isDirectory() === true)
    if (isAsarPath(candidate)) return true
    // 解包目录 resources/app 至少应包含 package.json 或 DSH 运行时清单，避免误命中空目录
    return (
      fs.existsSync(path.join(candidate, 'package.json')) ||
      fs.existsSync(path.join(candidate, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    )
  } catch {
    return false
  }
}

export function detectAsarPath(
  explicitPath,
  {
    execPath = process.execPath,
    argv = process.argv,
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
  } = {}
) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath

  const candidates = []
  const args = [execPath, ...(argv || [])].filter(a => typeof a === 'string' && a.length > 0)

  // 1a. 优先从当前进程 argv 反推宿主实际加载的运行时根路径（精确区分 app.asar 与解包后的 resources/app）
  for (const rawArg of args) {
    const arg = rawArg.startsWith('--app-path=') ? rawArg.slice('--app-path='.length) : rawArg
    // 精确匹配路径段 app.asar，避免误把 app.asar.unpacked 截断为不存在的 app.asar
    const asarMatch = arg.match(/(?:^|[\\/])app\.asar(?=$|[\\/])/i)
    if (asarMatch) {
      candidates.push(arg.slice(0, asarMatch.index + asarMatch[0].length))
      continue
    }
    const unpackedMatch = arg.match(/(?:^|[\\/])resources[\\/]app(?=$|[\\/])/i)
    if (unpackedMatch) {
      candidates.push(arg.slice(0, unpackedMatch.index + unpackedMatch[0].length))
      continue
    }
    const dshModMatch = arg.match(/[\\/]dsh[\\/]node_modules[\\/]@deepseek-ai(?:$|[\\/])/i)
    if (dshModMatch && dshModMatch.index > 0) {
      candidates.push(arg.slice(0, dshModMatch.index))
    }
  }

  // 1b. 从可执行文件路径反推 resources/{app.asar, app}
  for (const arg of args) {
    const lower = arg.toLowerCase()
    if (lower.endsWith('deepseek harness.exe') || lower.endsWith('/deepseek-harness') || lower.endsWith('\\deepseek-harness')) {
      pushResourcesRuntimeCandidates(candidates, path.join(path.dirname(arg), 'resources'))
    }
    const macAppIdx = lower.indexOf('.app/contents/macos/')
    if (macAppIdx !== -1 && lower.includes('deepseek harness')) {
      pushResourcesRuntimeCandidates(candidates, path.join(arg.slice(0, macAppIdx + 4), 'Contents', 'Resources'))
    }
  }

  // 2. 常见默认安装路径（Windows / macOS / Linux），均按 app.asar -> app 顺序探测
  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || ''
    if (localAppData) {
      pushResourcesRuntimeCandidates(candidates, path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources'))
    }
  } else if (platform === 'darwin') {
    pushResourcesRuntimeCandidates(candidates, '/Applications/DeepSeek Harness.app/Contents/Resources')
    if (homedir) {
      pushResourcesRuntimeCandidates(candidates, path.join(homedir, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources'))
    }
  } else {
    pushResourcesRuntimeCandidates(candidates, '/opt/DeepSeek Harness/resources')
    pushResourcesRuntimeCandidates(candidates, '/usr/lib/deepseek-harness/resources')
  }

  const seen = new Set()
  for (const c of candidates) {
    if (!c) continue
    const key = platform === 'win32' ? c.toLowerCase() : c
    if (seen.has(key)) continue
    seen.add(key)
    if (isValidRuntimeCandidate(c)) return c
  }
  return null
}

function inspectViaDirectory(appPath) {
  const layout = isAsarPath(appPath) ? 'asar' : 'unpacked'
  const label = layout === 'asar' ? 'app.asar' : `解包目录 (${path.basename(appPath)})`
  const dshPkgPath = path.join(appPath, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!fs.existsSync(dshPkgPath)) {
    return {
      ok: false,
      error: `${label} 中未找到预期路径 dsh/node_modules/@deepseek-ai/dsh/package.json（DSH 打包结构可能已发生重大变更）`,
      asarPath: appPath,
      layout,
    }
  }
  const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, 'utf8'))
  const appPkgPath = path.join(appPath, 'package.json')
  const appPkg = fs.existsSync(appPkgPath) ? JSON.parse(fs.readFileSync(appPkgPath, 'utf8')) : {}
  const runtimeVersion = dshPkg.version || appPkg.version || null
  if (!runtimeVersion) {
    return { ok: false, error: `无法从 ${label} 解析当前 DSH 版本号`, asarPath: appPath, layout }
  }

  const scopeDir = path.join(appPath, 'dsh', 'node_modules', '@deepseek-ai')
  const builtinPackages = new Map()
  if (fs.existsSync(scopeDir)) {
    for (const ent of fs.readdirSync(scopeDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const pkgName = `@deepseek-ai/${ent.name}`
      const pJson = path.join(scopeDir, ent.name, 'package.json')
      try {
        if (!fs.existsSync(pJson)) continue
        const meta = JSON.parse(fs.readFileSync(pJson, 'utf8'))
        const subpaths = new Set(['.'])
        if (meta.exports && typeof meta.exports === 'object') {
          for (const key of Object.keys(meta.exports)) {
            if (key.startsWith('./')) subpaths.add(key)
          }
        }
        builtinPackages.set(pkgName, { version: meta.version || runtimeVersion, subpaths })
      } catch {
        builtinPackages.set(pkgName, { version: runtimeVersion, subpaths: new Set(['.']) })
      }
    }
  }

  return {
    ok: true,
    asarPath: appPath,
    layout,
    runtimeVersion,
    desktopVersion: appPkg.version || runtimeVersion,
    builtinCount: builtinPackages.size,
    builtinPackages,
  }
}

function walkAsarTree(node, prefix = '', out = []) {
  if (!node || !node.files) return out
  for (const [k, v] of Object.entries(node.files)) {
    const full = prefix ? `${prefix}/${k}` : k
    if (v.files) walkAsarTree(v, full, out)
    else out.push({ path: full, size: v.size, offset: v.offset, unpacked: Boolean(v.unpacked) })
  }
  return out
}

export function inspectDshRuntime(explicitAsarPath, detectOptions) {
  const asarPath = detectAsarPath(explicitAsarPath, detectOptions)
  if (!asarPath) {
    return { ok: false, error: '未找到 DeepSeek Harness 的 app.asar 或解包后的 resources/app 安装目录', asarPath: null }
  }

  // 在 Electron 宿主内（app.asar 虚拟目录）或解包目录（resources/app）下，直接用目录模式读取
  try {
    if (fs.statSync(asarPath).isDirectory()) {
      return inspectViaDirectory(asarPath)
    }
  } catch { /* fall through to binary reader */ }

  let fd
  try {
    fd = fs.openSync(asarPath, 'r')
    const hdr = Buffer.alloc(16)
    fs.readSync(fd, hdr, 0, 16, 0)
    const headerSize = hdr.readUInt32LE(4)
    const jsonSize = hdr.readUInt32LE(12)
    if (jsonSize <= 0 || jsonSize > 64 * 1024 * 1024) {
      return { ok: false, error: `app.asar 头信息异常 (jsonSize=${jsonSize})`, asarPath }
    }
    const jsonBuf = Buffer.alloc(jsonSize)
    fs.readSync(fd, jsonBuf, 0, jsonSize, 16)
    const headerEnd = 8 + headerSize
    const tree = JSON.parse(jsonBuf.toString('utf8'))
    const files = walkAsarTree(tree)

    const readEntry = entry => {
      if (!entry || entry.unpacked) return null
      const buf = Buffer.alloc(entry.size)
      fs.readSync(fd, buf, 0, entry.size, headerEnd + Number(entry.offset))
      return buf.toString('utf8')
    }

    const dshPkgEntry = files.find(f => f.path === 'dsh/node_modules/@deepseek-ai/dsh/package.json')
    const appPkgEntry = files.find(f => f.path === 'package.json')
    if (!dshPkgEntry) {
      return {
        ok: false,
        error: 'app.asar 中未找到预期路径 dsh/node_modules/@deepseek-ai/dsh/package.json（DSH 打包结构可能已发生重大变更）',
        asarPath,
      }
    }

    const dshPkg = JSON.parse(readEntry(dshPkgEntry) || '{}')
    const appPkg = appPkgEntry ? JSON.parse(readEntry(appPkgEntry) || '{}') : {}
    const runtimeVersion = dshPkg.version || appPkg.version || null
    if (!runtimeVersion) {
      return { ok: false, error: '无法从 app.asar 解析当前 DSH 版本号', asarPath }
    }

    // 收集全部内置包及其导出子路径
    const builtinPackages = new Map()
    for (const f of files) {
      const m = f.path.match(/^dsh\/node_modules\/(@[^/]+\/[^/]+|[^/]+)\/package\.json$/)
      if (!m) continue
      const pkgName = m[1]
      if (!pkgName.startsWith('@deepseek-ai/')) continue
      try {
        const meta = JSON.parse(readEntry(f) || '{}')
        const subpaths = new Set(['.'])
        if (meta.exports && typeof meta.exports === 'object') {
          for (const key of Object.keys(meta.exports)) {
            if (key.startsWith('./')) subpaths.add(key)
          }
        }
        builtinPackages.set(pkgName, {
          version: meta.version || runtimeVersion,
          subpaths,
        })
      } catch {
        builtinPackages.set(pkgName, { version: runtimeVersion, subpaths: new Set(['.']) })
      }
    }

    return {
      ok: true,
      asarPath,
      layout: 'asar',
      runtimeVersion,
      desktopVersion: appPkg.version || runtimeVersion,
      builtinCount: builtinPackages.size,
      builtinPackages,
    }
  } catch (err) {
    return {
      ok: false,
      error: `读取 app.asar 失败：${err instanceof Error ? err.message : String(err)}`,
      asarPath,
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * 检查某个内置模块（支持子路径，如 @deepseek-ai/dsh-plugin-manager/tools）是否存在于当前 app.asar
 */
export function hasBuiltinSpecifier(builtinPackages, specifier) {
  if (!specifier || !specifier.startsWith('@deepseek-ai/')) return true
  const parts = specifier.split('/')
  const pkgName = `${parts[0]}/${parts[1]}`
  const info = builtinPackages.get(pkgName)
  if (!info) return false
  if (parts.length <= 2) return true
  const subpath = './' + parts.slice(2).join('/')
  if (info.subpaths.has(subpath)) return true
  // 支持通配导出如 "./*" 或 "./locale/*"
  for (const exp of info.subpaths) {
    if (exp.includes('*')) {
      const prefix = exp.split('*')[0]
      if (subpath.startsWith(prefix)) return true
    }
  }
  return false
}
