import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {webdav} from '../src/core/webdav.js'
import {digestFileContent} from '../src/core/sync-merge.js'
import {preserveManagerSlots,managerIds} from '../src/core/identity.js'
import {splitUnmapped,detectLinkedBlocks} from '../src/core/machine.js'
import {createPreRestoreBackup,rollbackBackup,collectLocalSnapshot,decodePortableText,encodePortableText,buildPathReplacements,planSnapshotRestore,writeRestoredSnapshotFiles} from '../src/core/snapshot.js'

const skill='snapshot/skills/dsh/my/SKILL.md'
const doc='snapshot/plugin-data/mnemon/documents/test.md'
const head='/private/dsh-environment.json'
const sha=s=>createHash('sha256').update(s).digest('hex')
async function fixture(t){
  const data=new Map()
  const opts={weak:false,late:false}
  const server=createServer(async(req,res)=>{
    const done=(status,body='')=>{
      res.writeHead(status,{etag:(opts.weak?'W/':'')+'"'+sha(body)+'"'})
      res.end(body)
    }
    if(!req.headers.authorization)return done(401)
    if(req.method==='PROPFIND')return done(207,'<multistatus/>')
    if(req.method==='GET')return data.has(req.url)?done(200,data.get(req.url)):done(404)
    if(req.method!=='PUT')return done(405)
    const parts=[]
    for await(const chunk of req)parts.push(chunk)
    if((opts.late&&req.url===head) || (data.has(req.url)?
      req.headers['if-match']!=='"'+sha(data.get(req.url))+'"' : req.headers['if-none-match']!=='*'))return done(412)
    data.set(req.url,Buffer.concat(parts).toString())
    done(201)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const url='http://127.0.0.1:'+server.address().port+'/private'
  return {data,opts,url,client:webdav({url,username:'fixture',password:'sample-only'})}
}
const input=(value,expectedHead=null,prev=null)=>({
  manifest:{includedModules:['core'],bundleOrder:['b','a'],pausedPlugins:['off'],platform:'win32'},
  files:[{path:skill,content:value}],expectedHead,baselineFiles:prev?{[skill]:digestFileContent(skill,prev)}:{}
})
test('WebDAV: no write on probe, destination identity independent of password',async t=>{
  const {client,data,url}=await fixture(t)
  assert.equal((await client.probe()).hasBackup,false)
  assert.equal(data.size,0)
  assert.equal(client.id,webdav({url:url+'/',username:'fixture',password:'different'}).id)
  assert.notEqual(client.id,webdav({url,username:'other'}).id)
  assert.throws(()=>webdav({url:'http://example.org/'}),/HTTPS/)
  assert.throws(()=>webdav({url:'https://user:password@example.org/'}),/HTTPS/)
  assert.throws(()=>webdav({url:'https://example.org/?key=value'}))
  await assert.rejects(webdav({url}).probe(),/401/)
})
test('WebDAV: partial update retains plugins, order, skills and browsable history',async t=>{
  const {client,data}=await fixture(t)
  const one=await client.push(input('技能'))
  const two=await client.push({expectedHead:one.commitSha,manifest:{includedModules:['plugin-data']},files:[{path:doc,content:'记忆'}]})
  const snapshot=await client.pull()
  assert.equal(snapshot.filesMap[skill],'技能')
  assert.equal(snapshot.filesMap[doc],'记忆')
  assert.deepEqual(snapshot.manifest.bundleOrder,['b','a'])
  assert.deepEqual(snapshot.manifest.pausedPlugins,['off'])
  assert.equal(snapshot.manifest.platform,'win32')
  assert.deepEqual((await client.list()).map(x=>x.sha),[two.commitSha,one.commitSha])
  assert.equal((await client.pull({commitSha:one.commitSha})).filesMap[doc],undefined)
  assert(!data.get(head).includes('sample-only'))
})
test('WebDAV: only one of two competing computers can advance the same revision',async t=>{
  const {client}=await fixture(t)
  const one=await client.push(input('first'))
  const results=await Promise.allSettled(['A','B'].map(v=>client.push(input(v,one.commitSha,'first'))))
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
  await assert.rejects(client.push(input('stale',one.commitSha,'first')),/云端/)
  assert(['A','B'].includes((await client.pull()).filesMap[skill]))
})
test('WebDAV: unresolved conflict, weak ETag and late write collision fail closed',async t=>{
  const {client,opts,data}=await fixture(t)
  const one=await client.push(input('first'))
  const original=data.get(head)
  await assert.rejects(client.push(input('second',one.commitSha)),/差异/)
  opts.weak=true
  await assert.rejects(client.push(input('second',one.commitSha,'first')),/强版本/)
  opts.weak=false;opts.late=true
  await assert.rejects(client.push(input('second',one.commitSha,'first')),/云端/)
  assert.equal(data.get(head),original)
})
test('WebDAV: explicit delete, no accidental resurrection and deliberate recreation',async t=>{
  const {client}=await fixture(t)
  const one=await client.push(input('first'))
  const del={...input('',one.commitSha,'first'),files:[],deletePaths:[skill]}
  const two=await client.push(del)
  assert.equal((await client.pull()).filesMap[skill],undefined)
  await assert.rejects(client.push(input('again',two.commitSha)),/重新上传/)
  await client.push({...input('again',two.commitSha),recreatePaths:[skill]})
  assert.equal((await client.pull()).filesMap[skill],'again')
})
test('WebDAV: reject damage, nonportable network configuration and credential-like data',async t=>{
  const {client,data}=await fixture(t)
  await assert.rejects(client.push({...input('a'),files:[{path:'snapshot/profile/cordis.patch.yml',content:'allowFakeIpCidrs: []'}]}))
  await assert.rejects(client.push(input('apiKey: sk-'+'x'.repeat(40))))
  assert.equal(data.size,0)
  await client.push(input('first'))
  data.set(head,data.get(head).replace('"first"','"broken"'))
  await assert.rejects(client.pull(),/不符/)
})
test('Manager follows source position, never changes its own name, checkout or activation',()=>{
  const [now,,old]=managerIds
  const order=['one','two',old,'three']
  assert.deepEqual(preserveManagerSlots([now,'two','three'],['one','two','three'],order),['one','two',now,'three'])
  assert.deepEqual(preserveManagerSlots(['two','three'],['one','two','three'],order),['one','two','three'])
})
test('Deferred models: no orphan mode including older backups with incomplete links',()=>{
  const text='- insert:\n    - id: preset-local-model\n      name: agent-preset\n- id: theme\n  color: green\n'
  const model={id:'uncensored-models',linkedBlocks:[]}
  assert(detectLinkedBlocks(model,text).includes('insert:preset-local-model'))
  const result=splitUnmapped(text,{},[model])
  assert(!result.text.includes('preset-local-model'))
  assert(result.text.includes('theme'))
  assert.equal(result.deferred[0].key,'insert:preset-local-model')
  assert(splitUnmapped(text,{[model.id]:'/models'},[model]).text.includes('preset-local-model'))
})
test('Portable paths: JSON backslashes, Unicode, file URL, neighbouring folder boundary',()=>{
  const posix={platform:'linux',homeDir:'/home/中文 名'}
  const mac={platform:'darwin',homeDir:'/Users/Me'}
  const win={platform:'win32',homeDir:'D:\\New PC',jsonPath:true}
  const json=String.raw`{"dir":"{{USER_HOME}}{{JSON_PATH}}\\sub\\test"}`
  assert.equal(JSON.parse(decodePortableText(json,posix)).dir,'/home/中文 名/sub/test')
  assert.equal(JSON.parse(decodePortableText(json,mac)).dir,'/Users/Me/sub/test')
  assert.equal(JSON.parse(decodePortableText('{"dir":"{{USER_HOME}}/file"}',win)).dir,'D:/New PC/file')
  assert.equal(decodePortableText('file:///{{USER_HOME}}/a',win),'file:///D:/New%20PC/a')
  const p=path.resolve('test-user')
  assert.equal(encodePortableText(p+'2',buildPathReplacements({homeDir:p})),p+'2')
})
test('Local-only skill edits: default retain, explicit restore works, rollback on write failure',t=>{
  const homeDir=fs.mkdtempSync(path.join(os.tmpdir(),'env15-'))
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}))
  const dshHome=path.join(homeDir,'.dsh'),profileDir=path.join(dshHome,'profiles/desktop'),guardDir=path.join(dshHome,'plugin-guard')
  const file=path.join(dshHome,'skills/my/SKILL.md')
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.mkdirSync(profileDir,{recursive:true})
  fs.writeFileSync(file,'my edits')
  const o={homeDir,dshHome,profileDir,guardDir,snapshotConfig:{includeCore:true},baseline:{files:{[skill]:digestFileContent(skill,'base')}},remoteManifest:{includedModules:['core']},remoteFilesMap:{[skill]:'base'}}
  assert.equal(collectLocalSnapshot(o).manifest.pausedPlugins.length,0)
  assert(planSnapshotRestore(o).fileChoices.some(c=>c.key===skill&&c.kind==='local-change'))
  assert.equal(writeRestoredSnapshotFiles({...o,dryRun:true}).targets.length,0)
  const conflictResolutions={[skill]:'remote'}
  assert.throws(()=>writeRestoredSnapshotFiles({...o,conflictResolutions,remoteFilesMap:{...o.remoteFilesMap,'snapshot/skills/dsh/other/SKILL.md':'new'},_beforeWrite:(_,i)=>{if(i===1)throw Error('busy')}}),/busy/)
  assert.equal(fs.readFileSync(file,'utf8'),'my edits')
  writeRestoredSnapshotFiles({...o,conflictResolutions})
  assert.equal(fs.readFileSync(file,'utf8'),'base')
})

