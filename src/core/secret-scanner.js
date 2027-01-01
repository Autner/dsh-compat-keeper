/**
 * 零凭据双闸守卫（永远不备份登录 Token、API Key、私钥与跨机破坏性文件）
 *
 * 第一道闸：路径与文件名黑名单（命中即直接剔除，完全不读取文件内容）
 * 第二道闸：高信号内容扫描（推送前逐行检查文本，放行环境变量引用名与文档占位符，
 *           命中真凭据形态时阻断推送并返回文件名 + 行号 + 打码片段）
 */

export const MAX_SCAN_FILE_BYTES = 1024 * 1024 // 1 MB

const BLOCKED_BASENAMES = new Set([
  // 各类凭据与登录态文件（仅按文件名拦截，永不读取）
  '.credentials.yaml',
  '.credentials.yml',
  '.credentials.json',
  'credentials.yaml',
  'credentials.yml',
  'credentials.json',
  'secrets.yaml',
  'secrets.yml',
  'secrets.json',
  'auth.json',
  'github-auth.json',
  'github.token',
  'cloud-credentials.json',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.htpasswd',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  // SSH 私钥
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  // 包管理器配置：常含 _authToken 或写死本机 store-dir，跨机同步会破坏 pnpm
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  // 系统与编辑器垃圾文件及会话级临时运行态
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.directory',
  'web_mode_state.json',
])

const BLOCKED_SUFFIXES = [
  '.pem', '.key', '.pfx', '.p12', '.keystore', '.jks', '.ppk',
  '.gguf', '.safetensors', '.bin', '.exe', '.dll', '.so', '.dylib',
  '.swp', '.swx', '.tmp', '.log',
]

const BLOCKED_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  'cache',
  'logs',
  'sessions',
  'attachments',
  'rewind-snapshots',
  'dsh-market',
  'llm-deepseek',
  '.plugin-manager',
  '.dsh-market',
])

const HIGH_SIGNAL_PATTERNS = [
  { kind: '私钥文件头', re: /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/ },
  { kind: 'GitHub 令牌', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { kind: 'GitHub 细粒度令牌', re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/ },
  { kind: 'OpenAI 风格密钥', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{24,}\b/ },
  { kind: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: 'Slack 令牌', re: /\bxox[abprs]-[A-Za-z0-9-]{12,}\b/ },
  { kind: 'JWT 令牌', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.?[A-Za-z0-9_-]*/ },
  { kind: 'npm 认证令牌', re: /_auth(?:Token)?\s*=\s*[A-Za-z0-9_-]{16,}/ },
  { kind: '带令牌的 Git 地址', re: /https?:\/\/x-access-token:[A-Za-z0-9_-]{20,}@/ },
  { kind: 'Bearer 令牌', re: /\bBearer\s+[A-Za-z0-9._-]{24,}/ },
  { kind: 'URL 中的密钥参数', re: /[?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|key)=[A-Za-z0-9._~%-]{16,}/i },
]

// 环境变量引用名（如 apiKeyEnv: LOCAL_UNCENSORED_KEY）、占位符与 URL 明确放行
const SAFE_REFERENCE_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]{1,40}>|your[_-].*|example[_-].*|placeholder.*|same-origin|\/[\w.-]+\/[^\s]*|~\/.*|https?:\/\/[^\s?]*)$/i

