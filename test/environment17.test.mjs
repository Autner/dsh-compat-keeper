import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'
import {device,protect} from '../src/core/device.js'
import {library,excess} from '../src/core/library.js'
import {pack,fromPack,localLinks} from '../src/core/portable.js'
import {webdav} from '../src/core/webdav.js'
import {collectLocalSnapshot,decodePortableText,encodePortableText,createPreRestoreBackup,finishBackup,previewRollback,rollbackBackup,validateRuntime} from '../src/core/snapshot.js'
const write=(p,s)=>{fs.mkdirSync(join(p,'..'),{recursive:true});fs.writeFileSync(p,s)}
function pc(t){
  const homeDir=fs.mkdtempSync(join(os.tmpdir(),'env17-'))
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}))
  const dshHome=join(homeDir,'.dsh'),guardDir=join(dshHome,'plugin-guard'),profileDir=join(dshHome,'profiles/main')
  const skill=join(dshHome,'skills/test/SKILL.md')
  write(skill,'first');write(join(profileDir,'package.json'),'{}')
  const opt={homeDir,dshHome,profileDir,guardDir,skill,snapshotConfig:{includeCore:true,includePluginData:true}}
  return {...opt,capture:()=>collectLocalSnapshot(opt)}
}
for(const platform of ['darwin','linux'])for(const part of ["Tom's Files",'My, Files','notes;old','中文 #']){
  test('path with punctuation '+platform+' '+part,()=>{
    const abs='C:\\Users\\Old'
    const raw=encodePortableText(JSON.stringify({p:abs+'\\'+part+'\\a\\b',note:'a\nb'}),[{token:'{{USER_HOME}}',abs}])
    assert.deepEqual(JSON.parse(decodePortableText(raw,{homeDir:'/new',platform,jsonPath:true})),{p:'/new/'+part+'/a/b',note:'a\nb'})
  })
}
test('skipped helpers do not inflate rule totals',t=>{
  const m=pc(t),rootPath=join(m.homeDir,'models')
  write(join(rootPath,'open_ui.ps1'),'a')
  write(join(rootPath,'settings.json'),'{}')
  m.snapshotConfig.extraPaths=[{rootPath,id:'uncensored-models',name:'models',mode:'scripts-config'}]
  const meta=m.capture().manifest.customRules[0]
  assert.equal(meta.scannedCount,2);assert.equal(meta.fileCount,1);assert.equal(meta.totalBytes,2)
})
test('oversized skill is reported',t=>{
  const m=pc(t);write(m.skill,'x'.repeat(1024*1024+1));assert(m.capture().skipped.some(x=>x.path.endsWith('SKILL.md')))
})
test('runtime opt in, version and structure',t=>{
  const m=pc(t)
  const file=join(m.homeDir,'.mnemon/runtime/memories.json')
  write(file,'{"version":1,"entries":[]}')
  assert(!m.capture().files.some(x=>x.path.endsWith('memories.json')))
  m.snapshotConfig.includeRuntime=true
  assert(m.capture().files.some(x=>x.path.endsWith('memories.json')))
  assert.throws(()=>validateRuntime('{"version":1,"entries":[{}]}'))
  assert.throws(()=>validateRuntime('{"version":2,"entries":[]}'))
})
test('local archives round trip; reject damaged or flagged payload',t=>{
  const m=pc(t),s=m.capture(),b=pack(s)
  assert.equal(fromPack(b).filesMap['snapshot/skills/dsh/test/SKILL.md'],'first')
  b[12]^=1
  assert.throws(()=>fromPack(b))
  s.secretFindings=[{}];assert.throws(()=>pack(s))
})
test('checked local package with patch-only entry',t=>{
  const m=pc(t),p=join(m.homeDir,'local plugin')
  write(join(p,'package.json'),JSON.stringify({name:'sample',version:'1.0.0',dsh:{bundle:{patch:'./cordis.patch.yml'}}}))
  write(join(p,'cordis.patch.yml'),'[]')
  const plan={linkPlugins:[{name:'sample'}]}
  assert.equal(localLinks(plan,{sample:p},{})[0].expectedVersion,'1.0.0')
  assert.throws(()=>localLinks(plan,{sample:p},{installedVersions:{sample:'2.0.0'}}))
  assert.throws(()=>localLinks(plan,{other:p},{}))
})
test('scoped undo ignores unrelated profile and other destinations',t=>{
  const {guardDir,profileDir}=pc(t),baseFile=join(guardDir,'base-a.json')
  write(baseFile,'a')
  const b=createPreRestoreBackup({guardDir,profileDir,baseFile})
  write(baseFile,'changed');finishBackup(b)
  write(join(profileDir,'package.json'),'later')
  write(join(guardDir,'base-b.json'),'other')
  assert.equal(previewRollback(guardDir,b.backupId).targets.length,1)
  rollbackBackup(b)
  assert.equal(fs.readFileSync(baseFile,'utf8'),'a')
  assert.equal(fs.readFileSync(join(profileDir,'package.json'),'utf8'),'later')
  assert.equal(fs.readFileSync(join(guardDir,'base-b.json'),'utf8'),'other')
})
test('timer skips duplicates; pins and cleanup preview are respected',t=>{
  const m=pc(t)
  let now=Date.now()
  const l=library(m.guardDir,'test',m.capture,()=>now)
  l.tick();assert.equal(l.action({op:'list'}).items.length,0)
  l.action({op:'schedule',minutes:15});l.tick()
  now+=900000;l.tick()
  const a=l.action({op:'list'});assert.equal(a.items.length,1)
  const id=a.items[0].id;l.action({op:'tag',id,locked:true,note:'keep'})
  for(let i=0;i<12;i++){write(m.skill,''+i);now+=900000;l.tick()}
  const p=l.action({op:'list'})
  assert.equal(p.ids.length,2)
  assert.throws(()=>l.action({op:'clean',confirm:'wrong'}))
  assert.equal(l.action({op:'clean',confirm:p.confirm}).items.length,11)
  assert(l.load(id).length>0)
})
test('monthly history protects previous month',()=>{
  const a=[{id:'a',at:'2027-02'},{id:'b',at:'2027-01'},{id:'c',at:'2027-01'}]
  assert.deepEqual(excess(a,1,2),['c'])
})
test('WebDAV history pages, metadata cache, missing middle and stale writes',async t=>{
  const m=pc(t),mem=new Map(),url='https://example.invalid/'
  let count=0
  const fake=async(u,o)=>{
    const k=u.pathname
    if(o.method==='PUT'){mem.set(k,o.body);return new Response(null,{status:201})}
    count++
    return mem.has(k)?new Response(mem.get(k),{headers:{etag:'"v"'}}):new Response(null,{status:404})
  }
  const d=webdav({url},fake)
  let head=null,base={}
  for(let i=0;i<12;i++){
    write(m.skill,''+i)
    const s=m.capture()
    head=(await d.push({...s,expectedHead:head,baselineFiles:base})).commitSha
    base=s.digests
  }
  const first=await d.list();assert.equal(first.length,10)
  count=0;await d.list();assert.equal(count,1)
  assert.equal((await d.list({cursor:first.cursor})).length,2)
  await assert.rejects(d.push({...m.capture(),expectedHead:first[2].sha}))
  mem.delete('/dsh-environment-'+first[3].sha+'.json')
  const fresh=webdav({url},fake)
  const good=await fresh.list()
  assert.equal(good.length,3);assert(good.warning);assert.equal((await fresh.pull()).commitSha,head)
})
test('Windows protected storage roundtrip and profile isolation',{skip:process.platform!=='win32'},t=>{
  const m=pc(t),value='dummy-local-17'
  const encrypted=protect(value,'slot1')
  assert(!encrypted.includes(value));assert.equal(protect(encrypted,'slot1',true),value)
  assert.throws(()=>protect(encrypted,'slot2',true))
  const a=device(m.guardDir,m.profileDir)
  a.storeGithub({login:'fake',token:value})
  assert.equal(device(m.guardDir,m.profileDir).github().token,value)
  assert.equal(device(m.guardDir,m.profileDir+'-other').github(),null)
  assert(!fromPack(pack(m.capture())).raw.includes(value))
  a.storeGithub(null)
  assert.equal(device(m.guardDir,m.profileDir).github(),null)
})

