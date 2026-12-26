/**
 * 方案 A：GitHub 授权与私有仓库（<owner>/dsh-my-plugins）同步 plugins.md
 * 零外部依赖，仅使用 Node 内置 fetch 调用 GitHub REST API。
 */

const GH_API = 'https://api.github.com'
export const DEFAULT_PRIVATE_REPO = 'dsh-my-plugins'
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
    return {
      created: false,
      fullName: check.data.full_name,
      private: Boolean(check.data.private),
      htmlUrl: check.data.html_url,
    }
  }
  if (check.status !== 404) {
    throw new Error(`查询仓库失败 (HTTP ${check.status}): ${check.data?.message || ''}`)
  }

  // 自动创建私有仓库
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
      `自动创建私有仓库 ${owner}/${repoName} 失败 (HTTP ${created.status}): ${created.data?.message || '请确认 Token 拥有创建/读写仓库权限，或先在 GitHub 手动新建同名私有仓库'}`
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

  // 先查询现有文件 sha（存在则是更新，404 则是首次创建）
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
