// Tests for the 5 pre-release improvements:
// 1) URL/GitHub plugin lockfile pinning & integrity check
// 2) Full 4-status plugin audit (active / disabled / quarantined / broken)
// 3) Deletion sync (push confirmDeletes + conflict guard + delete-remote + restore delete & rollback)
// 4) Generic directorySubset + multi-provider llm-pi-ai preservation
// 5) Transactional restore: dry-run YAML check, mid-write auto-rollback, post-restart verification
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parsePnpmLockPins, buildPinnedInstallSpec } from '../src/core/lockfile.js'
import { checkRestoreSpecs, verifyInstalledSpec } from '../src/core/installer.js'
import { runFullAudit } from '../src/core/checker.js'
import { validateCordisYaml } from '../src/core/yaml-check.js'
import { detectLinkedBlocks, splitUnmapped, appendDeferredBlocks } from '../src/core/machine.js'
import {
  collectLocalSnapshot,
  planSnapshotRestore,
  writeRestoredSnapshotFiles,
  directorySubset,
  rollbackBackup,
} from '../src/core/snapshot.js'
import {
  pushSnapshotToGithub,
  pullSnapshotFromGithub,
  deleteSnapshotFilesFromGithub,
} from '../src/core/github.js'
import { digestFileContent as digest } from '../src/core/sync-merge.js'

const join = path.join
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s) }
const read = f => fs.readFileSync(f, 'utf8')
const site = t => {
  const homeDir = fs.mkdtempSync(join(os.tmpdir(), 'dsh-pre-'))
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
  const headPaths = () => trees.get(commits.get(head).tree).map(e => e.path)
  return { args: { token: 't', owner: 'u', repoName: 'r', fetchImpl }, head: () => head, headPaths }
}

// ── 1. Lockfile pinning for URL / GitHub plugins ─────────────────────────────
test('A1: lockfile pins extract exact commit and integrity, and detect tampered tarballs', () => {
  const lock = `
importers:
  .:
    dependencies:
      dsh-plugin-aitoearn:
        specifier: github:yikart/AiToEarn#path:/skills/dsh-plugin-aitoearn
        version: https://codeload.github.com/yikart/AiToEarn/tar.gz/becdc3894536684d49f0a8533f1ef21ee21475ca#path:/skills/dsh-plugin-aitoearn
      dsh-purge-community:
        specifier: https://github.com/x/y/releases/download/v1.9.13/dsh-purge-community.tgz
        version: https://github.com/x/y/releases/download/v1.9.13/dsh-purge-community.tgz

packages:
  dsh-plugin-aitoearn@https://codeload.github.com/yikart/AiToEarn/tar.gz/becdc3894536684d49f0a8533f1ef21ee21475ca#path:/skills/dsh-plugin-aitoearn:
    resolution: {gitHosted: true, integrity: sha512-AAA111==, path: /skills/dsh-plugin-aitoearn, tarball: https://codeload.github.com/yikart/AiToEarn/tar.gz/becdc3894536684d49f0a8533f1ef21ee21475ca}
    version: 0.1.1

  dsh-purge-community@https://github.com/x/y/releases/download/v1.9.13/dsh-purge-community.tgz:
    resolution: {integrity: sha512-BBB222==, tarball: https://github.com/x/y/releases/download/v1.9.13/dsh-purge-community.tgz}
    version: 1.9.13
`
  const deps = {
    'dsh-plugin-aitoearn': 'github:yikart/AiToEarn#path:/skills/dsh-plugin-aitoearn',
    'dsh-purge-community': 'https://github.com/x/y/releases/download/v1.9.13/dsh-purge-community.tgz',
  }
  const pins = parsePnpmLockPins(lock, deps)
  assert.equal(pins['dsh-plugin-aitoearn'].commit, 'becdc3894536684d49f0a8533f1ef21ee21475ca')
  assert.equal(pins['dsh-plugin-aitoearn'].integrity, 'sha512-AAA111==')
  assert.equal(
    buildPinnedInstallSpec(pins['dsh-plugin-aitoearn']),
    'github:yikart/AiToEarn#becdc3894536684d49f0a8533f1ef21ee21475ca&path:/skills/dsh-plugin-aitoearn'
  )
  assert.equal(pins['dsh-purge-community'].integrity, 'sha512-BBB222==')

  const item = {
    name: 'dsh-purge-community',
    spec: pins['dsh-purge-community'].resolved,
    expectedIntegrity: 'sha512-BBB222==',
    expectedVersion: '1.9.13',
  }
  assert.doesNotThrow(() => verifyInstalledSpec(item, { name: 'dsh-purge-community', version: '1.9.13' }, { lockPins: pins }))
  assert.throws(
    () => verifyInstalledSpec(item, { name: 'dsh-purge-community', version: '1.9.13' }, {
      lockPins: { 'dsh-purge-community': { ...pins['dsh-purge-community'], integrity: 'sha512-TAMPERED==' } },
    }),
    /校验值不一致/
  )
})

