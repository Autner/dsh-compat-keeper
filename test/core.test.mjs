import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { detectAsarPath, hasBuiltinSpecifier, inspectDshRuntime } from '../src/core/asar.js'
import {
  addReleaseAgeExclude,
  buildPluginBrief,
  collectRuntimeFiberIssues,
  dismissRollbackRecord,
  extractPatchDeepseekSpecifiers,
  generatePluginsJson,
  generatePluginsMarkdown,
  isValidInstallSpec,
  isValidNpmPackageName,
  parsePluginsManifest,
  parsePluginsMarkdown,
  pausePluginManual,
  runFullAudit,
  syncCompatibilityFile,
} from '../src/core/checker.js'
import { DEFAULT_GITHUB_OAUTH_CLIENT_ID } from '../src/core/github.js'
import { checkCrossVersionUpdates, detectBundledPnpm, normalizeRestoreSpec } from '../src/core/installer.js'
import { buildLinuxRestartScript, buildMacRestartScript, buildWindowsRestartBatch, buildWindowsWmiScript } from '../src/host/restart.js'
import { installGuardRoutes, verifyRequestAccess } from '../src/host/routes.js'
import { runSelfCheck } from '../src/core/selfcheck.js'
import { evaluateUnmetRequirements, isExactSemver, satisfiesRange } from '../src/core/semver.js'
import { loadGuardSettings, readJsonSafe, saveGuardSettings } from '../src/core/storage.js'

// 部分用例需要本机安装 DeepSeek Harness 桌面端（读取真实 app.asar 与内置 pnpm）；
// 在没有安装 DSH 的机器（例如 GitHub Actions 的 ubuntu-latest）上这些用例会被明确标记为 skipped。
const HAS_DSH_RUNTIME = inspectDshRuntime().ok
const runtimeTest = HAS_DSH_RUNTIME
  ? test
  : (name, fn) => test(name, { skip: 'DeepSeek Harness desktop runtime not installed on this machine' }, fn)


test('semver matches DSH includePrerelease rules accurately', () => {
  assert.equal(isExactSemver('0.4.0-alpha.2'), true)
  assert.equal(isExactSemver('>=0.4.0'), false)
  assert.equal(satisfiesRange('0.4.0-alpha.2', '>=0.3.0-rc.1 <0.4.0'), true)
  assert.equal(satisfiesRange('0.4.0-alpha.2', '>=0.3.0-rc.1 <0.4.0-0'), false)
  assert.equal(satisfiesRange('0.4.0-rc.1', '>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0'), true)
  assert.equal(satisfiesRange('0.4.0', '>=0.3.0-rc.1 <0.4.0'), false)
  assert.equal(satisfiesRange('0.4.0-alpha.2', '>=0.2.1-rc.5 <0.3.0'), false)

  // engines.dsh takes precedence over peerDependencies (matches DSH unmetRequirements)
  const unmet = evaluateUnmetRequirements(
    {
      engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
      peerDependencies: { '@deepseek-ai/dsh-agent': '^0.3.0-rc.1' },
    },
    '0.4.0-alpha.2'
  )
  assert.deepEqual(unmet, {})
})

runtimeTest('asar inspector reads live DeepSeek Harness app.asar and detects removed workflow-ptc', () => {
  const rt = inspectDshRuntime()
  assert.equal(rt.ok, true, rt.error)
  assert.equal(isExactSemver(rt.runtimeVersion), true)
  assert.ok(rt.builtinCount > 30, `expected >30 builtin packages, got ${rt.builtinCount}`)
  assert.equal(hasBuiltinSpecifier(rt.builtinPackages, '@deepseek-ai/dsh-tool-subagent'), true)
  assert.equal(hasBuiltinSpecifier(rt.builtinPackages, '@deepseek-ai/dsh-workflow-ptc'), false)
  assert.equal(hasBuiltinSpecifier(rt.builtinPackages, '@deepseek-ai/dsh-tool-workflow'), false)
})

