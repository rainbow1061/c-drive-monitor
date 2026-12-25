/**
 * Windows sampling. Disk capacity is read with Node's statfs; per-process
 * writes come from Get-Process WriteTransferCount deltas. These counters
 * include all devices, so the UI labels the list as write-source candidates,
 * never as a C-drive attribution.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statfsSync } from 'node:fs'
import { promisify } from 'node:util'
import { MAX_CANDIDATES } from './schema.js'
import { EMPTY_PROCESS } from './engine.js'

const execFileAsync = promisify(execFile)
const POWERSHELL = 'powershell.exe'

export function collectCapacity({ root, statfs = statfsSync } = {}) {
  const target = root || (process.platform === 'win32' ? 'C:\\' : '/')
  let raw
  try {
    raw = statfs(target, { bigint: true })
  } catch (error) {
    const wrapped = new Error(`无法读取 ${target} 容量：${error?.message || error}`)
    wrapped.code = 'capacity-unavailable'
    throw wrapped
  }
  const total = raw.blocks * raw.bsize
  const free = raw.bfree * raw.bsize
  const available = raw.bavail * raw.bsize
  const used = total - free
  const toSafeInteger = (value) => {
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('capacity is outside the supported integer range')
    return n
  }
  return {
    total: toSafeInteger(total),
    used: toSafeInteger(used),
    available: toSafeInteger(available),
  }
}

function normalizeRecords(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') return [value]
  return []
}

function identityHash(key) {
  return createHash('sha1').update(key).digest('hex').slice(0, 24)
}

function leafName(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

function cleanPublisher(subject) {
  if (!subject) return ''
  const match = String(subject).match(/(?:^|,\s*)CN=([^,]+)/i)
  return (match ? match[1] : String(subject)).trim().slice(0, 300)
}

// Single baseline read, a real elapsed interval, then a second read. Only the
// delta is returned, so cumulative since-boot counters never reach the store.
const PROCESS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Read-WriteCounters {
  $rows = @()
  foreach ($p in @(Get-CimInstance -ClassName Win32_Process)) {
    try {
      if ($null -eq $p.WriteTransferCount) { continue }
      $path = [string]$p.ExecutablePath
      $ticks = [uint64]0
      try { $ticks = [uint64]$p.CreationDate.ToUniversalTime().Ticks } catch { $ticks = [uint64]0 }
      $key = if ($path) { 'path:' + $path.ToLowerInvariant() } else { 'pid:' + [string]$p.ProcessId + ':' + [string]$ticks }
      $rows += [pscustomobject]@{
        instance = $key + '|' + [string]$p.ProcessId + '|' + [string]$ticks
        identity = $key; pid = [int]$p.ProcessId; ticks = $ticks
        w = [uint64]$p.WriteTransferCount; path = $path; name = [string]$p.Name
      }
    } catch {}
  }
  return $rows
}
$before = @{}
foreach ($p in @(Read-WriteCounters)) { $before[$p.instance] = $p }
Start-Sleep -Milliseconds 900
$groups = @{}
foreach ($p in @(Read-WriteCounters)) {
  try {
    if (-not $before.ContainsKey($p.instance)) { continue }
    $old = $before[$p.instance]
    if ($p.w -lt $old.w) { continue }
    $delta = [uint64]$p.w - [uint64]$old.w
    if ($delta -eq 0) { continue }
    if (-not $groups.ContainsKey($p.identity)) {
      $leaf = if ($p.path) { [System.IO.Path]::GetFileName($p.path) } else { $p.name }
      $displayPath = if ($p.path) { $p.path } else { 'PID:' + $p.pid }
      $groups[$p.identity] = @{ key = $p.identity; writeBytes = [uint64]0; name = $leaf; exe = $leaf; path = $displayPath }
    }
    $groups[$p.identity].writeBytes = [uint64]$groups[$p.identity].writeBytes + [uint64]$delta
  } catch {}
}
$rows = @($groups.Values | Sort-Object { [uint64]$_.writeBytes } -Descending | Select-Object -First ${MAX_CANDIDATES} | ForEach-Object {
  [pscustomobject]@{ key = $_.key; writeBytes = $_.writeBytes.ToString(); name = $_.name; exe = $_.exe; path = $_.path }
})
if ($rows.Count -eq 0) { exit 0 }
ConvertTo-Json -InputObject $rows -Compress -Depth 3
`.trim()

const PUBLISHER_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('__PAYLOAD__'))
$paths = @(ConvertFrom-Json $json)
$rows = @()
foreach ($path in $paths) {
  try {
    $sig = Get-AuthenticodeSignature -LiteralPath ([string]$path)
    $subject = ''
    if ($sig -and $sig.SignerCertificate) { $subject = [string]$sig.SignerCertificate.Subject }
    $rows += [pscustomobject]@{ path = [string]$path; publisher = $subject }
  } catch {
    $rows += [pscustomobject]@{ path = [string]$path; publisher = '' }
  }
}
if ($rows.Count -eq 0) { exit 0 }
ConvertTo-Json -InputObject $rows -Compress -Depth 3
`.trim()

function processRows(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').trim()
  if (!text) return []
  return normalizeRecords(JSON.parse(text))
}

/**
 * Create the real Windows sampler. Dependencies are injectable so tests can
 * simulate failures and platform behavior without touching the registry.
 */