// ── 2. Full 4-status plugin audit ────────────────────────────────────────────
test('A2: runFullAudit includes user-disabled and link plugins with unified 4-status summary', async t => {
  const o = site(t)
  write(join(o.profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'plug-active'] } },
    dependencies: {
      'plug-active': '1.0.0',
      'plug-disabled-ok': '1.0.0',
      'plug-disabled-link': 'link:../local-plug',
    },
  }))
  write(join(o.profileDir, 'node_modules/plug-active/package.json'), JSON.stringify({ name: 'plug-active', version: '1.0.0' }))
  write(join(o.profileDir, 'node_modules/plug-disabled-ok/package.json'), JSON.stringify({ name: 'plug-disabled-ok', version: '1.0.0', engines: { dsh: '<0.3.0' } }))
  write(join(o.profileDir, 'node_modules/plug-disabled-link/package.json'), JSON.stringify({ name: 'plug-disabled-link', version: '0.1.0' }))
  const sc = { ok: true, checkedAt: new Date().toISOString(), checks: [], runtime: { runtimeVersion: '0.4.1', builtinPackages: new Map() } }
  const st = await runFullAudit({ profileDir: o.profileDir, guardDir: o.guardDir, selfCheck: sc, writeChanges: false })
  assert.equal(st.summary.total, 3)
  assert.equal(st.summary.active, 1)
  assert.equal(st.summary.disabled, 2)
  assert.equal(st.summary.quarantined, 0)
  assert.equal(st.summary.broken, 0)
  const disOk = st.plugins.find(p => p.id === 'plug-disabled-ok')
  assert.equal(disOk.status, 'disabled')
  assert.equal(disOk.compatStatus, 'bridged')
  // Must NOT auto-enable disabled plugins
  const pkgAfter = JSON.parse(read(join(o.profileDir, 'package.json')))
  assert.deepEqual(pkgAfter.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'plug-active'])
})