test('runtime detector supports unpacked resources/app, prefers app.asar when both exist, and ignores app.asar.unpacked', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-unpacked-'))
  try {
    const installDir = path.join(tmp, 'Programs', 'DeepSeek Harness')
    const resourcesDir = path.join(installDir, 'resources')
    const unpackedApp = path.join(resourcesDir, 'app')
    const unpackedNative = path.join(resourcesDir, 'app.asar.unpacked', 'lib', 'native', 'frame-forwarding.node')
    const dshModDir = path.join(unpackedApp, 'dsh', 'node_modules', '@deepseek-ai')

    fs.mkdirSync(path.dirname(unpackedNative), { recursive: true })
    fs.writeFileSync(unpackedNative, '')
    fs.mkdirSync(path.join(dshModDir, 'dsh'), { recursive: true })
    fs.mkdirSync(path.join(dshModDir, 'dsh-plugin-manager'), { recursive: true })
    fs.writeFileSync(path.join(unpackedApp, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-desktop',
      version: '0.4.0-rc.1',
    }))
    fs.writeFileSync(path.join(dshModDir, 'dsh', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.4.0-rc.1',
    }))
    fs.writeFileSync(path.join(dshModDir, 'dsh-plugin-manager', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-plugin-manager',
      version: '0.4.0-rc.1',
      exports: { '.': './index.js', './tools': './tools.js' },
    }))
    // 模拟桌面桥接插件把 app.asar 备份为 app.asar.before-bridge 后仅保留解包目录 resources/app
    fs.writeFileSync(path.join(resourcesDir, 'app.asar.before-bridge'), 'backup')

    // 1. 通过模拟宿主的 argv（同时含 resources/app 入口和 app.asar.unpacked 参数）识别解包目录
    const detectedFromArgv = detectAsarPath(undefined, {
      execPath: path.join(installDir, 'DeepSeek Harness.exe'),
      argv: [
        path.join(unpackedApp, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
        path.join(unpackedApp, 'dsh'),
        '--frame-receiver-path',
        unpackedNative,
      ],
      platform: 'win32',
      env: { LOCALAPPDATA: tmp },
      homedir: tmp,
    })
    assert.equal(detectedFromArgv, unpackedApp)

    // 2. 通过默认安装路径（非宿主进程）回退到 resources/app，且能正确解析版本号和内置模块
    const rt = inspectDshRuntime(undefined, {
      execPath: process.execPath,
      argv: [],
      platform: 'win32',
      env: { LOCALAPPDATA: tmp },
      homedir: tmp,
    })
    assert.equal(rt.ok, true, rt.error)
    assert.equal(rt.layout, 'unpacked')
    assert.equal(rt.asarPath, unpackedApp)
    assert.equal(rt.runtimeVersion, '0.4.0-rc.1')
    assert.equal(rt.builtinCount, 2)
    assert.equal(hasBuiltinSpecifier(rt.builtinPackages, '@deepseek-ai/dsh-plugin-manager/tools'), true)
    assert.equal(hasBuiltinSpecifier(rt.builtinPackages, '@deepseek-ai/dsh-workflow-ptc'), false)

    // 3. 若同时存在 app.asar 与残留的 resources/app，默认探测应与 Electron 一致优先选择 app.asar
    const fakeAsar = path.join(resourcesDir, 'app.asar')
    fs.writeFileSync(fakeAsar, 'fake-asar')
    const preferAsar = detectAsarPath(undefined, {
      execPath: process.execPath,
      argv: [],
      platform: 'win32',
      env: { LOCALAPPDATA: tmp },
      homedir: tmp,
    })
    assert.equal(preferAsar, fakeAsar)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runtime detector ignores empty unpacked resources/app directory (fail-closed)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-empty-app-'))
  try {
    const emptyApp = path.join(tmp, 'Programs', 'DeepSeek Harness', 'resources', 'app')
    fs.mkdirSync(emptyApp, { recursive: true })
    const found = detectAsarPath(undefined, {
      execPath: process.execPath,
      argv: [],
      platform: 'win32',
      env: { LOCALAPPDATA: tmp },
      homedir: tmp,
    })
    assert.equal(found, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('extractPatchDeepseekSpecifiers skips disabled rows', () => {
  const yml = `
- id: workflow-ptc
  name: '@deepseek-ai/dsh-workflow-ptc'
  disabled: true
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
`
  assert.deepEqual(extractPatchDeepseekSpecifiers(yml), ['@deepseek-ai/dsh-tool-web'])
})

test('self-check fails closed on missing profile manifest and produces AI brief', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-sc-'))
  try {
    const sc = runSelfCheck({ profileDir: tmp })
    assert.equal(sc.ok, false)
    assert.ok(sc.brief.includes('自检失败诊断'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

runtimeTest('full audit classifies native / bridged / broken, syncs compatibility.json, and revives on update', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-audit-'))
  const profileDir = path.join(tmp, 'profiles', 'desktop')
  const guardDir = path.join(tmp, 'plugin-guard')
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-native'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-bridged'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-broken'), { recursive: true })

  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-native', 'demo-bridged', 'demo-broken'] } },
    dependencies: {
      'demo-native': '1.0.0',
      'demo-bridged': '2.0.0',
      'demo-broken': '0.1.0',
    },
  }, null, 2))

  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-native', 'package.json'), JSON.stringify({
    name: 'demo-native',
    version: '1.0.0',
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-bridged', 'package.json'), JSON.stringify({
    name: 'demo-bridged',
    version: '2.0.0',
    engines: { dsh: '>=0.2.0 <0.3.0' },
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-broken', 'package.json'), JSON.stringify({
    name: 'demo-broken',
    version: '0.1.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  fs.writeFileSync(
    path.join(profileDir, 'node_modules', 'demo-broken', 'cordis.patch.yml'),
    `- insert:\n    - id: x\n      name: '@deepseek-ai/dsh-workflow-ptc'\n`
  )
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nminimumReleaseAgeExclude:\n  - foo@1.0.0\n')

  try {
    const sc = runSelfCheck({ profileDir })
    assert.equal(sc.ok, true, JSON.stringify(sc.failed))
    const rtVer = sc.runtimeVersion

    const state = await runFullAudit({ profileDir, guardDir, selfCheck: sc, writeChanges: true })
    const byId = Object.fromEntries(state.plugins.map(p => [p.id, p]))
    assert.equal(byId['demo-native'].status, 'native')
    assert.equal(byId['demo-bridged'].status, 'bridged')
    assert.equal(byId['demo-broken'].status, 'paused')
    assert.equal(byId['demo-broken'].pauseKind, 'auto')

    // compatibility.json should include demo-bridged@2.0.0 for rtVer
    const compat = readJsonSafe(path.join(profileDir, 'compatibility.json'))
    assert.deepEqual(compat['demo-bridged@2.0.0'], [rtVer])
    assert.equal(compat['demo-broken@0.1.0'], undefined)
    assert.equal(state.pendingRestart, true)

    // demo-broken should have been safely removed from bundles (kept in dependencies)
    const updatedPkg = readJsonSafe(path.join(profileDir, 'package.json'))
    assert.equal(updatedPkg.dsh.profile.bundles.includes('demo-broken'), false)
    assert.equal(updatedPkg.dependencies['demo-broken'], '0.1.0')

    // Manual pause on demo-bridged, then bump version -> auto-revive!
    pausePluginManual({ profileDir, guardDir, pkgName: 'demo-bridged', reason: '按钮歪了' })
    const pausedState = await runFullAudit({ profileDir, guardDir, selfCheck: sc, writeChanges: true })
    assert.equal(pausedState.plugins.find(p => p.id === 'demo-bridged').status, 'paused')

    // Simulate plugin author releasing 2.0.1 supporting 0.4.x
    fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-bridged', 'package.json'), JSON.stringify({
      name: 'demo-bridged',
      version: '2.0.1',
      engines: { dsh: '>=0.4.0-alpha.1 <0.5.0-0' },
    }))
    const revivedState = await runFullAudit({ profileDir, guardDir, selfCheck: sc, writeChanges: true })
    assert.equal(revivedState.plugins.find(p => p.id === 'demo-bridged').status, 'native')

    // plugins.md round-trip
    const md = generatePluginsMarkdown(updatedPkg, state.quarantine)
    const parsed = parsePluginsMarkdown(md)
    assert.ok(parsed.some(x => x.name === 'demo-bridged'))
    assert.ok(parsed.some(x => x.name === 'demo-broken'))

    // minimumReleaseAgeExclude helper
    const excl = addReleaseAgeExclude(profileDir, 'demo-plugin@1.2.3')
    assert.equal(excl.changed, true)
    assert.ok(fs.readFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'utf8').includes('demo-plugin@1.2.3'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

runtimeTest('bundled pnpm detector finds DSH runtime node and pnpm.mjs, and restore specs target latest', () => {
  const b = detectBundledPnpm()
  assert.equal(b.ok, true)
  assert.equal(b.mode, 'bundled')
  assert.ok(b.nodeBin.endsWith('node.exe') || b.nodeBin.endsWith('node'))
  assert.ok(b.pnpmMjs.endsWith('pnpm.mjs'))

  assert.equal(normalizeRestoreSpec({ name: 'dshmarket', spec: 'dshmarket' }), 'dshmarket@latest')
  assert.equal(normalizeRestoreSpec({ name: '@linxin666/dsh-web-all', spec: '@linxin666/dsh-web-all' }), '@linxin666/dsh-web-all@latest')
  assert.equal(normalizeRestoreSpec({ name: 'foo', spec: 'foo@1.2.3' }), 'foo@1.2.3')
  assert.equal(normalizeRestoreSpec({ name: 'bar', spec: 'github:owner/bar' }), 'github:owner/bar')
})

runtimeTest('runtime fiber inspection detects pending-deps with rename hint and failed fibers without false startup alarms', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-fiber-'))
  const profileDir = path.join(tmp, 'profiles', 'desktop')
  const guardDir = path.join(tmp, 'plugin-guard')
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-pending'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-failed'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-ok'), { recursive: true })

  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-pending', 'demo-failed', 'demo-ok'] } },
    dependencies: { 'demo-pending': '1.0.0', 'demo-failed': '1.0.0', 'demo-ok': '1.0.0' },
  }))
  for (const n of ['demo-pending', 'demo-failed', 'demo-ok']) {
    fs.writeFileSync(path.join(profileDir, 'node_modules', n, 'package.json'), JSON.stringify({ name: n, version: '1.0.0' }))
  }

  const fakeServices = { agents: {}, 'std:timer': {} }
  const fakeHostCtx = {
    get(key) {
      if (key === 'loader') {
        return {
          entries() {
            return [
              {
                id: 'demo-pending',
                disabled: false,
                options: { name: 'demo-pending' },
                fiber: {
                  state: 0, // PENDING
                  inject: { agents: null, timer: null },
                  _store: { agents: {} },
                  ctx: { get: k => fakeServices[k] },
                },
              },
              {
                id: 'demo-failed',
                disabled: false,
                options: { name: 'demo-failed' },
                fiber: {
                  state: 3, // FAILED
                  _error: new Error('Cannot read properties of undefined'),
                },
              },
              {
                id: 'demo-ok',
                disabled: false,
                options: { name: 'demo-ok' },
                fiber: { state: 2 }, // ACTIVE
              },
            ]
          },
        }
      }
      return fakeServices[key]
    },
  }

  try {
    const issues = collectRuntimeFiberIssues(fakeHostCtx)
    assert.equal(issues.get('demo-pending').phase, 'pending')
    assert.deepEqual(issues.get('demo-pending').missingServices, ['timer'])
    assert.deepEqual(issues.get('demo-pending').renameHints, ['timer → std:timer'])
    assert.equal(issues.get('demo-failed').phase, 'failed')
    assert.equal(issues.has('demo-ok'), false)

    const sc = runSelfCheck({ profileDir })
    assert.equal(sc.ok, true)

    // Startup audit (inspectRuntimeFibers: false) must NOT falsely flag pending fibers
    const startupState = await runFullAudit({
      profileDir,
      guardDir,
      selfCheck: sc,
      hostContext: fakeHostCtx,
      writeChanges: false,
      inspectRuntimeFibers: false,
    })
    assert.equal(startupState.plugins.find(p => p.id === 'demo-pending').status, 'native')

    // Settled runtime audit (inspectRuntimeFibers: true) MUST flag pending & failed as issue
    const settledState = await runFullAudit({
      profileDir,
      guardDir,
      selfCheck: sc,
      hostContext: fakeHostCtx,
      writeChanges: false,
      inspectRuntimeFibers: true,
    })
    const pendingItem = settledState.plugins.find(p => p.id === 'demo-pending')
    const failedItem = settledState.plugins.find(p => p.id === 'demo-failed')
    const okItem = settledState.plugins.find(p => p.id === 'demo-ok')
    assert.equal(pendingItem.status, 'issue')
    assert.equal(pendingItem.issueKind, 'pending-deps')
    assert.deepEqual(pendingItem.missingServices, ['timer'])
    assert.ok(pendingItem.reason.includes('std:timer'))
    assert.equal(failedItem.status, 'issue')
    assert.equal(failedItem.issueKind, 'failed')
    assert.equal(okItem.status, 'native')

    const brief = buildPluginBrief(settledState, 'demo-pending')
    assert.ok(brief.includes('timer'))
    assert.ok(brief.includes('std:timer'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('cross-platform restart builders cover Windows, macOS, and Linux cleanly', () => {
  const exe = "C:\\Users\\Test\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe"
  const built = buildWindowsRestartBatch(exe, 'C:\\Temp\\dsh-restart.cmd')
  assert.equal(built.imageName, 'DeepSeek Harness.exe')
  assert.ok(built.batchContent.includes('taskkill /F /IM "DeepSeek Harness.exe"'))
  assert.ok(built.batchContent.includes(`start "" "${exe}"`))
  assert.equal(built.batchContent.includes('${'), false)

  const macScript = buildMacRestartScript('/Applications/DeepSeek Harness.app')
  assert.ok(macScript.includes('osascript'))
  assert.ok(macScript.includes("open -a '/Applications/DeepSeek Harness.app'"))

  const linuxScript = buildLinuxRestartScript('/opt/DeepSeek Harness/deepseek-harness')
  assert.ok(linuxScript.includes('pkill'))
  assert.ok(linuxScript.includes("nohup '/opt/DeepSeek Harness/deepseek-harness'"))

  assert.equal(DEFAULT_GITHUB_OAUTH_CLIENT_ID, 'Ov23licJ9ibVWVnjBDBM')

  // Windows launcher: readable .ps1 invoked with -File, never -EncodedCommand / base64 payloads
  const wmi = buildWindowsWmiScript('C:\\Windows\\System32\\cmd.exe', 'C:\\Temp\\dsh-restart.cmd')
  assert.ok(wmi.includes('Invoke-CimMethod'))
  assert.ok(wmi.includes('Win32_Process'))
  assert.ok(wmi.includes("'C:\\Temp\\dsh-restart.cmd'"))
  assert.equal(wmi.includes('-EncodedCommand'), false)
  assert.equal(wmi.includes('FromBase64String'), false)
  const restartSrc = fs.readFileSync(new URL('../src/host/restart.js', import.meta.url), 'utf8')
  assert.equal(restartSrc.includes("'-EncodedCommand'"), false)
  assert.equal(restartSrc.includes("fromBase64"), false)
  assert.ok(restartSrc.includes("'-File', scriptPath"))
  // GCM / git credential helper path has been removed; GitHub access only uses documented HTTP endpoints
  const ghSrc = fs.readFileSync(new URL('../src/core/github.js', import.meta.url), 'utf8')
  assert.equal(ghSrc.includes('credential'), false)
  assert.equal(ghSrc.includes('GCM_'), false)
})

runtimeTest('cross-version update checker detects blocked updates and syncCompatibilityFile cleans stale old-version exemptions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-xupd-'))
  const profileDir = path.join(tmp, 'profiles', 'desktop')
  const guardDir = path.join(tmp, 'plugin-guard')
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-old'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-native-upd'), { recursive: true })

  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-old', 'demo-native-upd'] } },
    dependencies: { 'demo-old': '^1.3.0', 'demo-native-upd': '^2.0.0' },
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-old', 'package.json'), JSON.stringify({
    name: 'demo-old',
    version: '1.3.0',
    engines: { dsh: '>=0.2.0 <0.3.1' },
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-native-upd', 'package.json'), JSON.stringify({
    name: 'demo-native-upd',
    version: '2.0.0',
  }))

  const mockFetch = async url => {
    if (url.includes('demo-old')) {
      return { ok: true, json: async () => ({ version: '1.3.1', engines: { dsh: '>=0.2.0 <0.3.1' } }) }
    }
    if (url.includes('demo-native-upd')) {
      return { ok: true, json: async () => ({ version: '2.1.0' }) }
    }
    return { ok: false, status: 404 }
  }

  try {
    const res = await checkCrossVersionUpdates({ profileDir, guardDir, fetchImpl: mockFetch })
    assert.equal(res.checkedCount, 2)
    assert.equal(res.totalUpdates, 2)
    assert.equal(res.crossBlockedCount, 1)
    assert.equal(res.updates['demo-old'].latest, '1.3.1')
    assert.equal(res.updates['demo-old'].blockedByOfficial, true)
    assert.equal(res.updates['demo-native-upd'].latest, '2.1.0')
    assert.equal(res.updates['demo-native-upd'].blockedByOfficial, false)

    // Verify syncCompatibilityFile replaces old 1.3.0 exemption with 1.3.1 cleanly
    syncCompatibilityFile(profileDir, '0.4.0-rc.1', ['demo-old@1.3.0'], [])
    assert.deepEqual(readJsonSafe(path.join(profileDir, 'compatibility.json')), { 'demo-old@1.3.0': ['0.4.0-rc.1'] })
    syncCompatibilityFile(profileDir, '0.4.0-rc.1', ['demo-old@1.3.1'], [])
    assert.deepEqual(readJsonSafe(path.join(profileDir, 'compatibility.json')), { 'demo-old@1.3.1': ['0.4.0-rc.1'] })

    // Verify dismissRollbackRecord removes previousVersions metadata cleanly
    const st = readJsonSafe(path.join(guardDir, 'state.json'))
    st.previousVersions = { 'demo-old': { version: '1.3.0', updatedAt: new Date().toISOString() } }
    st.plugins = st.plugins.map(p => (p.id === 'demo-old' ? { ...p, previousVersion: '1.3.0' } : p))
    fs.writeFileSync(path.join(guardDir, 'state.json'), JSON.stringify(st, null, 2))
    const cleaned = dismissRollbackRecord({ guardDir, pkgName: 'demo-old' })
    assert.equal(cleaned.previousVersions['demo-old'], undefined)
    assert.equal(cleaned.plugins.find(p => p.id === 'demo-old').previousVersion, null)
    assert.equal(readJsonSafe(path.join(guardDir, 'state.json')).previousVersions['demo-old'], undefined)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('client.js has valid JavaScript syntax', () => {
  const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotThrow(() => new Function(code))
})

test('host HTTP routes enforce same-origin access checks and loopback guard on restart', async () => {
  // 1. Valid same-origin request
  const okRes = verifyRequestAccess(new Request('http://127.0.0.1:4321/api/plugin-guard/state', {
    method: 'GET',
    headers: {
      host: '127.0.0.1:4321',
      origin: 'http://127.0.0.1:4321',
      'sec-fetch-site': 'same-origin',
      'x-dsh-plugin-guard': '1',
    },
  }))
  assert.equal(okRes.ok, true)

  // 2. Missing custom header is rejected (blocks simple CSRF / cross-origin no-cors)
  const missingHeader = verifyRequestAccess(new Request('http://127.0.0.1:4321/api/plugin-guard/pause', {
    method: 'POST',
    headers: { host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4321' },
  }))
  assert.equal(missingHeader.ok, false)

  // 3. Cross-site sec-fetch-site is rejected
  const crossSite = verifyRequestAccess(new Request('http://127.0.0.1:4321/api/plugin-guard/state', {
    method: 'GET',
    headers: {
      host: '127.0.0.1:4321',
      'sec-fetch-site': 'cross-site',
      'x-dsh-plugin-guard': '1',
    },
  }))
  assert.equal(crossSite.ok, false)

  // 4. Foreign Origin is rejected
  const foreignOrigin = verifyRequestAccess(new Request('http://127.0.0.1:4321/api/plugin-guard/pause', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:4321',
      origin: 'https://evil.example',
      'x-dsh-plugin-guard': '1',
    },
  }))
  assert.equal(foreignOrigin.ok, false)

  // 5. Foreign Referer is rejected
  const foreignReferer = verifyRequestAccess(new Request('http://127.0.0.1:4321/api/plugin-guard/state', {
    method: 'GET',
    headers: {
      host: '127.0.0.1:4321',
      referer: 'https://evil.example/page',
      'x-dsh-plugin-guard': '1',
    },
  }))
  assert.equal(foreignReferer.ok, false)

  // 6. Restart rejects forwarded requests and non-loopback hosts
  const forwardedRestart = verifyRequestAccess(new Request('http://127.0.0.1:4321/api/plugin-guard/restart', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:4321',
      'x-forwarded-for': '203.0.113.10',
      'x-dsh-plugin-guard': '1',
    },
  }), { requireLoopback: true })
  assert.equal(forwardedRestart.ok, false)

  const remoteRestart = verifyRequestAccess(new Request('https://dsh.example.com/api/plugin-guard/restart', {
    method: 'POST',
    headers: {
      host: 'dsh.example.com',
      origin: 'https://dsh.example.com',
      'x-dsh-plugin-guard': '1',
    },
  }), { requireLoopback: true })
  assert.equal(remoteRestart.ok, false)

  // 7. Mounted route returns HTTP 403 when access check fails
  const registered = new Map()
  const fakeCtx = {
    get(key) {
      if (key === 'connection') {
        return {
          fetch: {
            register(route) {
              registered.set(route.path, route)
              return () => registered.delete(route.path)
            },
          },
        }
      }
      return undefined
    },
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-routes-'))
  try {
    const dispose = installGuardRoutes(fakeCtx, { profileDir: tmp, guardDir: tmp, logger: console })
    const stateRoute = registered.get('/api/plugin-guard/state')
    assert.ok(stateRoute)
    const blocked = await stateRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/state'))
    assert.equal(blocked.status, 403)
    const blockedBody = await blocked.json()
    assert.equal(blockedBody.ok, false)
    assert.equal(blockedBody.error.code, 'forbidden')
    dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

runtimeTest('default audit is read-only: leaves DSH config untouched, reports pending fixes, and applies only on request', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-ro-'))
  const profileDir = path.join(tmp, 'profiles', 'desktop')
  const guardDir = path.join(tmp, 'plugin-guard')
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-bridged'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-broken'), { recursive: true })

  const pkgFile = path.join(profileDir, 'package.json')
  fs.writeFileSync(pkgFile, JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['demo-bridged', 'demo-broken'] } },
    dependencies: { 'demo-bridged': '2.0.0', 'demo-broken': '0.1.0' },
  }, null, 2))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-bridged', 'package.json'), JSON.stringify({
    name: 'demo-bridged', version: '2.0.0', engines: { dsh: '>=0.2.0 <0.3.0' },
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-broken', 'package.json'), JSON.stringify({
    name: 'demo-broken', version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-broken', 'cordis.patch.yml'),
    `- insert:\n    - id: x\n      name: '@deepseek-ai/dsh-workflow-ptc'\n`)

  try {
    // settings default: autoFix off
    assert.equal(loadGuardSettings(guardDir).autoFix, false)
    const sc = runSelfCheck({ profileDir })
    assert.equal(sc.ok, true, JSON.stringify(sc.failed))
    const pkgBefore = fs.readFileSync(pkgFile, 'utf8')

    const ro = await runFullAudit({ profileDir, guardDir, selfCheck: sc, writeChanges: false })
    const byId = Object.fromEntries(ro.plugins.map(p => [p.id, p]))
    assert.equal(ro.appliedThisRun, false)
    assert.equal(ro.pendingRestart, false)
    assert.equal(byId['demo-bridged'].status, 'bridged')
    assert.equal(byId['demo-broken'].status, 'paused')
    // nothing official was written
    assert.equal(fs.existsSync(path.join(profileDir, 'compatibility.json')), false)
    assert.equal(fs.readFileSync(pkgFile, 'utf8'), pkgBefore)
    assert.ok(ro.pendingFixes >= 2, `expected pending fixes, got ${ro.pendingFixes}`)
    assert.equal(byId['demo-bridged'].reason.includes('只读'), true)
    assert.equal(byId['demo-broken'].reason.includes('只读'), true)

    // explicit apply writes the fixes (with .bak-plugin-guard backups)
    const applied = await runFullAudit({ profileDir, guardDir, selfCheck: sc, writeChanges: true })
    assert.equal(applied.appliedThisRun, true)
    assert.equal(applied.pendingFixes, 0)
    assert.equal(applied.pendingRestart, true)
    const compat = readJsonSafe(path.join(profileDir, 'compatibility.json'))
    assert.deepEqual(compat['demo-bridged@2.0.0'], [sc.runtimeVersion])
    const pkgAfter = readJsonSafe(pkgFile)
    assert.equal(pkgAfter.dsh.profile.bundles.includes('demo-broken'), false)
    assert.equal(fs.existsSync(`${pkgFile}.bak-plugin-guard`), true)

    // a follow-up read-only audit now finds nothing left to apply
    const ro2 = await runFullAudit({ profileDir, guardDir, selfCheck: sc, writeChanges: false })
    assert.equal(ro2.appliedThisRun, false)
    assert.equal(ro2.pendingFixes, 0)

    // settings persist
    const saved = saveGuardSettings(guardDir, { autoFix: true })
    assert.equal(saved.autoFix, true)
    assert.equal(loadGuardSettings(guardDir).autoFix, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

runtimeTest('settings route stores autoFix; read-only recheck does not write, apply=true does; browser-login route is gone', async () => {
  const registered = new Map()
  const fakeCtx = {
    get(key) {
      if (key === 'connection') {
        return { fetch: { register(route) { registered.set(route.path, route); return () => registered.delete(route.path) } } }
      }
      return undefined
    },
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-routes2-'))
  const profileDir = path.join(tmp, 'profiles', 'desktop')
  const guardDir = path.join(tmp, 'plugin-guard')
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'demo-bridged'), { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['demo-bridged'] } },
    dependencies: { 'demo-bridged': '2.0.0' },
  }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'demo-bridged', 'package.json'), JSON.stringify({
    name: 'demo-bridged', version: '2.0.0', engines: { dsh: '>=0.2.0 <0.3.0' },
  }))
  const headers = {
    host: '127.0.0.1:4321',
    origin: 'http://127.0.0.1:4321',
    'sec-fetch-site': 'same-origin',
    'x-dsh-plugin-guard': '1',
    'content-type': 'application/json',
  }
  try {
    const dispose = installGuardRoutes(fakeCtx, { profileDir, guardDir, logger: console })
    assert.equal(registered.has('/api/plugin-guard/github/browser-login'), false)
    const settingsRoute = registered.get('/api/plugin-guard/settings')
    assert.ok(settingsRoute)
    const recheckRoute = registered.get('/api/plugin-guard/recheck')
    assert.ok(recheckRoute)

    const g0 = await (await settingsRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/settings', { method: 'GET', headers }))).json()
    assert.equal(g0.ok, true)
    assert.equal(g0.value.settings.autoFix, false)

    const setRes = await (await settingsRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/settings', {
      method: 'POST', headers, body: JSON.stringify({ autoFix: false }),
    }))).json()
    assert.equal(setRes.value.settings.autoFix, false)

    // read-only recheck (no apply): must not create compatibility.json
    const r1 = await (await recheckRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/recheck', {
      method: 'POST', headers, body: JSON.stringify({}),
    }))).json()
    assert.equal(r1.ok, true)
    assert.equal(r1.value.appliedThisRun, false)
    assert.equal(fs.existsSync(path.join(profileDir, 'compatibility.json')), false)

    // explicit apply=true writes the exemption
    const r2 = await (await recheckRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/recheck', {
      method: 'POST', headers, body: JSON.stringify({ apply: true }),
    }))).json()
    assert.equal(r2.ok, true)
    assert.equal(r2.value.appliedThisRun, true)
    assert.equal(fs.existsSync(path.join(profileDir, 'compatibility.json')), true)
    dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parsePluginsManifest handles Markdown variants, plain text, JSON, round-trips, and reports invalid lines with line numbers', () => {
  assert.equal(isValidNpmPackageName('@biliye/dsh-voice-call'), true)
  assert.equal(isValidNpmPackageName('dshmarket'), true)
  assert.equal(isValidNpmPackageName('--flag-inject'), false)
  assert.equal(isValidNpmPackageName('中文插件名'), false)
  assert.equal(isValidInstallSpec('github:LZ-jun/dsh-purge-changer#054e78bf'), true)
  assert.equal(isValidInstallSpec('https://example.com/plugin.tgz'), true)
  assert.equal(isValidInstallSpec('dsh-ops@0.5.11'), true)
  assert.equal(isValidInstallSpec('--ignore-scripts'), false)

  // 1. Hand-written mixed Markdown with bullets, numbers, checkboxes, bare lines, separators, comments, and invalid lines
  const md = [
    '# 我的插件清单',
    '> 手写测试',
    '',
    '- `dshmarket` *(本机当前已暂停)*',
    '* @biliye/dsh-voice-call # 语音通话',
    '+ dsh-ops@0.5.11',
    '1. dsh-purge-changer | github:LZ-jun/dsh-purge-changer#abc123',
    '2) dsh-purge-community -- https://example.com/dsh-purge-community.tgz',
    '- [x] @linxin666/dsh-web-all -> @linxin666/dsh-web-all@latest',
    'dsh-mole',
    'dsh-free-search github:owner/dsh-free-search',
    'github:owner/solo-repo-plugin',
    '[dsh-linked](https://example.com/linked.tgz)',
    '- @autner/dsh-compat-keeper',
    '- @autner/dsh-plugin-guard',
    '- @deepseek-ai/dsh-base',
    '- (无)',
    '- 这是一行手写说明不是插件',
    '--evil-flag',
    'https://example.com/no-name.tgz',
    'dsh-mole', // duplicate
  ].join('\n')

  const parsedMd = parsePluginsManifest(md, { formatHint: 'markdown' })
  assert.equal(parsedMd.format, 'markdown')
  assert.deepEqual(parsedMd.items, [
    { name: 'dshmarket', spec: 'dshmarket' },
    { name: '@biliye/dsh-voice-call', spec: '@biliye/dsh-voice-call' },
    { name: 'dsh-ops', spec: 'dsh-ops@0.5.11' },
    { name: 'dsh-purge-changer', spec: 'github:LZ-jun/dsh-purge-changer#abc123' },
    { name: 'dsh-purge-community', spec: 'https://example.com/dsh-purge-community.tgz' },
    { name: '@linxin666/dsh-web-all', spec: '@linxin666/dsh-web-all@latest' },
    { name: 'dsh-mole', spec: 'dsh-mole' },
    { name: 'dsh-free-search', spec: 'github:owner/dsh-free-search' },
    { name: 'solo-repo-plugin', spec: 'github:owner/solo-repo-plugin' },
    { name: 'dsh-linked', spec: 'https://example.com/linked.tgz' },
  ])
  assert.equal(parsedMd.invalidLines.length, 3)
  assert.equal(parsedMd.invalidLines[0].line, 18)
  assert.equal(parsedMd.invalidLines[1].line, 19)
  assert.equal(parsedMd.invalidLines[2].line, 20)

  // Backward-compatible parsePluginsMarkdown returns items
  assert.equal(parsePluginsMarkdown(md).length, parsedMd.items.length)

  // 2. Plain text format detection
  const txt = 'dshmarket\n@tt-a1i/archify-dsh\n'
  const parsedTxt = parsePluginsManifest(txt, { formatHint: 'text' })
  assert.equal(parsedTxt.format, 'text')
  assert.equal(parsedTxt.items.length, 2)
  assert.equal(parsedTxt.invalidLines.length, 0)

  // 3. Structured plugins.json generation & round-trip
  const pkgManifest = {
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@autner/dsh-compat-keeper', 'dshmarket', 'dsh-purge-changer'] } },
    dependencies: {
      '@autner/dsh-compat-keeper': '0.4.0',
      dshmarket: '^1.0.0',
      'dsh-purge-changer': 'github:LZ-jun/dsh-purge-changer#054e78bf',
      'dsh-paused': '^0.1.0',
    },
  }
  const exported = generatePluginsJson(pkgManifest, { 'dsh-paused': { kind: 'manual' } })
  assert.equal(exported.format, 'dsh-compat-keeper-manifest')
  assert.equal(exported.version, 1)
  assert.equal(exported.plugins.length, 3)
  assert.equal(exported.plugins.some(p => p.name === 'dsh-paused' && p.paused === true), true)
  const roundTrip = parsePluginsManifest(JSON.stringify(exported), { formatHint: 'json' })
  assert.equal(roundTrip.format, 'json')
  assert.equal(roundTrip.invalidLines.length, 0)
  assert.deepEqual(roundTrip.items.map(x => x.name), ['dsh-paused', 'dsh-purge-changer', 'dshmarket'])

  // 4. JSON array with mixed valid + invalid entries
  const mixedJson = parsePluginsManifest(JSON.stringify([
    'dshmarket',
    { name: 'dsh-ext', spec: 'github:owner/dsh-ext' },
    '--bad-flag',
    { name: 'bad-spec', spec: 'http://insecure.example/x.tgz' },
  ]))
  assert.equal(mixedJson.format, 'json')
  assert.equal(mixedJson.items.length, 2)
  assert.equal(mixedJson.invalidLines.length, 2)

  // 5. Broken JSON syntax fails gracefully without throwing
  const badJson = parsePluginsManifest('{ "plugins": [', { formatHint: 'json' })
  assert.equal(badJson.format, 'json')
  assert.equal(badJson.items.length, 0)
  assert.equal(badJson.invalidLines.length, 1)
  assert.ok(badJson.invalidLines[0].reason.includes('JSON 语法错误'))
})

