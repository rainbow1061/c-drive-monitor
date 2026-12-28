import { lstat, readdir, realpath } from 'node:fs/promises'
import { isWindowsAbsolute, normalizeWindowsPath } from './rules.js'

export class MeasureError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** A subscription may watch one existing directory, never a drive root. */
export async function validateWatchPath(input, { fs = { lstat, realpath } } = {}) {
  if (!isWindowsAbsolute(input)) throw new MeasureError('WATCH_PATH_INVALID', '目录必须是本机 C 盘上的绝对路径')
  const normalized = normalizeWindowsPath(input)
  if (!normalized) throw new MeasureError('WATCH_PATH_INVALID', '目录路径格式无效')
  if (!/^c:\\/i.test(normalized)) throw new MeasureError('WATCH_PATH_INVALID', '目录监控仅支持本机 C 盘上的文件夹')
  if (normalized.length > 1960) throw new MeasureError('WATCH_PATH_INVALID', '目录路径过长')
  if (/^[a-zA-Z]:\\?$/.test(normalized)) throw new MeasureError('WATCH_DRIVE_ROOT', '不能监控整个磁盘根目录，请选择具体文件夹')
  let stats
  try {
    stats = await fs.lstat(normalized)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new MeasureError('WATCH_NOT_FOUND', '目录不存在，请确认路径后重试')
    throw new MeasureError('WATCH_UNAVAILABLE', '无法读取此目录，请检查权限或稍后重试')
  }
  if (stats.isSymbolicLink()) throw new MeasureError('WATCH_LINK', '不能监控符号链接或目录联接，请选择真实文件夹')
  if (!stats.isDirectory()) throw new MeasureError('WATCH_NOT_DIRECTORY', '选择的路径不是文件夹')
  let actual
  try {
    actual = normalizeWindowsPath(await fs.realpath(normalized))
  } catch {
    throw new MeasureError('WATCH_UNAVAILABLE', '无法解析此目录的位置')
  }
  // On Windows realpath expands junctions and normalizes the stored case. A
  // different canonical target means the chosen path went through a link.
  if (actual.toLowerCase() !== normalized.toLowerCase()) {
    throw new MeasureError('WATCH_LINK', '目录路径经过链接或不是规范路径，请选择真实文件夹')
  }
  return actual
}

function isAbort(error) {
  return error?.name === 'AbortError' || error?.code === 'WATCH_ABORTED'
}

/**
 * Sum metadata below one directory. Symlinks/reparse points are never
 * followed and hard links are counted once. This is used by subscriptions;
 * it deliberately does not classify or persist anything.
 */
export async function measureDirectory(root, {
  signal, fs = { lstat, readdir }, concurrency = 6,
} = {}) {
  const normalized = normalizeWindowsPath(root)
  if (!normalized || /^[a-zA-Z]:\\?$/.test(normalized)) {
    throw new MeasureError('WATCH_PATH_INVALID', '无法测量该目录')
  }
  const check = () => {
    if (signal?.aborted) {
      const error = new Error('目录测量已取消')
      error.name = 'AbortError'
      error.code = 'WATCH_ABORTED'
      throw error
    }
  }
  check()
  let rootStats
  try {
    rootStats = await fs.lstat(normalized, { bigint: true })
  } catch (error) {
    if (error?.code === 'ENOENT') throw new MeasureError('WATCH_NOT_FOUND', '目录已经不存在')
    throw new MeasureError('WATCH_UNAVAILABLE', '无法读取目录，请检查权限或磁盘状态')
  }
  if (rootStats.isSymbolicLink()) throw new MeasureError('WATCH_LINK', '目录已变为链接，已停止测量')
  if (!rootStats.isDirectory()) throw new MeasureError('WATCH_NOT_FOUND', '原目录已不存在或不是文件夹')

  const queue = [normalized]
  let next = 0
  let active = 0
  let finished = false
  let firstError = null
  const seen = new Set()
  const totals = { allocatedBytes: 0, logicalBytes: 0, fileCount: 0, dirCount: 0, inaccessibleCount: 0, skippedLinks: 0 }
  const limit = Math.max(1, Math.min(12, concurrency))

  async function visit(dir) {
    check()
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      totals.inaccessibleCount += 1
      return
    }
    for (const entry of entries) {
      if (finished) return
      check()
      const path = dir.endsWith('\\') ? `${dir}${entry.name}` : `${dir}\\${entry.name}`
      let stats
      try {
        stats = await fs.lstat(path, { bigint: true })
      } catch (error) {
        if (error?.code !== 'ENOENT') totals.inaccessibleCount += 1
        continue
      }
      if (stats.isSymbolicLink()) {
        totals.skippedLinks += 1
        continue
      }
      if (stats.isDirectory()) {
        totals.dirCount += 1
        queue.push(path)
        continue
      }
      if (!stats.isFile()) continue
      const nlink = Number(stats.nlink ?? 1n)
      if (nlink > 1) {
        const inode = `${stats.dev ?? ''}:${stats.ino ?? ''}`
        if (inode !== ':' && seen.has(inode)) continue
        if (inode !== ':') seen.add(inode)
      }
      const logical = Number(stats.size)
      const allocated = stats.blocks === undefined || stats.blocks === null
        ? logical : Number(stats.blocks) * 512
      if (!Number.isSafeInteger(allocated) || !Number.isSafeInteger(logical)) {
        totals.inaccessibleCount += 1
        continue
      }
      totals.allocatedBytes += allocated
      totals.logicalBytes += logical
      totals.fileCount += 1
    }
  }

  try {
    await new Promise((resolve, reject) => {
      const fail = (error) => {
        if (finished) return
        finished = true
        firstError = error
        reject(error)
      }
      const pump = () => {
        if (finished) return
        try { check() } catch (error) { fail(error); return }
        while (active < limit && next < queue.length) {
          const dir = queue[next++]
          active += 1
          Promise.resolve().then(() => visit(dir)).then(() => {
            active -= 1
            if (!finished) pump()
          }, (error) => {
            active -= 1
            fail(error)
          })
        }
        if (active === 0 && next >= queue.length && !finished) {
          finished = true
          resolve()
        }
      }
      pump()
    })
  } catch (error) {
    if (isAbort(error)) throw error
    if (error instanceof MeasureError) throw error
    throw new MeasureError('WATCH_UNAVAILABLE', '读取目录时发生错误')
  }
  if (firstError) throw firstError
  check()
  return totals
}
