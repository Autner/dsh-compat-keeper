// Follow-up regression tests for the independent review of fix/v0.5.0-reliability.
// Offline only: temp directories, an in-memory GitHub fake and a loopback TCP server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { separateTun, keepTun, splitUnmapped, appendDeferredBlocks } from '../src/core/machine.js'
import { collectLocalSnapshot, writeRestoredSnapshotFiles } from '../src/core/snapshot.js'
import { pushSnapshotToGithub, pullSnapshotFromGithub } from '../src/core/github.js'
import { scanTextForSecrets, scanLocalPaths } from '../src/core/secret-scanner.js'
import { checkRestoreSpecs, verifyInstalledSpec } from '../src/core/installer.js'
import { sendOverSocket } from '../src/core/proxy-fetch.js'

const join = path.join
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s) }
const read = f => fs.readFileSync(f, 'utf8')
const site = t => {
  const homeDir = fs.mkdtempSync(join(os.tmpdir(), 'dsh-followup-'))
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }))
  const dshHome = join(homeDir, '.dsh')
  return { homeDir, dshHome, profileDir: join(dshHome, 'profiles/desktop'), guardDir: join(dshHome, 'plugin-guard') }
}

// Minimal stateful GitHub Git Data API fake with base_tree semantics.
function fakeGithub() {
  const blobs = new Map(), trees = new Map(), commits = new Map()
  const sha1 = s => createHash('sha1').update(s).digest('hex')
  const blobSha = b => createHash('sha1').update(Buffer.from(`blob ${b.length}\0`)).update(b).digest('hex')
  const putTree = e => { const s = sha1(JSON.stringify(e)); trees.set(s, e); return s }
  const readme = Buffer.from('# r\n'); blobs.set(blobSha(readme), readme.toString('base64'))
  let head = sha1('c0'); commits.set(head, { tree: putTree([{ path: 'README.md', mode: '100644', type: 'blob', sha: blobSha(readme) }]), parents: [] })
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
  return { args: { token: 't', owner: 'u', repoName: 'r', fetchImpl }, head: () => head }
}

test('TUN lines nested deeper than config go back under the same parent, or restore stops', () => {
  const local = '- id: web-search-free\n  config:\n    fetch:\n      allowFakeIpCidrs:\n        - 198.18.0.0/16\n      timeout: 5\n- id: theme\n  config: {}\n'
  const { clean, held, anchor } = separateTun(local)
  assert.equal(anchor, '    fetch:')
  assert.doesNotMatch(clean, /allowFakeIpCidrs/)
  const remote = '- id: web-search-free\n  config:\n    toolbox: true\n    fetch:\n      timeout: 9\n'
  const out = keepTun(remote, held, anchor)
  assert.match(out, /    fetch:\n      allowFakeIpCidrs:\n        - 198\.18\.0\.0\/16\n      timeout: 9/)
  assert.throws(() => keepTun('- id: web-search-free\n  config:\n    toolbox: true\n', held, anchor), /不能安全保留/)
})

test('a comment mentioning allowFakeIpCidrs does not block sync', () => {
  const text = '- id: web-search-free\n  config:\n    # allowFakeIpCidrs is machine local\n    toolbox: true\n'
  assert.equal(separateTun(text).clean, text.replace(/\n$/, '\n'))
})

