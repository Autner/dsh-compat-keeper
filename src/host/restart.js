/**
 * 安全的桌面端一键重启辅助：
 * 在 Windows 上通过 WMI Win32_Process.Create 派发完全脱离 Electron 进程树/Job 对象的独立 PowerShell，
 * 等待响应返回后关闭旧的 DeepSeek Harness 进程并重新拉起桌面端，彻底避免引号转义错误与父进程关闭连带杀子进程的问题。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

function findDesktopExecutable() {
  if (process.execPath && process.execPath.toLowerCase().endsWith('deepseek harness.exe')) {
    return process.execPath
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const candidate = path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function resolvePowerShellExe() {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(full) ? full : 'powershell.exe'
}

export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64')
}

export function buildWindowsRestartScripts(exePath, psExe = resolvePowerShellExe()) {
  const escapedExe = String(exePath).replace(/'/g, "''")
  const innerScript = [
    'Start-Sleep -Milliseconds 700',
    "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force",
    'Start-Sleep -Milliseconds 800',
    `$exe = '${escapedExe}'`,
    '$cmd = \'"\' + $exe + \'"\'',
    'try { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }; if ($r.ReturnValue -ne 0) { Start-Process -FilePath $exe } } catch { Start-Process -FilePath $exe }',
  ].join('; ')

  const innerEncoded = encodePowerShellCommand(innerScript)
  const escapedPs = String(psExe).replace(/'/g, "''")
  const outerScript = [
    `$ps = '${escapedPs}'`,
    `$cmd = '"' + $ps + '" -NoProfile -WindowStyle Hidden -EncodedCommand ${innerEncoded}'`,
    'try { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }; if ($r.ReturnValue -ne 0) { Start-Process -WindowStyle Hidden -FilePath $ps -ArgumentList @("-NoProfile","-WindowStyle","Hidden","-EncodedCommand","' + innerEncoded + '") } } catch { Start-Process -WindowStyle Hidden -FilePath $ps -ArgumentList @("-NoProfile","-WindowStyle","Hidden","-EncodedCommand","' + innerEncoded + '") }',
  ].join('; ')

  return {
    psExe,
    innerScript,
    outerScript,
    outerEncoded: encodePowerShellCommand(outerScript),
  }
}

export function scheduleDesktopRestart() {
  const exe = findDesktopExecutable()
  if (process.platform === 'win32' && exe) {
    const { psExe, outerEncoded } = buildWindowsRestartScripts(exe)
    const child = spawn(psExe, ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', outerEncoded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    return { scheduled: true, mode: 'windows-desktop', exe }
  }
  return {
    scheduled: false,
    mode: 'manual',
    message: '请手动退出并重新打开 DeepSeek Harness 使更改生效。',
  }
}
