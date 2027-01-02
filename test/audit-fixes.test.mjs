// Regression tests for the deep adversarial security & reliability audit (C1, C3, H1-H5, M3-M4, L2, ephemeral files).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parsePnpmLockPins, buildPinnedInstallSpec, stripPeerSuffixes } from '../src/core/lockfile.js'
import { checkCrossVersionUpdates, normalizeRestoreSpec, verifyInstalledSpec } from '../src/core/installer.js'
import { buildPluginBrief, runFullAudit } from '../src/core/checker.js'
import { validateCordisYaml } from '../src/core/yaml-check.js'
import { inspectFilePath, scanTextForSecrets } from '../src/core/secret-scanner.js'
import { appendDeferredBlocks, mergeProviderIntoLlmBlock, parseLlmProviders, splitLlmBlockByProviders } from '../src/core/machine.js'
import {
  applyBaselineDeferredToSnapshot,
  collectLocalSnapshot,
  createPreRestoreBackup,
  decodePortableText,
  directorySubset,
  encodePortableText,
  buildPathReplacements,
  finishBackup,
  rollbackBackup,
  writeRestoredSnapshotFiles,
} from '../src/core/snapshot.js'
import { deleteSnapshotFilesFromGithub, pullSnapshotFromGithub, pushSnapshotToGithub } from '../src/core/github.js'
import { loadGuardState, saveGuardState, writeJsonAtomic } from '../src/core/storage.js'
import { diffThreeWay } from '../src/core/sync-merge.js'

const join = path.join
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s) }
const read = f => fs.readFileSync(f, 'utf8')
const site = t => {
  const homeDir = fs.mkdtempSync(join(os.tmpdir(), 'dsh-audit-fix-'))
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }))
  const dshHome = join(homeDir, '.dsh')
  return { homeDir, dshHome, profileDir: join(dshHome, 'profiles/desktop'), guardDir: join(dshHome, 'plugin-guard') }
}

function fakeGithub() {
  const blobs = new Map(), trees = new Map(), commits = new Map()
  const sha1 = s => createHash('sha1').update(s).digest('hex')
  const blobSha = b => createHash('sha1').update(Buffer.from(`blob ${b.length}\0`)).update(b).digest('hex')
  const putTree = e => { const s = sha1(JSON.stringify(e)); trees.set(s, e); return s }
  let head = sha1('c0')
  commits.set(head, { tree: putTree([]), parents: [] })
  const res = (status, data) => new Response(JSON.stringify(data), { status })
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname.replace('/repos/u/r', '')
    const m = (init.method || 'GET').toUpperCase()
    const body = init.body ? JSON.parse(init.body) : null
    let x
    if (p === '' && m === 'GET') return res(200, { private: true, full_name: 'u/r', default_branch: 'main', html_url: 'https://github.com/u/r' })
    if (p === '/git/ref/heads/main') return res(200, { object: { sha: head } })
    if ((x = p.match(/^\/git\/commits\/(\w+)$/))) return res(200, { sha: x[1], tree: { sha: commits.get(x[1]).tree } })
    if ((x = p.match(/^\/git\/trees\/(\w+)$/))) return res(200, { tree: trees.get(x[1]), truncated: false })
    if ((x = p.match(/^\/git\/blobs\/(\w+)$/))) return res(200, { content: blobs.get(x[1]) ?? '', encoding: 'base64' })
    if (p === '/git/blobs') { const b = Buffer.from(body.content, 'base64'); blobs.set(blobSha(b), b.toString('base64')); return res(201, { sha: blobSha(b) }) }
    if (p === '/git/trees') {
      const map = new Map((trees.get(body.base_tree) || []).map(e => [e.path, e]))
      for (const e of body.tree) {
        if (e.sha === null) map.delete(e.path)
        else map.set(e.path, e)
      }
      return res(201, { sha: putTree([...map.values()]) })
    }
    if (p === '/git/commits') { const s = sha1(body.tree + Math.random()); commits.set(s, { tree: body.tree, parents: body.parents }); return res(201, { sha: s }) }
    if (p === '/git/refs/heads/main') {
      if (!commits.get(body.sha).parents.includes(head)) return res(422, { message: 'not ff' })
      head = body.sha
      return res(200, {})
    }
    return res(404, { message: p })
  }
  return { args: { token: 't', owner: 'u', repoName: 'r', fetchImpl }, head: () => head }
}

