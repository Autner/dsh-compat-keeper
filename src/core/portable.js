import {gzipSync,gunzipSync} from 'node:zlib'
import {combine,unpack} from './webdav.js'
import {scanSnapshotFiles} from './secret-scanner.js'
import {hash} from './device.js'
import fs from 'node:fs'
import path from 'node:path'
import {isSelfPkg} from './identity.js'

export function pack(snap){
  if(snap.secretFindings.length||snap.overSizeLimit)throw Error('请检查敏感信息或精简备份范围')
  const {next}=combine(null,snap)
  if(!next.manifest.files.length)throw Error('没有可导出的文件')
  const bytes=gzipSync(next.raw)
  fromPack(bytes)
  return bytes
}
export function fromPack(bytes){
  if(!bytes.length||bytes.length>16*1024*1024)throw Error('备份包大小异常')
  const raw=gunzipSync(bytes,{maxOutputLength:24*1024*1024}).toString('utf8')
  const item=unpack(raw)
  if(!item.manifest.files.length||scanSnapshotFiles(Object.entries(item.filesMap).map(([path,content])=>({path,content}))).length)
    throw Error('备份为空或含敏感信息')
  return {...item,repo:'本地导入',offline:true}
}

// Only paths explicitly selected on this device. The archive supplies no install path.
export function localLinks(plan,chosen,manifest){
  return Object.entries(chosen||{}).filter(([,v])=>v).map(([name,folder])=>{
    if(!plan.linkPlugins.some(p=>p.name===name)||isSelfPkg(name)||! /^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*$/i.test(name)||
       !path.isAbsolute(folder)||/^[\\/]{2}/.test(folder))throw Error('请选择本机插件目录')
    const root=fs.realpathSync.native(folder),meta=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
    const entry=path.resolve(root,meta.main||meta.dsh?.bundle?.patch||'index.js')
    if(meta.name!==name||!meta.version||!meta.dsh?.bundle||!entry.startsWith(root+path.sep)||
       !fs.statSync(entry).isFile()||!fs.realpathSync.native(entry).startsWith(root+path.sep)||
       manifest.installedVersions?.[name]&&meta.version!==manifest.installedVersions[name])
      throw Error('本地插件名称、版本或入口不匹配：'+name)
    return {name,spec:name+'@link:'+root.replaceAll('\\','/'),localRoot:root,expectedVersion:meta.version,proof:hash([meta,fs.readFileSync(entry,'utf8')])}
  })
}
