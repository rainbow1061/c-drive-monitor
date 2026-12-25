import { MonitorService, ServiceError } from './service.js'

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
