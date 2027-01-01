// Device-only settings: never use a remote proxy range, even from old snapshots.
export const notice = '换机提醒：不迁移 TUN 网段。如果使用 TUN 并由代理分配临时地址，普通网站可能被当作内网拦截，浏览器能打开但 DSH 读取正文失败。请在代理软件核对 fake-ip-range，再到「免费搜索 → 抓取与性能 → 网页抓取 → 额外允许的网段」按本机填写。未用此功能请留空。'
export function separateTun(text) {
  const lines=String(text??'').replace(/\r\n/g,'\n').split('\n'), out=[], held=[]
  for(let i=0;i<lines.length;i++){
    const m=/^([ ]*)['"]?allowFakeIpCidrs['"]?\s*:\s*(.*)$/.exec(lines[i])
    if(!m){out.push(lines[i]);continue}
    if(held.length)throw Error('多处网段配置，停止处理，请在本机核对')
    const width=m[1].length
    held.push(lines[i])
    if(!m[2] || m[2].startsWith('#')){
      while(i+1<lines.length){
        const l=lines[i+1], n=l.match(/^ */)[0].length
        if(l.trim() && n<=width && !(n===width && /^- /.test(l.trim())))break
        held.push(lines[++i])
      }
    }else if(!/^\[[^\]]*\]\s*(?:#.*)?$/.test(m[2]))throw Error('请核对本机网段写法，未上传')
  }
  const clean=out.join('\n')
  if(/allowFakeIpCidrs/i.test(clean))throw Error('检测到无法拆分的本机网段，停止同步')
  return {clean,held}
}
export function keepTun(text,held){
  if(!held.length)return text
  const lines=text.split('\n')
  let inSearch=false
  for(let i=0;i<lines.length;i++){
    if(/^-\s/.test(lines[i]))inSearch=/^-\s+id:\s*['"]?web-search-free['"]?\s*(#.*)?$/.test(lines[i])
    if(inSearch && /^  config:\s*(#.*)?$/.test(lines[i])){
      lines.splice(i+1,0,...held)
      return lines.join('\n')
    }
  }
  throw Error('不能安全保留本机网段，已停止写入')
}
export function skipUnmapped(text,map){
  return text.split(/(?=^-\s)/m).filter(block=>{
    if([...block.matchAll(/\{\{EXTRA:([^}]+)\}\}/g)].some(m=>!map[m[1]]))return false
    if(!map['uncensored-models'] && /(?:^|\n)\s*local-uncensored:\s*(?:\n|$)/.test(block))return false
    return true
  }).join('')
}