test('deferred rows keep their leading comment; the previous row is untouched', () => {
  const text = '- id: general\n  config:\n    a: 1\n# local model interface\n- insert:\n    - id: toggle\n      name: "{{EXTRA:models}}/index.js"\n- id: theme\n  config:\n    b: 2\n'
  const { text: kept, deferred } = splitUnmapped(text, {})
  assert.match(kept, /- id: general\n  config:\n    a: 1\n- id: theme/)
  assert.doesNotMatch(kept, /local model interface|EXTRA/)
  assert.equal(deferred.length, 1)
  assert.match(deferred[0].text, /^# local model interface\n- insert:/)
  const back = appendDeferredBlocks(kept, { [deferred[0].key]: deferred[0].text })
  assert.deepEqual(back.added, [deferred[0].key])
  assert.equal(appendDeferredBlocks(back.content, { [deferred[0].key]: deferred[0].text }).added.length, 0)
})

test('package.json: an unmapped link plugin is deferred, the rest of the plugin list is restored', t => {
  const o = site(t)
  write(join(o.profileDir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: { 'dsh-ops': '0.5.13' } }))
  const remotePkg = { dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-ops', 'openmotion-workspace'] } }, dependencies: { 'dsh-ops': '0.5.13', 'openmotion-workspace': 'link:{{EXTRA:dsh-bundle}}' } }
  const res = writeRestoredSnapshotFiles({ ...o, snapshotConfig: { includeCore: true, extraPaths: [] }, baseline: null,
    remoteManifest: { includedModules: ['core'], bundleOrder: remotePkg.dsh.profile.bundles, customRules: [] },
    remoteFilesMap: { 'snapshot/profile/package.json': JSON.stringify(remotePkg) },
    conflictResolutions: { 'snapshot/profile/package.json': 'remote' } })
  const pkg = JSON.parse(read(join(o.profileDir, 'package.json')))
  assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'dsh-ops'])
  assert.equal(pkg.dependencies['openmotion-workspace'], undefined)
  assert.deepEqual(res.deferredDependencies, ['openmotion-workspace'])
})

test('after a restore that kept local changes, the next push is accepted and keeps deferred rows', async t => {
  const a = site(t), b = site(t), gh = fakeGithub()
  const patchA = '- id: theme\n  config:\n    size: 16\n- insert:\n    - id: toggle\n      name: "{{EXTRA:uncensored-models}}/index.js"\n'
  // Machine A pushes a snapshot (written directly in portable form).
  const files = [{ path: 'snapshot/profile/cordis.patch.yml', content: patchA }]
  const digest = (await import('../src/core/sync-merge.js')).digestFileContent
  const manifest = { includedModules: ['core'], customRules: [], files: files.map(f => ({ path: f.path, size: f.content.length, sha256: digest(f.path, f.content) })) }
  await pushSnapshotToGithub({ ...gh.args, manifest, files, pluginsMd: '' })
  // Machine B has its own theme and no models; it restores keeping local theme.
  write(join(b.profileDir, 'cordis.patch.yml'), '- id: theme\n  config:\n    size: 12\n')
  write(join(b.profileDir, 'package.json'), '{"dependencies":{},"dsh":{"profile":{"bundles":[]}}}')
  const pulled = await pullSnapshotFromGithub(gh.args)
  const cfg = { includeCore: true, extraPaths: [] }
  const res = writeRestoredSnapshotFiles({ ...b, snapshotConfig: cfg, baseline: null, remoteManifest: pulled.manifest, remoteFilesMap: pulled.filesMap, conflictResolutions: { 'id:theme': 'local' } })
  assert.match(read(join(b.profileDir, 'cordis.patch.yml')), /size: 12/)
  assert.ok(res.nextBaseline.deferredPatchBlocks['insert:toggle'])
  const baseline = { ...res.nextBaseline, commitSha: pulled.commitSha }
  // B pushes: must be accepted (no permanent "unresolved difference"), and must carry the deferred row.
  const snap = collectLocalSnapshot({ ...b, snapshotConfig: cfg })
  const pf = snap.files.find(f => f.path === 'snapshot/profile/cordis.patch.yml')
  const kept = appendDeferredBlocks(pf.content, baseline.deferredPatchBlocks)
  pf.content = kept.content
  snap.manifest.files.find(f => f.path === pf.path).sha256 = digest(pf.path, pf.content)
  await pushSnapshotToGithub({ ...gh.args, expectedHead: baseline.commitSha, baselineFiles: baseline.files, manifest: snap.manifest, files: snap.files, pluginsMd: '' })
  const after = await pullSnapshotFromGithub(gh.args)
  const pushedPatch = after.filesMap['snapshot/profile/cordis.patch.yml']
  assert.match(pushedPatch, /size: 12/)
  assert.match(pushedPatch, /\{\{EXTRA:uncensored-models\}\}/)
})

