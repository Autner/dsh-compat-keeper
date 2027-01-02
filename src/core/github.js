/**
 * GitHub 双模式授权与私有仓库（<owner>/dsh-plugin-config）同步
 *   - 浏览器授权：标准 GitHub OAuth Device Flow（仅 github.com 官方端点，scope=repo）
 *   - 粘贴授权令牌（PAT Token）
 *   - 零外部依赖：网络经内置 proxyFetch 自动穿透 Windows 系统代理 / HTTPS_PROXY
 *   - 兼容原有单文件 plugins.md 推送/拉取，新增 Git Data API 单 Commit 原子环境快照同步与历史回滚
 */
import { digestFileContent, moduleOfSnapshotPath } from './sync-merge.js'
import { scanSnapshotFiles } from './secret-scanner.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { proxyFetch } from './proxy-fetch.js'

const GH_API = 'https://api.github.com'
export const DEFAULT_PRIVATE_REPO = 'dsh-plugin-config'
// 公开的 GitHub OAuth App Client ID（DSH Plugin Guard，仅用于无密钥 Device Flow 浏览器授权，不含任何 Secret）
export const DEFAULT_GITHUB_OAUTH_CLIENT_ID = 'Ov23licJ9ibVWVnjBDBM'
const TARGET_FILE_PATH = 'plugins.md'

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-environment-manager',
    'Content-Type': 'application/json',
  }
}

async function ghJson(url, options = {}, { fetchImpl = fetch } = {}) {
  const res = await proxyFetch(url, { ...options, signal: AbortSignal.timeout(25000) }, { fetchImpl })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = { message: text } }
  return { ok: res.ok, status: res.status, data }
}

function gitBlobSha1(contentStr) {
  const buf = Buffer.from(String(contentStr ?? ''), 'utf8')
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8')
  return createHash('sha1').update(header).update(buf).digest('hex')
}

/**
 * 用系统默认浏览器打开指定 GitHub URL（仅允许 https://github.com/ 域名）
 */
export function openGithubUrlInBrowser(url) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) {
    throw new Error('仅允许打开 https://github.com/ 链接')
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' })
    child.unref()
  } else {
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    child.unref()
  }
}

/**
 * 跨平台零依赖浏览器授权：标准 GitHub OAuth Device Flow（无需安装 Git/GCM，Windows/macOS/Linux 通用）
 */
export async function startGithubDeviceFlow(clientId = DEFAULT_GITHUB_OAUTH_CLIENT_ID, { autoOpen = false, fetchImpl = fetch } = {}) {
  const cid = String(clientId || DEFAULT_GITHUB_OAUTH_CLIENT_ID).trim()
  if (!cid) throw new Error('缺少 GitHub OAuth Client ID')
  const r = await ghJson('https://github.com/login/device/code', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dsh-environment-manager' },
    body: JSON.stringify({ client_id: cid, scope: 'repo' }),
  }, { fetchImpl })
  if (!r.ok || !r.data?.device_code || !r.data?.user_code) {
    throw new Error(`发起 GitHub 浏览器授权失败：${r.data?.error_description || r.data?.error || `HTTP ${r.status}`}`)
  }
  const verificationUri = r.data.verification_uri || 'https://github.com/login/device'
  if (autoOpen) {
    try { openGithubUrlInBrowser(verificationUri) } catch { /* frontend also opens link */ }
  }
  return {
    deviceCode: r.data.device_code,
    userCode: r.data.user_code,
    verificationUri,
    interval: Number(r.data.interval) || 5,
    expiresIn: Number(r.data.expires_in) || 900,
  }
}

