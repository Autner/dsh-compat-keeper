// Regression tests for the second independent review (R7-R10). Offline only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { collectLocalSnapshot, writeRestoredSnapshotFiles } from '../src/core/snapshot.js'
import { pushSnapshotToGithub, pullSnapshotFromGithub } from '../src/core/github.js'
import { digestFileContent as digest } from '../src/core/sync-merge.js'

const join = path.join
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s) }
const read = f => fs.readFileSync(f, 'utf8')
const EMPTY_PKG = '{"dependencies":{},"dsh":{"profile":{"bundles":[]}}}'
const site = t => {
  const homeDir = fs.mkdtempSync(join(os.tmpdir(), 'dsh-review2-'))
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }))
  const dshHome = join(homeDir, '.dsh')
  return { homeDir, dshHome, profileDir: join(dshHome, 'profiles/desktop'), guardDir: join(dshHome, 'plugin-guard') }
}
function fakeGithub() {
  const blobs = new Map(), trees = new Map(), commits = new Map()
  const sha1 = s => createHash('sha1').update(s).digest('hex')
  const blobSha = b => createHash('sha1').update(Buffer.from(`blob ${b.length}\0`)).update(b).digest('hex')
  const putTree = e => { const s = sha1(JSON.stringify(e)); trees.set(s, e); return s }
  let head = sha1('c0'); commits.set(head, { tree: putTree([]), parents: [] })
  const res = (status, data) => new Response(JSON.stringify(data), { status })
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname.replace('/repos/u/r', ''), m = (init.method || 'GET').toUpperCase(), body = init.body ? JSON.parse(init.body) : null
    let x
    if (p === '' && m === 'GET') return res(200, { private: true, full_name: 'u/r', default_branch: 'main', html_url: 'https://github.com/u/r' })
    if (p === '/git/ref/heads/main') return res(200, { object: { sha: head } })
    if ((x = p.match(/^\/git\/commits\/(\w+)$/))) return res(200, { sha: x[1], tree: { sha: commits.get(x[1]).tree } })
    if ((x = p.match(/^\/git\/trees\/(\w+)$/))) return res(200, { tree: trees.get(x[1]), truncated: false })
    if ((x = p.match(/^\/git\/blobs\/(\w+)$/))) return res(200, { content: blobs.get(x[1]) ?? '', encoding: 'base64' })
    if (p === '/git/blobs') { const b = Buffer.from(body.content, 'base64'); blobs.set(blobSha(b), b.toString('base64')); return res(201, { sha: blobSha(b) }) }
    if (p === '/git/trees') { const map = new Map((trees.get(body.base_tree) || []).map(e => [e.path, e])); for (const e of body.tree) map.set(e.path, e); return res(201, { sha: putTree([...map.values()]) }) }
    if (p === '/git/commits') { const s = sha1(body.tree + Math.random()); commits.set(s, { tree: body.tree, parents: body.parents }); return res(201, { sha: s }) }
    if (p === '/git/refs/heads/main') { if (!commits.get(body.sha).parents.includes(head)) return res(422, { message: 'not ff' }); head = body.sha; return res(200, {}) }
    return res(404, { message: p })
  }
  return { args: { token: 't', owner: 'u', repoName: 'r', fetchImpl } }
}

test('R7: an unchosen file is not marked synced, so a stale local copy cannot overwrite newer cloud content', async t => {
  const b = site(t), gh = fakeGithub()
  const f = 'snapshot/plugin-data/mnemon/runtime/USER.md'
  const files = [{ path: f, content: 'v2 from other pc\n' }]
  await pushSnapshotToGithub({ ...gh.args, pluginsMd: '', files,
    manifest: { includedModules: ['plugin-data'], customRules: [], files: files.map(x => ({ path: x.path, size: x.content.length, sha256: digest(x.path, x.content) })) } })
  write(join(b.profileDir, 'package.json'), EMPTY_PKG)
  write(join(b.homeDir, '.mnemon/runtime/USER.md'), 'v1 stale\n')
  const pulled = await pullSnapshotFromGithub(gh.args)
  const cfg = { includeCore: false, includePluginData: true, extraPaths: [] }
  const res = writeRestoredSnapshotFiles({ ...b, snapshotConfig: cfg, baseline: null, remoteManifest: pulled.manifest, remoteFilesMap: pulled.filesMap })
  assert.equal(read(join(b.homeDir, '.mnemon/runtime/USER.md')), 'v1 stale\n')
  assert.equal(res.nextBaseline.files[f], undefined)
  const snap = collectLocalSnapshot({ ...b, snapshotConfig: cfg })
  await assert.rejects(
    pushSnapshotToGithub({ ...gh.args, pluginsMd: '', expectedHead: pulled.commitSha, baselineFiles: res.nextBaseline.files, manifest: snap.manifest, files: snap.files }),
    /未解决差异/)
  // An explicit "keep local" is a decision: the next push may publish the local copy.
  const res2 = writeRestoredSnapshotFiles({ ...b, snapshotConfig: cfg, baseline: null, remoteManifest: pulled.manifest, remoteFilesMap: pulled.filesMap, conflictResolutions: { [f]: 'local' } })
  assert.equal(res2.nextBaseline.files[f], digest(f, 'v2 from other pc\n'))
})

