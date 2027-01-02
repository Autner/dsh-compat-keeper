import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {collectLocalSnapshot as collect, writeRestoredSnapshotFiles as restore,planSnapshotRestore as plan,modelSubset} from '../src/core/snapshot.js'
const id='uncensored-models',nm='dsh-local-model-manager',old='dsh-local-web-toggle',patch='snapshot/profile/cordis.patch.yml',prefix='snapshot/custom/'+id+'/'
const file=(p,s)=>{fs.mkdirSync(join(p,'..'),{recursive:true});fs.writeFileSync(p,s)}
const read=p=>fs.readFileSync(p,'utf8')
const url=p=>pathToFileURL(p).href
function pc(t,mode='empty'){
 const homeDir=fs.mkdtempSync(join(os.tmpdir(),'model 电脑 '))
 t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}))
 const dshHome=join(homeDir,'.dsh'),profileDir=join(dshHome,'profiles/desktop'),guardDir=join(dshHome,'plugin-guard')
 const dir=join(homeDir,'models'),repo=join(homeDir,'src',nm),y=join(profileDir,'cordis.patch.yml')
 file(join(profileDir,'package.json'),JSON.stringify({dsh:{profile:{bundles:['test']}}}))
 const snapshotConfig={includeCore:true,extraPaths:[]}
 if(mode!=='empty'){
  snapshotConfig.extraPaths=[{id,rootPath:dir,name:'models',mode:'scripts-config'}]
  file(join(dir,'models_router.ini'),'[x]\nmodel=a.gguf\n')
  file(join(dir,'slim_config.json'),'{}')
  const legacy=mode==='old',root=legacy?join(dir,old):repo,name=legacy?old:nm
  for(const n of ['index','client','slim','engine','proxy-server','media'])
   file(join(root,'lib/'+n+'.js'),'export const name="'+name+'"\n')
  file(join(root,'package.json'),JSON.stringify({name,type:'module'}))
  if(!legacy)file(join(root,'private.txt'),'do-not-export')
  file(y,'- insert:\n    - id: '+name+'\n      name: '+url(join(root,'lib/index.js'))+'\n'+(legacy?'':'      config:\n        modelsRoot: '+url(dir)+'\n')+'- id: llm-pi-ai\n  config:\n    providers:\n      local-uncensored:\n        baseURL: http://127.0.0.1:18081/v1\n')
 }
 return {homeDir,dshHome,guardDir,profileDir,y,snapshotConfig,repo,dir}
}
function pull(src){
 const snap=collect(src)
 assert.deepEqual(snap.secretFindings,[])
 return {remoteManifest:snap.manifest,remoteFilesMap:Object.fromEntries(snap.files.map(o=>[o.path,o.content]))}
}
for(const mode of ['old','direct']){
 test(mode+' archive to empty machine produces one standalone new entry',async t=>{
  const a=pc(t,mode),b=pc(t),r=pull(a)
  const txt=JSON.stringify(r)
  assert(!txt.includes('do-not-export')&&!txt.includes(url(a.repo))&&!txt.includes('modelsRoot'))
  const opt={...b,...r,customPathMap:{[id]:b.dir}}
  const prev=restore({...opt,dryRun:true})
  assert(!fs.existsSync(b.y))
  restore({...opt,expectedTargets:prev.targets})
  assert(!read(b.y).includes(old)&&!fs.existsSync(join(b.dir,old)))
  const entry=url(join(b.dir,nm,'lib/index.js'))
  assert(read(b.y).includes(entry))
  assert.equal((await import(entry)).name,nm)
  const again=pull({...b,snapshotConfig:{extraPaths:[{id,rootPath:b.dir,mode:'scripts-config'}]}})
  assert(!JSON.stringify(again).includes(url(b.dir)))
 })
 test(mode+' archive never replaces a checkout or resurrects a launcher',t=>{
  const a=pc(t,mode),b=pc(t,'direct'),r=pull(a)
  const orig=read(b.y),f=join(b.repo,'lib/index.js')
  file(f,'export const local=true')
  const cfg={...b,...r,customPathMap:{[id]:b.dir}}
  const p=plan(cfg)
  assert.equal(p.patchConflicts.length,0)
  restore(cfg)
  assert.equal(read(f),'export const local=true')
  assert(read(b.y).includes(url(f))&&read(b.y).includes(url(b.dir)))
  assert.equal(read(b.y).trim(),orig.trim())
  assert(!fs.existsSync(join(b.dir,nm))&&!fs.existsSync(join(b.dir,old)))
 })
 test(mode+' deferred models can be added later',t=>{
  const a=pc(t,mode),b=pc(t),r=pull(a)
  restore({...b,...r})
  assert(!fs.existsSync(b.y)||!read(b.y).includes('local-uncensored'))
  const customPathMap={[id]:b.dir}
  const sub=modelSubset({manifest:r.remoteManifest,filesMap:r.remoteFilesMap},customPathMap)
  restore({...b,remoteManifest:sub.manifest,remoteFilesMap:sub.filesMap,customPathMap})
  assert(read(b.y).includes(nm)&&read(b.y).includes('local-uncensored'))
  assert(fs.existsSync(join(b.dir,nm,'lib/engine.js')))
 })
}
test('incomplete or mixed archive fails before writes',t=>{
 const a=pc(t,'direct'),b=pc(t),r=pull(a)
 const spec={...b,...r,customPathMap:{[id]:b.dir}}
 delete r.remoteFilesMap[prefix+nm+'/lib/engine.js']
 assert.throws(()=>restore(spec),/不完整/)
 assert(!fs.existsSync(b.y))
 r.remoteFilesMap[prefix+old+'/lib/index.js']='bad'
 assert.throws(()=>plan(spec),/两套/)
})
test('missing checkout files or different model root stop exports',t=>{
 const a=pc(t,'direct')
 const saved=read(a.y)
 file(a.y,saved.replace(url(a.dir),url(a.homeDir)))
 assert.throws(()=>pull(a),/不一致/)
 file(a.y,saved)
 fs.unlinkSync(join(a.repo,'lib/client.js'))
 assert.throws(()=>pull(a))
})

test('checkout runtime is not shown as deleted when a baseline exists',t=>{
 const a=pc(t,'direct'),r=pull(a)
 const p=plan({...a,...r,baseline:{files:collect(a).digests}})
 assert.equal(p.diff.counts.remoteDeleted,0)
 assert.equal(p.diff.counts.keep,0)
})
