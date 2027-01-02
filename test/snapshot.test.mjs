import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { listSnapshotCommits, pullSnapshotFromGithub, pushSnapshotToGithub } from '../src/core/github.js'
import { isProxyBypassed, parseWindowsProxyRegistry } from '../src/core/proxy-fetch.js'
import { inspectFilePath, scanSnapshotFiles, scanTextForSecrets } from '../src/core/secret-scanner.js'
import {
  buildPathReplacements,
  checkSafeWriteTarget,
  collectLocalSnapshot,
  createPreRestoreBackup,
  decodePortableText,
  encodePortableText,
  planSnapshotRestore,
  scanCustomPathRule,
  writeRestoredSnapshotFiles,
} from '../src/core/snapshot.js'
import {
  diffThreeWay,
  digestFileContent,
  mergeCordisPatchYml,
  mergeProfilePackageJson,
} from '../src/core/sync-merge.js'
import { buildWindowsFolderPickerScript } from '../src/host/dialog.js'
import { installGuardRoutes } from '../src/host/routes.js'

function mkTmpDir(prefix = 'compat-keeper-v05-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('proxy-fetch parses Windows registry proxy formats and NO_PROXY rules', () => {
  const regPlain = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
`
  assert.equal(parseWindowsProxyRegistry(regPlain), 'http://127.0.0.1:7890')

  const regMulti = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891
`
  assert.equal(parseWindowsProxyRegistry(regMulti), 'http://127.0.0.1:7891')

  const regOff = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`
  assert.equal(parseWindowsProxyRegistry(regOff), null)
  assert.equal(isProxyBypassed('https://api.github.com/user', { NO_PROXY: 'localhost,.github.com' }), true)
  assert.equal(isProxyBypassed('https://api.github.com/user', { NO_PROXY: 'localhost,example.com' }), false)
})

test('secret-scanner blocks credential files and plaintext secrets while allowing env references', () => {
  assert.equal(inspectFilePath('.credentials.yaml').blocked, true)
  assert.equal(inspectFilePath('.credentials.yaml').category, 'secret')
  assert.equal(inspectFilePath('profiles/desktop/.npmrc').blocked, true)
  assert.equal(inspectFilePath('profiles/desktop/.npmrc').category, 'machine')
  assert.equal(inspectFilePath('ssh/id_ed25519').blocked, true)
  assert.equal(inspectFilePath('models/qwen.gguf').blocked, true)
  assert.equal(inspectFilePath('snapshot/profile/cordis.patch.yml').blocked, false)

  const safeYaml = `
- id: opencode-go
  config:
    apiKeyEnv: DSH_OPENCODE_GO_ACCOUNT_4884888D9C0A99EF6DAE3B35D611A8CC
- id: llm-pi-ai
  config:
    apiKeyEnv: LOCAL_UNCENSORED_KEY
    note: "use <token> or \${GITHUB_TOKEN} placeholder"
`
  assert.deepEqual(scanTextForSecrets('cordis.patch.yml', safeYaml), [])

  const leaky = [
    'provider: openai',
    `apiKey: "${'sk-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'}"`,
    `gh: "${'ghp_' + '1234567890abcdefghij1234567890'}"`,
  ].join('\n')
  const hits = scanTextForSecrets('slim_config.json', leaky)
  assert.equal(hits.length, 2)
  assert.equal(hits[0].line, 2)
  assert.match(hits[0].excerpt, /^sk-Ab…456$/)
  assert.equal(hits[1].line, 3)

  const batchHits = scanSnapshotFiles([{ path: 'snapshot/custom/a/slim_config.json', content: leaky }])
  assert.equal(batchHits.length, 2)
})

test('sync-merge normalizes JSON/CRLF digests, merges cordis.patch.yml by id block, and preserves paused bundles', () => {
  const d1 = digestFileContent('a.json', '{\r\n  "b": 1,\r\n  "a": 2\r\n}')
  const d2 = digestFileContent('a.json', '{"a":2,"b":1}\n')
  assert.equal(d1, d2)

  // Selective module barrier prevents wiping unselected modules
  const diff = diffThreeWay({
    base: { 'snapshot/profile/cordis.patch.yml': 'h1', 'snapshot/plugin-data/storages/workspace.json': 'w1' },
    local: { 'snapshot/profile/cordis.patch.yml': 'h1', 'snapshot/plugin-data/storages/workspace.json': 'w1' },
    remote: { 'snapshot/profile/cordis.patch.yml': 'h2' },
    includedModules: ['core'],
  })
  assert.equal(diff.actions.find(a => a.path.includes('workspace.json')).action, 'skip')
  assert.equal(diff.actions.find(a => a.path.includes('cordis.patch.yml')).action, 'import')

  // Block-level cordis.patch.yml merge
  const basePatch = `# header\n- id: ui-theme\n  config:\n    fontSize: 15\n# purge comment\n- id: dsh-purge\n  config:\n    enabled: true\n`
  const localPatch = `# header\n- id: ui-theme\n  config:\n    fontSize: 16\n# purge comment\n- id: dsh-purge\n  config:\n    enabled: true\n`
  const remotePatch = `# header\n- id: ui-theme\n  config:\n    fontSize: 15\n# purge comment\n- id: dsh-purge\n  config:\n    enabled: false\n- id: web-search-free\n  config:\n    toolbox: true\n`
  const cleanMerged = mergeCordisPatchYml(basePatch, localPatch, remotePatch)
  assert.equal(cleanMerged.conflicts.length, 0)
  assert.match(cleanMerged.content, /fontSize: 16/)
  assert.match(cleanMerged.content, /enabled: false/)
  assert.match(cleanMerged.content, /toolbox: true/)

  // Both edited ui-theme => conflict with resolution support
  const remoteConflict = basePatch.replace('fontSize: 15', 'fontSize: 18')
  const withConflict = mergeCordisPatchYml(basePatch, localPatch, remoteConflict, { 'id:ui-theme': 'local' })
  assert.equal(withConflict.conflicts.length, 1)
  assert.equal(withConflict.conflicts[0].label, 'ui-theme')
  assert.match(withConflict.content, /fontSize: 16/)

  // Package.json merge preserves exact bundle order and keeps paused plugins disabled
  const mergedPkg = mergeProfilePackageJson(
    {
      dependencies: { 'dsh-better-sidebar': '0.37.0', 'local-only-pkg': '1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-better-sidebar', 'local-only-pkg'] } },
    },
    {
      dependencies: {
        'dsh-better-sidebar': '0.37.0',
        '@zhangfengshun/dsh-remote-ssh': '2.4.69',
        'dsh-media-desk': '2.7.2',
      },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-better-sidebar', '@zhangfengshun/dsh-remote-ssh'] } },
    },
    {
      pausedPlugins: ['dsh-media-desk'],
      remoteBundleOrder: ['@deepseek-ai/dsh-base', 'dsh-better-sidebar', '@zhangfengshun/dsh-remote-ssh'],
    }
  )
  assert.equal(mergedPkg.dependencies['dsh-media-desk'], '2.7.2')
  assert.equal(mergedPkg.dsh.profile.bundles.includes('dsh-media-desk'), false)
  assert.ok(
    mergedPkg.dsh.profile.bundles.indexOf('dsh-better-sidebar') <
    mergedPkg.dsh.profile.bundles.indexOf('@zhangfengshun/dsh-remote-ssh')
  )
  assert.equal(mergedPkg.dsh.profile.bundles.includes('local-only-pkg'), true)
})

