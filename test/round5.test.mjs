// Regression cases from the second migration review. No network.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import * as s from '../src/core/snapshot.js'
import {digestFileContent as hash} from '../src/core/sync-merge.js'
import {pushSnapshotToGithub} from '../src/core/github.js'
const join=path.join,y='snapshot/profile/cordis.patch.yml',pkg='snapshot/profile/package.json',skill='snapshot/skills/agents/demo/SKILL.md',cfg='snapshot/custom/demo/settings.ini'
const put=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,v)}
const get=f=>fs.readFileSync(f,'utf8')
const pack=deps=>JSON.stringify({name:'demo',dependencies:deps,dsh:{profile:{bundles:Object.keys(deps)}}})
function site(t){
 const homeDir=fs.mkdtempSync(join(os.tmpdir(),'r5-')),dshHome=join(homeDir,'.dsh'),guardDir=join(dshHome,'plugin-guard'),profileDir=join(dshHome,'profiles/desktop')
 t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}))
 put(join(profileDir,'package.json'),pack({}))
 return {homeDir,dshHome,profileDir,guardDir,snapshotConfig:{includeCore:true},remoteManifest:{includedModules:['core']},remoteFilesMap:{}}
}
const restore=s.writeRestoredSnapshotFiles,plan=s.planSnapshotRestore
const defaults=a=>Object.fromEntries(plan(a).fileChoices.filter(c=>c.defaultChoice).map(c=>[c.key,c.defaultChoice]))
test('unselected YAML must not be imported',t=>{
 const a=site(t);a.remoteFilesMap[y]='- id: extra\n  enabled: true\n';a.remoteManifest.includedModules=['plugin-data']
 assert.equal(plan(a).diff.actions.find(c=>c.path===y).action,'skip')
 assert.deepEqual(restore(a).written,[])
})
test('unchanged radio defaults are not authorization for next upload',t=>{
 const a=site(t);put(join(a.homeDir,'.agents/skills/demo/SKILL.md'),'LOCAL');a.remoteFilesMap[skill]='REMOTE'
 const r=restore({...a,conflictResolutions:defaults(a)})
 assert.notEqual(r.nextBaseline.files[skill],hash(skill,'REMOTE'))
})
test('late folder selection cannot default to replacing an existing file',t=>{
 const a=site(t),dir=join(a.homeDir,'choose');put(join(dir,'settings.ini'),'new local')
 a.remoteFilesMap[cfg]='old remote';a.remoteManifest={includedModules:['custom:demo'],customRules:[{id:'demo'}]}
 restore({...a,customPathMap:{demo:dir},conflictResolutions:defaults(a)})
 assert.equal(get(join(dir,'settings.ini')),'new local')
})
test('switching to directory mode never mass-selects conflicts',()=>{
 const src=get(new URL('../client.js',import.meta.url))
 assert.doesNotMatch(src.slice(src.indexOf('setOnlyDirectoryId(nextDirId)'),src.indexOf('完整恢复（全部已选模块）')),/next\[fc.key\] = 'remote'/)
})
test('dry run validates but writes neither destination nor backup',t=>{
 const a=site(t);a.remoteFilesMap[y]='- id: theme\n  color: red\n'
 const r=restore({...a,dryRun:true});assert(!fs.existsSync(a.guardDir));assert(!fs.existsSync(join(a.profileDir,'cordis.patch.yml')));assert.ok(r.targets.length)
})
test('recreating a deleted cloud item needs separate consent',async()=>{
 const log=[],send=v=>Response.json(v)
 const fetchImpl=async(url,init={})=>{
 const p=new URL(url).pathname
 if(init.method==='POST'||init.method==='PATCH'){log.push(p);throw Error('unexpected mutation')}
 if(p==='/repos/u/r')return send({private:true,default_branch:'main'})
 if(p.includes('/git/ref/'))return send({object:{sha:'h'}})
 if(p.includes('/commits/'))return send({tree:{sha:'t'}})
 if(p.includes('/trees/'))return send({tree:[{path:'snapshot/manifest.json',type:'blob',sha:'m'}]})
 if(p.endsWith('/blobs/m'))return send({content:Buffer.from(JSON.stringify({files:[],includedModules:['core'],deletedFiles:[{path:skill}]})).toString('base64')})
 throw Error('fixture')
 }
 await assert.rejects(pushSnapshotToGithub({token:'test',owner:'u',repoName:'r',manifest:{includedModules:['core']},files:[{path:skill,content:'old'}],fetchImpl}),/云端已删除/)
 assert.equal(log.length,0)
})
test('rolling back an explicitly kept file must not erase later edits',t=>{
 const a=site(t),p=join(a.homeDir,'.agents/skills/demo/SKILL.md');put(p,'local');a.remoteFilesMap[skill]='remote'
 const result=restore({...a,conflictResolutions:{[skill]:'local'}});put(p,'edited')
 s.rollbackBackup(result.backup);assert.equal(get(p),'edited')
})