test('custom paths exclude local connections and archives',t=>{
  const m=pc(t)
  m.snapshotConfig.extraPaths=[{rootPath:m.guardDir,name:'guard',mode:'scripts-config',id:'guard'}]
  assert.throws(()=>m.capture(),/本机连接/)
})
test('per-setting preview does not emit raw text, opt-out applies independently',async t=>{
  const m=pc(t)
  const {planSnapshotRestore,writeRestoredSnapshotFiles}=await import('../src/core/snapshot.js')
  const f=join(m.profileDir,'cordis.patch.yml')
  write(f,'- id: example-a\n  config:\n    enabled: true\n    value: hidden-example\n- id: example-b\n  config:\n    enabled: true\n')
  const snap=m.capture(),remoteManifest=snap.manifest, remoteFilesMap=Object.fromEntries(snap.files.map(x=>[x.path,x.content]))
  const options={...m,remoteManifest,remoteFilesMap}
  write(f,'- id: example-a\n  config:\n    enabled: false\n- id: example-b\n  config:\n    enabled: false\n')
  const preview=planSnapshotRestore(options)
  assert.equal(preview.patchSelections.length,2)
  assert(!JSON.stringify(preview.patchSelections).includes('hidden-example'))
  writeRestoredSnapshotFiles({...options,conflictResolutions:{'id:example-a':'remote','id:example-b':'skip'}})
  const result=fs.readFileSync(f,'utf8')
  assert.match(result,/example-a[\s\S]+true[\s\S]+example-b[\s\S]+false/)
})
test('write-test detects ignored condition and always cleans temporary object',async()=>{
  const mem=new Map()
  const d=webdav({url:'https://fixture.invalid/'},async (url,o)=>{
    assert(url.pathname.startsWith('/env-check-'))
    if(o.method==='DELETE'){mem.delete(url.pathname);return new Response(null,{status:204})}
    if(o.method==='PUT'){mem.set(url.pathname,o.body);return new Response(null,{status:201})}
    const content=mem.get(url.pathname)
    return new Response(content,{headers:{etag:'"v'+content[8]+'"'}})
  })
  assert.match(await d.testWrite(),/不支持/);assert.equal(mem.size,0)
})