export async function pollGithubDeviceFlow(clientId, deviceCode, { fetchImpl = fetch } = {}) {
  const cid = String(clientId || DEFAULT_GITHUB_OAUTH_CLIENT_ID).trim()
  const r = await ghJson('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dsh-environment-manager' },
    body: JSON.stringify({
      client_id: cid,
      device_code: String(deviceCode || '').trim(),
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  }, { fetchImpl })
  if (r.data?.access_token) {
    return { status: 'authorized', token: r.data.access_token }
  }
  const errCode = r.data?.error || 'unknown_error'
  if (errCode === 'authorization_pending') {
    return { status: 'pending', error: errCode }
  }
  if (errCode === 'slow_down') {
    return { status: 'pending', error: errCode, interval: Number(r.data?.interval) || 10 }
  }
  throw new Error(`浏览器授权已中断：${r.data?.error_description || errCode}`)
}

/**
 * 验证 GitHub Token 并返回登录用户信息
 */
export async function verifyGithubToken(token, { fetchImpl = fetch } = {}) {
  const cleaned = String(token || '').trim()
  if (!cleaned) throw new Error('Token 不能为空')
  const r = await ghJson(`${GH_API}/user`, { headers: ghHeaders(cleaned) }, { fetchImpl })
  if (!r.ok || !r.data?.login) {
    throw new Error(`GitHub 授权验证失败 (HTTP ${r.status}): ${r.data?.message || '请检查 Token 是否有效'}`)
  }
  return {
    login: r.data.login,
    avatarUrl: r.data.avatar_url || '',
    htmlUrl: r.data.html_url || `https://github.com/${r.data.login}`,
  }
}

/**
 * 检查或自动创建私有仓库 <owner>/dsh-plugin-config（强制 private: true）
 */