test('R9: a locally configured custom dir counts as mapped; a remote change to its row is merged, not kept old', t => {
  const b = site(t)
  const models = join(b.homeDir, 'models'); fs.mkdirSync(models, { recursive: true })
  const rowOld = '- id: llm-pi-ai\n  config:\n    providers:\n      local-uncensored:\n        baseURL: http://127.0.0.1:18081/v1\n'
  const rowNew = rowOld.replace('18081', '18099')
  write(join(b.profileDir, 'package.json'), EMPTY_PKG)
  write(join(b.profileDir, 'cordis.patch.yml'), rowOld)
  const cfg = { includeCore: true, extraPaths: [{ id: 'uncensored-models', name: 'm', rootPath: models, mode: 'scripts-config' }] }
  const res = writeRestoredSnapshotFiles({ ...b, snapshotConfig: cfg, baseline: { files: {}, cordisPatchBase: rowOld },
    remoteManifest: { includedModules: ['core', 'custom:uncensored-models'], customRules: [{ id: 'uncensored-models' }] },
    remoteFilesMap: { 'snapshot/profile/cordis.patch.yml': rowNew }, customPathMap: {} })
  assert.match(read(join(b.profileDir, 'cordis.patch.yml')), /18099/)
  assert.deepEqual(res.nextBaseline.deferredPatchBlocks, {})
})

test('R8: a row deleted on another PC leaves the deferred set instead of coming back on the next push', t => {
  const b = site(t)
  const theme = '- id: theme\n  config:\n    a: 1\n'
  write(join(b.profileDir, 'package.json'), EMPTY_PKG)
  write(join(b.profileDir, 'cordis.patch.yml'), theme)
  const res = writeRestoredSnapshotFiles({ ...b, snapshotConfig: { includeCore: true, extraPaths: [] },
    baseline: { files: {}, cordisPatchBase: theme, deferredPatchBlocks: { 'id:llm-pi-ai': '- id: llm-pi-ai\n  config:\n    providers:\n      local-uncensored:\n        x: 1\n' } },
    remoteManifest: { includedModules: ['core'], customRules: [] }, remoteFilesMap: { 'snapshot/profile/cordis.patch.yml': theme } })
  assert.deepEqual(res.nextBaseline.deferredPatchBlocks, {})
})

test('R10: official bundles are enabled only if this DSH install ships them', t => {
  const b = site(t)
  write(join(b.profileDir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }))
  const remote = { dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-read-aloud-bundle', '@deepseek-ai/only-in-newer-dsh'] } }, dependencies: {} }
  writeRestoredSnapshotFiles({ ...b, snapshotConfig: { includeCore: true, extraPaths: [] }, baseline: null,
    remoteManifest: { includedModules: ['core'], bundleOrder: remote.dsh.profile.bundles, customRules: [] },
    remoteFilesMap: { 'snapshot/profile/package.json': JSON.stringify(remote) }, conflictResolutions: { 'snapshot/profile/package.json': 'remote' },
    builtinPackages: new Map([['@deepseek-ai/dsh-base', {}], ['@deepseek-ai/dsh-read-aloud-bundle', {}]]) })
  assert.deepEqual(JSON.parse(read(join(b.profileDir, 'package.json'))).dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-read-aloud-bundle'])
})
