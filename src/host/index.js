import { MonitorService } from './service.js'
import { registerRoutes } from './routes.js'

export const name = 'c-drive-monitor'
export const inject = ['connection', 'storageDomain']

/**
 * Host entry. It owns no port and no parallel web server: the data API is
 * mounted on the already-authenticated DSH fetch dispatcher.
 */
export async function apply(ctx) {
  const service = new MonitorService(ctx)
  await service.start()
  let disposeRoutes
  try {
    disposeRoutes = registerRoutes(ctx, service)
  } catch (error) {
    await service.stop()
    throw error
  }
  ctx.effect(() => async () => {
    await disposeRoutes()
    await service.stop()
  })
  ctx.logger?.info?.('c-drive-monitor: C 盘数据 API 已就绪')
}