test('raw local home paths in any pushed file block the push', t => {
  const o = site(t)
  write(join(o.profileDir, 'package.json'), '{"dependencies":{},"dsh":{"profile":{"bundles":[]}}}')
  write(join(o.homeDir, '.cc-safety-net/rules/rule.json'), JSON.stringify({ command_tools: [], note: join(o.homeDir, 'x') }))
  const snap = collectLocalSnapshot({ ...o, snapshotConfig: { includeCore: true, extraPaths: [] } })
  assert.ok(snap.secretFindings.some(f => f.kind === '本机绝对路径' && f.path === 'snapshot/safety/rule.json'))
  const fwd = scanLocalPaths([{ path: 'a', content: o.homeDir.replace(/\\/g, '/') + '/y' }], [o.homeDir])
  assert.equal(fwd.length, 1)
  assert.equal(scanLocalPaths([{ path: 'a', content: 'C:/Other/place' }], [o.homeDir]).length, 0)
})

test('scanner catches x-api-key, access_key, URL query keys and slash-leading secrets', () => {
  const hit = s => scanTextForSecrets('f', s).length > 0
  assert.ok(hit('"x-api-key": "a1b2c3d4e5f6g7h8i9j0"'))
  assert.ok(hit('access_key = AbCdEfGhIjKlMnOpQr12'))
  assert.ok(hit('url: https://api.example.com/v1?api_key=AbCdEfGhIjKlMnOpQr12'))
  assert.ok(hit('token: "/Zm9vYmFyYmF6cXV4MTIzNDU2"'))
  assert.ok(!hit('apiKeyEnv: LOCAL_UNCENSORED_KEY'))
  assert.ok(!hit('baseURL: http://127.0.0.1:18081/v1'))
  assert.ok(!hit('token_path: /usr/local/share/tokens'))
})

test('restore specs: exact npm versions or pinned URLs only', () => {
  assert.doesNotThrow(() => checkRestoreSpecs([
    { name: 'dsh-ops', spec: 'dsh-ops@0.5.13' },
    { name: 'dsh-plugin-aitoearn', spec: 'github:yikart/AiToEarn#becdc3894536684d49f0a8533f1ef21ee21475ca&path:/skills/dsh-plugin-aitoearn', expectedCommit: 'becdc3894536684d49f0a8533f1ef21ee21475ca' },
    { name: 'dsh-purge-community', spec: 'https://github.com/x/y/releases/download/v1.9.13/dsh-purge-community.tgz', expectedIntegrity: 'sha512-abc' },
  ]))
  assert.throws(() => checkRestoreSpecs([{ name: 'unpinned-gh', spec: 'github:yikart/AiToEarn#path:/skills/x' }]), /无法锁定/)
  assert.deepEqual(checkRestoreSpecs([{ name: 'unpinned-gh', spec: 'github:yikart/AiToEarn' }], { unpinnedChoices: { 'unpinned-gh': 'skip' } }).skipped, ['unpinned-gh'])
  assert.equal(checkRestoreSpecs([{ name: 'unpinned-gh', spec: 'github:yikart/AiToEarn' }], { unpinnedChoices: { 'unpinned-gh': 'latest' } }).toInstall.length, 1)
  assert.throws(() => checkRestoreSpecs([{ name: 'a', spec: null }]), /不能确定原版/)
  assert.throws(() => checkRestoreSpecs([{ name: 'a', spec: 'a@^1.2.0' }]), /不能确定原版/)
  assert.doesNotThrow(() => verifyInstalledSpec({ name: 'a', spec: 'a@1.0.0' }, { name: 'a', version: '1.0.0' }))
  assert.throws(() => verifyInstalledSpec({ name: 'a', spec: 'a@1.0.0' }, { name: 'a', version: '1.0.1' }))
  assert.throws(() => verifyInstalledSpec({ name: 'a', spec: 'github:o/r' }, { name: 'b', version: '1.0.0' }))
})

test('proxy-fetch really sends the request over the supplied (tunnel) socket', async t => {
  const seen = []
  const server = net.createServer(sock => sock.once('data', d => {
    seen.push(d.toString('latin1').split('\r\n')[0])
    sock.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{"ok":true}')
  }))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const socket = net.connect(server.address().port, '127.0.0.1')
  await new Promise(r => socket.once('connect', r))
  // The host name does not resolve: success proves Node used our socket instead of dialing it.
  const res = await sendOverSocket(new URL('https://unresolvable.invalid/repos/x'), socket, { method: 'GET', headers: {} })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
  assert.equal(seen[0], 'GET /repos/x HTTP/1.1')
})
