/**
 * 零依赖 ASAR 只读解析器 —— 直接读取本机当前安装的 DeepSeek Harness app.asar
 * 获取精确 DSH 运行时版本号与内置 @deepseek-ai/* 模块和子路径导出表。
 */
import fs from 'node:fs'
import path from 'node:path'

export function detectAsarPath(explicitPath) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath

  const candidates = []

  // 1. 从当前进程 argv / execPath 自动反推（Desktop Electron Host）
  for (const arg of [process.execPath, ...(process.argv || [])]) {
    if (typeof arg !== 'string') continue
    const idx = arg.toLowerCase().indexOf('app.asar')
    if (idx !== -1) {
      candidates.push(arg.slice(0, idx + 'app.asar'.length))
    }
    if (arg.toLowerCase().endsWith('deepseek harness.exe')) {
      candidates.push(path.join(path.dirname(arg), 'resources', 'app.asar'))
    }
  }

  // 2. 常见默认安装路径（Windows / macOS / Linux）
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
  } else {
    candidates.push('/opt/DeepSeek Harness/resources/app.asar')
    candidates.push('/usr/lib/deepseek-harness/resources/app.asar')
  }

  for (const c of candidates) {
    try {
      if (!c || !fs.existsSync(c)) continue
      const st = fs.statSync(c)
      // 在 Electron 进程内，app.asar 会被虚拟文件系统映射为目录 (isDirectory() === true)
      if (st.isFile() || st.isDirectory()) return c
    } catch { /* ignore */ }
  }
  return null
}

function inspectViaVirtualDirectory(asarPath) {
  const dshPkgPath = path.join(asarPath, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!fs.existsSync(dshPkgPath)) {
    return {
      ok: false,
      error: 'app.asar 中未找到预期路径 dsh/node_modules/@deepseek-ai/dsh/package.json（DSH 打包结构可能已发生重大变更）',
      asarPath,
    }
  }
  const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, 'utf8'))
  const appPkgPath = path.join(asarPath, 'package.json')
  const appPkg = fs.existsSync(appPkgPath) ? JSON.parse(fs.readFileSync(appPkgPath, 'utf8')) : {}
  const runtimeVersion = dshPkg.version || appPkg.version || null
  if (!runtimeVersion) {
    return { ok: false, error: '无法从 app.asar 解析当前 DSH 版本号', asarPath }
  }

  const scopeDir = path.join(asarPath, 'dsh', 'node_modules', '@deepseek-ai')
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
    asarPath,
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

export function inspectDshRuntime(explicitAsarPath) {
  const asarPath = detectAsarPath(explicitAsarPath)
  if (!asarPath) {
    return { ok: false, error: '未找到 DeepSeek Harness 的 app.asar 安装文件', asarPath: null }
  }

  // 在 Electron 宿主内，app.asar 被当作虚拟目录读取，直接用目录模式（更快且不会触发 openSync 报错）
  try {
    if (fs.statSync(asarPath).isDirectory()) {
      return inspectViaVirtualDirectory(asarPath)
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