// ── [C1] Post-restart verification waits for inspectRuntimeFibers: true ──────
test('C1: pendingRestoreVerification is NOT prematurely cleared at t=0s and catches runtime fiber failures at t=10s', async t => {
  const o = site(t)
  write(join(o.profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['crashy-plug'] } },
    dependencies: { 'crashy-plug': '1.0.0' },
  }))
  write(join(o.profileDir, 'node_modules/crashy-plug/package.json'), JSON.stringify({ name: 'crashy-plug', version: '1.0.0' }))
  const bak = createPreRestoreBackup(o)
  finishBackup(bak)

  saveGuardState(o.guardDir, {
    version: 1,
    lastHostPid: process.pid + 99999, // simulate prior DSH PID before restart
    pendingRestoreVerification: {
      backupId: bak.backupId,
      restoredInPid: process.pid + 99999,
      checkedAfterRestart: false,
      failedPlugins: [],
    },
  })

  const sc = { ok: true, checkedAt: new Date().toISOString(), checks: [], runtime: { runtimeVersion: '0.4.1', builtinPackages: new Map() } }
  // 1) Startup t=0s pass (inspectRuntimeFibers = false): must NOT stamp verified=true or clear pendingRestoreVerification
  const st0 = await runFullAudit({ profileDir: o.profileDir, guardDir: o.guardDir, selfCheck: sc, writeChanges: false, inspectRuntimeFibers: false })
  assert.ok(st0.pendingRestoreVerification, 'pendingRestoreVerification preserved across t=0s pass')
  const meta0 = JSON.parse(read(join(bak.destDir, 'backup-meta.json')))
  assert.notEqual(meta0.verified, true)

  // 2) Runtime t=10s pass (inspectRuntimeFibers = true) with a FAILED Cordis fiber: must catch crashy-plug!
  const mockHost = {
    loader: {
      entries: () => [{
        disabled: false,
        options: { name: 'crashy-plug' },
        fiber: { uid: 1, state: 3, error: new Error('boom on boot') }, // 3 = FAILED in Cordis
      }],
    },
  }
  const st10 = await runFullAudit({
    profileDir: o.profileDir,
    guardDir: o.guardDir,
    selfCheck: sc,
    hostContext: mockHost,
    writeChanges: false,
    inspectRuntimeFibers: true,
  })
  assert.equal(st10.pendingRestoreVerification?.checkedAfterRestart, true)
  assert.deepEqual(st10.pendingRestoreVerification?.failedPlugins?.map(p => p.id), ['crashy-plug'])

  // 3) Healthy runtime t=10s pass marks backup verified=true and clears pendingRestoreVerification
  const stOk = await runFullAudit({
    profileDir: o.profileDir,
    guardDir: o.guardDir,
    selfCheck: sc,
    hostContext: { loader: { entries: () => [] } },
    writeChanges: false,
    inspectRuntimeFibers: true,
  })
  assert.equal(stOk.pendingRestoreVerification, null)
  const metaOk = JSON.parse(read(join(bak.destDir, 'backup-meta.json')))
  assert.equal(metaOk.verified, true)
})