export async function ensurePrivatePluginsRepo(token, owner, repoName = DEFAULT_PRIVATE_REPO, { fetchImpl = fetch, readOnly=false } = {}) {
  const check = await ghJson(`${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, {
    headers: ghHeaders(token),
  }, { fetchImpl })
  if (check.ok) {
    if (!check.data.private) {
      throw new Error(
        `仓库 ${owner}/${repoName} 已存在但目前为公开仓库（Public）！为防止泄露你的个人配置与插件清单，已拒绝同步。请更换一个私有仓库名，或先在 GitHub 将该仓库设为 Private。`
      )
    }
    return {
      created: false,
      fullName: check.data.full_name,
      private: true,
      defaultBranch: check.data.default_branch || 'main',
      htmlUrl: check.data.html_url,
    }
  }
  if (check.status !== 404) {
    throw new Error(`查询仓库失败 (HTTP ${check.status}): ${check.data?.message || ''}`)
  }

  if(readOnly)throw Error('没有找到私有备份仓库；预览不会创建仓库')
  const created = await ghJson(`${GH_API}/user/repos`, {
    method: 'POST',
    headers: ghHeaders(token),
    body: JSON.stringify({
      name: repoName,
      private: true,
      auto_init: true,
      description: 'My private DeepSeek Harness plugins & config snapshot repository (managed by dsh-environment-manager)',
    }),
  }, { fetchImpl })
  if (!created.ok) {
    throw new Error(
      `自动创建私有仓库 ${owner}/${repoName} 失败 (HTTP ${created.status}): ${created.data?.message || '请确认授权包含 repo 权限，或先在 GitHub 手动新建同名私有仓库'}`
    )
  }
  return {
    created: true,
    fullName: created.data.full_name,
    private: Boolean(created.data.private),
    defaultBranch: created.data.default_branch || 'main',
    htmlUrl: created.data.html_url,
  }
}

/**
 * 推送本地 plugins.md 到私有仓库（保留向后兼容）
 */
export async function pushPluginsMdToGithub({ token, owner, repoName = DEFAULT_PRIVATE_REPO, content, fetchImpl = fetch }) {
  const repo = await ensurePrivatePluginsRepo(token, owner, repoName, { fetchImpl })
  const url = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${TARGET_FILE_PATH}`

  let sha
  const existing = await ghJson(url, { headers: ghHeaders(token) }, { fetchImpl })
  if (existing.ok && existing.data?.sha) {
    sha = existing.data.sha
  }

  const body = {
    message: `chore: sync plugins.md (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
    content: Buffer.from(String(content || ''), 'utf8').toString('base64'),
    ...(sha ? { sha } : {}),
  }

  const put = await ghJson(url, {
    method: 'PUT',
    headers: ghHeaders(token),
    body: JSON.stringify(body),
  }, { fetchImpl })
  if (!put.ok) {
    throw new Error(`推送 plugins.md 失败 (HTTP ${put.status}): ${put.data?.message || ''}`)
  }
  return {
    repo: repo.fullName,
    private: repo.private,
    htmlUrl: put.data?.content?.html_url || repo.htmlUrl,
    commitSha: put.data?.commit?.sha || '',
    pushedAt: new Date().toISOString(),
  }
}

/**
 * 从私有仓库拉取 plugins.md（保留向后兼容）
 */
export async function pullPluginsMdFromGithub({ token, owner, repoName = DEFAULT_PRIVATE_REPO, fetchImpl = fetch }) {
  const url = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${TARGET_FILE_PATH}`
  const r = await ghJson(url, { headers: ghHeaders(token) }, { fetchImpl })
  if (r.status === 404) {
    throw new Error(`私有仓库 ${owner}/${repoName} 中还没有 plugins.md，请先在旧电脑点一次推送`)
  }
  if (!r.ok || !r.data?.content) {
    throw new Error(`拉取 plugins.md 失败 (HTTP ${r.status}): ${r.data?.message || ''}`)
  }
  const decoded = Buffer.from(r.data.content.replace(/\n/g, ''), 'base64').toString('utf8')
  return {
    repo: `${owner}/${repoName}`,
    sha: r.data.sha,
    content: decoded,
  }
}

/**
 * 通过 GitHub Git Data API 将 plugins.md + snapshot/** 原子打包为 1 个 Commit 推送：
 *   - 自动比对远端 blob SHA-1，未改动文件直接复用远端 blob，极速省配额
 *   - 清理 snapshot/ 下已删除的陈旧文件，同时保留仓库根目录其他非快照文件
 */
export async function pushSnapshotToGithub({
  token,
  owner,
  repoName = DEFAULT_PRIVATE_REPO,
  pluginsMd = '',
  manifest,
  files = [],
  deletePaths = [], recreatePaths = [],
  message = '',
  expectedHead, baselineFiles,
  fetchImpl = fetch,
}) {
  const repo = await ensurePrivatePluginsRepo(token, owner, repoName, { fetchImpl })
  const branch = repo.defaultBranch || 'main'
  const baseUrl = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`
  const headers = ghHeaders(token)

  // 1. 获取当前分支 HEAD commit 与递归树（刚自动创建的私有仓库给 GitHub 留短暂初始化缓冲）
  let refRes = null
  const maxRefTries = repo.created ? 5 : 1
  for (let attempt = 0; attempt < maxRefTries; attempt++) {
    refRes = await ghJson(`${baseUrl}/git/ref/heads/${encodeURIComponent(branch)}`, { headers }, { fetchImpl })
    if (refRes.ok && refRes.data?.object?.sha) break
    if (attempt + 1 < maxRefTries) await new Promise(r => setTimeout(r, 700))
  }
  if (!refRes?.ok || !refRes.data?.object?.sha) {
    throw new Error(`读取远端分支 ${branch} 失败 (HTTP ${refRes?.status || 0}): ${refRes?.data?.message || ''}`)
  }
  const headCommitSha = refRes.data.object.sha

  const commitRes = await ghJson(`${baseUrl}/git/commits/${headCommitSha}`, { headers }, { fetchImpl })
  if (!commitRes.ok || !commitRes.data?.tree?.sha) {
    throw new Error(`读取远端提交树失败 (HTTP ${commitRes.status}): ${commitRes.data?.message || ''}`)
  }
  const baseTreeSha = commitRes.data.tree.sha

  const treeRes = await ghJson(`${baseUrl}/git/trees/${baseTreeSha}?recursive=1`, { headers }, { fetchImpl })
  if(!treeRes.ok||treeRes.data?.truncated||!Array.isArray(treeRes.data?.tree))throw Error('读取云端目录失败或内容不完整，未推送')
  const existingBlobs = new Map()
  const preservedNonSnapshot = []
  if (treeRes.ok && Array.isArray(treeRes.data?.tree)) {
    for (const item of treeRes.data.tree) {
      if (item.type !== 'blob' || !item.path) continue
      existingBlobs.set(item.path, item.sha)
      if (item.path !== TARGET_FILE_PATH && !item.path.startsWith('snapshot/')) {
        preservedNonSnapshot.push({
          path: item.path,
          mode: item.mode || '100644',
          type: 'blob',
          sha: item.sha,
        })
      }
    }
  }

  // 2. 准备本次要写入的所有文件（plugins.md + snapshot/manifest.json + snapshot/**）与显式删除项
  const safeDeletes = [...new Set((deletePaths || [])
    .map(p => String(p || '').replace(/\\/g, '/').trim())
    .filter(p => p.startsWith('snapshot/') && p !== 'snapshot/manifest.json'))]
  const treeDeletions = []
  const previous=existingBlobs.get('snapshot/manifest.json')
  if(!previous && expectedHead)throw Error('原有备份清单已经消失，请先核对')
  if(previous){
    if(expectedHead!==undefined && expectedHead!==headCommitSha)throw Error('另一台电脑已更新或本机未同步，请重新拉取预览')
    const res=await ghJson(`${baseUrl}/git/blobs/${previous}`,{headers},{fetchImpl})
    if(!res.ok||typeof res.data?.content!=='string')throw Error('无法读取旧清单，未推送')
    const old=JSON.parse(Buffer.from(res.data.content,'base64').toString('utf8'))
    if(!Array.isArray(old.files)||!Array.isArray(old.includedModules)||old.files.some(f=>!existingBlobs.has(f.path)))throw Error('旧清单不完整')
    const index=new Map(old.files.map(f=>[f.path,f]))
    if([...existingBlobs.keys()].some(k=>k!=='snapshot/manifest.json'&&k.startsWith('snapshot/')&&moduleOfSnapshotPath(k)!=='other'&&!index.has(k)))throw Error('备份有未登记文件，先核对旧清单')
    // 处理显式勾选的删除项：若另一台电脑改过该文件，则拒绝删除并要求先拉取核对
    const tombstones = new Map((old.deletedFiles || []).map(d => [d.path, d]))
    const uploadedPaths = new Set(files.map(f => f.path))
    for (const dp of safeDeletes) {
      if (uploadedPaths.has(dp)) continue
      const prev = index.get(dp)
      if (!prev) continue
      if (baselineFiles !== undefined && baselineFiles?.[dp] !== prev.sha256) {
        throw Error('另一台电脑修改了该文件，已阻止删除，请先拉取核对：' + dp)
      }
      index.delete(dp)
      tombstones.set(dp, { path: dp, deletedAt: new Date().toISOString(), prevSha: prev.sha256 })
      treeDeletions.push({ path: dp, mode: '100644', type: 'blob', sha: null })
    }
    for(const f of files){
      if(tombstones.has(f.path)&&!recreatePaths.includes(f.path))throw Error('云端已删除，请先拉取后明确选择重新上传：'+f.path)
      const prev=index.get(f.path)
      const sha256=digestFileContent(f.path,f.content)
      if(prev&&prev.sha256!==sha256&&baselineFiles!==undefined&&baselineFiles?.[f.path]!==prev.sha256)throw Error('同一文件有未解决差异，请先核对：'+f.path)
      index.set(f.path,{path:f.path,size:Buffer.byteLength(f.content),sha256})
      tombstones.delete(f.path)
    }
    const core=manifest.includedModules.includes('core')
    const rules=new Map((old.customRules||[]).map(r=>[r.id,{...r,sourcePathHint:'',error:null}]))
    for(const r of manifest.customRules||[])if(manifest.includedModules.includes('custom:'+r.id))rules.set(r.id,r)
    manifest={...manifest,files:[...index.values()],totalFiles:index.size,
      totalBytes:[...index.values()].reduce((n,f)=>n+Number(f.size||0),0),
      includedModules:[...new Set([...old.includedModules,...manifest.includedModules])],
      customRules:[...rules.values()],
      deletedFiles:[...tombstones.values()]}
    if(!core)for(const key of ['bundleOrder','pausedPlugins','installedVersions','pinnedSpecs'])if(old[key]!==undefined)manifest[key]=old[key]
    if(!core)pluginsMd=null
  }
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
  const desired = [
    ...(pluginsMd===null?[]:[{ path: TARGET_FILE_PATH, content: String(pluginsMd || '') }]),
    { path: 'snapshot/manifest.json', content: manifestJson },
    ...files.map(f => ({ path: f.path, content: String(f.content ?? '') })),
  ]

  // 3. 仅上传内容变化的 blob（并发上限 6）
  if(scanSnapshotFiles(desired).length)throw Error('含疑似凭据，未上传')
  if(files.some(f=>/cordis\.patch\.ya?ml$/i.test(f.path)&&/allowFakeIpCidrs/i.test(f.content)))throw Error('发现本机网段设置，未上传')
  const newTreeEntries = [...preservedNonSnapshot]
  let uploadedCount = 0
  let reusedCount = 0
  let cursor = 0
  const workers = Array.from({ length: Math.min(6, desired.length) }, async () => {
    while (cursor < desired.length) {
      const item = desired[cursor++]
      const localSha1 = gitBlobSha1(item.content)
      if (existingBlobs.get(item.path) === localSha1) {
        newTreeEntries.push({ path: item.path, mode: '100644', type: 'blob', sha: localSha1 })
        reusedCount++
        continue
      }
      const blobRes = await ghJson(`${baseUrl}/git/blobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          content: Buffer.from(item.content, 'utf8').toString('base64'),
          encoding: 'base64',
        }),
      }, { fetchImpl })
      if (!blobRes.ok || !blobRes.data?.sha) {
        throw new Error(`上传文件 ${item.path} 失败 (HTTP ${blobRes.status}): ${blobRes.data?.message || ''}`)
      }
      newTreeEntries.push({ path: item.path, mode: '100644', type: 'blob', sha: blobRes.data.sha })
      uploadedCount++
    }
  })
  await Promise.all(workers)

  // 4. 基于原目录增量更新，仅删除本次明确确认的条目。
  const createTreeRes = await ghJson(`${baseUrl}/git/trees`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ base_tree:baseTreeSha,tree: [...newTreeEntries, ...treeDeletions] }),
  }, { fetchImpl })
  if (!createTreeRes.ok || !createTreeRes.data?.sha) {
    throw new Error(`创建远端文件树失败 (HTTP ${createTreeRes.status}): ${createTreeRes.data?.message || ''}`)
  }

  // 5. 创建单个原子 Commit 并推进分支 HEAD
  const commitMsg = String(message || '').trim()
    || `chore: sync DSH snapshot (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`
  const createCommitRes = await ghJson(`${baseUrl}/git/commits`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: commitMsg,
      tree: createTreeRes.data.sha,
      parents: [headCommitSha],
    }),
  }, { fetchImpl })
  if (!createCommitRes.ok || !createCommitRes.data?.sha) {
    throw new Error(`创建远端存档提交失败 (HTTP ${createCommitRes.status}): ${createCommitRes.data?.message || ''}`)
  }
  const newCommitSha = createCommitRes.data.sha

  const patchRefRes = await ghJson(`${baseUrl}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ sha: newCommitSha, force: false }),
  }, { fetchImpl })
  if (!patchRefRes.ok) {
    throw new Error(`更新远端分支失败 (HTTP ${patchRefRes.status}): ${patchRefRes.data?.message || '远端可能有其他电脑刚刚推送，请先拉取再推'}`)
  }

  return {
    repo: repo.fullName,
    branch,
    private: repo.private,
    htmlUrl: `${repo.htmlUrl}/commit/${newCommitSha}`,
    commitSha: newCommitSha,
    shortSha: newCommitSha.slice(0, 7),
    message: commitMsg,
    uploadedCount,
    reusedCount,
    deletedCount: treeDeletions.length,
    deletedPaths: treeDeletions.map(d => d.path),
    totalFiles: desired.length,
    pushedAt: new Date().toISOString(),
  }
}

/**
 * 显式从云端最新快照中删除指定文件（例如误传的文件）。
 * 会同步更新 snapshot/manifest.json 并写入墓碑记录，防止静默删错。
 */
export async function deleteSnapshotFilesFromGithub({
  token,
  owner,
  repoName = DEFAULT_PRIVATE_REPO,
  deletePaths = [],
  expectedHead,
  message = '',
  fetchImpl = fetch,
}) {
  const targets = [...new Set((deletePaths || [])
    .map(p => String(p || '').replace(/\\/g, '/').trim())
    .filter(p => p.startsWith('snapshot/') && p !== 'snapshot/manifest.json'))]
  if (!targets.length) throw new Error('未指定要从云端删除的快照文件路径')

  const repo = await ensurePrivatePluginsRepo(token, owner, repoName, { fetchImpl, readOnly: true })
  const branch = repo.defaultBranch || 'main'
  const baseUrl = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`
  const headers = ghHeaders(token)

  const refRes = await ghJson(`${baseUrl}/git/ref/heads/${encodeURIComponent(branch)}`, { headers }, { fetchImpl })
  if (!refRes.ok || !refRes.data?.object?.sha) throw new Error(`读取远端分支失败 (HTTP ${refRes.status})`)
  const headCommitSha = refRes.data.object.sha
  if (expectedHead && expectedHead !== headCommitSha) {
    throw new Error('云端已有新提交，请刷新后再删除')
  }

  const commitRes = await ghJson(`${baseUrl}/git/commits/${headCommitSha}`, { headers }, { fetchImpl })
  if (!commitRes.ok || !commitRes.data?.tree?.sha) throw new Error(`读取远端提交树失败 (HTTP ${commitRes.status})`)
  const baseTreeSha = commitRes.data.tree.sha

  const treeRes = await ghJson(`${baseUrl}/git/trees/${baseTreeSha}?recursive=1`, { headers }, { fetchImpl })
  if (!treeRes.ok || treeRes.data?.truncated || !Array.isArray(treeRes.data?.tree)) {
    throw new Error('读取云端目录失败或内容不完整，未删除')
  }
  const existingBlobs = new Map()
  for (const item of treeRes.data.tree) {
    if (item.type === 'blob' && item.path) existingBlobs.set(item.path, item.sha)
  }
  const manSha = existingBlobs.get('snapshot/manifest.json')
  if (!manSha) throw new Error('云端没有找到 snapshot/manifest.json')
  const manRes = await ghJson(`${baseUrl}/git/blobs/${manSha}`, { headers }, { fetchImpl })
  if (!manRes.ok || typeof manRes.data?.content !== 'string') throw new Error('无法读取云端清单')
  const old = JSON.parse(Buffer.from(manRes.data.content, 'base64').toString('utf8'))

  const index = new Map((old.files || []).map(f => [f.path, f]))
  const tombstones = new Map((old.deletedFiles || []).map(d => [d.path, d]))
  const removed = []
  const treeEntries = []
  for (const p of targets) {
    if (!index.has(p) && !existingBlobs.has(p)) continue
    const prev = index.get(p)
    index.delete(p)
    tombstones.set(p, { path: p, deletedAt: new Date().toISOString(), prevSha: prev?.sha256 || null })
    if (existingBlobs.has(p)) treeEntries.push({ path: p, mode: '100644', type: 'blob', sha: null })
    removed.push(p)
  }
  if (!removed.length) throw new Error('云端最新快照中不存在指定文件')

  const nextFiles = [...index.values()]
  const updatedCustomRules = Array.isArray(old.customRules)
    ? old.customRules.map(rule => {
        const prefix = `snapshot/custom/${rule.id}/`
        const matched = nextFiles.filter(f => typeof f?.path === 'string' && f.path.startsWith(prefix))
        return {
          ...rule,
          fileCount: matched.length,
          totalBytes: matched.reduce((n, f) => n + Number(f.size || 0), 0),
        }
      })
    : undefined

  const nextManifest = {
    ...old,
    capturedAt: new Date().toISOString(),
    files: nextFiles,
    totalFiles: index.size,
    totalBytes: nextFiles.reduce((n, f) => n + Number(f.size || 0), 0),
    ...(updatedCustomRules ? { customRules: updatedCustomRules } : {}),
    deletedFiles: [...tombstones.values()],
  }
  const manifestJson = `${JSON.stringify(nextManifest, null, 2)}\n`
  const blobRes = await ghJson(`${baseUrl}/git/blobs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content: Buffer.from(manifestJson, 'utf8').toString('base64'), encoding: 'base64' }),
  }, { fetchImpl })
  if (!blobRes.ok || !blobRes.data?.sha) throw new Error(`上传清单失败 (HTTP ${blobRes.status})`)
  treeEntries.push({ path: 'snapshot/manifest.json', mode: '100644', type: 'blob', sha: blobRes.data.sha })

  const createTreeRes = await ghJson(`${baseUrl}/git/trees`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
  }, { fetchImpl })
  if (!createTreeRes.ok || !createTreeRes.data?.sha) throw new Error(`创建远端文件树失败 (HTTP ${createTreeRes.status})`)

  const commitMsg = String(message || '').trim() || `chore: remove ${removed.length} file(s) from DSH snapshot`
  const createCommitRes = await ghJson(`${baseUrl}/git/commits`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ message: commitMsg, tree: createTreeRes.data.sha, parents: [headCommitSha] }),
  }, { fetchImpl })
  if (!createCommitRes.ok || !createCommitRes.data?.sha) throw new Error(`创建提交失败 (HTTP ${createCommitRes.status})`)
  const newCommitSha = createCommitRes.data.sha

  const patchRefRes = await ghJson(`${baseUrl}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ sha: newCommitSha, force: false }),
  }, { fetchImpl })
  if (!patchRefRes.ok) throw new Error(`更新远端分支失败 (HTTP ${patchRefRes.status})`)

  return {
    repo: repo.fullName,
    branch,
    commitSha: newCommitSha,
    shortSha: newCommitSha.slice(0, 7),
    removed,
  }
}

