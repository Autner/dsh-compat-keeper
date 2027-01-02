import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {createPreRestoreBackup as begin,finishBackup as finish,rollbackBackup,listBackups,deleteBackup,remember,
  collectLocalSnapshot as snap,planSnapshotRestore,writeRestoredSnapshotFiles as restore} from '../src/core/snapshot.js'
import {library} from '../src/core/library.js'
import {device,hash} from '../src/core/device.js'
import {installGuardRoutes} from '../src/host/routes.js'
const {join}=path
function write(f,v){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,v)}
const read=f=>fs.readFileSync(f,'utf8')
function pc(t,name='a',shared){
  const homeDir=shared||fs.mkdtempSync(join(os.tmpdir(),'env19-'))
  if(!shared)t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}))
  const dshHome=join(homeDir,'.dsh'),profileDir=join(dshHome,'profiles',name),guardDir=join(dshHome,'plugin-guard')
  const file=join(profileDir,'package.json')
  fs.mkdirSync(guardDir,{recursive:true});write(file,'{"v":1}')
  return {homeDir,dshHome,profileDir,guardDir,file,snapshotConfig:{includeCore:true,includePluginData:true,includeRuntime:true}}
}
const cli=(b,...ids)=>execFileSync(process.execPath,[b.rescueScript,...ids],{encoding:'utf8',stdio:'pipe'})
test('offline list never writes; interrupted restore uses its own ID, preserves current files',async t=>{
  const a=pc(t),first=begin(a)
  write(a.file,'{"v":2}');finish(first);await wait(15)
  write(a.file,'{"v":21}')
  const next=begin(a);write(a.file,'{"v":3}')
  const out=cli(next)
  assert.equal(read(a.file),'{"v":3}')
  assert.ok(out.includes(next.backupId)&&out.includes(first.backupId))
  cli(next,next.backupId)
  assert.equal(read(a.file),'{"v":21}')
  assert.equal(listBackups(a.guardDir).find(x=>x.id===first.backupId).rolled,false)
  const safety=listBackups(a.guardDir).find(x=>![first.backupId,next.backupId].includes(x.id))
  assert.ok(safety?.done)
  cli(next,safety.id);assert.equal(read(a.file),'{"v":3}')
})
test('shared DSH home: no implicit profile selection; explicit ID affects only A',async t=>{
  const a=pc(t),b=pc(t,'b',a.homeDir),x=begin(a)
  write(a.file,'{"v":2}');finish(x);await wait(15)
  const y=begin(b);write(b.file,'{"v":3}');finish(y)
  cli(x);assert.equal(read(b.file),'{"v":3}')
  cli(x,x.backupId)
  assert.equal(read(a.file),'{"v":1}');assert.equal(read(b.file),'{"v":3}')
})
test('failed undo survives manual deletion and rotation, then permits retry',async t=>{
  const a=pc(t),f=join(a.homeDir,'extra.txt')
  write(f,'before');const b=begin(a);remember(b,f);write(f,'after');finish(b)
  fs.renameSync(f,f+'.held');fs.mkdirSync(f)
  assert.throws(()=>rollbackBackup(b),/部分文件/)
  for(let i=0;i<12;i++){
    await wait(12);finish(begin(a))
    if(i===1)assert.throws(()=>deleteBackup(a.guardDir,b.backupId),/撤销/)
  }
  assert.equal(listBackups(a.guardDir).find(x=>x.id===b.backupId)?.failures.length,1)
  fs.rmdirSync(f);rollbackBackup(b);assert.equal(read(f),'before')
  assert.equal(listBackups(a.guardDir).find(x=>x.id===b.backupId).failures.length,0)
})
test('push preview distinguishes skipped, out-of-scope and genuinely missing files',async t=>{
  const a=pc(t),skill=join(a.dshHome,'skills/demo/SKILL.md'),gone=join(a.dshHome,'skills/demo/gone.md')
  write(skill,'ok');write(gone,'ok');write(join(a.homeDir,'.mnemon/runtime/memories.json'),'{"version":1,"entries":[]}')
  const s=snap(a),profile=hash(path.resolve(a.profileDir))
  write(join(a.guardDir,'base-'+hash([profile,'github:[null,null]'])+'.json'),JSON.stringify({files:s.digests,commitSha:'demo'}))
  write(join(a.guardDir,'snapshot-config.json'),JSON.stringify({...a.snapshotConfig,includeRuntime:false}))
  write(skill,'a'.repeat(1024*1024+1));fs.unlinkSync(gone)
  t.mock.method(os,'homedir',()=>a.homeDir)
  const routes=new Map()
  const dispose=installGuardRoutes({get:n=>n==='connection'?{fetch:{register:r=>routes.set(r.path,r)}}:null},a)
  t.after(dispose)
  const url='/api/plugin-guard/snapshot/push-preview'
  const response=await routes.get(url).fetch(new Request('http://127.0.0.1'+url,{method:'POST',headers:{'x-dsh-plugin-guard':'1'},body:'{}'}))
  assert.deepEqual((await response.json()).value.deletedFiles.map(x=>x.path),['snapshot/skills/dsh/demo/gone.md'])
})
test('runtime deletion is explicit, previewed, executed and reversible for all three files',t=>{
  const a=pc(t),names=['memories.json','MEMORY.md','USER.md']
  const keys=names.map(n=>'snapshot/plugin-data/mnemon/runtime/'+n),files=names.map(n=>join(a.homeDir,'.mnemon/runtime',n))
  const original=['{"version":1,"entries":[]}','summary','prefs']
  files.forEach((f,i)=>write(f,original[i]))
  const s=snap(a),o={...a,baseline:{files:s.digests},remoteManifest:{...s.manifest,files:s.manifest.files.filter(f=>!keys.includes(f.path)),deletedFiles:keys.map(path=>({path}))},
    remoteFilesMap:Object.fromEntries(s.files.filter(f=>!keys.includes(f.path)).map(f=>[f.path,f.content]))}
  assert.equal(planSnapshotRestore(o).fileChoices.filter(x=>x.kind==='remote-deleted').length,3)
  assert.equal(restore({...o,dryRun:true}).targets.length,0)
  o.conflictResolutions=Object.fromEntries(keys.map(k=>[k,'delete']))
  assert.equal(restore({...o,dryRun:true}).targets.length,3)
  assert.deepEqual(files.map(read),original)
  const r=restore(o)
  assert.deepEqual(r.deleted.sort(),keys.sort());assert.ok(files.every(f=>!fs.existsSync(f)))
  rollbackBackup(r.backup);assert.deepEqual(files.map(read),original)
})
for(const problem of ['missing','damaged'])test('scheduled backup replaces '+problem+' latest even without config changes',t=>{
  const a=pc(t);let now=Date.now()
  const lib=library(a.guardDir,'test',()=>snap(a),()=>now),list=()=>lib.action({op:'list'})
  lib.action({op:'schedule',minutes:15,clean:true});lib.tick()
  const d=list(),id=d.items[0].id,f=join(d.root,id+'.dsh.gz')
  if(problem==='missing')fs.renameSync(f,f+'.held')
  else write(f,'damaged')
  now+=900001;lib.tick()
  const fresh=list().items[0];assert.notEqual(fresh.id,id);assert.ok(lib.load(fresh.id).length)
  assert.ok(list().items[1].unavailable)
  now+=900001;lib.tick();assert.equal(list().items.length,2)
})
test('WebDAV saved manual connection stays manual across resume and restart; explicit auto reconnects read-only',{skip:process.platform!=='win32'},async t=>{
  const a=pc(t),open=()=>device(a.guardDir,a.profileDir),ops=[]
  t.mock.method(globalThis,'fetch',async(_,opt)=>{ops.push(opt.method);return new Response("",{status:opt.method==='GET'?404:207})})
  const cfg={provider:'webdav',url:'https://example.invalid/',remember:true,password:'test-only'}
  let d=open();await d.select({...cfg,auto:false});d.dispose();d=open()
  await d.select({provider:'resume',id:d.id});assert.equal(d.view().auto,false);d.dispose()
  ops.length=0;d=open();await wait(20);assert.equal(d.live,null);assert.deepEqual(ops,[])
  await d.select({...cfg,auto:true});d.dispose();ops.length=0
  d=open();await wait(20);assert.ok(d.live);assert.deepEqual(ops,['GET','PROPFIND'])
  await d.select({provider:'disconnect'});d.dispose();ops.length=0
  d=open();assert.equal(d.view().auto,false);assert.deepEqual(ops,[]);d.dispose()
})

test('single library response includes only recovery records for this profile',async t=>{
  const a=pc(t),b=pc(t,'other',a.homeDir)
  const x=begin(a);finish(x);finish(begin(b))
  const routes=new Map()
  const dispose=installGuardRoutes({get:n=>n==='connection'?{fetch:{register:r=>routes.set(r.path,r)}}:null},a)
  t.after(dispose)
  const url='/api/plugin-guard/snapshot/library'
  const response=await routes.get(url).fetch(new Request('http://127.0.0.1'+url,{method:'POST',
    headers:{'x-dsh-plugin-guard':'1','host':'127.0.0.1'},body:JSON.stringify({op:'list'})}))
  const data=await response.json()
  assert.equal(data.ok,true,JSON.stringify(data.error))
  assert.deepEqual(data.value.items,[])
  assert.deepEqual(data.value.backups.map(row=>row.id),[x.backupId])
})