// ── [C3] file:/// URL portable encoding/decoding & missing-script guard ─────
test('C3: file:/// URLs round-trip cleanly across Windows/POSIX and trigger missing-script Phase-1 check', t => {
  const o = site(t)
  const modelsDir = join(o.homeDir, 'MyModels')
  const reps = buildPathReplacements({ homeDir: o.homeDir, dshHome: o.dshHome, extraPaths: [{ id: 'uncensored-models', rootPath: modelsDir }] })
  const origUrl = `file:///${modelsDir.replace(/\\/g, '/').replace(/^\/+/, '')}/dsh-local-web-toggle/lib/index.js`
  const encoded = encodePortableText(`- insert:\n    - id: x\n      name: ${origUrl}\n`, reps)
  assert.match(encoded, /\{\{EXTRA:uncensored-models\}\}\/dsh-local-web-toggle\/lib\/index\.js/)

  const newDir = join(o.homeDir, 'MovedModels')
  const decoded = decodePortableText(encoded, { homeDir: o.homeDir, dshHome: o.dshHome, extraPathMap: { 'uncensored-models': newDir } })
  assert.match(decoded, /name: file:\/\/\//)
  assert.doesNotMatch(decoded, /file:\/\/\/\/[A-Za-z]/)

  // Also test Linux-originated 2-slash placeholder `file://{{EXTRA:...}}` decoded onto current OS
  const fromLinux = decodePortableText('name: file://{{EXTRA:uncensored-models}}/a.js', {
    homeDir: o.homeDir,
    dshHome: o.dshHome,
    extraPathMap: { 'uncensored-models': newDir },
  })
  assert.match(fromLinux, /^name: file:\/\/\//)

  // Missing script via file:/// URL must abort in Phase 1 before touching disk
  write(join(o.profileDir, 'package.json'), '{"dependencies":{},"dsh":{"profile":{"bundles":[]}}}')
  assert.throws(
    () => writeRestoredSnapshotFiles({
      ...o,
      snapshotConfig: { includeCore: true, extraPaths: [] },
      baseline: null,
      remoteManifest: { includedModules: ['core', 'custom:uncensored-models'], customRules: [{ id: 'uncensored-models' }] },
      remoteFilesMap: {
        'snapshot/profile/cordis.patch.yml': '- insert:\n    - id: x\n      name: file:///{{EXTRA:uncensored-models}}/missing.js\n',
        'snapshot/custom/uncensored-models/other.ini': 'x=1\n',
      },
      customPathMap: { 'uncensored-models': newDir },
    }),
    /本地脚本/
  )
})

// ── [H1] Fail-closed lockfile verification, multi-peer suffixes, git+https ───
test('H1: verifyInstalledSpec fails closed on missing integrity/commit; multi-peer & git+https#path work', () => {
  assert.equal(
    stripPeerSuffixes('https://x.test/p.tgz(@deepseek-ai/cordis@4.3.1)(react@19.3.1(loose-envify@1.4.0))'),
    'https://x.test/p.tgz'
  )

  const lock = `
importers:
  .:
    dependencies:
      multi-peer-url:
        specifier: https://example.com/multi-peer.tgz
        version: https://example.com/multi-peer.tgz(@deepseek-ai/cordis@4.3.1)(react@19.3.1)

packages:
  'multi-peer-url@https://example.com/multi-peer.tgz':
    resolution: {integrity: sha512-MULTI==, tarball: https://example.com/multi-peer.tgz}
    version: 2.0.0
`
  const pins = parsePnpmLockPins(lock, { 'multi-peer-url': 'https://example.com/multi-peer.tgz' })
  assert.equal(pins['multi-peer-url']?.integrity, 'sha512-MULTI==')
  assert.equal(buildPinnedInstallSpec(pins['multi-peer-url']), 'https://example.com/multi-peer.tgz')

  // git+https://github.com/owner/repo.git#path:/sub must rewrite to github:owner/repo#<sha>&path:/sub
  assert.equal(
    buildPinnedInstallSpec({
      spec: 'git+https://github.com/owner/repo.git#path:/skills/plug',
      resolved: 'https://codeload.github.com/owner/repo/tar.gz/' + 'a'.repeat(40) + '#path:/skills/plug',
      commit: 'a'.repeat(40),
    }),
    `github:owner/repo#${'a'.repeat(40)}&path:/skills/plug`
  )

  assert.equal(normalizeRestoreSpec({ name: 'p', spec: 'http://127.0.0.1:9000/p.tgz' }), 'http://127.0.0.1:9000/p.tgz')

  // Fail-closed when actualPin.integrity or actualPin.commit is null!
  assert.throws(
    () => verifyInstalledSpec(
      { name: 'p', spec: 'https://x/p.tgz', expectedIntegrity: 'sha512-WANT==' },
      { name: 'p', version: '1.0.0' },
      { lockPins: { p: { spec: 'https://x/p.tgz', resolved: 'https://x/p.tgz', commit: 'b'.repeat(40), integrity: null } } }
    ),
    /校验值不一致/
  )
  assert.throws(
    () => verifyInstalledSpec(
      { name: 'p', spec: 'github:o/r', expectedCommit: 'c'.repeat(40) },
      { name: 'p', version: '1.0.0' },
      { lockPins: { p: { spec: 'github:o/r', resolved: 'https://x/p.tgz', commit: null, integrity: 'sha512-X==' } } }
    ),
    /提交号不一致/
  )
})

// ── [H2] Post-restore package.json baseline is clean & preserves deferred link: deps on push ─
test('H2: freshly restored machine has 0 pending changes and preserves deferred link: deps on next push', async t => {
  const a = site(t), b = site(t), gh = fakeGithub()
  const localPlugDir = join(a.homeDir, 'MyBundle')
  write(join(localPlugDir, 'index.js'), 'export const name = "my-bundle"\n')
  write(join(a.profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-ops', 'my-bundle'] } },
    dependencies: {
      'dsh-ops': '^0.5.0',
      'my-bundle': `link:${localPlugDir.replace(/\\/g, '/')}`,
    },
  }, null, 2))
  write(join(a.profileDir, 'node_modules/dsh-ops/package.json'), JSON.stringify({ name: 'dsh-ops', version: '0.5.13' }))
  write(join(a.profileDir, 'node_modules/my-bundle/package.json'), JSON.stringify({ name: 'my-bundle', version: '0.1.0' }))
  write(join(a.profileDir, 'cordis.patch.yml'), '- id: ui-theme\n  config:\n    fontSize: 16\n')

  const cfgA = { includeCore: true, extraPaths: [{ id: 'my-bundle-dir', name: 'Bundle', rootPath: localPlugDir, optionalOnNewMachine: true }] }
  const snapA = collectLocalSnapshot({ ...a, snapshotConfig: cfgA })
  await pushSnapshotToGithub({ ...gh.args, pluginsMd: '', manifest: snapA.manifest, files: snapA.files })

  // Machine B already installed exact `0.5.13` via Step 2 (differs from `^0.5.0`) and does NOT map my-bundle-dir
  write(join(b.profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    dependencies: { 'dsh-ops': '0.5.13' },
  }, null, 2))
  write(join(b.profileDir, 'node_modules/dsh-ops/package.json'), JSON.stringify({ name: 'dsh-ops', version: '0.5.13' }))

  const pulled = await pullSnapshotFromGithub(gh.args)
  const cfgB = { includeCore: true, extraPaths: [] }
  const resB = writeRestoredSnapshotFiles({
    ...b,
    snapshotConfig: cfgB,
    baseline: null,
    remoteManifest: pulled.manifest,
    remoteFilesMap: pulled.filesMap,
    conflictResolutions: { 'snapshot/profile/package.json': 'remote' },
  })
  const baseB = { ...resB.nextBaseline, commitSha: pulled.commitSha }

  // Immediately after restore, local snapshot + applyBaselineDeferredToSnapshot matches baseline with 0 pending changes!
  const snapBCheck = collectLocalSnapshot({ ...b, snapshotConfig: cfgB })
  applyBaselineDeferredToSnapshot(snapBCheck, baseB, { appendDeferredBlocksFn: appendDeferredBlocks })
  const quickDiff = diffThreeWay({
    base: baseB.files,
    local: snapBCheck.digests,
    remote: baseB.files,
    includedModules: snapBCheck.manifest.includedModules,
  })
  assert.equal(quickDiff.counts.keep + quickDiff.counts.conflict, 0, '0 pending changes immediately after restore')

  // Machine B installs a brand-new plugin `extra-plug` and pushes -> must succeed AND keep `my-bundle` in cloud!
  const pkgB = JSON.parse(read(join(b.profileDir, 'package.json')))
  pkgB.dependencies['extra-plug'] = '1.2.3'
  pkgB.dsh.profile.bundles.push('extra-plug')
  write(join(b.profileDir, 'package.json'), JSON.stringify(pkgB, null, 2))
  write(join(b.profileDir, 'node_modules/extra-plug/package.json'), JSON.stringify({ name: 'extra-plug', version: '1.2.3' }))

  const snapBPush = collectLocalSnapshot({ ...b, snapshotConfig: cfgB })
  applyBaselineDeferredToSnapshot(snapBPush, baseB, { appendDeferredBlocksFn: appendDeferredBlocks })
  await pushSnapshotToGithub({
    ...gh.args,
    pluginsMd: '',
    expectedHead: baseB.commitSha,
    baselineFiles: baseB.files,
    manifest: snapBPush.manifest,
    files: snapBPush.files,
  })

  const afterPull = await pullSnapshotFromGithub(gh.args)
  const cloudPkg = JSON.parse(afterPull.filesMap['snapshot/profile/package.json'])
  assert.equal(cloudPkg.dependencies['my-bundle'], 'link:{{EXTRA:my-bundle-dir}}', 'deferred link: dep preserved in cloud')
  assert.equal(cloudPkg.dependencies['dsh-ops'], '^0.5.0', 'original range specifier preserved when version unchanged')
  assert.equal(cloudPkg.dependencies['extra-plug'], '1.2.3', 'new plugin from Machine B pushed')
})