export function createSystemSampler({
  platform = process.platform,
  root,
  statfs = statfsSync,
  run = execFileAsync,
  now = Date.now,
} = {}) {
  const publisherCache = new Map()
  const isWindows = platform === 'win32'

  async function lookupPublishers(paths) {
    const unique = [...new Set(paths.filter(Boolean))].filter(p => !publisherCache.has(p))
    if (!unique.length) return
    try {
      const payload = Buffer.from(JSON.stringify(unique), 'utf8').toString('base64')
      const { stdout } = await run(POWERSHELL, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', Buffer.from(PUBLISHER_SCRIPT.replace('__PAYLOAD__', payload), 'utf16le').toString('base64'),
      ], { timeout: 25_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' })
      const seen = new Set()
      for (const row of normalizeRecords(processRows(stdout))) {
        if (!row?.path) continue
        seen.add(String(row.path))
        publisherCache.set(String(row.path), cleanPublisher(row.publisher))
      }
      for (const p of unique) if (!seen.has(p)) publisherCache.set(p, '')
    } catch {
      // Signatures are enrichment; a lookup failure never invents a publisher
      // and never discards the measured bytes.
      for (const p of unique) publisherCache.set(p, '')
    }
  }

  async function sampleProcesses() {
    if (!isWindows) {
      return { state: 'unavailable', candidates: [], note: '进程写入来源仅支持 Windows' }
    }
    let rows
    try {
      const { stdout } = await run(POWERSHELL, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-Command', PROCESS_SCRIPT,
      ], { timeout: 20_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' })
      rows = processRows(stdout)
    } catch (error) {
      return {
        state: 'degraded', candidates: [],
        note: String(error?.message || error || '进程采样失败').slice(0, 400),
      }
    }
    await lookupPublishers(rows.map(r => r.path))
    const seen = new Set()
    const candidates = []
    for (const row of rows) {
      if (!row || typeof row.key !== 'string' || !/^(0|[1-9]\d{0,29})$/.test(String(row.writeBytes))) continue
      const id = identityHash(row.key)
      if (seen.has(id)) continue
      const path = String(row.path || '')
      const publisher = publisherCache.get(path) || ''
      seen.add(id)
      candidates.push({
        id, name: String(row.name || leafName(path) || '未知进程').slice(0, 300),
        publisher, exe: String(row.exe || leafName(path) || '').slice(0, 300),
        path: String(path || '未知路径').slice(0, 2048), writeBytes: String(row.writeBytes),
      })
      if (candidates.length >= MAX_CANDIDATES) break
    }
    return { state: 'ok', candidates }
  }

  return {
    now,
    async capture(preferences) {
      let process
      if (preferences.collectProcesses) process = await sampleProcesses()
      else process = { state: 'disabled', candidates: [] }
      let capacity
      try {
        capacity = collectCapacity({ root, statfs })
      } catch (error) {
        // A process measurement without a capacity reading cannot be a disk
        // sample. Keep the failure typed for the service to surface.
        error.process = process
        throw error
      }
      return { t: Math.trunc(now()), ...capacity, process }
    },
  }
}

export { EMPTY_PROCESS }