import {undoChecked,excludeDeleted} from '../src/host/routes.js'
test('both cleanup failures are reported instead of claiming success',async()=>{
 const outcome=await undoChecked({},async()=>({errors:[{name:'demo',error:'failed'}]}),()=>{throw Error('busy')})
 assert.equal(outcome.ok,false);assert.equal(outcome.errors.length,2)
 assert((await undoChecked({},async()=>({errors:[]}),()=>{})).ok)
})
test('deleted stays local; explicit republish is separate',t=>{
 const a=site(t);put(join(a.homeDir,'.agents/skills/demo/SKILL.md'),'mine')
 a.remoteManifest.deletedFiles=[{path:skill}];const r=restore(a)
 const snap=s.collectLocalSnapshot(a)
 excludeDeleted(snap,r.nextBaseline);assert(!snap.files.some(f=>f.path===skill));assert(!snap.digests[skill])
 const other=s.collectLocalSnapshot(a);excludeDeleted(other,r.nextBaseline,[skill]);assert(other.digests[skill])
})
test('late edit invalidates the preflight',t=>{
 const a=site(t);a.remoteFilesMap[skill]='new';const r=restore({...a,dryRun:true})
 const target=join(a.homeDir,'.agents/skills/demo/SKILL.md');put(target,'late')
 assert.throws(()=>restore({...a,expectedTargets:r.targets}),/目标文件/);assert.equal(get(target),'late')
})
test('invalid preflight leaves guard untouched',t=>{
 const a=site(t);a.remoteFilesMap['snapshot/profile/compatibility.json']='{bad'
 assert.throws(()=>restore({...a,dryRun:true}),/JSON/);assert(!fs.existsSync(a.guardDir))
})
test('existing older plugin is identified before choosing cloud',t=>{
 const a=site(t);put(join(a.profileDir,'package.json'),pack({demo:'1.0.0'}))
 put(join(a.profileDir,'node_modules/demo/package.json'),JSON.stringify({name:'demo',version:'1.0.0'}))
 a.remoteFilesMap[pkg]=pack({demo:'2.0.0'});assert.equal(plan(a).versionIssues[0].local,'1.0.0')
 const r=restore({...a,conflictResolutions:{[pkg]:'remote'}})
 assert(!r.nextBaseline.restoredDepSpecs?.demo);assert(!r.nextBaseline.files[pkg])
})
test('mapped but uninstalled links remain deferred',t=>{
 const a=site(t);a.remoteManifest={includedModules:['core','custom:demo'],customRules:[{id:'demo'}]}
 a.remoteFilesMap[pkg]=pack({addon:'link:{{EXTRA:demo}}'});a.remoteFilesMap[cfg]='ok'
 const res=restore({...a,conflictResolutions:{[pkg]:'remote',[cfg]:'remote'},customPathMap:{demo:join(a.homeDir,'app')}})
 assert.equal(res.nextBaseline.deferredPackageDeps.addon.spec,'link:{{EXTRA:demo}}')
})
test('dev repository and Agentero executable are device-only',t=>{
 const a=site(t);put(join(a.profileDir,'package.json'),pack({'@autner/dsh-compat-keeper':'link:D:/Projects/keeper'}))
 put(join(a.profileDir,'cordis.patch.yml'),'- id: agentero-host\n  config:\n    agenteroBin: D:/old.exe\n')
 const snap=s.collectLocalSnapshot(a);assert(!JSON.stringify(snap).includes('D:/'));assert.match(get(join(a.profileDir,'package.json')),/Projects/)
})
test('older rescue scripts cannot migrate into custom model directories',t=>{
 const a=site(t),dir=join(a.homeDir,'models');put(join(dir,'停止本地模型服务.bat'),'REM legacy')
 a.snapshotConfig.extraPaths=[{id:'uncensored-models',rootPath:dir}]
 assert(!s.collectLocalSnapshot(a).files.some(f=>f.path.endsWith('.bat')))
})
test('verified rotation retains exactly one extra; KEEP protected',t=>{
 const a=site(t),p=s.createPreRestoreBackup(a);put(join(p.destDir,'KEEP'),'');s.finishBackup(p)
 for(let i=0;i<13;i++){const b=s.createPreRestoreBackup(a);b.meta.verified=true;s.finishBackup(b)}
 assert.equal(s.listBackups(a.guardDir).length,12);assert(fs.existsSync(p.destDir))
})
test('two explicit offline rollbacks select only the requested backups',t=>{
 const a=site(t),b=s.createPreRestoreBackup(a);s.finishBackup(b)
 const c=s.createPreRestoreBackup(a);s.finishBackup(c)
 const calls=[c,b].map(item=>execFileSync(process.execPath,[c.rescueScript,item.backupId],{encoding:'utf8'}))
 assert.notEqual(...calls)
 const rows=s.listBackups(a.guardDir)
 for(const item of [c,b])assert.ok(rows.find(x=>x.id===item.backupId).rolled)
 assert.equal(rows.filter(x=>x.safety&&!x.rolled).length,2)
})


