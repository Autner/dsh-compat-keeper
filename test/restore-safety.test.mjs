// DSH Compat Keeper | offline restore acceptance tests (Node 24+)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const near = fileURLToPath(new URL('../', import.meta.url))
const root = process.env.DSH_TEST_REPO || (fs.existsSync(path.join(near,'src/core/snapshot.js')) ? near :
  path.join(os.homedir(), '.gemini/antigravity/scratch/dsh-plugin-guard'))
const load = k => import(pathToFileURL(path.join(root,'src/core',k+'.js')))
const sn = await load('snapshot'), sm = await load('sync-merge'), gh = await load('github')
const sec = await load('secret-scanner'), inst = await load('installer')
const join = path.join
const put = (file, text) => { fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text) }
const read = f => fs.readFileSync(f,'utf8')
const pkg = (deps={},bundles=[]) => JSON.stringify({name:'demo',private:true,dependencies:deps,dsh:{profile:{bundles}}})
const skill = 'snapshot/skills/agents/demo/SKILL.md'
const pkgKey = 'snapshot/profile/package.json'
const yml = 'snapshot/profile/cordis.patch.yml'
const digest = sm.digestFileContent
function fixture(t) {
  const tmp = fs.mkdtempSync(join(os.tmpdir(),'dsh-restore-spec-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const homeDir=join(tmp,'home'),dshHome=join(homeDir,'.dsh')
  const profileDir=join(dshHome,'profiles/desktop'),guardDir=join(dshHome,'plugin-guard')
  const file=join(homeDir,'.agents/skills/demo/SKILL.md'), ext=join(tmp,'custom')
  fs.mkdirSync(ext);put(join(profileDir,'package.json'),pkg())
  const args={homeDir,dshHome,profileDir,guardDir,snapshotConfig:{includeCore:true},remoteManifest:{includedModules:['core']},remoteFilesMap:{}}
  return {args,tmp,ext,file,profileDir,guardDir,homeDir}
}
const probe = (name,fn) => test(name,t=>fn(fixture(t)))
for (const [label,local,remote,action] of [
 ['local unchanged','old','other','import'],['remote unchanged','mine','old','keep'],
 ['both changed','mine','other','conflict'],['matched','other','other','same']
]) {
  probe('preview: '+label,({args,file})=>{
    put(file,local); args.baseline={files:{[skill]:digest(skill,'old')}}
    args.remoteFilesMap[skill]=remote
    assert.equal(sn.planSnapshotRestore(args).diff.actions.find(x=>x.path===skill).action,action)
  })
  probe('restore follows preview: '+label,({args,file})=>{
    put(file,local);args.baseline={files:{[skill]:digest(skill,'old')}}
    args.remoteFilesMap[skill]=remote
    sn.writeRestoredSnapshotFiles(args)
    assert.equal(read(file),action==='import'?remote:local)
  })
}
probe('restore: unselected module is untouched',({args,file})=>{
  put(file,'keep');args.remoteManifest.includedModules=['plugin-data']
  args.remoteFilesMap[skill]='other';sn.writeRestoredSnapshotFiles(args)
  assert.equal(read(file),'keep')
})
probe('restore: disabled optional data stays untouched',({args})=>{
  const f=join(args.dshHome,'storages/workspace.json')
  put(f,'{}');args.remoteManifest.includedModules=['plugin-data']
  args.remoteFilesMap['snapshot/plugin-data/storages/workspace.json']='{"new":1}'
  sn.writeRestoredSnapshotFiles({...args,includePluginData:false});assert.equal(read(f),'{}')
})
probe('restore: explicitly chosen local section wins',({args,profileDir})=>{
  const p=join(profileDir,'cordis.patch.yml');put(p,'- id: theme\n  color: green\n')
  args.remoteFilesMap[yml]='- id: theme\n  color: red\n'
  sn.writeRestoredSnapshotFiles({...args,conflictResolutions:{'id:theme':'local'}})
  assert.match(read(p),/green/)
})
probe('restore: unresolved YAML conflict must not select cloud by default',({args,profileDir})=>{
  const p=join(profileDir,'cordis.patch.yml');put(p,'- id: theme\n  color: blue\n')
  args.remoteFilesMap[yml]='- id: theme\n  color: red\n'
  sn.writeRestoredSnapshotFiles(args);assert.match(read(p),/blue/)
})
probe('restore: skipped model folder leaves no broken reference',({args,profileDir})=>{
  const p=join(profileDir,'cordis.patch.yml');put(p,'- id: theme\n  color: green\n')
  args.remoteFilesMap[yml]='- insert:\n    - id: demo\n      name: {{EXTRA:models}}/demo.js\n'
  sn.writeRestoredSnapshotFiles(args);assert.doesNotMatch(read(p),/\{\{EXTRA:/)
})
probe('restore: missing package never activated without an install',({args,profileDir})=>{
  args.remoteFilesMap[pkgKey]=pkg({missing:'1.0.0'},['missing'])
  sn.writeRestoredSnapshotFiles(args)
  assert.ok(!JSON.parse(read(join(profileDir,'package.json'))).dsh.profile.bundles.includes('missing'))
})
probe('plan: exact plugin version must not drift to latest',({args})=>{
  args.remoteFilesMap[pkgKey]=pkg({'sample-addon':'1.4.2'})
  const item=sn.planSnapshotRestore(args).missingPlugins[0]
  assert.equal(inst.normalizeRestoreSpec(item),'sample-addon@1.4.2')
})
test('profile: preserve load order and paused dependency',()=>{
 const local=JSON.parse(pkg({local:'1'},['local']))
 const cloud=JSON.parse(pkg({side:'1',ssh:'2',paused:'3'},['side','ssh','paused']))
 const result=sm.mergeProfilePackageJson(local,cloud,{pausedPlugins:['paused']})
 assert.deepEqual(result.dsh.profile.bundles,['side','ssh','local'])
 assert.equal(result.dependencies.paused,'3')
})
probe('custom: a single file is not a directory',({args,tmp})=>{
  const target=join(tmp,'settings.ini')
  args.remoteManifest={customRules:[{id:'demo',isSingleFile:true}],includedModules:['custom:demo']}
  args.remoteFilesMap['snapshot/custom/demo/settings.ini']='ok'
  sn.writeRestoredSnapshotFiles({...args,customPathMap:{demo:target}})
  assert.ok(fs.statSync(target).isFile());assert.equal(read(target),'ok')
})
probe('custom: absolute paths inside router settings relocate',({args,ext,tmp})=>{
  put(join(ext,'router.ini'),'model='+join(ext,'model.gguf'))
  args.snapshotConfig.extraPaths=[{id:'models',rootPath:ext}]
  const snap=sn.collectLocalSnapshot(args), dest=join(tmp,'elsewhere')
  const files=Object.fromEntries(snap.files.map(f=>[f.path,f.content]))
  sn.writeRestoredSnapshotFiles({...args,remoteManifest:snap.manifest,remoteFilesMap:files,customPathMap:{models:dest}})
  assert.ok(read(join(dest,'router.ini')).includes(join(dest,'model.gguf')))
})
probe('custom: manifest should not retain the source drive and folder',({args,ext})=>{
  args.snapshotConfig.extraPaths=[{id:'demo',rootPath:ext}]
  assert.ok(!sn.collectLocalSnapshot(args).manifest.customRules[0].sourcePathHint.includes(ext))
})
probe('custom: restore preserves inclusion and exclusion rules',({args,ext,tmp})=>{
 args.snapshotConfig.extraPaths=[{id:'cfg',rootPath:ext,mode:'custom',includeExts:['.ini'],excludeNames:['private']}]
 const snap=sn.collectLocalSnapshot(args)
 const result=sn.writeRestoredSnapshotFiles({...args,snapshotConfig:{},remoteManifest:snap.manifest,customPathMap:{cfg:join(tmp,'new')}})
 assert.deepEqual(result.updatedConfig.extraPaths[0].includeExts,['.ini'])
 assert.deepEqual(result.updatedConfig.extraPaths[0].excludeNames,['private'])
})
probe('custom: 201st file is included or reported, never silently lost',({ext})=>{
 for(let i=0;i<201;i++)put(join(ext,String(i)+'.ini'),'data')
 const scan=sn.scanCustomPathRule({rootPath:ext,mode:'scripts-config'})
 assert.ok(scan.truncated||!scan.ok||scan.files.length+scan.skipped.length===201)
})
probe('custom: keep scripts but omit binary weights and logs',({ext})=>{
 for(const f of ['start.ps1','a.gguf','debug.log','engine/config.json','node_modules/b.js'])put(join(ext,f),'dummy')
 assert.deepEqual(sn.scanCustomPathRule({rootPath:ext,mode:'scripts-config'}).files.map(f=>f.rel),['start.ps1'])
})
probe('documents: optional data includes runtime preferences as well as index',({args,homeDir})=>{
 args.snapshotConfig.includePluginData=true
 put(join(homeDir,'.mnemon/runtime/USER.md'),'demo')
 put(join(homeDir,'.mnemon/documents/index.json'),'{}')
 const files=sn.collectLocalSnapshot(args).files
 assert.ok(files.some(f=>f.path.endsWith('documents/index.json')))
 assert.ok(files.some(f=>f.path.endsWith('runtime/USER.md')))
})
probe('rescue: recover profile and overwritten personal skill',({args,file,profileDir})=>{
 put(file,'local');put(join(profileDir,'cordis.patch.yml'),'# local\n')
 const bak=sn.createPreRestoreBackup(args)
 args.remoteFilesMap[skill]='cloud';args.remoteFilesMap[yml]='- id: demo\n'
 sn.writeRestoredSnapshotFiles(args)
 execFileSync(process.execPath,[bak.rescueScript,bak.backupId],{stdio:'pipe'})
 assert.equal(read(join(profileDir,'cordis.patch.yml')),'# local\n')
 assert.equal(read(file),'local')
})
probe('lock: reject concurrent writers, release after completion',async({guardDir})=>{
 await sn.withOpLock(guardDir,'A',async()=>{await assert.rejects(sn.withOpLock(guardDir,'B',async()=>1))})
 assert.equal(await sn.withOpLock(guardDir,'C',async()=>2),2)
})
test('scanner: fake password in ordinary JSON should block',()=>{
 assert.ok(sec.scanTextForSecrets('config.json',JSON.stringify({password:'FictionalTestValue12345678'})).length)
})
test('scanner: large single-line settings should still be checked',()=>{
 const data={title:'q'.repeat(8100),apiKey:'sk-'+'x'.repeat(32)}
 assert.ok(sec.scanTextForSecrets('settings.json',JSON.stringify(data)).length)
})
test('scanner: environment variable reference is not a secret',()=>{
 assert.equal(sec.scanTextForSecrets('demo.yaml','apiKeyEnv: DEMO_API_KEY').length,0)
})
test('scanner: local login and key files are excluded',()=>{
 for(const f of ['.credentials.yaml','github-auth.json','.env.local','private.pem','id_ed25519','.npmrc'])assert.equal(sec.inspectFilePath(f).blocked,true,f)
})
// Transport fixture: no network, no credentials, no local user data.
function github(mode) {
 const calls=[],prev='snapshot/plugin-data/mnemon/documents/existing.md'
 const fetchImpl=async(url,init={})=>{
   const u=new URL(url),verb=init.method||'GET',p=u.pathname
   calls.push({p,verb,data:init.body?JSON.parse(init.body):null})
   const json=(body,status=200)=>Response.json(body,{status})
   if(p==='/repos/demo/sample')return mode==='missing'?json({},404):json({full_name:'demo/sample',default_branch:'main',private:mode!=='public'})
   if(p==='/user/repos')return json({full_name:'demo/sample',default_branch:'main',private:true},201)
   if(p.includes('/git/ref/'))return json({object:{sha:'b'.repeat(40)}})
   if(p.includes('/git/commits/'))return json({tree:{sha:'a'.repeat(40)}})
   if(p.includes('/git/trees/')){
     if(mode==='offline')return json({message:'offline'},503)
     return json({truncated:mode==='truncated',tree:['README.md',prev].map((path,i)=>({path,mode:'100644',type:'blob',sha:String(i+1).repeat(40)}))})
   }
   if(verb==='POST'&&/\/git\/(blobs|trees|commits)$/.test(p))return json({sha:'c'.repeat(40)},201)
   if(verb==='PATCH'&&p.includes('/git/refs/'))return mode==='race'?json({},409):json({})
   throw Error('Unexpected mock request: '+verb+' '+p)
 }
 const opts={owner:'demo',repoName:'sample',token:'fake',fetchImpl}
 const push=()=>gh.pushSnapshotToGithub({...opts,manifest:{includedModules:['core'],files:[]},files:[]})
 return {calls,push,opts,prev}
}
for(const mode of ['offline','truncated'])test('push: never commit with '+mode+' directory listing',async()=>{
 const {calls,push}=github(mode)
 const rejected=await push().then(()=>false,()=>true)
 assert.ok(calls.some(c=>c.p.includes('/git/trees/')))
 assert.ok(rejected&&!calls.some(c=>c.verb==='PATCH'||c.verb==='POST'))
})
test('push: leave unchecked memory in the latest backup',async()=>{
 const {calls,push,prev}=github('normal');await push()
 const tree=calls.find(c=>c.p.endsWith('/git/trees')).data
 assert.ok(tree.base_tree||tree.tree.some(f=>f.path===prev&&f.sha))
})
test('push: public repository refuses before any mutation',async()=>{
 const {calls,push}=github('public');await assert.rejects(push())
 assert.equal(calls.filter(c=>c.verb!=='GET').length,0)
})
test('push: never force a competing update',async()=>{
 const {calls,push}=github('race');await assert.rejects(push())
 assert.deepEqual(calls.filter(c=>c.verb==='PATCH').map(c=>c.data.force),[false])
})
test('push: one commit, preserve unrelated project files',async()=>{
 const {calls,push}=github('normal');await push()
 assert.equal(calls.filter(c=>c.p.endsWith('/git/commits')).length,1)
 const body=calls.find(c=>c.p.endsWith('/git/trees')).data
 assert.ok(body.base_tree||body.tree.some(t=>t.path==='README.md'))
})
test('pull preview: absent repository must not create one',async()=>{
 const {calls,opts}=github('missing')
 await gh.pullSnapshotFromGithub(opts).catch(()=>{})
 assert.ok(calls.length);assert.equal(calls.filter(c=>c.verb!=='GET').length,0)
})
