import { createDynamicRoutePolicy } from './dynamic-routes.js'

export const name = 'dynamic-subagent-model-routing'
export const inject = ['llm', 'subagentModelSelection']

/**
 * Connect the catalog-driven policy to the Host's live services and events.
 * Kept callable without Cordis so the route lifecycle can be exercised directly.
 */
export function installDynamicRoutePlugin(ctx, options = {}) {
  const llm = ctx.llm
  const selection = ctx.subagentModelSelection
  const reportError = options.reportError ?? (error => {
    try {
      ctx.logger?.warn?.('dynamic-subagent-model-routing: catalog refresh failed', error)
    } catch {
      // Logger teardown must not affect policy cleanup.
    }
  })
  const policy = createDynamicRoutePolicy({ llm, selection, reportError })

  let disposed = false
  let offAdapters
  let offModels
  const onCatalogChange = () => {
    if (!disposed) void policy.refresh()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    try {
      offAdapters?.()
    } finally {
      try {
        offModels?.()
      } finally {
        policy.dispose()
      }
    }
  }

  try {
    offAdapters = ctx.on('llm/adapters-updated', onCatalogChange)
    offModels = ctx.on('llm/models-updated', onCatalogChange)
  } catch (error) {
    dispose()
    throw error
  }

  return {
    refresh: policy.refresh,
    dispose,
  }
}

export function apply(ctx) {
  const plugin = installDynamicRoutePlugin(ctx)
  ctx.effect(() => () => plugin.dispose())
}
