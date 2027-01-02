// WebDAV: one conditional head; previous revisions are immutable, addressed by digest.
import {randomUUID,createHash} from 'node:crypto'
import {digestFileContent, moduleOfSnapshotPath} from './sync-merge.js'
import {scanSnapshotFiles} from './secret-scanner.js'

const sum = raw => createHash('sha256').update(raw).digest('hex')
const LIMIT = 10*1024*1024
const HEAD = 'dsh-environment.json'
const validId = id => /^[a-f0-9]{64}$/.test(id)
const validPath = key => typeof key==='string' && key.startsWith('snapshot/') &&
  moduleOfSnapshotPath(key)!=='other' && !key.split('/').some(p=>!p||p==='.'||p==='..'||/[\\:\0]/.test(p))
const conflict = () => Error('云端已变化或另一台电脑正在备份，请先拉取最新记录并核对差异')

export function unpack(raw,expected) {
  const id=sum(raw)
  if(expected && id!==expected)throw Error('历史记录校验失败')
  let data
  try { data=JSON.parse(raw) } catch { throw Error('WebDAV 文件不是有效备份') }
  const {manifest:m,filesMap:files,parent}=data||{}
  if(data?.format!==1 || !Array.isArray(m?.includedModules)||!Array.isArray(m.files)||
     !files || typeof files!=='object' || (parent!==null && !validId(parent)) ||
     new Set(m.files.map(f=>f.path)).size!==m.files.length || Object.keys(files).length!==m.files.length)
    throw Error('WebDAV 备份清单异常')
  let total=0
  for(const f of m.files){
    const text=files[f.path]
    if(!validPath(f.path)||typeof text!=='string'||digestFileContent(f.path,text)!==f.sha256)
      throw Error('备份内容与清单不符，未写入')
    total+=Buffer.byteLength(text)
  }
  if(total>LIMIT)throw Error('合并后超过 10 MB，请缩减备份范围')
  return {...data,raw,commitSha:id,shortSha:id.slice(0,8)}
}

export function combine(old,{manifest,files,baselineFiles={},deletePaths=[],recreatePaths=[],message}){
  const prev=old?.manifest
  const m={...manifest}
  const map={...old?.filesMap}
  const removed=new Map((prev?.deletedFiles||[]).map(d=>[d.path,d]))
  const deletedPaths=[]
  const changed=new Set(files.map(f=>f.path))
  for(const key of new Set(deletePaths)){
    if(!validPath(key)||changed.has(key)||!Object.hasOwn(map,key))continue
    const hash=digestFileContent(key,map[key])
    if(baselineFiles[key]!==hash)throw conflict()
    removed.set(key,{path:key,deletedAt:new Date().toISOString(),prevSha:hash})
    delete map[key]
    deletedPaths.push(key)
  }
  let uploadedCount=0
  for(const f of files){
    const k=f.path
    if(!validPath(k)||typeof f.content!=='string')throw Error('文件路径或内容异常')
    if(removed.has(k)&&!recreatePaths.includes(k))throw Error('此文件已从云端删除，请明确选择重新上传')
    if(Object.hasOwn(map,k)&&map[k]!==f.content&&baselineFiles[k]!==digestFileContent(k,map[k]))
      throw Error('存在尚未确认的云端差异：'+k)
    if(map[k]!==f.content)uploadedCount++
    map[k]=f.content
    removed.delete(k)
  }
  if(prev&&!m.includedModules.includes('core')){
    for(const k of ['bundleOrder','pausedPlugins','installedVersions','pinnedSpecs','platform','dshVersion'])
      m[k]=prev[k]
  }
  const rules=new Map((prev?.customRules||[]).map(r=>[r.id,r]))
  for(const r of m.customRules||[])if(m.includedModules.includes('custom:'+r.id))rules.set(r.id,r)
  m.customRules=[...rules.values()]
  m.includedModules=[...new Set([...(prev?.includedModules||[]),...m.includedModules])]
  m.deletedFiles=[...removed.values()]
  const all=Object.entries(map).map(([path,content])=>({path,content}))
  m.files=all.map(f=>({path:f.path,size:Buffer.byteLength(f.content),sha256:digestFileContent(f.path,f.content)}))
  m.totalFiles=all.length
  m.totalBytes=m.files.reduce((n,f)=>n+f.size,0)
  const note=String(message||'环境备份').slice(0,200)
  if(scanSnapshotFiles([...all,{path:'snapshot/manifest.json',content:JSON.stringify(m)},{path:'note.txt',content:note}]).length||
     all.some(f=>/cordis\.patch\.ya?ml$/i.test(f.path)&&/allowFakeIpCidrs/i.test(f.content)))
    throw Error('发现疑似凭据或本机网段，未上传')
  const raw=JSON.stringify({format:1,parent:old?.commitSha||null,committedAt:new Date().toISOString(),commitMessage:note,manifest:m,filesMap:map})
  if(Buffer.byteLength(raw)>24*1024*1024)throw Error('备份文件过大')
  return {next:unpack(raw),deletedPaths,uploadedCount,reusedCount:all.length-uploadedCount}
}