test('Rollback: an unchanged locked file does not interrupt earlier restoration; real failures stay retryable',t=>{
  const guardDir=fs.mkdtempSync(path.join(os.tmpdir(),'env15-undo-'))
  t.after(()=>fs.rmSync(guardDir,{recursive:true,force:true}))
  const profileDir=path.join(guardDir,'profile')
  fs.mkdirSync(profileDir)
  const first=path.join(profileDir,'package.json'),locked=path.join(profileDir,'cordis.patch.yml')
  fs.writeFileSync(first,'{}')
  fs.writeFileSync(locked,'old')
  const backup=createPreRestoreBackup({profileDir,guardDir})
  fs.writeFileSync(first,'changed')
  const write=fs.writeFileSync
  let denied=0
  const barrier=t.mock.method(fs,'writeFileSync',(file,...args)=>{
    if(file===locked){denied++;throw Error('file locked')}
    return write(file,...args)
  })
  rollbackBackup(backup)
  assert.equal(denied,0)
  assert.equal(fs.readFileSync(first,'utf8'),'{}')
  const again=createPreRestoreBackup({profileDir,guardDir})
  write(first,'changed again')
  write(locked,'different')
  assert.throws(()=>rollbackBackup(again),/file locked/)
  assert.equal(fs.readFileSync(first,'utf8'),'{}')
  barrier.mock.restore()
  rollbackBackup(again)
  assert.equal(fs.readFileSync(locked,'utf8'),'old')
})