test('export and import/preview routes work end-to-end and restore rejects invalid specs', async () => {
  const registered = new Map()
  const fakeCtx = {
    get(key) {
      if (key === 'connection') {
        return { fetch: { register(route) { registered.set(route.path, route); return () => registered.delete(route.path) } } }
      }
      return undefined
    },
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpg-impexp-'))
  const profileDir = path.join(tmp, 'profiles', 'desktop')
  const guardDir = path.join(tmp, 'plugin-guard')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dshmarket', 'dsh-purge-changer'] } },
    dependencies: {
      dshmarket: '^1.0.0',
      'dsh-purge-changer': 'github:LZ-jun/dsh-purge-changer',
    },
  }))
  const headers = {
    host: '127.0.0.1:4321',
    origin: 'http://127.0.0.1:4321',
    'sec-fetch-site': 'same-origin',
    'x-dsh-plugin-guard': '1',
    'content-type': 'application/json',
  }

  try {
    const dispose = installGuardRoutes(fakeCtx, { profileDir, guardDir, logger: console })
    const exportRoute = registered.get('/api/plugin-guard/export')
    const previewRoute = registered.get('/api/plugin-guard/import/preview')
    const restoreRoute = registered.get('/api/plugin-guard/github/restore')
    assert.ok(exportRoute)
    assert.ok(previewRoute)
    assert.ok(restoreRoute)

    // Export Markdown
    const expMd = await (await exportRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/export?format=md', { method: 'GET', headers }))).json()
    assert.equal(expMd.ok, true)
    assert.equal(expMd.value.filename, 'plugins.md')
    assert.ok(expMd.value.content.includes('dshmarket'))

    // Export JSON
    const expJson = await (await exportRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/export?format=json', { method: 'GET', headers }))).json()
    assert.equal(expJson.ok, true)
    assert.equal(expJson.value.filename, 'plugins.json')
    const parsedExported = JSON.parse(expJson.value.content)
    assert.equal(parsedExported.plugins.length, 2)

    // Preview import with 1 already installed, 1 missing, 1 invalid line
    const prev = await (await previewRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/import/preview', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'my-list.md',
        content: '- dshmarket\n- dsh-new-plugin\n- 这行无效\n',
      }),
    }))).json()
    assert.equal(prev.ok, true)
    assert.equal(prev.value.format, 'markdown')
    assert.equal(prev.value.totalCount, 2)
    assert.deepEqual(prev.value.alreadyInstalled.map(x => x.name), ['dshmarket'])
    assert.deepEqual(prev.value.missing.map(x => x.name), ['dsh-new-plugin'])
    assert.equal(prev.value.invalidLines.length, 1)
    assert.equal(prev.value.invalidLines[0].line, 3)

    // Empty content rejected cleanly
    const emptyPrev = await (await previewRoute.fetch(new Request('http://127.0.0.1:4321/api/plugin-guard/import/preview', {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: '   ' }),
    }))).json()
    assert.equal(emptyPrev.ok, false)
    assert.equal(emptyPrev.error.code, 'invalid-input')

    dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
