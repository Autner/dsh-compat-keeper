// The encrypted envelope is local to one OS account and DSH profile.
// Nothing from this module is part of a portable snapshot.
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import {writeJsonAtomic,readJsonSafe} from './storage.js'
import {webdav} from './webdav.js'

export const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
export function protect(input,scope,open=false){
  if(process.platform!=='win32')throw Error('本机没有可用的受保护存储，仅支持本次连接')
  // Pass inputs over a pipe, never via the command line, environment or a temp file.
  const script=`$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;
    $x=[Convert]::FromBase64String([Console]::In.ReadToEnd())
    $b=[Security.Cryptography.ProtectedData]::`+
    (open?'Unprotect':'Protect')+"($x,[Text.Encoding]::UTF8.GetBytes('"+hash(scope)+"'),[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($b))"
  const p=spawnSync(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script],{input:open?input:Buffer.from(input).toString('base64'),encoding:'utf8',windowsHide:true,timeout:10000})
  if(p.status!==0||!p.stdout.trim())throw Error('本机密码保管不可用，请重新连接或只用本次')
  return open?Buffer.from(p.stdout.trim(),'base64').toString():p.stdout.trim()
}

export function device(guardDir,profileDir){
  const profile=hash(path.resolve(profileDir))
  const file=path.join(guardDir,'device-'+profile+'.json')
  const legacy=path.basename(profileDir)==='desktop'
  const old=legacy?readJsonSafe(path.join(guardDir,'sync-location.json'),null)?.id:null
  let data=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{id:old||null,accounts:{}}
  const save=patch=>{
    const next={...data,...patch}
    writeJsonAtomic(file,next,{mode:0o600})
    data=next
  }
  const seal=(v,k)=>{
    const raw=JSON.stringify(v), out=protect(raw,[profile,k])
    if(protect(out,[profile,k],true)!==raw)throw Error('本机保存验证失败')
    return out
  }
  const unseal=(v,k)=>JSON.parse(protect(v,[profile,k],true))
  let auth,githubError=''
  function github(){
    if(auth!==undefined)return auth
    try{auth=data.github?unseal(data.github,'github'):null}
    catch{githubError='无法读取本机 GitHub 授权，请重新连接';auth=null}
    return auth
  }
  function storeGithub(a){
    const github=a&&process.platform==='win32'?seal(a,'github'):null
    save({github})
    auth=a
    githubError=''
  }
  let live=null,status='',check='',revision=0,disposed=false,timer
  function activate(patch,client,info){
    save(patch)
    revision++;clearTimeout(timer)
    live=client
    status=client?'已连接':'已断开'
    check=data.blocked?.[data.id]||info?.capability||''
  }
  async function select(b){
    const id=b.id||data.id
    if(b.provider==='forget'){
      if(!data.accounts[id])throw Error('未找到该连接')
      const accounts={...data.accounts};delete accounts[id]
      if(id===data.id)activate({accounts,auto:false},null)
      else save({accounts})
      return {}
    }
    if(b.provider==='github'||b.provider==='disconnect'){
      const accounts={...data.accounts}
      if(b.provider==='disconnect'&&accounts[data.id])accounts[data.id]={...accounts[data.id],auto:false}
      activate({accounts,id:b.provider==='github'?null:data.id,auto:false},null)
      return {}
    }
    const saved=b.provider==='resume'
    if(!saved&&b.provider!=='webdav')throw Error('未知的备份位置')
    if(saved&&!data.accounts[id])throw Error('请重新填写连接信息')
    const config=saved?unseal(data.accounts[id].blob,id):{url:b.url,username:b.username||'',password:b.password||''}
    const client=webdav(config)
    if(saved&&client.id!==id)throw Error('位置不匹配，请重新连接')
    const info=await client.probe()
    const accounts={...data.accounts}
    if(!saved&&b.remember){
      const blob=seal(config,client.id)
      accounts[client.id]={blob,auto:b.auto!==false,label:String(b.label||new URL(config.url).hostname).slice(0,64)}
    }
    if(!saved&&!b.remember)delete accounts[client.id]
    // Never turn a manual resume into a new startup preference. Older
    // records only had a single preference for the selected account.
    const auto=accounts[client.id]?.auto??(saved&&data.id===client.id&&data.auto===true)
    activate({accounts,id:client.id,auto},client,info)
    return info
  }
  async function reconnect(){
    const {id,accounts,auto}=data
    if(disposed||!auto||!id||!accounts[id])return
    const ticket=revision
    status='正在自动连接'
    try{
      const client=webdav(unseal(accounts[id].blob,id))
      if(client.id!==id)throw Error('请重新连接')
      const info=await client.probe()
      if(disposed||ticket!==revision)return
      live=client;check=data.blocked?.[id]||info.capability;status='已自动连接'
    }catch(e){
      if(disposed||ticket!==revision)return
      if(/未响应|HTTP 5/.test(e.message)){
        status='暂时离线，一分钟后重试'
        timer=setTimeout(reconnect,60000);timer.unref?.()
      }else status='自动连接失败，请核对账号、密码及目录权限'
    }
  }
  void reconnect()
  return {github,storeGithub,select,profile,legacy,
    get id(){return data.id},get live(){return live},
    async test(){
      const client=live
      if(!client)throw Error('尚未连接')
      const result=await client.testWrite()
      if(client===live){
        check=result
        const blocked={...data.blocked}
        if(result.startsWith('可读写'))delete blocked[client.id]
        else blocked[client.id]=result
        save({blocked})
      }
      return result
    },
    get readOnly(){return !!data.blocked?.[data.id]||check.startsWith('只能读取')},
    view:()=>({readOnly:!!data.blocked?.[data.id]||check.startsWith('只能读取'),activeId:data.id,canSave:process.platform==='win32',githubError,status,check,auto:data.auto,
      accounts:Object.entries(data.accounts).map(([id,a])=>({id,label:a.label}))}),
    dispose(){disposed=true;clearTimeout(timer);live=null}
  }
}
