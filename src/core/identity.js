// The installation key is local. Never import, suspend or reinstall this
// manager via a snapshot (including one made by either predecessor).
export const managerName = 'dsh-environment-manager'
export const managerIds = Object.freeze([managerName, 'dsh-compat-keeper', 'dsh-plugin-guard']
  .flatMap(name => ['@autner/'+name, name]))
export function isSelfPkg(name) {
  return typeof name === 'string' && managerIds.includes(name.trim().toLowerCase())
}
export function preserveManagerSlots(local, restored, requested=[]) {
  const result=restored.filter(id=>!isSelfPkg(id))
  const slots=requested.filter(isSelfPkg)
  const active=local.filter(isSelfPkg)
  // Follow the backed-up position without importing another name, dependency or enabled state.
  if(active.length===1 && slots.length===1){
    const at=requested.findIndex(isSelfPkg)
    const before=new Set(requested.slice(0,at))
    result.splice(result.filter(id=>before.has(id)).length,0,active[0])
  }else{
    local.forEach((id,i)=>{ if(isSelfPkg(id))result.splice(Math.min(i,result.length),0,id) })
  }
  return result
}
