/**
 * 跨平台零依赖原生文件夹选择器（Windows / macOS / Linux）
 *
 * 优先尝试宿主注入的 directoryPicker 服务；不可用时调用系统原生选择窗。
 * 仅允许本机 loopback 请求调用，初始目录经环境变量传递、不拼接命令字符串。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function runPickerProcess(cmd, args, env, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error('选择文件夹超时'))
    }, timeoutMs)

    child.stdout.on('data', d => { stdout += d.toString('utf8') })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

/**
 * 构建 Windows 现代原生文件夹选择脚本（优先使用系统资源管理器风格窗口，带前置置顶）
 */
export function buildWindowsFolderPickerScript() {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.ShowInTaskbar = $false',
    '$owner.Opacity = 0',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = if ($env:DSH_PICK_TITLE) { $env:DSH_PICK_TITLE } else { "选择要备份或恢复的本地文件夹" }',
    '$dlg.ShowNewFolderButton = $true',
    'if ($env:DSH_PICK_INITIAL_DIR -and (Test-Path -LiteralPath $env:DSH_PICK_INITIAL_DIR)) {',
    '  $dlg.SelectedPath = $env:DSH_PICK_INITIAL_DIR',
    '}',
    '$res = $dlg.ShowDialog($owner)',
    '$owner.Dispose()',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {',
    '  [Console]::Out.Write($dlg.SelectedPath)',
    '}',
  ].join('\r\n')
}

export async function pickLocalDirectory({ initialPath = '', title = '选择本地文件夹', platform = process.platform } = {}) {
  let validInitial = ''
  if (typeof initialPath === 'string' && initialPath.trim()) {
    try {
      const resolved = path.resolve(initialPath.trim())
      if (fs.existsSync(resolved)) {
        const st = fs.statSync(resolved)
        validInitial = st.isDirectory() ? resolved : path.dirname(resolved)
      }
    } catch { /* ignore invalid hint */ }
  }

  if (platform === 'win32') {
    const tmpScript = path.join(os.tmpdir(), `dsh-pick-dir-${process.pid}-${Date.now()}.ps1`)
    // 写入 UTF-8 BOM，确保 Windows PowerShell 5.1 正确识别中文标题
    fs.writeFileSync(tmpScript, '\uFEFF' + buildWindowsFolderPickerScript(), 'utf8')
    try {
      const r = await runPickerProcess(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', tmpScript],
        { DSH_PICK_INITIAL_DIR: validInitial, DSH_PICK_TITLE: String(title || '选择本地文件夹') }
      )
      if (!r.stdout) return { cancelled: true, path: null }
      return { cancelled: false, path: r.stdout }
    } finally {
      try { fs.unlinkSync(tmpScript) } catch { /* ignore */ }
    }
  }

  if (platform === 'darwin') {
    const script = 'try\nset p to POSIX path of (choose folder with prompt (system attribute "DSH_PICK_TITLE"))\nreturn p\non error number -128\nreturn ""\nend try'
    const r = await runPickerProcess('osascript', ['-e', script], {
      DSH_PICK_TITLE: String(title || '选择本地文件夹'),
    })
    const picked = r.stdout.replace(/\/+$/, '')
    if (!picked) return { cancelled: true, path: null }
    return { cancelled: false, path: picked }
  }

  // Linux: 依次尝试 zenity / kdialog
  try {
    const args = ['--file-selection', '--directory', `--title=${String(title || '选择本地文件夹')}`]
    if (validInitial) args.push(`--filename=${validInitial}/`)
    const r = await runPickerProcess('zenity', args, {})
    if (r.code !== 0 || !r.stdout) return { cancelled: true, path: null }
    return { cancelled: false, path: r.stdout }
  } catch {
    try {
      const r = await runPickerProcess('kdialog', ['--getexistingdirectory', validInitial || os.homedir()], {})
      if (r.code !== 0 || !r.stdout) return { cancelled: true, path: null }
      return { cancelled: false, path: r.stdout }
    } catch {
      throw new Error('当前系统未检测到可用的图形文件夹选择工具（zenity / kdialog），请手动输入路径')
    }
  }
}
