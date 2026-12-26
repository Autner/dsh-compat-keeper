/**
 * 安全的桌面端一键重启辅助：在 Windows 上通过独立子进程延迟重启 DeepSeek Harness.exe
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

export function scheduleDesktopRestart() {
  const exe = findDesktopExecutable()
  if (process.platform === 'win32' && exe) {
    // 通过独立 PowerShell 进程等待 800ms 后关闭旧实例，并用 WMI Create 拉起全新独立进程（避免被旧 Electron Job 关联关闭）
    const escaped = exe.replace(/'/g, "''")
    const psCmd = [
      'Start-Sleep -Milliseconds 800;',
      "Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force;",
      'Start-Sleep -Milliseconds 700;',
      `$cmd = '"' + '${escaped}' + '"';`,
      "try { $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } } catch { Start-Process -FilePath '${escaped}' }",
    ].join(' ')
    const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], {
      detached: true,
      stdio: 'ignore',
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