// ── 3. Deletion sync (push confirm + conflict block + remote delete + restore) ─
test('A3: explicit local delete removes from cloud HEAD; concurrent remote edit blocks delete; restore delete is opt-in and reversible', async t => {
  const a = site(t), b = site(t), gh = fakeGithub()
  const pkg = JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } })
  write(join(a.profileDir, 'package.json'), pkg)
  write(join(a.homeDir, '.agents/skills/s1/SKILL.md'), '# skill 1\n')
  write(join(a.homeDir, '.agents/skills/s2/SKILL.md'), '# skill 2\n')
  const cfg = { includeCore: true, extraPaths: [] }

  // A pushes s1 + s2
  const sA1 = collectLocalSnapshot({ ...a, snapshotConfig: cfg })
  const p1 = await pushSnapshotToGithub({ ...gh.args, pluginsMd: '', manifest: sA1.manifest, files: sA1.files })
  const baseA = { commitSha: p1.commitSha, files: { ...sA1.digests } }

  // B restores s1 + s2
  write(join(b.profileDir, 'package.json'), pkg)
  const pull1 = await pullSnapshotFromGithub(gh.args)
  const rB1 = writeRestoredSnapshotFiles({ ...b, snapshotConfig: cfg, baseline: null, remoteManifest: pull1.manifest, remoteFilesMap: pull1.filesMap })
  const baseB = { ...rB1.nextBaseline, commitSha: pull1.commitSha }
  assert.equal(read(join(b.homeDir, '.agents/skills/s2/SKILL.md')), '# skill 2\n')

  // A deletes s2 locally and explicitly confirms deleting it from cloud
  fs.unlinkSync(join(a.homeDir, '.agents/skills/s2/SKILL.md'))
  const sA2 = collectLocalSnapshot({ ...a, snapshotConfig: cfg })
  // If baseline says another PC modified s2, delete MUST be rejected
  await assert.rejects(
    pushSnapshotToGithub({
      ...gh.args,
      pluginsMd: '',
      expectedHead: baseA.commitSha,
      baselineFiles: { ...baseA.files, 'snapshot/skills/agents/s2/SKILL.md': 'stale-sha' },
      manifest: sA2.manifest,
      files: sA2.files,
      deletePaths: ['snapshot/skills/agents/s2/SKILL.md'],
    }),
    /阻止删除/
  )

  const p2 = await pushSnapshotToGithub({
    ...gh.args,
    pluginsMd: '',
    expectedHead: baseA.commitSha,
    baselineFiles: baseA.files,
    manifest: sA2.manifest,
    files: sA2.files,
    deletePaths: ['snapshot/skills/agents/s2/SKILL.md'],
  })
  assert.equal(p2.deletedCount, 1)
  assert.ok(!gh.headPaths().includes('snapshot/skills/agents/s2/SKILL.md'))

  // B pulls: preview flags s2 as remote-deleted; default keeps it; explicit delete removes & rollback brings it back
  const pull2 = await pullSnapshotFromGithub(gh.args)
  const planB2 = planSnapshotRestore({ ...b, snapshotConfig: cfg, baseline: baseB, remoteManifest: pull2.manifest, remoteFilesMap: pull2.filesMap })
  assert.ok(planB2.fileChoices.some(c => c.key === 'snapshot/skills/agents/s2/SKILL.md' && c.kind === 'remote-deleted'))

  writeRestoredSnapshotFiles({ ...b, snapshotConfig: cfg, baseline: baseB, remoteManifest: pull2.manifest, remoteFilesMap: pull2.filesMap })
  assert.ok(fs.existsSync(join(b.homeDir, '.agents/skills/s2/SKILL.md')), 'default keeps local file')

  const rBDel = writeRestoredSnapshotFiles({
    ...b,
    snapshotConfig: cfg,
    baseline: baseB,
    remoteManifest: pull2.manifest,
    remoteFilesMap: pull2.filesMap,
    conflictResolutions: { 'snapshot/skills/agents/s2/SKILL.md': 'delete' },
  })
  assert.ok(!fs.existsSync(join(b.homeDir, '.agents/skills/s2/SKILL.md')), 'explicit delete removes file')
  rollbackBackup(rBDel.backup)
  assert.equal(read(join(b.homeDir, '.agents/skills/s2/SKILL.md')), '# skill 2\n', 'rollback restores deleted file')

  // Explicit single-file delete from cloud
  const delRes = await deleteSnapshotFilesFromGithub({
    ...gh.args,
    deletePaths: ['snapshot/skills/agents/s1/SKILL.md'],
    expectedHead: p2.commitSha,
  })
  assert.deepEqual(delRes.removed, ['snapshot/skills/agents/s1/SKILL.md'])
  assert.ok(!gh.headPaths().includes('snapshot/skills/agents/s1/SKILL.md'))
})