// 检查显式写死的明文凭据键值（排除 apiKeyEnv / tokenEnv 等引用字段）
const INLINE_SECRET_RE = /(?:^|[\s,{])(?:"|')?([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|credential)[A-Za-z0-9_-]*)(?:"|')?\s*[:=]\s*(?:"([^"]{10,})"|'([^']{10,})'|([^\s,}#\[{(][^\s,}#]{11,}))/i
const ENV_REF_KEY_RE = /(?:env|envvar|envname|header|field|label|hint|prompt|desc|description|message)$/i

export function maskSecretExcerpt(raw) {
  const s = String(raw || '').trim()
  if (s.length <= 10) return `${s.slice(0, 2)}…`
  return `${s.slice(0, 5)}…${s.slice(-3)}`
}

/**
 * 第一道闸：路径与文件名判定（不读文件）
 * @returns {{ blocked: boolean, category?: 'secret'|'machine'|'junk'|'dir', reason?: string }}
 */
export function inspectFilePath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const segments = norm.split('/').filter(Boolean)
  if (segments.length === 0) return { blocked: true, category: 'junk', reason: '空路径' }

  for (let i = 0; i < segments.length - 1; i++) {
    const dirLower = segments[i].toLowerCase()
    if (BLOCKED_DIRS.has(dirLower) || dirLower.startsWith('.backup-')) {
      return { blocked: true, category: 'dir', reason: `跳过不可同步目录 (${segments[i]})` }
    }
  }

  const base = segments[segments.length - 1]
  const lower = base.toLowerCase()

  if (lower.startsWith('._') || lower.endsWith('~') || lower.includes('.bak-')) {
    return { blocked: true, category: 'junk', reason: `跳过备份/系统临时文件 (${base})` }
  }
  if (BLOCKED_BASENAMES.has(lower)) {
    if (lower === '.npmrc' || lower === '.yarnrc' || lower === '.yarnrc.yml') {
      return { blocked: true, category: 'machine', reason: `跳过包管理器配置 (${base}：可能含令牌或本机 store-dir 路径)` }
    }
    if (lower === '.ds_store' || lower === 'thumbs.db' || lower === 'desktop.ini' || lower === '.directory' || lower === 'web_mode_state.json') {
      return { blocked: true, category: 'junk', reason: `跳过系统或会话临时文件 (${base})` }
    }
    return { blocked: true, category: 'secret', reason: `永久排除敏感凭据文件 (${base})` }
  }
  if (/\.env\./.test(lower) || /(?:^|[-_.])(secret|token|credential|auth)[s]?\.(json|ya?ml|txt)$/i.test(lower)) {
    return { blocked: true, category: 'secret', reason: `永久排除疑似凭据文件 (${base})` }
  }
  for (const suf of BLOCKED_SUFFIXES) {
    if (lower.endsWith(suf)) {
      const isKey = ['.pem', '.key', '.pfx', '.p12', '.keystore', '.jks', '.ppk'].includes(suf)
      return {
        blocked: true,
        category: isKey ? 'secret' : 'junk',
        reason: isKey ? `永久排除私钥/证书容器 (${suf})` : `跳过二进制/日志大文件 (${suf})`,
      }
    }
  }
  return { blocked: false }
}

/**
 * 第二道闸：扫描待上传文本内容中的明文凭据
 */
export function scanTextForSecrets(fileLabel, content) {
  const findings = []
  if (typeof content !== 'string' || !content) return findings
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    let matchedHigh = false
    for (const p of HIGH_SIGNAL_PATTERNS) {
      const m = p.re.exec(line)
      if (m) {
        findings.push({
          path: fileLabel,
          line: i + 1,
          kind: p.kind,
          excerpt: maskSecretExcerpt(m[0]),
        })
        matchedHigh = true
        break
      }
    }
    if (matchedHigh) continue

    for (const inline of line.matchAll(new RegExp(INLINE_SECRET_RE.source,'gi'))) {
      const keyName = inline[1] || ''
      const val = inline[2] ?? inline[3] ?? inline[4] ?? ''
      if (
        val.length >= 10 &&
        !ENV_REF_KEY_RE.test(keyName) &&
        !SAFE_REFERENCE_RE.test(val) &&
        !val.endsWith(':') &&
        !/^[x*•.\-_=]+$/i.test(val)
      ) {
        findings.push({
          path: fileLabel,
          line: i + 1,
          kind: '疑似明文密钥字段',
          excerpt: maskSecretExcerpt(val),
        })
      }
    }
  }
  return findings
}

/**
 * 本机绝对路径检查：任何待上传文件若仍含用户目录 / DSH 目录的原始路径（未被模板化），阻止推送。
 * 同时匹配反斜杠、正斜杠和 JSON 转义的双反斜杠写法，Windows 下不区分大小写。
 */
export function scanLocalPaths(files, roots) {
  const findings = []
  const BS = String.fromCharCode(92)
  const fold = s => (process.platform === 'win32' ? s.toLowerCase() : s)
  const forms = new Set()
  for (const root of roots || []) {
    const parts = String(root || '').split(BS).join('/').split('/').filter(Boolean)
    if (parts.join('/').length < 4) continue
    for (const sep of [BS, '/', BS + BS]) forms.add(fold(parts.join(sep)))
  }
  if (!forms.size) return findings
  const boundary = new Set([BS, '/', '"', "'", ' ', '\t', ',', ';', ':', ')', ']', '}'])
  const hasRoot = line => {
    const l = fold(line)
    for (const f of forms) {
      for (let i = l.indexOf(f); i !== -1; i = l.indexOf(f, i + 1)) {
        const next = l[i + f.length]
        if (next === undefined || boundary.has(next)) return true
      }
    }
    return false
  }
  for (const f of files || []) {
    if (typeof f?.content !== 'string') continue
    const lines = f.content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (!hasRoot(lines[i].replace(/\r$/, ''))) continue
      findings.push({ path: f.path, line: i + 1, kind: '本机绝对路径', excerpt: '含本机用户目录，换机后无效且会泄露本机信息' })
      break
    }
  }
  return findings
}

/**
 * 批量扫描所有待同步文件列表（[{ path, content }]）
 */
export function scanSnapshotFiles(files) {
  const findings = []
  for (const f of files || []) {
    if (!f || typeof f.path !== 'string') continue
    const pathCheck = inspectFilePath(f.path)
    if (pathCheck.blocked && pathCheck.category === 'secret') {
      findings.push({
        path: f.path,
        line: 0,
        kind: '敏感文件名',
        excerpt: pathCheck.reason,
      })
      continue
    }
    if (typeof f.content === 'string') {
      findings.push(...scanTextForSecrets(f.path, f.content))
    }
  }
  return findings
}