import { stageRestoreInstalls } from '../src/core/installer.js'
test('isolated trial catches wrong version and removes temporary folder', async()=>{
  let folder
  await assert.rejects(stageRestoreInstalls([{name:'demo',spec:'demo@1.2.3'}],async({profileDir})=>{
    folder=profileDir
    fs.mkdirSync(path.join(folder,'node_modules/demo'),{recursive:true})
    fs.writeFileSync(path.join(folder,'node_modules/demo/package.json'),'{"name":"demo","version":"2.0.0"}')
  }),/版本/)
  assert.equal(fs.existsSync(folder),false)
})

test('new model directory uses conservative defaults, without transferring Windows hints',()=>{
  const out=s.portableModelConfig('models_router.ini','[*]\r\nn-gpu-layers = 42\r\n[m]\r\nmodel = a.gguf\r\nctx-size=262144\r\n')
  assert.match(out,/ctx-size=8192/)
  assert.match(out,/a.gguf/)
  assert.doesNotMatch(out,/gpu-layers/)
  assert.deepEqual(JSON.parse(s.portableModelConfig('slim_config.json','{"engine_variant":"cuda","system_prompt_prefix":"windows","custom":42}')),
    {engine_variant:'auto',slim_system_prompt:false,custom:42})
})

test('delete only an older completed owned backup, protect last verified and unknown files',t=>{
 const a=site(t)
 const create=()=>{const b=s.createPreRestoreBackup(a);s.finishBackup(b);return b}
 const first=create(), second=create(), third=create()
 const sorted=s.listBackups(a.guardDir)
 assert.throws(()=>s.deleteBackup(a.guardDir,'../foo'))
 assert.throws(()=>s.deleteBackup(a.guardDir,sorted[0].id))
 put(join(a.guardDir,'backup',sorted[1].id,'KEEP'),'')
 assert.throws(()=>s.deleteBackup(a.guardDir,sorted[1].id))
 assert.equal(s.deleteBackup(a.guardDir,sorted[2].id).length,2)
})

import {mergeCordisPatchYml} from '../src/core/sync-merge.js'
test('skip also blocks automatic merge of an unchanged local block',()=>{
 const orig='- id: theme\n  color: old\n'
 const r=mergeCordisPatchYml(orig,orig,orig.replace('old','new'),{'id:theme':'skip'})
 assert.match(r.content,/old/);assert.equal(r.conflicts[0].chosen,null)
})

test('engine.js is source: exclude engine folders, not the client-side source file',t=>{
 const a=site(t),root=join(a.homeDir,'model-dir')
 for(const name of ['plugin/lib/engine.js','engine.previous/config.json','engine.downloads/demo.js'])put(join(root,name),'{}')
 const list=s.scanCustomPathRule({mode:'scripts-config',rootPath:root})
 assert.deepEqual(list.files.map(x=>x.rel),['plugin/lib/engine.js'])
})
test('same portable patch with CRLF must produce an empty write plan',t=>{
 const a=site(t),f=join(a.profileDir,'cordis.patch.yml')
 put(f,'- id: theme\r\n  color: red\r\n')
 const local=s.collectLocalSnapshot(a)
 a.remoteManifest=local.manifest
 a.remoteFilesMap=Object.fromEntries(local.files.map(x=>[x.path,x.content]))
 assert.deepEqual(restore({...a,dryRun:true}).targets,[])
})