export function webdav({url,username='',password=''},request=fetch){
  let dir
  try {dir=new URL(String(url))}catch{throw Error('请输入已有 WebDAV 目录的网址')}
  if((dir.protocol!=='https:' && !(dir.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(dir.hostname))) ||
     dir.username||dir.password||dir.search||dir.hash||username.includes(':'))
    throw Error('使用 HTTPS 目录地址，账号和应用密码请单独填写')
  if(!dir.pathname.endsWith('/'))dir.pathname+='/'
  const id=sum(JSON.stringify([dir.href,username]))
  const headers={ 'Cache-Control':'no-cache' }
  if(username||password)headers.Authorization='Basic '+Buffer.from(username+':'+password).toString('base64')
  async function send(name,method='GET',body,condition={}){
    let res
    try{
      res=await request(new URL(name,dir),{method,body,redirect:'error',signal:AbortSignal.timeout(30000),
        headers:{...headers,...condition,...(body!==undefined?{'Content-Type':'application/json; charset=utf-8'}:{})}})
    }catch{throw Error('WebDAV 未响应，请检查地址或网络；不跟随跳转')}
    if(res.status===404&&method==='GET'){await res.body?.cancel();return null}
    if(!res.ok||method==='PUT'||method==='DELETE'){
      await res.body?.cancel()
      if(res.status===412)throw conflict()
      if(!res.ok)throw Error('WebDAV 操作失败（HTTP '+res.status+'），请检查目录、权限和应用密码')
      return res
    }
    const chunks=[]
    let bytes=0
    for await(const chunk of res.body){
      bytes+=chunk.length
      if(bytes>24*1024*1024)throw Error('WebDAV 文件过大')
      chunks.push(chunk)
    }
    return {raw:Buffer.concat(chunks).toString('utf8'),etag:res.headers.get('etag')}
  }
  const archive=sha=>'dsh-environment-'+sha+'.json'
  async function read(sha=null){
    if(sha&&!validId(sha))throw Error('无效的历史记录')
    const obj=await send(sha?archive(sha):HEAD)
    if(!obj)return null
    return {...unpack(obj.raw,sha),etag:obj.etag,repo:'webdav:'+id}
  }
  async function pull({commitSha}={}){
    const head=await read()
    if(!head)throw Error('该目录尚无环境备份')
    if(!commitSha||head.commitSha===commitSha)return head
    const record=await read(commitSha)
    if(!record)throw Error('找不到此历史记录')
    return record
  }
  // Immutable history metadata only; always re-fetch the current head and the
  // full selected revision before restore. Never cache passwords or file bodies.
  const history=new Map()
  async function list({limit=10,cursor}={}){
    const out=[]
    const lookup=async id=>{
      if(id&&history.has(id))return history.get(id)
      const obj=await read(id)
      if(!obj)return null
      const {commitSha,shortSha,committedAt,commitMessage,parent}=obj
      const row={commitSha,shortSha,committedAt,commitMessage,parent}
      if(id){if(history.size>=100)history.delete(history.keys().next().value);history.set(id,row)}
      return row
    }
    let item=await lookup(cursor||null)
    if(!item&&cursor)out.warning='更早的记录不可用'
    limit=Math.min(30,Math.max(1,Number(limit)||10))
    while(item&&out.length<limit){
      out.push({sha:item.commitSha,shortSha:item.shortSha,date:item.committedAt,message:item.commitMessage})
      if(!item.parent)break
      if(out.length>=limit){out.cursor=item.parent;break}
      try{item=await lookup(item.parent)}catch{item=null}
      if(!item){out.warning='部分旧版缺失或读取失败，已保留可用版本';break}
    }
    return out
  }
  async function push(opts){
    const old=await read()
    if((old?.commitSha??null)!==(opts.expectedHead??null))throw conflict()
    if(old&&!/^"[^"]+"$/.test(old.etag||''))throw Error('服务不提供强版本标记，已阻止覆盖')
    const {next,...report}=combine(old,opts)
    if(old){
      const saved=await read(old.commitSha)
      if(!saved){
        await send(archive(old.commitSha),'PUT',old.raw,{'If-None-Match':'*'})
        if(!await read(old.commitSha))throw Error('旧版未能留档，停止写入')
      }
    }
    try{await send(HEAD,'PUT',next.raw,old?{'If-Match':old.etag}:{'If-None-Match':'*'})}
    catch(e){
      if(!e.message.includes('未响应')||(await read())?.commitSha!==next.commitSha)throw e
    }
    const fresh=await read()
    if(fresh?.commitSha!==next.commitSha)throw conflict()
    return {...report,commitSha:next.commitSha,shortSha:next.shortSha,pushedAt:next.committedAt,deletedCount:report.deletedPaths.length}
  }
  async function probe(){
    const obj=await read()
    if(!obj){
      const r=await send('','PROPFIND',undefined,{Depth:'0'})
      if(!r)throw Error('未找到该 WebDAV 目录，请先创建')
    }
    return {hasBackup:!!obj,capability:obj&&!/^"[^"]+"$/.test(obj.etag||'')?'只能读取 · 服务未提供可靠版本号':'可读取 · 写入尚未验证'}
  }
  async function testWrite(){
    const name='env-check-'+randomUUID()+'.json'
    let etag
    await send(name,'PUT','{"test":1}',{'If-None-Match':'*'})
    try{
      const one=await send(name)
      etag=one?.etag
      if(!/^"[^"]+"$/.test(etag||''))return '只能读取 · 缺少可靠版本号'
      await send(name,'PUT','{"test":2}',{'If-Match':etag})
      const two=await send(name)
      if(two?.raw!=='{"test":2}'||!two.etag||two.etag===etag)return '无法验证版本变化'
      etag=two.etag
      try{await send(name,'PUT','{}',{'If-Match':one.etag})}
      catch(e){if(e.message===conflict().message)return '可读写 · 已验证防覆盖';throw e}
      etag=(await send(name))?.etag
      return '不支持防覆盖，请更换服务'
    }finally{
      try{await send(name,'DELETE',undefined,etag?{'If-Match':etag}:{})}
      catch{throw Error('请手动清理测试文件 '+name)}
    }
  }
  return {id,probe,push,pull,list,testWrite}
}
