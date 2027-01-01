/**
 * 宿主 HTTP 路由注册（挂载在同源 /api/plugin-guard/* 下）
 */
import {createHash} from 'node:crypto'
import { applyBaselineDeferredToSnapshot, finishBackup, directorySubset, modelSubset, rollbackBackup } from '../core/snapshot.js'
import { appendDeferredBlocks } from '../core/machine.js'
import { digestFileContent, moduleOfSnapshotPath } from '../core/sync-merge.js'
import { checkRestoreSpecs, removePluginsBestEffort, verifyInstalledSpec } from '../core/installer.js'
import { readProfileLockPins } from '../core/lockfile.js'
import { inspectDshRuntime } from '../core/asar.js'
const snapshotStamp=(snap,cfg)=>createHash('sha256').update(JSON.stringify([snap.digests,cfg,snap.manifest.installedVersions])).digest('hex')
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
  deleteSnapshotFilesFromGithub,
  ensurePrivatePluginsRepo,
  listSnapshotCommits,
  openGithubUrlInBrowser,
  pollGithubDeviceFlow,
  pullPluginsMdFromGithub,
  pullSnapshotFromGithub,
  pushPluginsMdToGithub,
  pushSnapshotToGithub,
  startGithubDeviceFlow,
  verifyGithubToken,
} from '../core/github.js'
import {
  checkCrossVersionUpdates,
  getRestoreJobStatus,
  installPluginSpecOnly,
  installSinglePlugin,
  startBatchCrossUpdateJob,
  startBatchRestoreJob,
  updatePluginToVersion,
} from '../core/installer.js'
import { runSelfCheck } from '../core/selfcheck.js'
import {
  collectLocalSnapshot,
  createPreRestoreBackup,
  ensureRescueScript,
  normalizeSnapshotConfig,
  planSnapshotRestore,
  scanCustomPathRule,
  withOpLock,
  writeRestoredSnapshotFiles,
} from '../core/snapshot.js'
import {
  clearGithubAuth,
  loadGithubAuth,
  loadGuardSettings,
  loadGuardState,
  loadSnapshotConfig,
  loadSyncBaseline,
  readJsonSafe,
  saveGithubAuth,
  saveGuardSettings,
  saveGuardState,
  saveSnapshotConfig,
  saveSyncBaseline,
} from '../core/storage.js'
import { diffThreeWay } from '../core/sync-merge.js'
import { pickLocalDirectory } from './dialog.js'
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

  const dshHome = path.resolve(profileDir, '..', '..')
  let cachedPulledSnapshot = null
  let snapshotRestoreJob = {
    running: false,
    step: 0,
    totalSteps: 4,
    stepLabel: '',
    installed: [],
    failed: [],
    writtenCount: 0,
    skippedUnsafe: [],
    backupId: null,
    rescueCommand: null,
    summary: null,
    error: null,
  }

  const buildRescueCommand = () => {
    const scriptPath = ensureRescueScript(guardDir, profileDir)
    return `node "${scriptPath.replace(/\\/g, '/')}"`
  }

  const computeQuickSnapshotSummary = () => {
    try {
      const cfg = normalizeSnapshotConfig(loadSnapshotConfig(guardDir))
      const state = loadGuardState(guardDir)
      const baseline = loadSyncBaseline(guardDir)
      const snap = collectLocalSnapshot({
        dshHome,
        profileDir,
        guardDir,
        snapshotConfig: cfg,
        dshVersion: state.lastDshVersion || 'unknown',
      })
      if (baseline) {
        applyBaselineDeferredToSnapshot(snap, baseline, { appendDeferredBlocksFn: appendDeferredBlocks })
      }
      let changedCount = 0
      if (baseline?.files) {
        const d = diffThreeWay({
          base: baseline.files,
          local: snap.digests,
          remote: baseline.files,
          includedModules: snap.manifest.includedModules,
        })
        changedCount = d.counts.keep + d.counts.conflict
      } else {
        changedCount = snap.files.length
      }
      return {
        config: cfg,
        totalFiles: snap.files.length,
        totalBytes: snap.totalBytes,
        customRuleCount: cfg.extraPaths.length,
        customRulesMeta: snap.manifest.customRules,
        pausedCount: snap.manifest.pausedPlugins.length,
        changedCount,
        hasBaseline: Boolean(baseline?.files),
        rescueCommand: buildRescueCommand(),
      }
    } catch {
      return {
        config: normalizeSnapshotConfig(loadSnapshotConfig(guardDir)),
        totalFiles: 0,
        totalBytes: 0,
        customRuleCount: 0,
        customRulesMeta: [],
        pausedCount: 0,
        changedCount: 0,
        hasBaseline: false,
        rescueCommand: null,
      }
    }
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
          snapshot: computeQuickSnapshotSummary(),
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
    {
      path: `${ROUTE_PREFIX}/snapshot/config`,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          if (request.method === 'GET') {
            return ok(computeQuickSnapshotSummary())
          }
          const body = await readBody(request)
          const normalized = normalizeSnapshotConfig(body)
          saveSnapshotConfig(guardDir, normalized)
          return ok(computeQuickSnapshotSummary())
        } catch (err) {
          return fail('snapshot-config-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/pick-directory`,
      methods: ['POST'],
      requestBody: 'buffered',
      requireLoopback: true,
      fetch: async request => {
        try {
          const body = await readBody(request)
          const res = await pickLocalDirectory({
            initialPath: typeof body.initialPath === 'string' ? body.initialPath : '',
            title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : '选择要同步的本地文件夹',
          })
          return ok(res)
        } catch (err) {
          return fail('pick-directory-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/preview-dir`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          const body = await readBody(request)
          const rule = normalizeSnapshotConfig({ extraPaths: [body] }).extraPaths[0]
          if (!rule) return fail('invalid-input', '请输入有效的目录或文件路径')
          const scan = scanCustomPathRule(rule)
          return ok({
            ok: scan.ok,
            exists: scan.exists,
            error: scan.error || null,
            fileCount: scan.files.length,
            totalBytes: scan.totalBytes,
            skippedCount: scan.skipped.length,
            sampleFiles: scan.files.slice(0, 20).map(f => ({ rel: f.rel, size: f.size })),
            sampleSkipped: scan.skipped.slice(0, 10),
          })
        } catch (err) {
          return fail('snapshot-preview-dir-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/push-preview`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const state = loadGuardState(guardDir)
          const cfg = normalizeSnapshotConfig(loadSnapshotConfig(guardDir))
          const baseline = loadSyncBaseline(guardDir)
          const snap = collectLocalSnapshot({
            dshHome,
            profileDir,
            guardDir,
            snapshotConfig: cfg,
            dshVersion: state.lastDshVersion || 'unknown',
          })
          if (baseline) {
            applyBaselineDeferredToSnapshot(snap, baseline, { appendDeferredBlocksFn: appendDeferredBlocks })
          }
          const changedFiles = []
          let unchangedCount = 0
          for (const f of snap.files) {
            const prevSha = baseline?.files?.[f.path]
            const curSha = snap.digests[f.path]
            if (prevSha && prevSha === curSha) {
              unchangedCount++
            } else {
              changedFiles.push({
                path: f.path,
                size: f.size,
                kind: prevSha ? 'modified' : 'added',
              })
            }
          }
          // 检测上次同步后本机已删除的文件（仅限本次包含的模块，前端默认不勾选）
          const includedSet = new Set(snap.manifest.includedModules || [])
          const deletedFiles = []
          for (const [p, prevSha] of Object.entries(baseline?.files || {})) {
            if (!p.startsWith('snapshot/') || p === 'snapshot/manifest.json') continue
            if (snap.digests[p]) continue
            const mod = moduleOfSnapshotPath(p)
            if (!includedSet.has(mod)) continue
            deletedFiles.push({ path: p, module: mod, prevSha })
          }
          return ok({
            stamp:snapshotStamp(snap,cfg),
            blockedBySecrets: snap.secretFindings.length > 0,
            secretFindings: snap.secretFindings,
            overSizeLimit: snap.overSizeLimit,
            totalFiles: snap.files.length,
            totalBytes: snap.totalBytes,
            changedFiles,
            deletedFiles,
            unchangedCount,
            oldGuard:snap.files.some(f=>f.path==='snapshot/safety/rule.json'&&f.content.includes('"win_bash"')&&!f.content.includes('"ops_bash"')),
            pausedPlugins: snap.manifest.pausedPlugins,
            customRules: snap.manifest.customRules,
            skipped: snap.skipped.slice(0, 20),
          })
        } catch (err) {
          return fail('snapshot-push-preview-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/push`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        const body = await readBody(request)
        try {
          const result = await withOpLock(guardDir, 'snapshot-push', async () => {
            await doAudit(false)
            const state = loadGuardState(guardDir)
            const cfg = normalizeSnapshotConfig(loadSnapshotConfig(guardDir))
            const snap = collectLocalSnapshot({
              dshHome,
              profileDir,
              guardDir,
              snapshotConfig: cfg,
              dshVersion: state.lastDshVersion || 'unknown',
            })
            const pluginsMd = readPluginsMdFile(guardDir)
            const prior = loadSyncBaseline(guardDir)
            if (prior) {
              applyBaselineDeferredToSnapshot(snap, prior, { appendDeferredBlocksFn: appendDeferredBlocks })
            }
            if (body.stamp !== snapshotStamp(snap, cfg)) throw Error('本机配置有变化，重新预览后再推送')
            if (snap.secretFindings.length > 0) {
              const first = snap.secretFindings[0]
              throw new Error(`安全扫描拦截：${first.path}${first.line ? ` 第 ${first.line} 行` : ''} 命中「${first.kind}」（${first.excerpt}），已阻止推送`)
            }
            if (snap.overSizeLimit) {
              throw new Error(`快照总大小 (${Math.round(snap.totalBytes / 1024)} KB) 超出 10 MB 上限，请精简自定义目录`)
            }
            const confirmDeletes = Array.isArray(body.confirmDeletes)
              ? body.confirmDeletes.map(p => String(p || '').trim()).filter(Boolean)
              : []
            const pushed = await pushSnapshotToGithub({
              expectedHead: prior?.commitSha || null,
              baselineFiles: prior?.files || {},
              token: auth.token,
              owner: auth.login,
              repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
              pluginsMd,
              manifest: snap.manifest,
              files: snap.files,
              deletePaths: confirmDeletes,
              message: typeof body.message === 'string' ? body.message : '',
            })
            auth.lastPushedAt = pushed.pushedAt
            auth.lastPushedContent = pluginsMd
            auth.lastSnapshotSha = pushed.commitSha
            saveGithubAuth(guardDir, auth)
            const nextBaselineFiles = { ...prior?.files, ...snap.digests }
            for (const dp of pushed.deletedPaths || []) delete nextBaselineFiles[dp]
            saveSyncBaseline(guardDir, {
              version: 1,
              updatedAt: pushed.pushedAt,
              commitSha: pushed.commitSha,
              files: nextBaselineFiles,
              cordisPatchBase: snap.files.find(f => f.path === 'snapshot/profile/cordis.patch.yml')?.content ?? null,
              ...(prior?.deferredPatchBlocks ? { deferredPatchBlocks: prior.deferredPatchBlocks } : {}),
              ...(prior?.deferredPackageDeps ? { deferredPackageDeps: prior.deferredPackageDeps } : {}),
              ...(prior?.restoredDepSpecs ? { restoredDepSpecs: prior.restoredDepSpecs } : {}),
            })
            return pushed
          })
          return ok({
            ...result,
            github: sanitizeGithubStatus(auth, guardDir),
            snapshot: computeQuickSnapshotSummary(),
          })
        } catch (err) {
          return fail('snapshot-push-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/delete-remote`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        const body = await readBody(request)
        const deletePaths = Array.isArray(body.paths) ? body.paths : (body.path ? [body.path] : [])
        if (!deletePaths.length) return fail('invalid-path', '请指定要从云端删除的文件路径')
        try {
          const result = await withOpLock(guardDir, 'snapshot-delete-remote', async () => {
            const prior = loadSyncBaseline(guardDir)
            const res = await deleteSnapshotFilesFromGithub({
              token: auth.token,
              owner: auth.login,
              repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
              deletePaths,
              expectedHead: body.expectedHead || prior?.commitSha || null,
              message: typeof body.message === 'string' ? body.message : '',
            })
            if (prior) {
              const nextFiles = { ...prior.files }
              for (const p of res.removed) delete nextFiles[p]
              saveSyncBaseline(guardDir, { ...prior, commitSha: res.commitSha, updatedAt: new Date().toISOString(), files: nextFiles })
            }
            return res
          })
          return ok({ ...result, snapshot: computeQuickSnapshotSummary() })
        } catch (err) {
          return fail('snapshot-delete-remote-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/rollback-last`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const body = await readBody(request)
        try {
          const result = await withOpLock(guardDir, 'snapshot-rollback', async () => {
            const state = loadGuardState(guardDir)
            const targetId = (typeof body.backupId === 'string' && body.backupId.trim())
              || state.pendingRestoreVerification?.backupId
              || null
            const rolled = rollbackBackup(guardDir, targetId)
            if (rolled.installedPlugins?.length > 0) {
              await removePluginsBestEffort({ profileDir, names: rolled.installedPlugins })
            }
            const nextState = loadGuardState(guardDir)
            nextState.pendingRestoreVerification = null
            nextState.pendingRestart = true
            saveGuardState(guardDir, nextState)
            return rolled
          })
          return ok(result)
        } catch (err) {
          return fail('snapshot-rollback-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/history`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        try {
          const commits = await listSnapshotCommits({
            token: auth.token,
            owner: auth.login,
            repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
            limit: 10,
          })
          return ok({ commits, rescueCommand: buildRescueCommand() })
        } catch (err) {
          return fail('snapshot-history-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/pull-preview`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        const body = await readBody(request)
        try {
          const pulled = await pullSnapshotFromGithub({
            token: auth.token,
            owner: auth.login,
            repoName: auth.repoName || DEFAULT_PRIVATE_REPO,
            commitSha: typeof body.commitSha === 'string' && body.commitSha.trim() ? body.commitSha.trim() : null,
          })
          cachedPulledSnapshot = pulled
          const cfg = normalizeSnapshotConfig(loadSnapshotConfig(guardDir))
          const baseline = loadSyncBaseline(guardDir)
          const plan = planSnapshotRestore({
            dshHome,
            profileDir,
            guardDir,
            snapshotConfig: cfg,
            baseline,
            remoteManifest: pulled.manifest,
            remoteFilesMap: pulled.filesMap,
          })
          pulled.latest=!body.commitSha
          pulled.stamp=snapshotStamp(collectLocalSnapshot({dshHome,profileDir,guardDir,snapshotConfig:cfg}),cfg)
          return ok({
            stamp:pulled.stamp,
            repo: pulled.repo,
            commitSha: pulled.commitSha,
            shortSha: pulled.shortSha,
            commitMessage: pulled.commitMessage,
            committedAt: pulled.committedAt,
            rescueCommand: buildRescueCommand(),
            ...plan,
          })
        } catch (err) {
          return fail('snapshot-pull-preview-failed', err instanceof Error ? err.message : String(err))
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/restore`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        const selfCheck = runSelfCheck({ profileDir, hostContext: ctx })
        if (!selfCheck.ok) return fail('selfcheck-locked', '本插件自检未通过，已锁定恢复写入')
        if (snapshotRestoreJob.running) {
          return fail('busy', '当前已有快照恢复任务正在执行，请等待完成')
        }
        const auth = loadGithubAuth(guardDir)
        if (!auth?.token || !auth?.login) {
          return fail('github-not-connected', '请先授权登录 GitHub 账号')
        }
        const body = await readBody(request)
        const targetSha = typeof body.commitSha === 'string' && body.commitSha.trim() ? body.commitSha.trim() : null
        const conflictResolutions = body.conflictResolutions && typeof body.conflictResolutions === 'object' ? body.conflictResolutions : {}
        const unpinnedChoices = body.unpinnedChoices && typeof body.unpinnedChoices === 'object' ? body.unpinnedChoices : {}
        const customPathMap = body.customPathMap && typeof body.customPathMap === 'object' ? body.customPathMap : {}
        const installMissing = body.installMissing !== false
        const includePluginData = body.includePluginData !== false
        const onlyDirectoryId = typeof body.onlyDirectoryId === 'string' && body.onlyDirectoryId.trim()
          ? body.onlyDirectoryId.trim()
          : (body.modelsOnly === true ? 'uncensored-models' : null)

        snapshotRestoreJob = {
          running: true,
          step: 1,
          totalSteps: 4,
          stepLabel: '步骤 1/4：正在拉取存档、全量演练并本机留底备份…',
          installed: [],
          failed: [],
          writtenCount: 0,
          deletedCount: 0,
          skippedUnsafe: [],
          rolledBack: false,
          backupId: null,
          rescueCommand: buildRescueCommand(),
          summary: null,
          error: null,
        }

        ;(async () => {
          try {
            await withOpLock(guardDir, 'snapshot-restore', async () => {
              const cached=cachedPulledSnapshot
              if(!cached||cached.commitSha!==targetSha||cached.stamp!==body.stamp)throw Error('请重新预览备份')
              const pulled=await pullSnapshotFromGithub({token:auth.token,owner:auth.login,repoName:auth.repoName||DEFAULT_PRIVATE_REPO,commitSha:cached.latest?null:targetSha})
              const current=normalizeSnapshotConfig(loadSnapshotConfig(guardDir))
              if(pulled.commitSha!==targetSha||pulled.repo!==cached.repo||snapshotStamp(collectLocalSnapshot({dshHome,profileDir,guardDir,snapshotConfig:current}),current)!==body.stamp)throw Error('云端或本机已变化，请重新预览')
              if(onlyDirectoryId){
                const partial = onlyDirectoryId === 'uncensored-models' && body.modelsOnly === true
                  ? modelSubset(pulled, customPathMap)
                  : directorySubset(pulled, onlyDirectoryId, customPathMap[onlyDirectoryId])
                if(!Object.keys(partial.filesMap).some(k=>k.startsWith('snapshot/custom/'+onlyDirectoryId+'/')&&conflictResolutions[k]==='remote'))throw Error('请先为需要补回的目录文件选择采用云端存档')
                Object.assign(pulled,partial)
              }
              cachedPulledSnapshot=null

              const cfg = normalizeSnapshotConfig(loadSnapshotConfig(guardDir))
              const baseline = loadSyncBaseline(guardDir)
              const plan = planSnapshotRestore({
                dshHome,
                profileDir,
                guardDir,
                snapshotConfig: cfg,
                baseline,
                remoteManifest: pulled.manifest,
                remoteFilesMap: pulled.filesMap,
              })

              // 阶段 1 演练校验：任何来源不明的插件在动磁盘前直接中止
              const pkgAction=plan.diff.actions.find(a=>a.path==='snapshot/profile/package.json')?.action
              const pkgAllowed=pkgAction==='import'||(pkgAction==='conflict' && conflictResolutions['snapshot/profile/package.json']==='remote')
              let installPlan = { toInstall: [], skipped: [] }
              if (pkgAllowed && installMissing && plan.missingPlugins.length > 0) {
                installPlan = checkRestoreSpecs(plan.missingPlugins, { unpinnedChoices })
              }

              // 本机留底 + 更新离线自救脚本
              const bak = createPreRestoreBackup({ profileDir, guardDir })
              snapshotRestoreJob.backupId = bak.backupId
              snapshotRestoreJob.rescueCommand = `node "${bak.rescueScript.replace(/\\/g, '/')}"`

              const newlyInstalled = []
              const autoRollbackAll = async () => {
                if (newlyInstalled.length > 0) {
                  await removePluginsBestEffort({ profileDir, names: newlyInstalled })
                }
                try { rollbackBackup(bak) } catch { /* leave backup for offline rescue */ }
                snapshotRestoreJob.rolledBack = true
              }

              try {
                // 阶段 2：安装缺失的第三方插件（失败时自动卸载已装插件并还原留底）
                snapshotRestoreJob.step = 2
                if (installPlan.toInstall.length > 0) {
                  for (let idx = 0; idx < installPlan.toInstall.length; idx++) {
                    const item = installPlan.toInstall[idx]
                    snapshotRestoreJob.stepLabel = `步骤 2/4：正在安装缺失插件 (${idx + 1}/${installPlan.toInstall.length}) ${item.name}…`
                    try {
                      await installPluginSpecOnly({ profileDir, item })
                      newlyInstalled.push(item.name)
                      bak.meta.installedPlugins = [...newlyInstalled]
                      const installed = JSON.parse(fs.readFileSync(path.join(profileDir, 'node_modules', item.name, 'package.json'), 'utf8'))
                      const latestPkg = readJsonSafe(path.join(profileDir, 'package.json'), {}) || {}
                      const lockPins = readProfileLockPins(profileDir, latestPkg.dependencies || {})
                      verifyInstalledSpec(item, installed, { lockPins })
                      snapshotRestoreJob.installed.push(item.name)
                    } catch (err) {
                      snapshotRestoreJob.failed.push({
                        name: item.name,
                        error: err instanceof Error ? err.message : String(err),
                      })
                      throw Error('补装失败，已自动回滚本次改动：' + item.name + '（' + (err instanceof Error ? err.message : String(err)) + '）')
                    }
                  }
                } else {
                  snapshotRestoreJob.stepLabel = '步骤 2/4：本机插件已齐备，跳过安装'
                }

                // 阶段 3：精确还原 bundles 顺序/停用状态 + 块级合并 cordis.patch.yml + 技能与自定义目录
                snapshotRestoreJob.step = 3
                snapshotRestoreJob.stepLabel = '步骤 3/4：正在还原启停状态、配置与自定义目录…'
                // 未选择的冲突不写入「保留本机」：恢复函数默认就保留本机，但只有用户明确选择的才算已核对
                const res = writeRestoredSnapshotFiles({
                  dshHome,
                  profileDir,
                  guardDir,
                  snapshotConfig: cfg,
                  baseline,
                  remoteManifest: pulled.manifest,
                  remoteFilesMap: pulled.filesMap,
                  conflictResolutions,
                  customPathMap,
                  skippedPlugins: installPlan.skipped,
                  includePluginData,
                  builtinPackages: (() => { try { const rt = inspectDshRuntime(); return rt.ok ? rt.builtinPackages : null } catch { return null } })(),
                })
                snapshotRestoreJob.writtenCount = res.written.length
                snapshotRestoreJob.deletedCount = (res.deleted || []).length
                snapshotRestoreJob.skippedUnsafe = res.skippedUnsafe
                saveSnapshotConfig(guardDir, res.updatedConfig)
                if (onlyDirectoryId) {
                  // 按目录单独补回后，同步更新该目录文件与关联设置块的基线，并从暂缓表中移除已补回项
                  const mergedBaseFiles = { ...(baseline?.files || {}), ...(res.nextBaseline?.files || {}) }
                  const prevDeferredBlocks = { ...(baseline?.deferredPatchBlocks || {}) }
                  const restoredKeys = new Set(Object.keys(pulled.filesMap || {}))
                  const restoredPatchRows = new Set(
                    (pulled.filesMap?.['snapshot/profile/cordis.patch.yml'] || '')
                      ? Object.keys(prevDeferredBlocks).filter(k => {
                          if (k.startsWith('provider:llm-pi-ai/')) {
                            const pid = k.slice('provider:llm-pi-ai/'.length)
                            return Boolean(pulled.manifest?._subsetProviderMerge?.[pid])
                          }
                          return (pulled.filesMap['snapshot/profile/cordis.patch.yml'] || '').includes(`{{EXTRA:${onlyDirectoryId}}}`)
                            || (pulled.manifest?.customRules?.[0]?.linkedBlocks || []).includes(k)
                        })
                      : []
                  )
                  for (const rk of restoredPatchRows) delete prevDeferredBlocks[rk]
                  if (restoredKeys.has('snapshot/profile/cordis.patch.yml')) delete prevDeferredBlocks['id:agent-default-model']
                  saveSyncBaseline(guardDir, {
                    version: 1,
                    updatedAt: new Date().toISOString(),
                    commitSha: baseline?.commitSha || pulled.commitSha,
                    files: mergedBaseFiles,
                    cordisPatchBase: res.nextBaseline?.cordisPatchBase ?? baseline?.cordisPatchBase ?? null,
                    deferredPatchBlocks: prevDeferredBlocks,
                    ...(baseline?.deferredPackageDeps ? { deferredPackageDeps: baseline.deferredPackageDeps } : {}),
                    ...(baseline?.restoredDepSpecs ? { restoredDepSpecs: baseline.restoredDepSpecs } : {}),
                  })
                  snapshotRestoreJob.step = 4
                  finishBackup(bak)
                  snapshotRestoreJob.summary = `目录补回完成（${onlyDirectoryId}）：写入 ${res.written.length} 项；未改动其他配置。请确认后重启。`
                  return
                }
                saveSyncBaseline(guardDir, { ...res.nextBaseline, commitSha: pulled.commitSha })

                // 阶段 4：跑一次兼容性体检并登记「重启后自检」，重启全部健康后自动将留底标为已验证
                snapshotRestoreJob.step = 4
                snapshotRestoreJob.stepLabel = '步骤 4/4：正在执行兼容性体检与跨版放行…'
                const auditState = await doAudit(true, false)
                auditState.pendingRestart = true
                auditState.pendingRestoreVerification = {
                  backupId: bak.backupId,
                  restoredAt: new Date().toISOString(),
                  restoredInPid: process.pid,
                  commitSha: pulled.commitSha,
                  checkedAfterRestart: false,
                  failedPlugins: [],
                }
                saveGuardState(guardDir, auditState)

                finishBackup(bak)
                snapshotRestoreJob.summary = `恢复完成：补装 ${snapshotRestoreJob.installed.length} 个插件` +
                  (installPlan.skipped.length ? `（跳过未锁定 ${installPlan.skipped.length} 个）` : '') +
                  `，写入 ${res.written.length} 项配置/文件` +
                  (snapshotRestoreJob.deletedCount ? `，同步删除 ${snapshotRestoreJob.deletedCount} 项` : '') +
                  `，已完成兼容性体检。请点击「⚡ 立即重启生效」。`
              } catch (phaseErr) {
                await autoRollbackAll()
                throw phaseErr
              }
            })
          } catch (err) {
            snapshotRestoreJob.error = err instanceof Error ? err.message : String(err)
            snapshotRestoreJob.summary = snapshotRestoreJob.rolledBack
              ? `恢复失败（已自动回滚到恢复前状态）：${snapshotRestoreJob.error}`
              : `恢复失败：${snapshotRestoreJob.error}`
          } finally {
            snapshotRestoreJob.running = false
          }
        })()

        return ok({ ...snapshotRestoreJob })
      },
    },
    {
      path: `${ROUTE_PREFIX}/snapshot/restore-status`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => ok({ ...snapshotRestoreJob }),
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