test('snapshot collects, templates paths, restores to new machine paths, and rescue.mjs rolls back cleanly', () => {
  const root = mkTmpDir()
  try {
    const homeA = path.join(root, 'homeA')
    const dshHomeA = path.join(homeA, '.dsh')
    const profileA = path.join(dshHomeA, 'profiles', 'desktop')
    const guardA = path.join(dshHomeA, 'plugin-guard')
    const modelsA = path.join(root, 'Uncensored_Models')
    fs.mkdirSync(profileA, { recursive: true })
    fs.mkdirSync(path.join(homeA, '.agents', 'skills', 'demo-skill'), { recursive: true })
    fs.mkdirSync(path.join(modelsA, 'dsh-local-web-toggle', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(modelsA, 'engine'), { recursive: true })

    fs.writeFileSync(path.join(profileA, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-better-sidebar', '@zhangfengshun/dsh-remote-ssh'] } },
      dependencies: {
        'dsh-better-sidebar': '0.37.0',
        '@zhangfengshun/dsh-remote-ssh': '2.4.69',
        'dsh-media-desk': '2.7.2',
      },
    }, null, 2))
    fs.writeFileSync(
      path.join(profileA, 'cordis.patch.yml'),
      `- insert:\n    - id: dsh-local-web-toggle\n      name: ${path.join(modelsA, 'dsh-local-web-toggle', 'lib', 'index.js')}\n- id: ui-theme\n  config:\n    fontSize: 17\n`
    )
    fs.writeFileSync(path.join(profileA, 'compatibility.json'), '{"dsh-media-desk@2.7.2":["0.4.1-alpha.1"]}\n')
    fs.writeFileSync(path.join(profileA, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    fs.writeFileSync(path.join(homeA, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '# Demo Skill\n')
    fs.writeFileSync(path.join(modelsA, 'slim_config.json'), '{"default_web_mode":false}\n')
    fs.writeFileSync(path.join(modelsA, 'dsh-local-web-toggle', 'lib', 'index.js'), 'export const name = "toggle"\n')
    fs.writeFileSync(path.join(modelsA, 'huge.gguf'), 'fake-weights')
    fs.writeFileSync(path.join(modelsA, 'slim_proxy.log'), 'logs')
    fs.writeFileSync(path.join(modelsA, 'engine', 'llama.exe'), 'bin')

    const snapCfg = {
      includeCore: true,
      includePluginData: false,
      extraPaths: [{ id: 'local-models', name: '本地模型配置', rootPath: modelsA, mode: 'scripts-config' }],
    }

    const dirScan = scanCustomPathRule(snapCfg.extraPaths[0])
    assert.equal(dirScan.ok, true)
    assert.equal(dirScan.files.length, 2)
    assert.ok(dirScan.skipped.length >= 2)

    const snap = collectLocalSnapshot({
      dshHome: dshHomeA,
      profileDir: profileA,
      guardDir: guardA,
      snapshotConfig: snapCfg,
      dshVersion: '0.4.1-alpha.1',
      homeDir: homeA,
    })
    assert.equal(snap.secretFindings.length, 0)
    assert.deepEqual(snap.manifest.pausedPlugins, ['dsh-media-desk'])
    const portablePatch = snap.files.find(f => f.path === 'snapshot/profile/cordis.patch.yml').content
    assert.match(portablePatch, /\{\{EXTRA:local-models\}\}/)
    assert.equal(portablePatch.includes(modelsA), false)

    // Path safety fence rejects traversal
    assert.ok(checkSafeWriteTarget(modelsA, path.join(modelsA, '..', 'escape.txt')))

    // Restore onto Machine B with a brand-new folder path
    const homeB = path.join(root, 'homeB')
    const dshHomeB = path.join(homeB, '.dsh')
    const profileB = path.join(dshHomeB, 'profiles', 'desktop')
    const guardB = path.join(dshHomeB, 'plugin-guard')
    const modelsB = path.join(root, 'NewDrive_Models')
    fs.mkdirSync(profileB, { recursive: true })
    const origPatchB = '- id: ui-theme\n  config:\n    fontSize: 14\n'
    fs.writeFileSync(path.join(profileB, 'cordis.patch.yml'), origPatchB)
    fs.writeFileSync(path.join(profileB, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
      dependencies: {},
    }, null, 2))

    const remoteFilesMap = Object.fromEntries(snap.files.map(f => [f.path, f.content]))
    const plan = planSnapshotRestore({
      dshHome: dshHomeB,
      profileDir: profileB,
      guardDir: guardB,
      snapshotConfig: { includeCore: true, includePluginData: false, extraPaths: [] },
      baseline: null,
      remoteManifest: snap.manifest,
      remoteFilesMap,
      homeDir: homeB,
    })
    assert.equal(plan.missingPlugins.length, 3)
    assert.equal(plan.patchConflicts.length, 1)

    // Pre-restore backup + rescue.mjs
    const bak = createPreRestoreBackup({ profileDir: profileB, guardDir: guardB })
    assert.equal(fs.existsSync(bak.rescueScript), true)

    const restored = writeRestoredSnapshotFiles({
      dshHome: dshHomeB,
      profileDir: profileB,
      guardDir: guardB,
      snapshotConfig: { includeCore: true, includePluginData: false, extraPaths: [] },
      baseline: null,
      remoteManifest: snap.manifest,
      remoteFilesMap,
      conflictResolutions: { 'id:ui-theme': 'remote' },
      customPathMap: { 'local-models': modelsB },
      homeDir: homeB,
    })
    assert.equal(restored.skippedUnsafe.length, 0)
    const patchB = fs.readFileSync(path.join(profileB, 'cordis.patch.yml'), 'utf8')
    assert.match(patchB, /fontSize: 17/)
    assert.ok(patchB.includes(modelsB))
    assert.equal(fs.existsSync(path.join(modelsB, 'slim_config.json')), true)
    assert.equal(fs.existsSync(path.join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md')), true)

    // Run offline rescue.mjs and verify cordis.patch.yml reverts to origPatchB
    execFileSync(process.execPath, [bak.rescueScript,bak.backupId], { stdio: 'pipe' })
    assert.equal(fs.readFileSync(path.join(profileB, 'cordis.patch.yml'), 'utf8'), origPatchB)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('github Git Data API performs single-commit atomic snapshot push, pull, and history listing', async () => {
  const blobs = new Map()
  const trees = new Map()
  const commits = new Map()
  let refSha = 'commit0'
  let blobSeq = 1

  trees.set('tree0', [
    { path: 'README.md', mode: '100644', type: 'blob', sha: 'readme-sha' },
    { path: 'snapshot/stale-old.txt', mode: '100644', type: 'blob', sha: 'stale-sha' },
  ])
  commits.set('commit0', { sha: 'commit0', tree: { sha: 'tree0' }, message: 'init', committer: { date: '2027-01-01T00:00:00Z' } })

  const mockFetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase()
    const u = new URL(url)
    const p = u.pathname
    const mkRes = (status, data) => new Response(JSON.stringify(data), { status })

    if (p === '/repos/Autner/dsh-plugin-config' && method === 'GET') {
      return mkRes(200, { full_name: 'Autner/dsh-plugin-config', private: true, default_branch: 'main', html_url: 'https://github.com/Autner/dsh-plugin-config' })
    }
    if (p === '/repos/Autner/dsh-plugin-config/git/ref/heads/main' && method === 'GET') {
      return mkRes(200, { object: { sha: refSha } })
    }
    if (p.startsWith('/repos/Autner/dsh-plugin-config/git/commits/') && method === 'GET') {
      const sha = p.split('/').pop()
      return mkRes(200, commits.get(sha))
    }
    if (p.startsWith('/repos/Autner/dsh-plugin-config/git/trees/') && method === 'GET') {
      const sha = p.split('/').pop()
      return mkRes(200, { tree: trees.get(sha) || [] })
    }
    if (p === '/repos/Autner/dsh-plugin-config/git/blobs' && method === 'POST') {
      const body = JSON.parse(opts.body)
      const sha = `blob${blobSeq++}`
      blobs.set(sha, body.content)
      return mkRes(201, { sha })
    }
    if (p.startsWith('/repos/Autner/dsh-plugin-config/git/blobs/') && method === 'GET') {
      const sha = p.split('/').pop()
      return mkRes(200, { sha, content: blobs.get(sha), encoding: 'base64' })
    }
    if (p === '/repos/Autner/dsh-plugin-config/git/trees' && method === 'POST') {
      const body = JSON.parse(opts.body)
      const sha = `tree${trees.size}`
      trees.set(sha, body.tree)
      return mkRes(201, { sha })
    }
    if (p === '/repos/Autner/dsh-plugin-config/git/commits' && method === 'POST') {
      const body = JSON.parse(opts.body)
      const sha = `abcdef${commits.size}`
      commits.set(sha, { sha, tree: { sha: body.tree }, message: body.message, committer: { date: '2027-01-01T12:00:00Z' } })
      return mkRes(201, { sha })
    }
    if (p === '/repos/Autner/dsh-plugin-config/git/refs/heads/main' && method === 'PATCH') {
      const body = JSON.parse(opts.body)
      refSha = body.sha
      return mkRes(200, { object: { sha: refSha } })
    }
    if (p === '/repos/Autner/dsh-plugin-config/commits' && method === 'GET') {
      return mkRes(200, [...commits.values()].reverse().map(c => ({
        sha: c.sha,
        commit: { message: c.message, committer: c.committer },
      })))
    }
    return mkRes(404, { message: `not mocked: ${method} ${p}` })
  }

  const pushed = await pushSnapshotToGithub({
    token: 'tok',
    owner: 'Autner',
    repoName: 'dsh-plugin-config',
    pluginsMd: '- dshmarket\n',
    manifest: { schemaVersion: 1, includedModules: ['core'], pausedPlugins: [] },
    files: [{ path: 'snapshot/profile/cordis.patch.yml', content: '- id: a\n' }],
    message: 'test atomic commit',
    fetchImpl: mockFetch,
  })
  assert.equal(pushed.totalFiles, 3)
  assert.equal(pushed.uploadedCount, 3)
  // Stale snapshot file was pruned, README.md preserved
  const latestTree = trees.get(commits.get(refSha).tree.sha)
  assert.equal(latestTree.some(t => t.path === 'README.md'), true)
  assert.equal(latestTree.some(t => t.path === 'snapshot/stale-old.txt'), false)

  const hist = await listSnapshotCommits({ token: 'tok', owner: 'Autner', fetchImpl: mockFetch })
  assert.ok(hist.length >= 1)
  assert.equal(hist[0].sha, pushed.commitSha)

  const pulled = await pullSnapshotFromGithub({ token: 'tok', owner: 'Autner', fetchImpl: mockFetch })
  assert.equal(pulled.pluginsMd, '- dshmarket\n')
  assert.equal(pulled.filesMap['snapshot/profile/cordis.patch.yml'], '- id: a\n')
})

test('snapshot HTTP routes enforce same-origin guard, preview dirs, and block leaky push previews', async () => {
  const root = mkTmpDir()
  try {
    const profileDir = path.join(root, '.dsh', 'profiles', 'desktop')
    const guardDir = path.join(root, '.dsh', 'plugin-guard')
    const customDir = path.join(root, 'custom-scripts')
    fs.mkdirSync(profileDir, { recursive: true })
    fs.mkdirSync(customDir, { recursive: true })
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
      dependencies: {},
    }))
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '- id: ui-theme\n  config:\n    fontSize: 17\n')
    fs.writeFileSync(path.join(customDir, 'helper.py'), 'print("ok")\n')

    const handlers = new Map()
    const ctx = {
      connection: {
        fetch: {
          register(route) {
            handlers.set(route.path, route)
            return () => handlers.delete(route.path)
          },
        },
      },
    }
    installGuardRoutes(ctx, { profileDir, guardDir, logger: console })

    const call = async (routePath, method = 'GET', body = null) => {
      const route = handlers.get(`/api/plugin-guard${routePath}`)
      assert.ok(route, `missing route ${routePath}`)
      const req = new Request(`http://127.0.0.1:3000/api/plugin-guard${routePath}`, {
        method,
        headers: {
          host: '127.0.0.1:3000',
          'x-dsh-plugin-guard': '1',
          'content-type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      const res = await route.fetch(req)
      return res.json()
    }

    const dirRes = await call('/snapshot/preview-dir', 'POST', { name: 'helper', rootPath: customDir, mode: 'scripts-config' })
    assert.equal(dirRes.ok, true)
    assert.equal(dirRes.value.fileCount, 1)

    const cfgRes = await call('/snapshot/config', 'POST', {
      includeCore: true,
      includePluginData: false,
      extraPaths: [{ name: 'helper', rootPath: customDir, mode: 'scripts-config' }],
    })
    assert.equal(cfgRes.ok, true)
    assert.equal(cfgRes.value.customRuleCount, 1)

    const previewOk = await call('/snapshot/push-preview', 'POST', {})
    assert.equal(previewOk.ok, true)
    assert.equal(previewOk.value.blockedBySecrets, false)

    // Inject a plaintext token and confirm preview flags blockedBySecrets
    fs.writeFileSync(path.join(customDir, 'helper.py'), `TOKEN = "${'ghp_' + '1234567890abcdefghij1234567890'}"\n`)
    const previewBad = await call('/snapshot/push-preview', 'POST', {})
    assert.equal(previewBad.ok, true)
    assert.equal(previewBad.value.blockedBySecrets, true)
    assert.equal(previewBad.value.secretFindings.length, 1)

    // Verify pick-directory route is registered and blocks forwarded non-loopback requests
    const pickRoute = handlers.get('/api/plugin-guard/snapshot/pick-directory')
    assert.ok(pickRoute, 'missing /snapshot/pick-directory route')
    const forwardedReq = new Request('http://127.0.0.1:3000/api/plugin-guard/snapshot/pick-directory', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3000',
        'x-dsh-plugin-guard': '1',
        'x-forwarded-for': '203.0.113.5',
      },
      body: '{}',
    })
    const blockedRes = await pickRoute.fetch(forwardedReq)
    assert.equal(blockedRes.status, 403)
    const psScript = buildWindowsFolderPickerScript()
    assert.match(psScript, /FolderBrowserDialog/)
    assert.match(psScript, /DSH_PICK_INITIAL_DIR/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
