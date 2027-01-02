import path from 'node:path'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {hash} from './device.js'
import {pack,fromPack} from './portable.js'
import {writeJsonAtomic,writeFileAtomic} from './storage.js'
import {checkSafeWriteTarget} from './snapshot.js'

export function excess(items,keep=10,months=6){
  const representatives=new Set()
  const drop=[]
  for(const [index,x] of items.filter(x=>!x.unavailable).entries()){
    const month=x.at.slice(0,7)
    const monthly=!representatives.has(month)&&representatives.size<months
    representatives.add(month)
    if(index>=keep&&!monthly&&!x.locked)drop.push(x.id)
  }
  return drop
}

export function library(guardDir,profile,make,clock=()=>Date.now()){
  const root=path.join(guardDir,'backup','library-'+profile)
  const index=path.join(root,'index.json')
  const safe=f=>{
    if(checkSafeWriteTarget(guardDir,f))throw Error('请检查本机备份目录')
    return f
  }
  const read=()=>fs.existsSync(safe(index))?JSON.parse(fs.readFileSync(index,'utf8')):{items:[],minutes:0,clean:false}
  const save=d=>writeJsonAtomic(safe(index),d,{mode:0o600})
  const file=id=>{
    if(!/^[0-9a-f-]{36}$/.test(id))throw Error('无效的本机备份')
    return safe(path.join(root,id+'.dsh.gz'))
  }
  function load(id){
    const item=read().items.find(x=>x.id===id)
    if(!item)throw Error('备份不存在')
    const b=fs.readFileSync(file(id))
    if(hash(b.toString('base64'))!==item.check)throw Error('备份已改变，请检查文件')
    fromPack(b)
    return b
  }
  function prune(d,ids){
    if(!ids.length)return
    // Never remove the only readable copy when a newer backup was damaged.
    load(d.items[0].id)
    for(const id of ids){
      if(!excess(d.items).includes(id))throw Error('保留规则变化，请重新预览')
      load(id)
    }
    for(const id of ids){
      const next={...d,items:d.items.filter(x=>x.id!==id)}
      save(next)
      try{fs.unlinkSync(file(id))}catch(e){save(d);throw e}
      d.items=next.items
    }
  }
  function capture(reason='手动',force=true){
    const d=read()
    const snap=make(reason==='插件更新前')
    const fingerprint=hash([snap.digests,snap.manifest.installedVersions,snap.manifest.bundleOrder,snap.manifest.pausedPlugins,snap.manifest.customRules])
    const at=new Date(clock()).toISOString()
    if(!force&&d.items[0]?.fingerprint===fingerprint){
      let valid=true
      try{load(d.items[0].id)}catch{
        valid=false
        d.items[0].unavailable=true
      }
      if(valid){save({...d,checked:at,error:''});return false}
      reason='定时补建（上份不可读）'
    }
    const b=pack(snap),id=randomUUID()
    writeFileAtomic(file(id),b,{mode:0o600})
    if(!fs.readFileSync(file(id)).equals(b))throw Error('备份写入后校验失败')
    d.items.unshift({id,at,reason,bytes:b.length,fingerprint,check:hash(b.toString('base64')),locked:false,note:''})
    d.checked=at;d.error=''
    save(d)
    if(d.clean)prune(d,excess(d.items))
    return true
  }
  function tick(){
    const d=read()
    if(!d.minutes||(d.checked&&clock()-Date.parse(d.checked)<60000*d.minutes))return
    try{capture('定时',false)}
    catch(e){save({...read(),error:e.message,checked:new Date(clock()).toISOString()})}
  }
  function action(body){
    let d=read()
    switch(body.op){
      case 'save':capture();break
      case 'schedule':
        if(![0,15,60,1440].includes(body.minutes))throw Error('请选择备份时间')
        save({...d,minutes:body.minutes,clean:body.clean===true});break
      case 'tag':{
        const row=d.items.find(x=>x.id===body.id)
        if(!row)throw Error('未找到备份')
        if(typeof body.note==='string')row.note=body.note.trim().slice(0,100)
        if(typeof body.locked==='boolean')row.locked=body.locked
        save(d);break
      }
      case 'clean':
        if(hash(excess(d.items))!==body.confirm)throw Error('清理结果变化，请重新确认')
        prune(d,excess(d.items));break
      case 'list':break
      default:throw Error('未知的备份操作')
    }
    d=read()
    const ids=excess(d.items)
    return {...d,root,ids,confirm:hash(ids)}
  }
  return {action,capture,load,tick,enabled:()=>!!read().minutes}
}
