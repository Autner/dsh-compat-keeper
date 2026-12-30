/**
 * 宿主 HTTP 路由注册（挂载在同源 /api/plugin-guard/* 下）
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  buildPluginBrief,
  dismissRollbackRecord,
  generatePluginsJson,
  generatePluginsMarkdown,
  isValidInstallSpec,
  isValidNpmPackageName,
  parsePluginsManifest,
  pausePluginManual,
  recordRuntimeError,
  resumePluginManual,
  runFullAudit,
} from '../core/checker.js'
import {
  DEFAULT_PRIVATE_REPO,
  ensurePrivatePluginsRepo,
  openGithubUrlInBrowser,
  pollGithubDeviceFlow,
  pullPluginsMdFromGithub,
  pushPluginsMdToGithub,
  startGithubDeviceFlow,
  verifyGithubToken,
} from '../core/github.js'
import {
  checkCrossVersionUpdates,
  getRestoreJobStatus,
  installSinglePlugin,
  startBatchCrossUpdateJob,
  startBatchRestoreJob,
  updatePluginToVersion,
} from '../core/installer.js'
import { runSelfCheck } from '../core/selfcheck.js'
import {
  clearGithubAuth,
  loadGithubAuth,
  loadGuardSettings,
  loadGuardState,
  readJsonSafe,
  saveGithubAuth,
  saveGuardSettings,
} from '../core/storage.js'
import { scheduleDesktopRestart } from './restart.js'

export const ROUTE_PREFIX = '/api/plugin-guard'
export const GUARD_REQUEST_HEADER = 'x-dsh-plugin-guard'
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: HEADERS })
const ok = value => json({ ok: true, value })
const fail = (code, message, status = 200) => json({ ok: false, error: { code, message } }, status)

function getHeader(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) || '').trim()
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v || '').trim()
  }
  return ''
}

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().trim()
  if (!h) return false
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    const ip = end > 0 ? h.slice(1, end) : h
    return ip === '::1' || ip === '0:0:0:0:0:0:0:1'
  }
  const hostname = h.split(':')[0]
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost')
}

/**
 * 同源 / DSH 前端访问控制，防止浏览器中打开的第三方网页跨站调用本插件宿主 API。
 */
export function verifyRequestAccess(request, { requireLoopback = false } = {}) {
  const headers = request?.headers
  let reqHost = getHeader(headers, 'host')
  if (!reqHost && request?.url) {
    try {
      reqHost = new URL(request.url, 'http://localhost').host
    } catch { /* ignore */ }
  }
  const normReqHost = reqHost.toLowerCase()

  const marker = getHeader(headers, GUARD_REQUEST_HEADER)
  if (marker !== '1') {
    return { ok: false, reason: '缺少有效的同源请求头 (x-dsh-plugin-guard)' }
  }

  const secFetchSite = getHeader(headers, 'sec-fetch-site').toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return { ok: false, reason: `拒绝跨站请求 (sec-fetch-site: ${secFetchSite})` }
  }

  const origin = getHeader(headers, 'origin')
  if (origin && origin.toLowerCase() !== 'null') {
    try {
      const originUrl = new URL(origin)
      if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
        if (!normReqHost || originUrl.host.toLowerCase() !== normReqHost) {
          return { ok: false, reason: `拒绝非同源 Origin (${origin})` }
        }
      }
    } catch {
      return { ok: false, reason: `无效的 Origin 头 (${origin})` }
    }
  }

  const referer = getHeader(headers, 'referer')
  if (referer) {
    try {
      const refUrl = new URL(referer)
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        if (!normReqHost || refUrl.host.toLowerCase() !== normReqHost) {
          return { ok: false, reason: `拒绝非同源 Referer (${refUrl.host})` }
        }
      }
    } catch {
      return { ok: false, reason: '无效的 Referer 头' }
    }
  }

  if (requireLoopback) {
    const forwarded = getHeader(headers, 'x-forwarded-for') || getHeader(headers, 'forwarded')
    if (forwarded) {
      return { ok: false, reason: '重启接口仅允许本机直连调用，拒绝代理转发请求' }
    }
    if (normReqHost && !isLoopbackHost(normReqHost)) {
      return { ok: false, reason: `重启接口仅允许 loopback 主机调用 (${reqHost})` }
    }
  }

  return { ok: true }
}

