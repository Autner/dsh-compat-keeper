import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {managerIds,isSelfPkg} from '../src/core/identity.js'
import {collectLocalSnapshot,writeRestoredSnapshotFiles,planSnapshotRestore} from '../src/core/snapshot.js'
import {generatePluginsJson,parsePluginsManifest,pausePluginManual,resumePluginManual} from '../src/core/checker.js'
import {versionSwaps,checkRestoreSpecs,removePluginsBestEffort,updatePluginToVersion} from '../src/core/installer.js'
import {resolveGuardDir} from '../src/core/storage.js'
const [current,,legacy,,guard] = managerIds
const pkgKey='snapshot/profile/package.json'
function site(t,alias,enabled=true){
 const homeDir=mkdtempSync(join(tmpdir(),'dsh-rename-'))
 t.after(()=>rmSync(homeDir,{recursive:true,force:true}))
 const dshHome=join(homeDir,'.dsh'),profileDir=join(dshHome,'profiles/desktop'),guardDir=resolveGuardDir(dshHome)
 assert.equal(guardDir,join(dshHome,'plugin-guard'))
 mkdirSync(profileDir,{recursive:true})
 const pkg=join(profileDir,'package.json')
 const body={dependencies:{alpha:'1.0.0',[alias]:'link:/local/manager',beta:'2.0.0'},dsh:{profile:{bundles:enabled?['alpha',alias,'beta']:['alpha','beta']}}}
 writeFileSync(pkg,JSON.stringify(body))
 return {homeDir,dshHome,profileDir,guardDir,snapshotConfig:{includeCore:true},pkg,body}
}
for(const a of managerIds)test('self protected under '+a,async t=>{
 const o=site(t,a)
 assert(isSelfPkg(a))
 const output=generatePluginsJson(o.body)
 assert.equal(output.format,'dsh-compat-keeper-manifest')
 assert(!output.plugins.some(p=>p.name===a))
 assert(!parsePluginsManifest(JSON.stringify({plugins:[{name:a}]})).items.length)
 assert.throws(()=>checkRestoreSpecs([{name:a,spec:a+'@1.0.0'}]))
 assert.throws(()=>versionSwaps([{name:a,canReplace:true,local:'1.0.0',cloud:'2.0.0'}],{[a]:'strict'}))
 for(const f of [pausePluginManual,resumePluginManual])assert.throws(()=>f({...o,pkgName:a}))
 await assert.rejects(()=>updatePluginToVersion({...o,pkgName:a}),/环境管理器/)
 assert.deepEqual(await removePluginsBestEffort({...o,names:[a]}),{removed:[],errors:[]})
 const snap=collectLocalSnapshot(o)
 assert(!JSON.stringify(snap).includes('/local/manager'))
 assert(!snap.manifest.pausedPlugins.includes(a))
 assert.deepEqual(JSON.parse(readFileSync(o.pkg)),o.body)
})
for(const [local,other] of [[legacy,current],[current,legacy],[current,guard],[guard,current]]){
 for(const active of [true,false])test('restore '+other+' to '+local+' active='+active,t=>{
  const o=site(t,local,active)
  const remote={dependencies:{alpha:'1.0.0',[other]:'0.4.0',beta:'2.0.0'},dsh:{profile:{bundles:['beta',other,'alpha']}}}
  const opt={...o,remoteFilesMap:{[pkgKey]:JSON.stringify(remote)},remoteManifest:{includedModules:['core'],bundleOrder:remote.dsh.profile.bundles,pausedPlugins:[local]},conflictResolutions:{[pkgKey]:'remote'}}
  const plan=planSnapshotRestore(opt)
  assert(!plan.missingPlugins.some(x=>isSelfPkg(x.name)))
  const result=writeRestoredSnapshotFiles(opt)
  const pkg=JSON.parse(readFileSync(o.pkg))
  assert.deepEqual(pkg.dependencies,o.body.dependencies)
  assert.deepEqual(pkg.dsh.profile.bundles,active?['beta',local,'alpha']:['beta','alpha'])
  assert(result.written.includes('profile/package.json'))
 })
}
test('no model backup rule: core remains portable and does not leak an unbound local entry',t=>{
 const o=site(t,current)
 const txt='- id: theme\n  value: green\n- insert:\n    - id: dsh-local-model-manager\n      name: file:///D:/Repo/dsh-local-model-manager/lib/index.js\n      config:\n        modelsRoot: file:///D:/Models\n- id: llm-pi-ai\n  config:\n    providers:\n      local-uncensored:\n        baseURL: http://127.0.0.1:18081/v1\n'
 writeFileSync(join(o.profileDir,'cordis.patch.yml'),txt)
 const snap=collectLocalSnapshot(o)
 const patch=snap.files.find(f=>f.path.endsWith('cordis.patch.yml')).content
 assert.match(patch,/green/)
 assert.doesNotMatch(patch,/D:|EXTRA|local-uncensored|dsh-local-model-manager/)
 assert(snap.skipped.some(i=>i.path==='dsh-local-model-manager'))
})
test('project links follow the renamed GitHub repository without changing the v1 format', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  const slug = 'Autner/dsh-environment-manager'
  const url = 'https://github.com/' + slug
  assert.equal(pkg.name, current)
  assert.equal(pkg.repository.url, 'git+' + url + '.git')
  assert.equal(pkg.homepage, url + '#readme')
  assert.ok(read('client.js').includes("const REPO_URL = '" + url + "'"))
  assert.ok(read('src/core/selfcheck.js').includes(url))
  assert.ok(read('README.md').includes('github:' + slug))
  assert.equal(generatePluginsJson({ dependencies: {} }).format, 'dsh-compat-keeper-manifest')
})
