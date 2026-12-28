/**
 * 跨平台桌面端一键重启辅助（Windows / macOS / Linux）：
 * - Windows：把可读的 .cmd 批处理与可读的 .ps1（WMI Win32_Process.Create 派发脚本）写到系统临时目录，
 *   再用 `powershell -File <script.ps1>` 执行——不使用 -EncodedCommand，也没有任何混淆/隐藏负载；
 * - macOS：通过独立 /bin/sh 脚本优雅退出 DeepSeek Harness.app 并用 open -a 重新拉起；
 * - Linux：通过独立 /bin/sh 脚本结束旧进程并重新拉起桌面端（支持 AppImage 与常规安装路径）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function findWindowsExecutable() {
  if (process.execPath && process.execPath.toLowerCase().endsWith('deepseek harness.exe')) {
    return process.execPath
  }
  if (process.env.LOCALAPPDATA) {
    const candidate = path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function findMacAppBundle() {
  for (const arg of [process.execPath, ...(process.argv || [])]) {
    if (typeof arg !== 'string') continue
    const idx = arg.indexOf('.app/')
    if (idx !== -1 && arg.toLowerCase().includes('deepseek harness')) {
      const bundle = arg.slice(0, idx + 4)
      if (fs.existsSync(bundle)) return bundle
    }
  }
  for (const cand of [
    '/Applications/DeepSeek Harness.app',
    path.join(os.homedir(), 'Applications', 'DeepSeek Harness.app'),
  ]) {
    if (fs.existsSync(cand)) return cand
  }
  return null
}

function findLinuxExecutable() {
  if (process.env.APPIMAGE && fs.existsSync(process.env.APPIMAGE)) {
    return process.env.APPIMAGE
  }
  if (process.execPath && process.execPath.toLowerCase().includes('deepseek') && fs.existsSync(process.execPath)) {
    return process.execPath
  }
  for (const cand of [
    '/opt/DeepSeek Harness/deepseek-harness',
    '/usr/bin/deepseek-harness',
    '/usr/local/bin/deepseek-harness',
  ]) {
    if (fs.existsSync(cand)) return cand
  }
  return null
}

function resolveCmdExe() {
  const comspec = process.env.ComSpec || process.env.COMSPEC
  if (comspec && fs.existsSync(comspec)) return comspec
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const full = path.join(sysRoot, 'System32', 'cmd.exe')
  return fs.existsSync(full) ? full : 'cmd.exe'
}

function resolvePowerShellExe() {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(full) ? full : 'powershell.exe'
}

function shSingleQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`
}

export function buildWindowsRestartBatch(exePath, batchFilePath = null) {
  const targetBatch = batchFilePath || path.join(os.tmpdir(), `dsh-plugin-guard-restart-${Date.now()}.cmd`)
  const safeExe = String(exePath).replace(/"/g, '')
  // 同时兼容 Windows 反斜杠与 POSIX 风格的测试路径（在 Linux 上跑单测时 path.basename 不会按 \\ 切分）
  const imageName = String(safeExe).split(/[\\/]/).pop() || 'DeepSeek Harness.exe'

  const batchContent = [
    '@echo off',
    'chcp 65001 >nul',
    'ping 127.0.0.1 -n 2 >nul',
    `taskkill /F /IM "${imageName}" >nul 2>&1`,
    'ping 127.0.0.1 -n 2 >nul',
    `start "" "${safeExe}"`,
    'del "%~f0" >nul 2>&1',
    '',
  ].join('\r\n')

  return {
    batchFilePath: targetBatch,
    batchContent,
    imageName,
  }
}

/**
 * Windows 派发脚本（纯文本可读，落在 %TEMP%\dsh-plugin-guard-restart-<ts>.ps1）：
 * 用 WMI Win32_Process.Create 拉起 `cmd.exe /d /c <batch>`，使重启进程脱离 Electron 的进程树/Job。
 */
