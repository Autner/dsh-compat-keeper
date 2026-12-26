/**
 * 安全的桌面端一键重启辅助：
 * 在 Windows 上写入轻量 .cmd 重启脚本（支持空格与中文路径，不依赖 PowerShell 模块冷启动），
 * 通过独立的 cmd.exe /c 延迟关闭旧 DeepSeek Harness 进程并重新拉起桌面端，结束后自动删除临时脚本。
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

export function buildWindowsRestartBatch(exePath, batchFilePath = null) {
  const targetBatch = batchFilePath || path.join(os.tmpdir(), `dsh-plugin-guard-restart-${Date.now()}.cmd`)
  const safeExe = String(exePath).replace(/"/g, '')
  const imageName = path.basename(safeExe) || 'DeepSeek Harness.exe'

  // 延迟 1s 让 HTTP 响应返回，再强制结束全部旧实例，等待端口/文件锁释放后再重新拉起桌面端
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

export function scheduleDesktopRestart() {
  const exe = findDesktopExecutable()
  if (process.platform === 'win32' && exe) {
    const { batchFilePath, batchContent } = buildWindowsRestartBatch(exe)
    fs.writeFileSync(batchFilePath, batchContent, 'utf8')

    // 通过非 detached 的 powershell 调用 WMI Win32_Process.Create 派发 cmd.exe /c（WMI 子进程天然脱离 Electron 进程树/Job；
    // 注意：Windows PowerShell 5.1 在 detached: true + windowsHide: true 下会直接空退出，因此这里必须用 detached: false + -NonInteractive）
    const cmdExe = resolveCmdExe()
    const psExe = resolvePowerShellExe()
    const escapedCmd = cmdExe.replace(/'/g, "''")
    const escapedBat = batchFilePath.replace(/'/g, "''")
    const wmiOneLiner = `$c = '"' + '${escapedCmd}' + '" /d /c "' + '${escapedBat}' + '"'; $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $c }; if ($r.ReturnValue -ne 0) { exit 1 }`
    const encoded = Buffer.from(wmiOneLiner, 'utf16le').toString('base64')

    try {
      const child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        detached: false,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.on('error', () => {
        try {
          const fb = spawn(cmdExe, ['/d', '/c', batchFilePath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          })
          fb.unref()
        } catch { /* ignore */ }
      })
      child.unref()
    } catch {
      const fb = spawn(cmdExe, ['/d', '/c', batchFilePath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      fb.unref()
    }

    return { scheduled: true, mode: 'windows-desktop', exe }
  }
  return {
    scheduled: false,
    mode: 'manual',
    message: '请手动退出并重新打开 DeepSeek Harness 使更改生效。',
  }
}