// ── [H3] checkCrossVersionUpdates excludes link:/workspace:/http:// + disabled brief ─
test('H3: checkCrossVersionUpdates never queries npmjs.org for link:, workspace:, or http:// plugins', async t => {
  const o = site(t)
  write(join(o.profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['real-npm-plug'] } },
    dependencies: {
      'real-npm-plug': '1.0.0',
      'private-link-plug': 'link:C:/secret/private-link-plug',
      'ws-plug': 'workspace:*',
      'http-plug': 'http://internal/p.tgz',
    },
  }))
  for (const n of ['real-npm-plug', 'private-link-plug', 'ws-plug', 'http-plug']) {
    write(join(o.profileDir, `node_modules/${n}/package.json`), JSON.stringify({ name: n, version: '1.0.0' }))
  }
  // 用临时清单生成真实体检结果，只模拟 DSH 版本和内置包，不依赖本机安装。
  const audit = await runFullAudit({
    profileDir: o.profileDir,
    guardDir: o.guardDir,
    selfCheck: { ok: true, runtime: { runtimeVersion: '0.4.1', builtinPackages: new Map() } },
    writeChanges: false,
  })
  assert.deepEqual(audit.plugins.map(p => p.id).sort(), [
    'http-plug', 'private-link-plug', 'real-npm-plug', 'ws-plug',
  ])
  const queried = []
  const res = await checkCrossVersionUpdates({
    profileDir: o.profileDir,
    guardDir: o.guardDir,
    fetchImpl: async url => {
      queried.push(String(url))
      return new Response(JSON.stringify({ version: '1.0.0' }), { status: 200 })
    },
  })
  assert.equal(res.checkedCount, 1)
  assert.deepEqual(queried, ['https://registry.npmjs.org/real-npm-plug/latest'])
  assert.match(buildPluginBrief(loadGuardState(o.guardDir), 'private-link-plug'), /主动停用/)
})