export function buildWindowsWmiScript(cmdExe, batchFilePath) {
  const psLiteral = str => `'${String(str).replace(/'/g, "''")}'`
  return [
    '# dsh-plugin-guard: restart DeepSeek Harness outside the Electron process tree.',
    '# Only launched after the user clicks the restart button in the plugin UI.',
    `$cmdExe = ${psLiteral(cmdExe)}`,
    `$batch = ${psLiteral(batchFilePath)}`,
    "$commandLine = '\"' + $cmdExe + '\" /d /c \"' + $batch + '\"'",
    '$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $commandLine }',
    'if ($result.ReturnValue -ne 0) { exit 1 }',
    '',
  ].join('\r\n')
}

export function buildMacRestartScript(appBundlePath) {
  const appName = path.basename(appBundlePath, '.app') || 'DeepSeek Harness'
  return [
    'sleep 0.8',
    `osascript -e ${shSingleQuote(`tell application "${appName}" to quit`)} >/dev/null 2>&1 || true`,
    'sleep 1.0',
    `pkill -f ${shSingleQuote(appBundlePath)} >/dev/null 2>&1 || true`,
    'sleep 0.5',
    `open -a ${shSingleQuote(appBundlePath)}`,
  ].join('; ')
}

export function buildLinuxRestartScript(exePath) {
  const baseName = path.basename(exePath)
  return [
    'sleep 0.8',
    `pkill -f ${shSingleQuote(baseName)} >/dev/null 2>&1 || true`,
    'sleep 0.9',
    `nohup ${shSingleQuote(exePath)} >/dev/null 2>&1 &`,
  ].join('; ')
}

export function scheduleDesktopRestart() {
  if (process.platform === 'win32') {
    const exe = findWindowsExecutable()
    if (exe) {
      const { batchFilePath, batchContent } = buildWindowsRestartBatch(exe)
      fs.writeFileSync(batchFilePath, batchContent, 'utf8')

      // 通过非 detached 的 powershell 调用 WMI Win32_Process.Create 派发 cmd.exe /c（WMI 子进程天然脱离 Electron 进程树/Job；
      // Windows PowerShell 5.1 在 detached: true + windowsHide: true 下会直接空退出，因此这里必须用 detached: false + -NonInteractive）
      const cmdExe = resolveCmdExe()
      const psExe = resolvePowerShellExe()
      const scriptPath = batchFilePath.replace(/\.cmd$/i, '.ps1')
      fs.writeFileSync(scriptPath, buildWindowsWmiScript(cmdExe, batchFilePath), 'utf8')

      const fallback = () => {
        try {
          const fb = spawn(cmdExe, ['/d', '/c', batchFilePath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          })
          fb.unref()
        } catch { /* ignore */ }
      }

      try {
        // 可读的 .ps1 + -File（不使用 -EncodedCommand）；detached:false 是为了让 Windows PowerShell 5.1 能正常完成 WMI 调用
        const child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
          detached: false,
          stdio: 'ignore',
          windowsHide: true,
        })
        child.on('error', fallback)
        child.unref()
      } catch {
        fallback()
      }

      return { scheduled: true, mode: 'windows-desktop', exe }
    }
  } else if (process.platform === 'darwin') {
    const appBundle = findMacAppBundle()
    if (appBundle) {
      const script = buildMacRestartScript(appBundle)
      const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' })
      child.unref()
      return { scheduled: true, mode: 'macos-desktop', exe: appBundle }
    }
  } else if (process.platform === 'linux') {
    const exe = findLinuxExecutable()
    if (exe) {
      const script = buildLinuxRestartScript(exe)
      const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' })
      child.unref()
      return { scheduled: true, mode: 'linux-desktop', exe }
    }
  }

  return {
    scheduled: false,
    mode: 'manual',
    message: '请手动退出并重新打开 DeepSeek Harness 使更改生效。',
  }
}