async function readBody(request) {
  try {
    const text = await request.text()
    if (!text) return {}
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function readPluginsMdFile(guardDir) {
  const fp = path.join(guardDir, 'plugins.md')
  return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : ''
}

function sanitizeGithubStatus(auth, guardDir) {
  if (!auth || !auth.token || !auth.login) {
    return { connected: false, login: null, repo: null, lastPushedAt: null, hasUnsyncedChanges: false }
  }
  const currentMd = readPluginsMdFile(guardDir)
  const hasUnsyncedChanges = auth.lastPushedContent !== undefined && auth.lastPushedContent !== currentMd
  return {
    connected: true,
    login: auth.login,
    repo: `${auth.login}/${auth.repoName || DEFAULT_PRIVATE_REPO}`,
    repoUrl: auth.repoUrl || `https://github.com/${auth.login}/${auth.repoName || DEFAULT_PRIVATE_REPO}`,
    lastPushedAt: auth.lastPushedAt || null,
    hasUnsyncedChanges,
  }
}

function safeGet(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
  } catch { /* ignore */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

export function installGuardRoutes(ctx, { profileDir, guardDir, logger }) {
  const connection = safeGet(ctx, 'connection')
  if (!connection?.fetch?.register) {
    logger?.warn?.('[dsh-compat-keeper] connection.fetch.register 不可用')
    return () => {}
  }

  // writeChanges 传 null 时跟随用户设置（默认 autoFix=false，即只读体检、不改写官方配置）
  async function doAudit(writeChanges = null, inspectRuntimeFibers = true) {
    const effectiveWrite = writeChanges === null ? loadGuardSettings(guardDir).autoFix === true : writeChanges
    const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
    const write = effectiveWrite || false
    return runFullAudit({
      profileDir,
      guardDir,
      selfCheck,
      hostContext: ctx,
      writeChanges: write,
      inspectRuntimeFibers,
    })
  }

  const routes = [
    {
      path: `${ROUTE_PREFIX}/state`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        const state = loadGuardState(guardDir)
        const auth = loadGithubAuth(guardDir)
        return ok({
          ...state,
          settings: loadGuardSettings(guardDir),
          pluginsMd: readPluginsMdFile(guardDir),
          github: sanitizeGithubStatus(auth, guardDir),
        })
      },
    },
    {
      path: `${ROUTE_PREFIX}/settings`,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          if (request.method === 'GET') return ok({ settings: loadGuardSettings(guardDir) })
          const body = await readBody(request)
          const saved = saveGuardSettings(guardDir, { autoFix: body?.autoFix })
          return ok({ settings: saved })
        } catch (err) {
          return fail('settings-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/recheck`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        // body: { apply?: boolean }
        //   apply=true  → 立即应用修复（写入 compatibility.json / package.json，备份 .bak-plugin-guard）
        //   省略 apply  → 跟随设置 settings.autoFix（默认只读体检）
        const body = await readBody(request)
        const applyFlag = typeof body?.apply === 'boolean' ? body.apply : null
        try {
          const state = await doAudit(applyFlag)
          const auth = loadGithubAuth(guardDir)
          return ok({
            ...state,
            pluginsMd: readPluginsMdFile(guardDir),
            github: sanitizeGithubStatus(auth, guardDir),
          })
        } catch (err) {
          return fail('recheck-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/pause`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (!id) return fail('invalid-input', '缺少插件名 id')
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定配置写入')
        try {
          pausePluginManual({ profileDir, guardDir, pkgName: id, reason: body.reason })
          const state = await doAudit(true)
          return ok(state)
        } catch (err) {
          return fail('pause-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/resume`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (!id) return fail('invalid-input', '缺少插件名 id')
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定配置写入')
        try {
          resumePluginManual({ profileDir, guardDir, pkgName: id })
          const state = await doAudit(true)
          return ok(state)
        } catch (err) {
          return fail('resume-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/report-error`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (!id) return fail('invalid-input', '缺少插件名 id')
        const rec = recordRuntimeError({ guardDir, pkgName: id, message: body.message })
        return ok(rec)
      },
    },
    {
      path: `${ROUTE_PREFIX}/brief`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async request => {
        const url = new URL(request.url, 'http://localhost')
        const id = url.searchParams.get('id') || ''
        const state = loadGuardState(guardDir)
        if (id === '__self__') {
          return ok({ brief: state.selfCheck?.brief || '当前自检正常。' })
        }
        return ok({ brief: buildPluginBrief(state, id) })
      },
    },
    {
      path: `${ROUTE_PREFIX}/check-updates`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const res = await checkCrossVersionUpdates({ profileDir, guardDir, hostContext: ctx })
          const auth = loadGithubAuth(guardDir)
          return ok({
            checkedCount: res.checkedCount,
            totalUpdates: res.totalUpdates,
            crossBlockedCount: res.crossBlockedCount,
            updates: res.updates,
            state: {
              ...res.state,
              pluginsMd: readPluginsMdFile(guardDir),
              github: sanitizeGithubStatus(auth, guardDir),
            },
          })
        } catch (err) {
          return fail('check-updates-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/update-plugin`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        const version = typeof body.version === 'string' && body.version.trim() ? body.version.trim() : 'latest'
        const rollback = body.rollback === true
        if (!id) return fail('invalid-input', '缺少插件名 id')
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定安装操作')
        try {
          const res = await updatePluginToVersion({
            profileDir,
            guardDir,
            pkgName: id,
            targetVersion: version,
            hostContext: ctx,
            isRollback: rollback,
          })
          const auth = loadGithubAuth(guardDir)
          return ok({
            ...res,
            state: {
              ...res.state,
              pluginsMd: readPluginsMdFile(guardDir),
              github: sanitizeGithubStatus(auth, guardDir),
            },
          })
        } catch (err) {
          return fail('update-plugin-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/dismiss-rollback`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (!id) return fail('invalid-input', '缺少插件名 id')
        try {
          const state = dismissRollbackRecord({ guardDir, pkgName: id })
          const auth = loadGithubAuth(guardDir)
          return ok({
            ...state,
            pluginsMd: readPluginsMdFile(guardDir),
            github: sanitizeGithubStatus(auth, guardDir),
          })
        } catch (err) {
          return fail('dismiss-rollback-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/update-all-cross`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定安装操作')
        try {
          let items = Array.isArray(body.items) ? body.items : null
          if (!items) {
            const st = loadGuardState(guardDir)
            items = Object.entries(st.updates || {}).map(([id, info]) => ({ id, version: info.latest }))
          }
          const job = startBatchCrossUpdateJob({ profileDir, guardDir, items, hostContext: ctx })
          return ok(job)
        } catch (err) {
          return fail('update-all-cross-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/install-exact`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const spec = typeof body.spec === 'string' ? body.spec.trim() : ''
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定配置写入')
        try {
          const res = await installSinglePlugin({ profileDir, guardDir, spec, hostContext: ctx })
          return ok({
            installed: true,
            spec: res.spec,
            note: `已安装指定精确版本 ${res.spec}（已写入 pnpm minimumReleaseAgeExclude，写前已备份），并已完成体检。请点击「立即重启」生效。`,
          })
        } catch (err) {
          return fail('install-exact-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/restart`,
      methods: ['POST'],
      requestBody: 'buffered',
      requireLoopback: true,
      fetch: async () => {
        const res = scheduleDesktopRestart()
        return ok(res)
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/connect`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const token = typeof body.token === 'string' ? body.token.trim() : ''
        const repoName = typeof body.repoName === 'string' && body.repoName.trim()
          ? body.repoName.trim()
          : DEFAULT_PRIVATE_REPO
        try {
          const user = await verifyGithubToken(token)
          const repo = await ensurePrivatePluginsRepo(token, user.login, repoName)
          const auth = {
            token,
            login: user.login,
            method: 'token',
            repoName,
            repoUrl: repo.htmlUrl,
            connectedAt: new Date().toISOString(),
            lastPushedAt: null,
          }
          saveGithubAuth(guardDir, auth)
          return ok({
            github: sanitizeGithubStatus(auth, guardDir),
            repoCreated: repo.created,
            private: repo.private,
          })
        } catch (err) {
          return fail('github-connect-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/device/start`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        try {
          const flow = await startGithubDeviceFlow(body.clientId, { autoOpen: body.autoOpen === true })
          return ok(flow)
        } catch (err) {
          return fail('github-device-start-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/device/poll`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const repoName = typeof body.repoName === 'string' && body.repoName.trim()
          ? body.repoName.trim()
          : DEFAULT_PRIVATE_REPO
        try {
          const res = await pollGithubDeviceFlow(body.clientId, body.deviceCode)
          if (res.status !== 'authorized') return ok({ status: 'pending', interval: res.interval || null })
          const user = await verifyGithubToken(res.token)
          const repo = await ensurePrivatePluginsRepo(res.token, user.login, repoName)
          const auth = {
            token: res.token,
            login: user.login,
            method: 'device-flow',
            repoName,
            repoUrl: repo.htmlUrl,
            connectedAt: new Date().toISOString(),
            lastPushedAt: null,
          }
          saveGithubAuth(guardDir, auth)
          return ok({
            status: 'authorized',
            github: sanitizeGithubStatus(auth, guardDir),
            repoCreated: repo.created,
          })
        } catch (err) {
          return fail('github-device-poll-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/open-url`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        try {
          openGithubUrlInBrowser(body.url)
          return ok({ opened: true })
        } catch (err) {
          return fail('open-url-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/disconnect`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        clearGithubAuth(guardDir)
        return ok({ connected: false })
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/push`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        try {
          // 推送前先同步一次最新 plugins.md
          await doAudit(false)
          const content = readPluginsMdFile(guardDir)
          const res = await pushPluginsMdToGithub({
            token: auth.token,
            owner: auth.login,
            repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
            content,
          })
          auth.lastPushedAt = res.pushedAt
          auth.lastPushedContent = content
          saveGithubAuth(guardDir, auth)
          return ok({ ...res, github: sanitizeGithubStatus(auth, guardDir) })
        } catch (err) {
          return fail('github-push-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/export`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          const url = new URL(request.url, 'http://localhost')
          const format = (url.searchParams.get('format') || 'md').toLowerCase()
          const pkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
          const state = loadGuardState(guardDir)
          const quarantine = state.quarantine || {}
          if (format === 'json') {
            const payload = generatePluginsJson(pkg, quarantine)
            return ok({
              format: 'json',
              filename: 'plugins.json',
              mime: 'application/json; charset=utf-8',
              content: `${JSON.stringify(payload, null, 2)}\n`,
            })
          }
          const content = generatePluginsMarkdown(pkg, quarantine)
          return ok({
            format: 'md',
            filename: 'plugins.md',
            mime: 'text/markdown; charset=utf-8',
            content,
          })
        } catch (err) {
          return fail('export-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/import/preview`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const content = typeof body.content === 'string' ? body.content : ''
        const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
        if (!content.trim()) {
          return fail('invalid-input', '清单内容不能为空')
        }
        if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
          return fail('invalid-input', '清单文件过大（上限 1 MB）')
        }
        const ext = filename.toLowerCase().split('.').pop() || ''
        const formatHint = ext === 'json' ? 'json' : (ext === 'md' || ext === 'markdown') ? 'markdown' : ext === 'txt' ? 'text' : undefined
        const parsed = parsePluginsManifest(content, { formatHint })
        const pkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
        const installed = new Set(Object.keys(pkg.dependencies || {}))
        const missing = parsed.items.filter(item => !installed.has(item.name))
        const alreadyInstalled = parsed.items.filter(item => installed.has(item.name))
        return ok({
          format: parsed.format,
          filename: filename || null,
          totalCount: parsed.items.length,
          items: parsed.items,
          missing,
          alreadyInstalled,
          invalidLines: parsed.invalidLines,
        })
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/pull`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        try {
          const pulled = await pullPluginsMdFromGithub({
            token: auth.token,
            owner: auth.login,
            repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
          })
          const parsed = parsePluginsManifest(pulled.content)
          const pkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
          const installed = new Set(Object.keys(pkg.dependencies || {}))
          const missing = parsed.items.filter(item => !installed.has(item.name))
          const alreadyInstalled = parsed.items.filter(item => installed.has(item.name))
          return ok({
            repo: pulled.repo,
            content: pulled.content,
            format: parsed.format,
            totalCount: parsed.items.length,
            missing,
            alreadyInstalled,
            invalidLines: parsed.invalidLines,
          })
        } catch (err) {
          return fail('github-pull-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/restore`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定安装操作')
        try {
          let items = Array.isArray(body.items) ? body.items : null
          if (!items) {
            const auth = loadGithubAuth(guardDir)
            if (!auth?.token || !auth?.login) {
              return fail('github-not-connected', '请先授权登录 GitHub 账号')
            }
            const pulled = await pullPluginsMdFromGithub({
              token: auth.token,
              owner: auth.login,
              repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
            })
            const parsed = parsePluginsManifest(pulled.content)
            const pkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
            const installed = new Set(Object.keys(pkg.dependencies || {}))
            items = parsed.items.filter(item => !installed.has(item.name))
          } else {
            const sanitized = []
            for (const item of items) {
              const name = typeof item?.name === 'string' ? item.name.trim() : ''
              const spec = typeof item?.spec === 'string' && item.spec.trim() ? item.spec.trim() : name
              if (!isValidNpmPackageName(name) || !isValidInstallSpec(spec)) {
                return fail('invalid-input', `包含无效的插件条目：${name || spec || '(空)'}`)
              }
              sanitized.push({ name, spec })
            }
            items = sanitized
          }
          const job = startBatchRestoreJob({ profileDir, guardDir, items, hostContext: ctx })
          return ok(job)
        } catch (err) {
          return fail('github-restore-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/github/restore-status`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => ok(getRestoreJobStatus()),
    },
  ]

  const disposers = []
  for (const r of routes) {
    const { requireLoopback = false, fetch: rawFetch, ...routeMeta } = r
    const guardedRoute = {
      ...routeMeta,
      fetch: async request => {
        const access = verifyRequestAccess(request, { requireLoopback })
        if (!access.ok) {
          return fail('forbidden', access.reason, 403)
        }
        return rawFetch(request)
      },
    }
    try {
      const dispose = connection.fetch.register(guardedRoute)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (err) {
      logger?.warn?.(`[dsh-compat-keeper] 注册路由 ${r.path} 失败:`, err)
    }
  }
  return () => {
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  }
}
