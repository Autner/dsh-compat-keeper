/**
 * 安全的桌面端一键重启辅助：
 * 在 Windows 上写入临时 .ps1 重启脚本并通过 WMI Win32_Process.Create 独立派发（脱离 Electron 进程树/Job），
 * 等待 HTTP 响应返回后关闭旧 DeepSeek Harness 进程并重新拉起桌面端，结束后自动清理临时脚本。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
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

export function buildWindowsRestartScripts(exePath, psExe = resolvePowerShellExe(), scriptFilePath = null) {
  const escapedExe = String(exePath).replace(/'/g, "''")
  const targetScript = scriptFilePath || path.join(os.tmpdir(), `dsh-plugin-guard-restart-${Date.now()}.ps1`)
  const escapedScript = String(targetScript).replace(/'/g, "''")
  const escapedPs = String(psExe).replace(/'/g, "''")

  const innerScript = [
    'Start-Sleep -Milliseconds 700',
    "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force",
    'Start-Sleep -Milliseconds 900',
    `$exe = '${escapedExe}'`,
    '$cmd = "`"$exe`""',
    'try {',
    '  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }',
    '  if ($r.ReturnValue -ne 0) { Start-Process -FilePath $exe }',
    '} catch {',
    '  Start-Process -FilePath $exe',
    '}',
    'Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue',
  ].join('\r\n')

  const outerScript = [
    `$ps = '${escapedPs}'`,
    `$sf = '${escapedScript}'`,
    '$cmd = "`"$ps`" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$sf`""',
    'try {',
    '  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }',
    '  if ($r.ReturnValue -ne 0) { Start-Process -WindowStyle Hidden -FilePath $ps -ArgumentList @("-NoProfile","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",$sf) }',
    '} catch {',
    '  Start-Process -WindowStyle Hidden -FilePath $ps -ArgumentList @("-NoProfile","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",$sf)',
    '}',
  ].join('\r\n')

  return {
    psExe,
    scriptFilePath: targetScript,
    innerScript,
    outerScript,
    outerEncoded: encodePowerShellCommand(outerScript),
  }
}

export function scheduleDesktopRestart() {
  const exe = findDesktopExecutable()
  if (process.platform === 'win32' && exe) {
    const { psExe, scriptFilePath, innerScript, outerEncoded } = buildWindowsRestartScripts(exe)
    fs.writeFileSync(scriptFilePath, '\uFEFF' + innerScript, 'utf8')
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