/**
 * 列出私有仓库中最近的环境快照存档（用于恢复抽屉里的历史回滚下拉框）
 */
export async function listSnapshotCommits({
  token,
  owner,
  repoName = DEFAULT_PRIVATE_REPO,
  limit = 10,
  fetchImpl = fetch,
}) {
  const baseUrl = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`
  const r = await ghJson(
    `${baseUrl}/commits?path=snapshot/manifest.json&per_page=${Math.min(20, Math.max(1, limit))}`,
    { headers: ghHeaders(token) },
    { fetchImpl }
  )
  if (r.status === 404) return []
  if (!r.ok || !Array.isArray(r.data)) {
    throw new Error(`获取历史存档列表失败 (HTTP ${r.status}): ${r.data?.message || ''}`)
  }
  return r.data.map(c => ({
    sha: c.sha,
    shortSha: String(c.sha || '').slice(0, 7),
    message: String(c.commit?.message || '').split('\n')[0],
    date: c.commit?.committer?.date || c.commit?.author?.date || null,
  }))
}

/**
 * 拉取指定（或最新）存档的完整环境快照
 */
export async function pullSnapshotFromGithub({
  token,
  owner,
  repoName = DEFAULT_PRIVATE_REPO,
  commitSha = null,
  fetchImpl = fetch,
}) {
  const repo = await ensurePrivatePluginsRepo(token, owner, repoName, { fetchImpl, readOnly:true })
  const branch = repo.defaultBranch || 'main'
  const baseUrl = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`
  const headers = ghHeaders(token)

  let targetSha = typeof commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(commitSha.trim())
    ? commitSha.trim()
    : null
  if (!targetSha) {
    const refRes = await ghJson(`${baseUrl}/git/ref/heads/${encodeURIComponent(branch)}`, { headers }, { fetchImpl })
    if (!refRes.ok || !refRes.data?.object?.sha) {
      throw new Error(`读取远端分支 ${branch} 失败 (HTTP ${refRes.status}): ${refRes.data?.message || ''}`)
    }
    targetSha = refRes.data.object.sha
  }

  const commitRes = await ghJson(`${baseUrl}/git/commits/${targetSha}`, { headers }, { fetchImpl })
  if (!commitRes.ok || !commitRes.data?.tree?.sha) {
    throw new Error(`读取存档提交 ${targetSha} 失败 (HTTP ${commitRes.status}): ${commitRes.data?.message || ''}`)
  }

  const treeRes = await ghJson(`${baseUrl}/git/trees/${commitRes.data.tree.sha}?recursive=1`, { headers }, { fetchImpl })
  if (!treeRes.ok || treeRes.data?.truncated || !Array.isArray(treeRes.data?.tree)) {
    throw new Error(`读取存档文件树失败 (HTTP ${treeRes.status}): ${treeRes.data?.message || ''}`)
  }

  const wanted = treeRes.data.tree.filter(
    item => item.type === 'blob' && (item.path === TARGET_FILE_PATH || item.path.startsWith('snapshot/'))
  )
  const hasManifest = wanted.some(w => w.path === 'snapshot/manifest.json')
  if (!hasManifest) {
    throw new Error(`仓库 ${repo.fullName} 中还没有新版环境快照（snapshot/manifest.json），请先在旧电脑点击一次「推送」`)
  }

  const filesMap = {}
  let pluginsMd = ''
  let cursor = 0
  const workers = Array.from({ length: Math.min(6, wanted.length) }, async () => {
    while (cursor < wanted.length) {
      const item = wanted[cursor++]
      const blobRes = await ghJson(`${baseUrl}/git/blobs/${item.sha}`, { headers }, { fetchImpl })
      if (!blobRes.ok || typeof blobRes.data?.content !== 'string') {
        throw new Error(`读取云端文件 ${item.path} 失败 (HTTP ${blobRes.status})`)
      }
      const text = Buffer.from(blobRes.data.content.replace(/\n/g, ''), 'base64').toString('utf8')
      if (item.path === TARGET_FILE_PATH) pluginsMd = text
      else filesMap[item.path] = text
    }
  })
  await Promise.all(workers)

  let manifest = null
  try {
    manifest = JSON.parse(filesMap['snapshot/manifest.json'])
  } catch {
    throw new Error('云端 snapshot/manifest.json 解析失败')
  }

  if(!Array.isArray(manifest.includedModules))throw Error('无法识别存档范围')
  if(Array.isArray(manifest.files)){
    const known=new Set(manifest.files.map(f=>f.path))
    if(Object.keys(filesMap).some(k=>k!=='snapshot/manifest.json'&&!known.has(k)&&moduleOfSnapshotPath(k)!=='other'))throw Error('存在清单外的备份文件，请核对')
    for(const f of manifest.files){
      if(typeof filesMap[f.path]!=='string'||digestFileContent(f.path,filesMap[f.path])!==f.sha256)throw Error('文件缺失或内容不符：'+f.path)
    }
  }
  return {
    repo: repo.fullName,
    branch,
    commitSha: targetSha,
    shortSha: targetSha.slice(0, 7),
    commitMessage: String(commitRes.data.message || '').split('\n')[0],
    committedAt: commitRes.data.committer?.date || commitRes.data.author?.date || null,
    manifest,
    filesMap,
    pluginsMd,
  }
}
