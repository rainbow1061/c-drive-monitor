import { MonitorService } from './service.js'
import { ServiceError } from './errors.js'

// One exact route per path: the host registry keys routes by path, not by
// method, so GET and POST for the same resource share one registration.
const PREFIX = '/api/cdrive-monitor'

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

function queryInteger(params, name, fallback) {
  const raw = params.get(name)
  if (raw === null) return fallback
  if (!/^(0|[1-9]\d{0,5})$/.test(raw)) throw new ServiceError('invalid-query', `${name} 必须是非负整数`)
  return Number(raw)
}

function queryBoolean(params, name, fallback = false) {
  const raw = params.get(name)
  if (raw === null) return fallback
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new ServiceError('invalid-query', `${name} 必须是 true 或 false`)
}

function decode(value) {
  // URLSearchParams has already performed form-decoding; reject controls in
  // cursors so they cannot forge log lines or oversized records.
  if (value === null) return null
  if (value.length > 96 || /[\u0000-\u001f]/.test(value)) {
    throw new ServiceError('invalid-query', '游标格式无效')
  }
  return value
}

async function body(request) {
  try {
    const value = await request.json()
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('not an object')
    }
    return value
  } catch {
    throw new ServiceError('invalid-json', '请求正文必须是一个有效的 JSON 对象')
  }
}

function idFrom(value) {
  if (typeof value !== 'string' || !value || value.length > 96 || /[\u0000-\u001f]/.test(value)) {
    throw new ServiceError('invalid-request', '缺少有效的记录 id')
  }
  return value
}

/**
 * Register exact, owner-authenticated API paths with the existing DSH web
 * server. We never open another listener and never turn authentication off.
 */
export function registerRoutes(ctx, service, {
  register = (options) => ctx.connection.fetch.register(options),
} = {}) {
  const disposers = []
  const add = (path, methods, handler) => {
    try {
      const dispose = register({
        path: `${PREFIX}${path}`,
        methods,
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const url = new URL(request.url)
            return json(await handler(request, url.searchParams))
          } catch (error) {
            if (error instanceof ServiceError) {
              return json({ error: { code: error.code, message: error.message, details: error.details } }, error.status)
            }
            ctx.logger?.error?.('c-drive-monitor: API request failed', error)
            return json({ error: { code: 'internal', message: '服务器内部错误，请稍后重试' } }, 500)
          }
        },
      })
      disposers.push(dispose)
    } catch (error) {
      // A partially applied plugin must release every route it did register;
      // otherwise a retry would collide with its own stale handlers.
      for (const dispose of disposers.splice(0)) {
        try { Promise.resolve(dispose()).catch(() => {}) } catch {}
      }
      throw error
    }
  }

  try {
    add('/overview', ['GET'], (_request, params) => service.overview(params.get('range') || '24h'))
    add('/trend', ['GET'], (_request, params) => service.trend(params.get('range') || '24h'))
    add('/sources', ['GET'], (_request, params) => service.sources(params.get('range') || '24h'))
    add('/history', ['GET'], (_request, params) => service.history({
      before: decode(params.get('before')),
      limit: queryInteger(params, 'limit', 25),
      changesOnly: queryBoolean(params, 'changesOnly', false),
    }))
    add('/alerts', ['GET'], (_request, params) => service.alertHistory({
      limit: queryInteger(params, 'limit', 50),
      offset: queryInteger(params, 'offset', 0),
    }))
    add('/preferences', ['GET', 'POST'], async (request) => {
      if (request.method === 'GET') return service.getPreferences()
      let patch
      try { patch = await request.json() } catch {
        throw new ServiceError('invalid-json', '请求正文不是有效的 JSON')
      }
      return service.updatePreferences(patch)
    })
    add('/sample', ['POST'], async () => ({ ok: true, ...(await service.sampleNow()) }))

    // Additive storage-advisor API. Reads are always available so the UI can
    // explain a non-Windows platform instead of mistaking it for a failure.
    add('/storage', ['GET'], () => service.storage())
    add('/scan/start', ['POST'], async (request) => {
      const value = await body(request)
      return service.startStorageScan(value.mode ?? 'quick')
    })
    add('/scan/status', ['GET'], () => service.scanState())
    add('/scan/cancel', ['POST'], () => service.cancelStorageScan())
    add('/scan/compare', ['GET'], (_request, params) => service.compareStorage(
      decode(params.get('from')), decode(params.get('to')),
    ))
    add('/guide', ['GET'], (_request, params) => service.storageGuide(decode(params.get('id'))))
    add('/advisor/settings', ['GET', 'POST'], async (request) => {
      if (request.method === 'GET') return service.advisorSettings()
      return service.updateAdvisorSettings(await body(request))
    })
    add('/watches', ['GET', 'POST'], async (request) => {
      if (request.method === 'GET') return service.listDirectoryWatches()
      return service.addDirectoryWatch(await body(request))
    })
    add('/watches/update', ['POST'], async (request) => {
      const value = await body(request)
      const id = idFrom(value.id)
      const { id: _ignored, ...patch } = value
      return service.updateDirectoryWatch(id, patch)
    })
    add('/watches/remove', ['POST'], async (request) => {
      const value = await body(request)
      return service.removeDirectoryWatch(idFrom(value.id))
    })
    add('/watches/check', ['POST'], async (request) => {
      const value = await body(request)
      return service.checkDirectoryWatch(idFrom(value.id))
    })
  } catch (error) {
    for (const dispose of disposers.splice(0)) {
      try { Promise.resolve(dispose()).catch(() => {}) } catch {}
    }
    throw error
  }
  return async () => {
    const pending = disposers.splice(0)
    await Promise.allSettled(pending.map((dispose) => {
      try { return Promise.resolve(dispose()) } catch (error) { return Promise.reject(error) }
    }))
  }
}

export { MonitorService, ServiceError }
