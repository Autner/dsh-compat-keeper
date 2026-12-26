/**
 * GitHub 双模式授权与私有仓库（<owner>/dsh-my-plugins）同步 plugins.md
 *   - 浏览器登录授权（通过 Git Credential Manager OAuth 或标准 GitHub Device Flow）
 *   - 直接粘贴 GitHub 授权令牌（PAT Token）
 * 零外部依赖，仅使用 Node 内置 fetch 与 child_process。
 */
import { spawn } from 'node:child_process'

const GH_API = 'https://api.github.com'
export const DEFAULT_PRIVATE_REPO = 'dsh-my-plugins'
// 公开的 GitHub OAuth App Client ID（DSH Plugin Guard，仅用于无密钥 Device Flow 浏览器授权，不含任何 Secret）
export const DEFAULT_GITHUB_OAUTH_CLIENT_ID = 'Ov23licJ9ibVWVnjBDBM'
const TARGET_FILE_PATH = 'plugins.md'

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-plugin-guard',
    'Content-Type': 'application/json',
  }
}

async function ghJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = { message: text } }
  return { ok: res.ok, status: res.status, data }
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
 * 浏览器 OAuth 授权：通过本机 Git Credential Manager 拉起浏览器进入 GitHub 官方登录授权页
 * 用户在浏览器点「Authorize」后，直接拿回 OAuth Token，无需手动配置 client_id。
 */
export function loginGithubViaBrowserGcm({ forceInteractive = true, timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      GCM_PROVIDER: 'github',
      GCM_GUI_PROMPT: 'true',
      GCM_INTERACTIVE: forceInteractive ? 'always' : 'auto',
      GIT_TERMINAL_PROMPT: '0',
    }

    let child
    try {
      child = spawn('git', ['credential', 'fill'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (err) {
      reject(new Error(`无法启动 git（请确认本机已安装 Git，或切换为 Token 授权方式）：${err.message}`))
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error('等待浏览器 GitHub 授权超时（3 分钟），请重试或改用 Token 授权。'))
    }, timeoutMs)

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`调用浏览器授权失败（未找到 git）：${err.message}`))
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const parsed = {}
      for (const line of stdout.replace(/\r\n/g, '\n').split('\n')) {
        const idx = line.indexOf('=')
        if (idx > 0) parsed[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
      }
      if (parsed.password) {
        resolve({ token: parsed.password, username: parsed.username || null, method: 'gcm-browser' })
      } else {
        const detail = stderr.trim().split('\n')[0] || `退出码 ${code}`
        reject(new Error(`未能从浏览器获取到 GitHub 授权（${detail}）。如果尚未完成登录请重试，或切换为「粘贴 Token」方式。`))
      }
    })

    child.stdin.write('protocol=https\nhost=github.com\n\n')
    child.stdin.end()
  })
}

/**
 * 跨平台零依赖浏览器授权：标准 GitHub OAuth Device Flow（无需安装 Git/GCM，Windows/macOS/Linux 通用）
 */
export async function startGithubDeviceFlow(clientId = DEFAULT_GITHUB_OAUTH_CLIENT_ID, { autoOpen = false } = {}) {
  const cid = String(clientId || DEFAULT_GITHUB_OAUTH_CLIENT_ID).trim()
  if (!cid) throw new Error('缺少 GitHub OAuth Client ID')
  const r = await ghJson('https://github.com/login/device/code', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dsh-plugin-guard' },
    body: JSON.stringify({ client_id: cid, scope: 'repo' }),
  })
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

export async function pollGithubDeviceFlow(clientId, deviceCode) {
  const cid = String(clientId || DEFAULT_GITHUB_OAUTH_CLIENT_ID).trim()
  const r = await ghJson('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dsh-plugin-guard' },
    body: JSON.stringify({
      client_id: cid,
      device_code: String(deviceCode || '').trim(),
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  })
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
export async function verifyGithubToken(token) {
  const cleaned = String(token || '').trim()
  if (!cleaned) throw new Error('Token 不能为空')
  const r = await ghJson(`${GH_API}/user`, { headers: ghHeaders(cleaned) })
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
 * 检查或自动创建私有仓库 <owner>/dsh-my-plugins（强制 private: true）
 */
export async function ensurePrivatePluginsRepo(token, owner, repoName = DEFAULT_PRIVATE_REPO) {
  const check = await ghJson(`${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, {
    headers: ghHeaders(token),
  })
  if (check.ok) {
    if (!check.data.private) {
      throw new Error(
        `仓库 ${owner}/${repoName} 已存在但目前为公开仓库（Public）！为防止泄露你的个人插件清单，已拒绝推送。请更换一个私有仓库名，或先在 GitHub 将该仓库设为 Private。`
      )
    }
    return {
      created: false,
      fullName: check.data.full_name,
      private: true,
      htmlUrl: check.data.html_url,
    }
  }
  if (check.status !== 404) {
    throw new Error(`查询仓库失败 (HTTP ${check.status}): ${check.data?.message || ''}`)
  }

  const created = await ghJson(`${GH_API}/user/repos`, {
    method: 'POST',
    headers: ghHeaders(token),
    body: JSON.stringify({
      name: repoName,
      private: true,
      auto_init: true,
      description: 'My private DeepSeek Harness plugins.md sync repository (managed by dsh-plugin-guard)',
    }),
  })
  if (!created.ok) {
    throw new Error(
      `自动创建私有仓库 ${owner}/${repoName} 失败 (HTTP ${created.status}): ${created.data?.message || '请确认授权包含 repo 权限，或先在 GitHub 手动新建同名私有仓库'}`
    )
  }
  return {
    created: true,
    fullName: created.data.full_name,
    private: Boolean(created.data.private),
    htmlUrl: created.data.html_url,
  }
}

/**
 * 推送本地 plugins.md 到私有仓库
 */
export async function pushPluginsMdToGithub({ token, owner, repoName = DEFAULT_PRIVATE_REPO, content }) {
  const repo = await ensurePrivatePluginsRepo(token, owner, repoName)
  const url = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${TARGET_FILE_PATH}`

  let sha
  const existing = await ghJson(url, { headers: ghHeaders(token) })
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
  })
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
 * 从私有仓库拉取 plugins.md（用于换新电脑一键恢复）
 */
export async function pullPluginsMdFromGithub({ token, owner, repoName = DEFAULT_PRIVATE_REPO }) {
  const url = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${TARGET_FILE_PATH}`
  const r = await ghJson(url, { headers: ghHeaders(token) })
  if (r.status === 404) {
    throw new Error(`私有仓库 ${owner}/${repoName} 中还没有 plugins.md，请先在旧电脑点一次「推送 plugins.md」`)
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