// ── [H4] directorySubset restores agent-default-model + llm-pi-ai YAML edge cases ─
test('H4: directorySubset includes agent-default-model and handles providers: {} / config siblings / comments', () => {
  const patch = `- id: agent-default-model
  config:
    provider: my-local
    model: m1
- id: llm-pi-ai
  config:
    timeout: 30000
    providers:
      # cloud comment
      cloud-a:
        baseURL: https://a.example/v1
      # local comment
      my-local:
        baseURL: http://127.0.0.1:18081/v1
`
  const sub = directorySubset({
    manifest: {
      includedModules: ['core', 'custom:models'],
      customRules: [{ id: 'models', name: 'Models', linkedBlocks: ['provider:llm-pi-ai/my-local'] }],
    },
    filesMap: {
      'snapshot/profile/cordis.patch.yml': patch,
      'snapshot/custom/models/models_router.ini': '[m1]\n',
    },
  }, 'models', 'D:/Models')
  assert.match(sub.filesMap['snapshot/profile/cordis.patch.yml'], /id: agent-default-model/)

  // Inter-provider comment must NOT be swallowed into cloud-a
  const parsed = parseLlmProviders(patch.split('- id: llm-pi-ai\n')[1] ? `- id: llm-pi-ai\n${patch.split('- id: llm-pi-ai\n')[1]}` : patch)
  const cloudProvider = parsed.providers.find(p => p.id === 'cloud-a')
  assert.doesNotMatch(cloudProvider.text, /local comment/)

  // Removing all providers when sibling `timeout: 30000` exists keeps the llm-pi-ai block with timeout
  const splitAll = splitLlmBlockByProviders(`- id: llm-pi-ai\n  config:\n    timeout: 30000\n    providers:\n      only-one:\n        baseURL: http://127.0.0.1:18081/v1`, ['only-one'])
  assert.ok(splitAll.remainingBlock)
  assert.match(splitAll.remainingBlock, /timeout: 30000/)

  // Merging into `providers: {}` and into `config:` without duplicate `config:`
  const mergedEmpty = mergeProviderIntoLlmBlock('- id: llm-pi-ai\n  config:\n    providers: {}', 'p1', '      p1:\n        baseURL: http://127.0.0.1:18081/v1')
  assert.equal(validateCordisYaml(mergedEmpty + '\n').ok, true)
  const mergedNoProv = mergeProviderIntoLlmBlock('- id: llm-pi-ai\n  config:\n    timeout: 10', 'p1', '      p1:\n        baseURL: http://127.0.0.1:18081/v1')
  assert.equal((mergedNoProv.match(/^\s*config:/gm) || []).length, 1)
  assert.equal(validateCordisYaml(mergedNoProv + '\n').ok, true)
})

