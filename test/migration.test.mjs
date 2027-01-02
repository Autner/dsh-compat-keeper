// Offline migration, TUN and regression cases. No GitHub requests or real credentials.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {collectLocalSnapshot as collect,planSnapshotRestore as plan,writeRestoredSnapshotFiles as restore,createPreRestoreBackup as backup,finishBackup} from '../src/core/snapshot.js'
import {pushSnapshotToGithub as push,pullSnapshotFromGithub as pull} from '../src/core/github.js'
import {separateTun} from '../src/core/machine.js'
import {digestFileContent as digest} from '../src/core/sync-merge.js'
const join=path.join, y='snapshot/profile/cordis.patch.yml', guard='snapshot/safety/rule.json'
const write=(f,s)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s)}
const read=f=>fs.readFileSync(f,'utf8')
const site=(t)=>{
  const homeDir=fs.mkdtempSync(join(os.tmpdir(),'dsh-machine-'))
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}))
  const dshHome=join(homeDir,'.dsh'),profileDir=join(dshHome,'profiles/desktop'),guardDir=join(dshHome,'plugin-guard')
  write(join(profileDir,'package.json'),'{"dependencies":{},"dsh":{"profile":{"bundles":[]}}}')
  return {homeDir,dshHome,profileDir,guardDir,local:join(profileDir,'cordis.patch.yml'),snapshotConfig:{includeCore:true},remoteManifest:{includedModules:['core']},remoteFilesMap:{}}
}
const search=(addr,flag='true')=>'- id: web-search-free\n  config:\n    toolbox: '+flag+'\n'+(addr?'    allowFakeIpCidrs:\n      - "'+addr+'"\n':'')+'- id: theme\n  color: red\n'
const addr='198.18.0.0/16'
test('TUN omitted from snapshot and preview contains actionable notice',t=>{
 const o=site(t);write(o.local,search(addr))
 const s=collect(o);assert(!JSON.stringify(s).includes(addr));assert(!JSON.stringify(s).includes('allowFakeIpCidrs'))
 assert.equal(s.files.find(f=>f.path===y).content,search(''))
 assert.match(plan(o).machineNotice,/TUN.*拦截.*额外允许的网段/)
})
test('older cloud range ignored even on empty destination',t=>{
 const o=site(t);o.remoteFilesMap[y]=search(addr);restore(o)
 assert(!read(o.local).includes(addr));assert.match(read(o.local),/toolbox: true/)
})
test('local range survives explicit cloud choice; cloud preference applied',t=>{
 const o=site(t);write(o.local,search('198.19.0.0/16','false'))
 o.remoteFilesMap[y]=search(addr)
 restore({...o,conflictResolutions:{'id:web-search-free':'remote'}})
 const s=read(o.local)
 assert(!s.includes(addr));assert.match(s,/198\.19\.0\.0/);assert.match(s,/toolbox: true/)
})
test('inline and unindented list forms removed; unknown shape stops',()=>{
 for(const text of ['    "allowFakeIpCidrs": ["ip"]\r\n','    allowFakeIpCidrs:\n    - ip\n']){
   assert.equal(separateTun(text+'    other: 1').clean,'    other: 1')
 }
 assert.throws(()=>separateTun('config: {allowFakeIpCidrs: [ip]}'))
})
test('new machine: defer model, then reselect same backup and map directory',t=>{
 const o=site(t), id='uncensored-models', entry='snapshot/custom/'+id+'/toggle/index.js'
 o.remoteManifest={includedModules:['core','custom:'+id],customRules:[{id}]}
 o.remoteFilesMap[entry]='// test model'
 o.remoteFilesMap[y]='- insert:\n    - id: toggle\n      name: {{EXTRA:uncensored-models}}/toggle/index.js\n- id: llm-pi-ai\n  config:\n    providers:\n      local-uncensored:\n        baseURL: http://127.0.0.1:18081/v1\n- id: theme\n  color: blue\n'
 const first=restore(o)
 assert.doesNotMatch(read(o.local),/EXTRA:|toggle|18081/);assert.match(read(o.local),/blue/)
 const target=join(o.homeDir,'models')
 restore({...o,baseline:first.nextBaseline,customPathMap:{[id]:target},conflictResolutions:{[entry]:'remote'}})
 assert.equal(read(join(target,'toggle/index.js')),'// test model')
 assert(read(o.local).includes(target));assert.match(read(o.local),/18081/)
})
test('safety rules captured and restored only on explicit choice',t=>{
 const a=site(t),b=site(t),file=o=>join(o.homeDir,'.cc-safety-net/rules/rule.json')
 write(file(a),'{"command_tools":["ops_bash"]}')
 b.remoteFilesMap[guard]=collect(a).files.find(f=>f.path===guard).content
 assert(plan(b).fileChoices.some(c=>c.key===guard));restore(b)
 assert(!fs.existsSync(file(b)));restore({...b,conflictResolutions:{[guard]:'remote'}})
 assert.equal(read(file(b)),read(file(a)))
})
test('rescue brings back custom files and removes files created by restore',t=>{
 const o=site(t),dest=join(o.homeDir,'dir'),k='snapshot/custom/a/'
 write(join(dest,'old.ini'),'before')
 o.remoteManifest={includedModules:['custom:a'],customRules:[{id:'a'}]}
 o.remoteFilesMap={[k+'old.ini']:'after',[k+'new.ini']:'new'}
 const res=restore({...o,customPathMap:{a:dest},conflictResolutions:{[k+'old.ini']:'remote'}})
 assert.equal(read(join(dest,'old.ini')),'after');finishBackup(res.backup)
 execFileSync(process.execPath,[res.backup.rescueScript,res.backup.backupId])
 assert.equal(read(join(dest,'old.ini')),'before');assert(!fs.existsSync(join(dest,'new.ini')))
})
test('rotation keeps 10 ordinary sets, locked, incomplete and unrelated folders',t=>{
 const o=site(t), a=backup(o);write(join(a.destDir,'KEEP'),'');finishBackup(a)
 const other=join(o.guardDir,'backup','other','x');write(other,'keep')
 const b=backup(o)
 for(let i=0;i<12;i++)finishBackup(backup(o))
 assert(fs.existsSync(a.destDir));assert(fs.existsSync(b.destDir));assert(fs.existsSync(other))
 assert.equal(fs.readdirSync(join(o.guardDir,'backup')).length,13)
})
test('JSON path moves without corrupting backslashes',t=>{
 const a=site(t),b=site(t),dir=join(a.homeDir,'old'),dest=join(b.homeDir,'new')
 write(join(dir,'a.json'),JSON.stringify({dir:join(dir,'demo.gguf')}))
 a.snapshotConfig.extraPaths=[{id:'files',rootPath:dir}]
 const s=collect(a);const key='snapshot/custom/files/a.json'
 restore({...b,remoteManifest:s.manifest,remoteFilesMap:{[key]:s.files.find(f=>f.path===key).content},customPathMap:{files:dest}})
 assert.equal(JSON.parse(read(join(dest,'a.json'))).dir,join(dest,'demo.gguf'))
})
test('conflicting skill: explicit cloud replaces local, otherwise no change',t=>{
 const a=site(t),p=join(a.homeDir,'.agents/skills/demo/SKILL.md'),k='snapshot/skills/agents/demo/SKILL.md'
 write(p,'A');a.remoteFilesMap[k]='B'
 restore(a);assert.equal(read(p),'A');restore({...a,conflictResolutions:{[k]:'remote'}});assert.equal(read(p),'B')
})
function cloud(){
 const memory='snapshot/plugin-data/mnemon/runtime/USER.md'
 const old={includedModules:['core','plugin-data'],files:[{path:memory,size:4,sha256:digest(memory,'demo')},{path:y,size:3,sha256:digest(y,'old')}]}
 const map={'snapshot/manifest.json':'manifest',[memory]:'mem',[y]:'yaml'}
 const blobs={manifest:JSON.stringify(old),mem:'demo',yaml:'old'}
 let writes=0,head='1'.repeat(40)
 const fetchImpl=async(url,opts={})=>{
   const p=new URL(url).pathname,body=opts.body&&JSON.parse(opts.body),send=x=>Response.json(x)
   if(!body){
     if(p==='/repos/u/r')return send({private:true,default_branch:'main',full_name:'u/r'})
     if(p.includes('/git/ref/'))return send({object:{sha:head}})
     if(p.includes('/git/commits/'))return send({tree:{sha:'base'}})
     if(p.includes('/git/trees/'))return send({truncated:false,tree:Object.entries(map).map(([path,sha])=>({path,sha,type:'blob'}))})
     if(p.includes('/git/blobs/'))return send({content:Buffer.from(blobs[p.split('/').pop()]).toString('base64')})
   }
   writes++
   if(p.endsWith('/blobs')){blobs[writes]=Buffer.from(body.content,'base64').toString();return send({sha:String(writes)})}
   if(p.endsWith('/trees')){assert.equal(body.base_tree,'base');for(const f of body.tree)map[f.path]=f.sha;return send({sha:'tree'})}
   if(p.endsWith('/commits'))return send({sha:'2'.repeat(40)})
   if(p.includes('/refs/')){assert.equal(body.force,false);head=body.sha;return send({})}
   throw Error(p)
 }
 return {memory,count:()=>writes,args:{token:'demo',owner:'u',repoName:'r',fetchImpl,manifest:{includedModules:['core']},files:[{path:y,content:'new'}],expectedHead:head,baselineFiles:{[y]:digest(y,'old')}}}
}
test('partial push followed by actual pull retains unchecked memory in manifest and files',async()=>{
 const c=cloud();await push(c.args);const r=await pull(c.args)
 assert(r.manifest.includedModules.includes('plugin-data'));assert(r.manifest.files.some(f=>f.path===c.memory))
 assert.equal(r.filesMap[c.memory],'demo');assert.equal(r.filesMap[y],'new')
})
test('another PC pushed after last sync: no cloud writes',async()=>{
 const c=cloud();await assert.rejects(push({...c.args,expectedHead:'3'.repeat(40)}),/另一台电脑/)
 assert.equal(c.count(),0)
})
test('kept local difference without shared version cannot overwrite cloud',async()=>{
 const c=cloud();await assert.rejects(push({...c.args,baselineFiles:{}}),/未解决差异/)
 assert.equal(c.count(),0)
})
test('custom include/exclude filters work with actual files',t=>{
 const o=site(t),dir=join(o.homeDir,'filters')
 write(join(dir,'ok.ini'),'allowed')
 write(join(dir,'private','hidden.ini'),'excluded')
 write(join(dir,'ignored.md'),'excluded')
 o.snapshotConfig.extraPaths=[{id:'cfg',rootPath:dir,mode:'custom',includeExts:['.ini'],excludeNames:['private']}]
 assert.deepEqual(collect(o).files.filter(f=>f.path.startsWith('snapshot/custom')).map(f=>f.content),['allowed'])
})
test('mapped directory alone does not activate a skipped model',t=>{
 const a=site(t),id='uncensored-models',k='snapshot/custom/'+id+'/demo.js'
 a.remoteManifest={includedModules:['core','custom:'+id],customRules:[{id}]}
 a.remoteFilesMap={[k]:'// demo',[y]:'- insert:\n    - id: demo\n      name: {{EXTRA:uncensored-models}}/demo.js\n- id: theme\n  color: red\n'}
 restore({...a,customPathMap:{[id]:join(a.homeDir,'extra')},conflictResolutions:{[k]:'local'}})
 assert.doesNotMatch(read(a.local),/EXTRA|demo.js/)
})
test('fail before writing a setting referencing missing JS',t=>{
 const a=site(t),id='uncensored-models',k='snapshot/custom/'+id+'/other.ini'
 a.remoteManifest={includedModules:['core','custom:'+id],customRules:[{id}]}
 a.remoteFilesMap={[k]:'demo',[y]:'- insert:\n    - id: demo\n      name: {{EXTRA:uncensored-models}}/demo.js\n'}
 assert.throws(()=>restore({...a,customPathMap:{[id]:join(a.homeDir,'extra')}}),/脚本/)
 assert(!fs.existsSync(a.local))
})
test('custom relative path rejected',t=>{
 const a=site(t)
 a.remoteManifest={includedModules:['custom:x'],customRules:[{id:'x'}]}
 assert.throws(()=>restore({...a,customPathMap:{x:'relative'}}),/明确选择/)
})
import {modelSubset} from '../src/core/snapshot.js'
test('model-only replay leaves newer theme, preferences and package alone',t=>{
 const a=site(t),id='uncensored-models',k='snapshot/custom/'+id+'/toggle.js',dir=join(a.homeDir,'models')
 const patch='- id: theme\n  color: red\n- insert:\n    - id: dsh-local-web-toggle\n      name: {{EXTRA:uncensored-models}}/toggle.js\n- id: llm-pi-ai\n  config:\n    providers:\n      local-uncensored:\n        baseURL: http://127.0.0.1:18081/v1\n'
 const customPathMap={[id]:dir},p=join(a.profileDir,'package.json'),before=read(p)
 write(a.local,'- id: theme\n  color: green\n')
 const pulled={manifest:{includedModules:['core','custom:'+id],customRules:[{id}]},filesMap:{[y]:patch,[k]:'// new','snapshot/profile/package.json':'{}','snapshot/plugin-data/mnemon/runtime/USER.md':'old'}}
 const subset=modelSubset(pulled,customPathMap)
 assert.deepEqual(Object.keys(subset.filesMap).sort(),[k,y].sort())
 restore({...a,remoteManifest:subset.manifest,remoteFilesMap:subset.filesMap,customPathMap,conflictResolutions:{[k]:'remote'}})
 assert.equal(read(p),before);assert.match(read(a.local),/green/);assert.doesNotMatch(read(a.local),/color: red/);assert.match(read(a.local),/18081/)
 assert.equal(read(join(dir,'toggle.js')),'// new')
 assert.throws(()=>modelSubset(pulled,{}),/目录/)
 pulled.filesMap[y]+='      another-cloud:\n        displayName: demo\n'
 const multi=modelSubset(pulled,customPathMap)
 assert.match(multi.filesMap[y],/local-uncensored:/);assert.doesNotMatch(multi.filesMap[y],/another-cloud:/)
})
test('preview warns on legacy guard without changing it',t=>{
 const a=site(t);a.remoteFilesMap[guard]='{"command_tools":["win_bash"]}'
 assert.equal(plan(a).oldGuard,true)
 assert(!fs.existsSync(join(a.homeDir,'.cc-safety-net/rules/rule.json')))
})
