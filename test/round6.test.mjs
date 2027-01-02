import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {versionSwaps,restoreReplaced} from '../src/core/installer.js'
import {previewRollback,createPreRestoreBackup,finishBackup,rollbackBackup} from '../src/core/snapshot.js'
const issue={name:'demo',local:'2.0.1',cloud:'1.0.0',canReplace:true}
const strict={demo:'strict'}
test('version decision never defaults to a downgrade',()=>{
 assert.throws(()=>versionSwaps([issue]),/先选择/)
 assert.deepEqual(versionSwaps([issue],{demo:'local'}),[])
})
test('strict install uses exact versions from the plan; captures original for undo',()=>{
 const [s]=versionSwaps([issue],strict)
 assert.equal(s.spec,'demo@1.0.0')
 assert.equal(s.original.spec,'demo@2.0.1')
})
test('stale selection, source changes and floating versions are rejected',()=>{
 assert.throws(()=>versionSwaps([],strict))
 assert.throws(()=>versionSwaps([{...issue,canReplace:false}],strict))
 assert.throws(()=>versionSwaps([{...issue,cloud:'latest'}],strict))
 assert.throws(()=>versionSwaps([{...issue,name:'@autner/dsh-compat-keeper'}],{'@autner/dsh-compat-keeper':'strict'}))
})
test('undo checks actual installed version and reports installation failure',async t=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-v6-'))
 t.after(()=>fs.rmSync(d,{recursive:true,force:true}))
 const [s]=versionSwaps([issue],strict)
 const p=path.join(d,'node_modules/demo')
 fs.mkdirSync(p,{recursive:true});fs.writeFileSync(path.join(p,'package.json'),'{"name":"demo","version":"1.0.0"}')
 assert.equal((await restoreReplaced(d,[s.original],async()=>{})).length,1)
 assert.equal((await restoreReplaced(d,[s.original],async()=>{throw Error('offline')}))[0].error,'offline')
})
test('checking rollback metadata does not prematurely consume backup',t=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-v6-'))
 t.after(()=>fs.rmSync(d,{recursive:true,force:true}))
 const guardDir=path.join(d,'keeper'),file=path.join(d,'package.json')
 fs.writeFileSync(file,'{}')
 const bak=createPreRestoreBackup({guardDir,profileDir:d})
 bak.meta.replacedPlugins=[versionSwaps([issue],strict)[0].original];finishBackup(bak)
 fs.writeFileSync(file,'{"modified":true}')
 assert.equal(previewRollback(guardDir,bak.backupId).replacedPlugins[0].spec,'demo@2.0.1')
 assert(JSON.parse(fs.readFileSync(file)).modified)
 rollbackBackup(guardDir,bak.backupId)
 assert.equal(fs.readFileSync(file,'utf8'),'{}')
})

import {portableManagerEntry} from '../src/core/snapshot.js'
test('portable launcher drops local repository import; invalid marker fails closed',()=>{
 const entry='dsh-local-web-toggle/lib/index.js'
 const line='import {applyWithRoot as checkoutApply} from "file:///D:/ExampleWorkspace/dsh-local-model-manager/lib/index.js" // DSH-LOCAL-CHECKOUT-ONLY\r\n'
 const src='export const ok=1\n'
 assert.equal(portableManagerEntry(entry,line+src),src)
 assert.equal(portableManagerEntry(entry,src),src)
 assert.throws(()=>portableManagerEntry(entry,line.replace('dsh-local-model-manager','other')+src))
})
