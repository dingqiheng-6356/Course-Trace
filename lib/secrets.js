import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ensureDir } from './util.js'

/**
 * Windows DPAPI（CurrentUser）密文存储。API Key 明文不写磁盘；加密/解密由
 * PowerShell 调系统 ProtectedData 完成，密钥只通过进程环境短暂传递。
 */
export class WindowsSecretStore {
  constructor(file) {
    this.file = file
  }

  static available() {
    if (process.platform !== 'win32') return false
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Add-Type -AssemblyName System.Security; [Security.Cryptography.ProtectedData] -ne $null"], { windowsHide: true, timeout: 10000 })
    return r.status === 0
  }

  _run(script, plain) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, CT_SECRET_VALUE: plain },
      encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024,
    })
    if (r.status !== 0) throw new Error('Windows 凭据加密服务不可用')
    return String(r.stdout || '').trim()
  }

  set(value) {
    if (!value) return false
    ensureDir(dirname(this.file))
    const script = [
      'Add-Type -AssemblyName System.Security',
      '$b=[Text.Encoding]::UTF8.GetBytes($env:CT_SECRET_VALUE)',
      '$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Convert]::ToBase64String($p)',
    ].join('; ')
    const encrypted = this._run(script, String(value))
    writeFileSync(this.file, encrypted, { encoding: 'utf8' })
    return true
  }

  get() {
    if (!existsSync(this.file)) return ''
    const encrypted = readFileSync(this.file, 'utf8').trim()
    if (!encrypted) return ''
    const script = [
      'Add-Type -AssemblyName System.Security',
      '$p=[Convert]::FromBase64String($env:CT_SECRET_VALUE)',
      '$b=[Security.Cryptography.ProtectedData]::Unprotect($p,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Text.Encoding]::UTF8.GetString($b)',
    ].join('; ')
    try { return this._run(script, encrypted) } catch { return '' }
  }

  clear() {
    try { writeFileSync(this.file, '', 'utf8') } catch { /* ignore */ }
  }
}
