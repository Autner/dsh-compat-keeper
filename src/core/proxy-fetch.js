/**
 * 零依赖代理感知 HTTPS 请求（专为 GitHub API 设计）
 *
 * DSH 桌面端宿主的 Node fetch 默认忽略 Windows 系统代理（注册表 Internet Settings）。
 * 本模块按 NO_PROXY → 环境变量 (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY) → Windows 系统代理
 * 自动探测 HTTP/HTTPS 代理并走原生 CONNECT + TLS 隧道；无代理时直接回落全局 fetch。
 */
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

const ENV_PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']
const WIN_INET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const PROXY_TIMEOUT_MS = 15000
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

let winProxyCache = null

function normalizeProxyUrl(raw) {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (!text) return null
  if (!text.includes('://')) text = `http://${text}`
  try {
    const u = new URL(text)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (!u.hostname) return null
    return u.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function isProxyBypassed(targetUrl, env = process.env) {
  const raw = env.NO_PROXY ?? env.no_proxy ?? ''
  if (typeof raw !== 'string' || !raw.trim()) return false
  let host
  try {
    host = new URL(targetUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  for (const part of raw.split(',')) {
    let entry = part.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    if (!entry.startsWith('[') && entry.includes(':')) entry = entry.slice(0, entry.lastIndexOf(':'))
    if (entry.startsWith('.')) {
      if (host === entry.slice(1) || host.endsWith(entry)) return true
    } else if (host === entry || host.endsWith(`.${entry}`)) {
      return true
    }
  }
  return false
}

export function parseWindowsProxyRegistry(output) {
  if (typeof output !== 'string') return null
  const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output)
  if (!enabled || Number.parseInt(enabled[1], 16) === 0) return null
  const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(output)
  if (!server) return null
  const raw = server[1].trim()
  let candidate = raw
  if (raw.includes('=')) {
    const map = {}
    for (const seg of raw.split(';')) {
      const idx = seg.indexOf('=')
      if (idx > 0) map[seg.slice(0, idx).trim().toLowerCase()] = seg.slice(idx + 1).trim()
    }
    candidate = map.https ?? map.http ?? ''
  }
  return normalizeProxyUrl(candidate)
}

function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return null
  if (winProxyCache && Date.now() < winProxyCache.expiresAt) return winProxyCache.value
  let value = null
  try {
    const out = execFileSync('reg', ['query', WIN_INET_KEY], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    value = parseWindowsProxyRegistry(out)
  } catch {
    value = null
  }
  winProxyCache = { value, expiresAt: Date.now() + 30000 }
  return value
}

export function clearWindowsProxyCache() {
  winProxyCache = null
}

export function resolveHttpsProxy(targetUrl = 'https://api.github.com', env = process.env) {
  if (isProxyBypassed(targetUrl, env)) return null
  for (const key of ENV_PROXY_KEYS) {
    const normalized = normalizeProxyUrl(env[key])
    if (normalized) return normalized
  }
  return detectWindowsSystemProxy()
}

function openConnectTunnel(proxyStr, target, signal) {
  return new Promise((resolve, reject) => {
    const proxyUrl = new URL(proxyStr)
    const isHttpsProxy = proxyUrl.protocol === 'https:'
    const transport = isHttpsProxy ? https : http
    const port = target.port || '443'
    const headers = { Host: `${target.hostname}:${port}` }
    if (proxyUrl.username || proxyUrl.password) {
      const cred = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(cred).toString('base64')}`
    }
    let settled = false
    const req = transport.request({
      hostname: proxyUrl.hostname,
      port: proxyUrl.port ? Number(proxyUrl.port) : (isHttpsProxy ? 443 : 80),
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers,
      timeout: PROXY_TIMEOUT_MS,
    })
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      req.removeAllListeners('timeout')
      req.setTimeout(0)
    }
    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      req.destroy()
      reject(err)
    }
    const onAbort = () => fail(new Error('请求已超时或中止'))
    if (signal?.aborted) return fail(new Error('请求已超时或中止'))
    signal?.addEventListener('abort', onAbort, { once: true })
    req.once('timeout', () => fail(new Error('连接系统代理超时')))
    req.once('error', fail)
    req.once('connect', (res, socket, head) => {
      if (settled) { socket.destroy(); return }
      if (res.statusCode !== 200) {
        socket.destroy()
        return fail(new Error(`系统代理 CONNECT 失败 (HTTP ${res.statusCode})`))
      }
      settled = true
      cleanup()
      if (head && head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    req.end()
  })
}

function upgradeToTls(tunnelSocket, target, signal) {
  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({
      socket: tunnelSocket,
      servername: target.hostname,
      ALPNProtocols: ['http/1.1'],
    })
    let settled = false
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      tlsSock.destroy()
      reject(err)
    }
    const onAbort = () => fail(new Error('TLS 握手已中止'))
    if (signal?.aborted) return fail(new Error('TLS 握手已中止'))
    signal?.addEventListener('abort', onAbort, { once: true })
    tlsSock.once('error', fail)
    tlsSock.once('secureConnect', () => {
      if (settled) return
      settled = true
      cleanup()
      tlsSock.removeListener('error', fail)
      resolve(tlsSock)
    })
  })
}

export function sendOverSocket(target, socket, init, signal) {
  return new Promise((resolve, reject) => {
    const method = (init.method || 'GET').toUpperCase()
    const headers = { ...(init.headers || {}) }
    let bodyBuf = null
    if (typeof init.body === 'string') bodyBuf = Buffer.from(init.body, 'utf8')
    else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body)
    if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.length)
    }
    let settled = false
    let req
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      try { req?.destroy() } catch { /* ignore */ }
      socket.destroy()
      reject(err)
    }
    const onAbort = () => fail(new Error('请求已中止'))
    if (signal?.aborted) return fail(new Error('请求已中止'))
    signal?.addEventListener('abort', onAbort, { once: true })

    req = https.request({
      hostname: target.hostname,
      port: target.port ? Number(target.port) : 443,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      // No agent: with an agent (even agent:false) Node ignores createConnection and dials directly,
      // silently bypassing the proxy tunnel we just opened.
      createConnection: () => socket,
    }, res => {
      const chunks = []
      let total = 0
      res.on('data', chunk => {
        total += chunk.length
        if (total > MAX_RESPONSE_BYTES) return fail(new Error('GitHub 响应体积超出限制'))
        chunks.push(chunk)
      })
      res.once('error', fail)
      res.once('end', () => {
        if (settled) return
        settled = true
        cleanup()
        const h = new Headers()
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (Array.isArray(v)) v.forEach(item => h.append(k, item))
          else if (v !== undefined) h.append(k, String(v))
        }
        resolve(new Response(Buffer.concat(chunks), {
          status: res.statusCode || 502,
          statusText: res.statusMessage || '',
          headers: h,
        }))
      })
    })
    req.once('error', fail)
    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}

export async function proxyFetch(url, init = {}, { fetchImpl = fetch } = {}) {
  if (fetchImpl !== fetch) return fetchImpl(url, init)
  const proxy = resolveHttpsProxy(url)
  if (!proxy) return fetchImpl(url, init)
  const target = new URL(url)
  if (target.protocol !== 'https:') return fetchImpl(url, init)
  const tunnel = await openConnectTunnel(proxy, target, init.signal)
  const socket = await upgradeToTls(tunnel, target, init.signal)
  return sendOverSocket(target, socket, init, init.signal)
}