// ── 4. Generic directorySubset + multi-provider llm-pi-ai preservation ───────
test('A4: generic directorySubset restores one directory and its provider without disturbing other providers in llm-pi-ai', t => {
  const b = site(t)
  const patchRemote = `- id: agent-default-model
  config:
    provider: my-local
    model: demo
- insert:
    - id: my-local-helper
      name: "{{EXTRA:my-models}}/helper.js"
- id: llm-pi-ai
  config:
    providers:
      cloud-custom:
        baseURL: https://api.example.com/v1
      my-local:
        baseURL: http://127.0.0.1:18081/v1
- id: ui-theme
  config:
    fontSize: 18
`
  const rule = { id: 'my-models', name: 'My Models', optionalOnNewMachine: true }
  const links = detectLinkedBlocks(rule, patchRemote, { fileRelPaths: ['models_router.ini', 'helper.js'] })
  assert.deepEqual(links.sort(), ['insert:my-local-helper', 'provider:llm-pi-ai/my-local'])

  // Deferring my-models removes ONLY my-local provider + agent-default-model pointing at it, leaving cloud-custom intact!
  const split = splitUnmapped(patchRemote, {}, [{ ...rule, linkedBlocks: links }])
  assert.match(split.text, /cloud-custom:/)
  assert.doesNotMatch(split.text, /my-local:|my-local-helper|agent-default-model/)
  // Re-attaching deferred blocks brings my-local back cleanly inside llm-pi-ai
  const reattached = appendDeferredBlocks(split.text, Object.fromEntries(split.deferred.map(d => [d.key, d.text])))
  assert.match(reattached.content, /cloud-custom:/)
  assert.match(reattached.content, /my-local:/)
  assert.match(reattached.content, /my-local-helper/)

  // On machine B with another provider already configured, directorySubset merges only my-local
  write(join(b.profileDir, 'package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }))
  write(join(b.profileDir, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      office-api:
        baseURL: https://office.example.com/v1
- id: ui-theme
  config:
    fontSize: 14
`)
  const targetDir = join(b.homeDir, 'NewModels')
  const pulled = {
    manifest: {
      includedModules: ['core', 'custom:my-models'],
      customRules: [{ ...rule, linkedBlocks: links, isSingleFile: false }],
    },
    filesMap: {
      'snapshot/profile/cordis.patch.yml': patchRemote,
      'snapshot/custom/my-models/helper.js': '// helper at {{EXTRA:my-models}}\n',
    },
  }
  const sub = directorySubset(pulled, 'my-models', targetDir)
  writeRestoredSnapshotFiles({
    ...b,
    snapshotConfig: { includeCore: true, extraPaths: [] },
    baseline: null,
    remoteManifest: sub.manifest,
    remoteFilesMap: sub.filesMap,
    customPathMap: { 'my-models': targetDir },
    conflictResolutions: { 'snapshot/custom/my-models/helper.js': 'remote' },
  })
  const patchAfter = read(join(b.profileDir, 'cordis.patch.yml'))
  assert.match(patchAfter, /office-api:/, 'existing provider preserved')
  assert.match(patchAfter, /my-local:/, 'restored provider added')
  assert.match(patchAfter, /fontSize: 14/, 'theme untouched by directorySubset')
  assert.equal(validateCordisYaml(patchAfter).ok, true)
})

// ── 5. Transactional restore: YAML dry-run check + mid-write auto-rollback ───
test('A5: invalid YAML aborts before touching disk; mid-write crash auto-rolls back all earlier writes', t => {
  const o = site(t)
  const origPatch = '- id: ui-theme\n  config:\n    fontSize: 14\n'
  const origCompat = '{"ok":true}\n'
  write(join(o.profileDir, 'package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }))
  write(join(o.profileDir, 'cordis.patch.yml'), origPatch)
  write(join(o.profileDir, 'compatibility.json'), origCompat)

  // Bad YAML (tab indentation) must abort in Phase 1 before any file is written
  assert.throws(
    () => writeRestoredSnapshotFiles({
      ...o,
      snapshotConfig: { includeCore: true, extraPaths: [] },
      baseline: null,
      remoteManifest: { includedModules: ['core'], customRules: [] },
      remoteFilesMap: {
        'snapshot/profile/cordis.patch.yml': '- id: bad\n\tconfig:\n    x: 1\n',
        'snapshot/profile/compatibility.json': '{"ok":false}\n',
      },
      conflictResolutions: { 'snapshot/profile/compatibility.json': 'remote' },
    }),
    /语法校验失败/
  )
  assert.equal(read(join(o.profileDir, 'compatibility.json')), origCompat, 'Phase 1 failure left disk untouched')

  // Mid-write crash on the 2nd file must auto-roll back the 1st written file AND remove any newly created file
  assert.throws(
    () => writeRestoredSnapshotFiles({
      ...o,
      snapshotConfig: { includeCore: true, extraPaths: [] },
      baseline: null,
      remoteManifest: { includedModules: ['core'], customRules: [] },
      remoteFilesMap: {
        'snapshot/profile/cordis.patch.yml': '- id: ui-theme\n  config:\n    fontSize: 20\n',
        'snapshot/profile/compatibility.json': '{"changed":true}\n',
        'snapshot/skills/agents/new-skill/SKILL.md': '# brand new\n',
      },
      conflictResolutions: { 'id:ui-theme': 'remote', 'snapshot/profile/compatibility.json': 'remote' },
      _beforeWrite: (_item, idx) => { if (idx === 2) throw new Error('simulated disk full') },
    }),
    /simulated disk full/
  )
  assert.equal(read(join(o.profileDir, 'cordis.patch.yml')), origPatch, 'rolled back cordis.patch.yml')
  assert.equal(read(join(o.profileDir, 'compatibility.json')), origCompat, 'rolled back compatibility.json')
  assert.ok(!fs.existsSync(join(o.homeDir, '.agents/skills/new-skill/SKILL.md')), 'new file not left behind')
})