// ── [H5] validateCordisYaml accepts valid multi-line Cordis YAML & rejects corruption ─
test('H5: validateCordisYaml accepts multi-line !!js |, flow arrays, quoted colon keys, and []', () => {
  const complexValid = `
- id: test-plugin
  config:
    filter: !!js |
      (ctx) => {
        return Boolean(ctx)
      }
    disabledEngines: [
      "bing",
      "baidu"
    ]
    "std:timer": true
    multilineQuote: "hello
      world"
`
  // Test both builtin parser (no profileDir) and external parser (live DSH profile if present)
  assert.equal(validateCordisYaml(complexValid).ok, true)
  assert.equal(validateCordisYaml('[]\n').ok, true)
  assert.equal(validateCordisYaml('- id: bad\n\tconfig:\n    a: 1\n').ok, false)
  assert.equal(validateCordisYaml('- id: bad\n  path: "{{EXTRA:unmapped}}/a.js"\n').ok, false)
})

// ── [M3, M4, L2, web_mode_state.json] ────────────────────────────────────────
test('M3/M4/L2: single-file custom delete, rescue requires an explicit backup, delete-remote updates rule counts, web_mode_state excluded', async t => {
  assert.equal(inspectFilePath('web_mode_state.json').blocked, true)
  assert.equal(inspectFilePath('web_mode_state.json').category, 'junk')
  assert.equal(scanTextForSecrets('client.js', 'fetch(url, { credentials: "same-origin" })').length, 0)

  const o = site(t), gh = fakeGithub()
  const singleFile = join(o.homeDir, 'single.ini')
  write(singleFile, 'k=1\n')
  write(join(o.profileDir, 'package.json'), '{"dependencies":{},"dsh":{"profile":{"bundles":[]}}}')

  // Single-file custom rule push -> remote delete -> local restore opt-in delete
  const cfg = { includeCore: true, includePluginData: false, extraPaths: [{ id: 'one-ini', name: 'One', rootPath: singleFile }] }
  const snap1 = collectLocalSnapshot({ ...o, snapshotConfig: cfg })
  const p1 = await pushSnapshotToGithub({ ...gh.args, pluginsMd: '', manifest: snap1.manifest, files: snap1.files })
  const base1 = { commitSha: p1.commitSha, files: { ...snap1.digests } }

  await deleteSnapshotFilesFromGithub({
    ...gh.args,
    deletePaths: ['snapshot/custom/one-ini/single.ini'],
    expectedHead: p1.commitSha,
  })
  const pulledAfterDel = await pullSnapshotFromGithub(gh.args)
  assert.equal(pulledAfterDel.manifest.customRules.find(r => r.id === 'one-ini')?.fileCount, 0)

  const delRestore = writeRestoredSnapshotFiles({
    ...o,
    snapshotConfig: cfg,
    baseline: base1,
    remoteManifest: pulledAfterDel.manifest,
    remoteFilesMap: pulledAfterDel.filesMap,
    includePluginData: false,
    conflictResolutions: { 'snapshot/custom/one-ini/single.ini': 'delete' },
  })
  finishBackup(delRestore.backup)
  assert.equal(fs.existsSync(singleFile), false, 'single-file custom rule deleted cleanly')

  // M4: create a newer incomplete backup after the complete backup; rescue without an ID must not guess.
  await new Promise(r => setTimeout(r, 15))
  const incompleteBak = createPreRestoreBackup(o)
  assert.notEqual(incompleteBak.backupId, delRestore.backup.backupId)
  assert.throws(()=>rollbackBackup(o.guardDir),/留底编号/)
  const rolled = rollbackBackup(o.guardDir,delRestore.backup.backupId)
  assert.equal(rolled.backupId, delRestore.backup.backupId)
  assert.equal(read(singleFile), 'k=1\n')
})
