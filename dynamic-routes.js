/**
 * Dynamic route policy for explicit subagent model selection.
 *
 * The snapshot is derived only from DSH's live provider catalogs. A missing
 * snapshot means the built-in parent-route-only fallback applies; it never
 * means the last successfully fetched catalog is still authorized.
 */

const EMPTY_ALLOWLIST_MESSAGE = 'enabled subagent model selection requires at least one allowed model'
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const servicePolicies = new WeakMap()

function isEmptyAllowlistError(error) {
  return error?.code === 'INVALID_MODEL_SELECTION_SETTINGS'
    && error?.message === EMPTY_ALLOWLIST_MESSAGE
}

function attachRoutePolicy(service, owner) {
  let state = servicePolicies.get(service)
  if (state === undefined || state.owners.length === 0 || service.allowedRoutes !== state.wrapper) {
    const owners = []
    const original = service.allowedRoutes
    const wrapper = function allowedRoutes() {
      const current = owners[owners.length - 1]
      if (current === undefined) return original.call(service)
      return current.read()
    }
    state = { original, wrapper, owners }
    service.allowedRoutes = wrapper
    servicePolicies.set(service, state)
  }
  state.owners.push(owner)
  return state
}

function detachRoutePolicy(service, state, owner) {
  const index = state.owners.lastIndexOf(owner)
  if (index >= 0) state.owners.splice(index, 1)
  if (servicePolicies.get(service) !== state || state.owners.length !== 0) return
  if (service.allowedRoutes === state.wrapper) service.allowedRoutes = state.original
  servicePolicies.delete(service)
}

/**
 * Wrap the existing Host settings service with dynamic provider catalog routes.
 * @param {object} options
 * @param {{ listProviders: () => unknown, listModels: (provider: string) => Promise<unknown> }} options.llm
 * @param {{ allowedRoutes: () => unknown }} options.selection
 * @param {(error: unknown) => void} [options.reportError]
 */
export function createDynamicRoutePolicy({ llm, selection, reportError = () => {} }) {
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    throw new TypeError('dynamic-subagent-model-routing requires the Host llm service')
  }
  if (!selection || typeof selection.allowedRoutes !== 'function') {
    throw new TypeError('dynamic-subagent-model-routing requires subagentModelSelection.allowedRoutes()')
  }

  // Cordis returns a fresh tracing proxy for each service read. Its methods
  // are not identity-stable across reads, so install/restore the override on
  // the underlying service instance rather than on that transient wrapper.
  const service = selection[CORDIS_ORIGINAL] ?? selection
  let snapshot
  let generation = 0
  let running
  let disposed = false
  let shared

  function report(error) {
    try {
      reportError(error)
    } catch {
      // Reporting is diagnostic only; it must never keep authorization alive or
      // turn a partial catalog failure into an unhandled refresh rejection.
    }
  }

  async function readRoutes(requestedGeneration) {
    const providers = await llm.listProviders()
    if (disposed || requestedGeneration !== generation) return undefined
    if (!Array.isArray(providers)) {
      throw new TypeError('dynamic-subagent-model-routing: llm.listProviders() did not return an array')
    }

    const settled = await Promise.allSettled(providers.map(async provider => {
      if (!provider || typeof provider.id !== 'string' || provider.id.length === 0) {
        throw new TypeError('dynamic-subagent-model-routing: registered provider has no non-empty id')
      }
      const models = await llm.listModels(provider.id)
      if (!Array.isArray(models)) {
        throw new TypeError(`dynamic-subagent-model-routing: llm.listModels("${provider.id}") did not return an array`)
      }
      for (const model of models) {
        if (!model || typeof model.id !== 'string' || model.id.length === 0) {
          throw new TypeError(`dynamic-subagent-model-routing: provider "${provider.id}" advertised a model without a non-empty id`)
        }
      }
      return { providerId: provider.id, models }
    }))

    if (disposed || requestedGeneration !== generation) return undefined

    const routes = []
    const seen = new Set()
    for (const result of settled) {
      if (result.status === 'rejected') {
        report(result.reason)
        continue
      }
      for (const model of result.value.models) {
        const key = `${result.value.providerId}\0${model.id}`
        if (seen.has(key)) continue
        seen.add(key)
        routes.push({ provider: result.value.providerId, model: model.id })
      }
    }
    return routes
  }

  async function drain() {
    try {
      while (!disposed) {
        const requestedGeneration = generation
        let nextRoutes
        let failed = false
        try {
          nextRoutes = await readRoutes(requestedGeneration)
        } catch (error) {
          if (disposed) return
          if (requestedGeneration !== generation) continue
          failed = true
          report(error)
        }
        if (disposed) return
        if (requestedGeneration !== generation) continue
        snapshot = failed ? undefined : nextRoutes
        return
      }
    } finally {
      running = undefined
    }
  }

  function refresh() {
    if (disposed) return Promise.resolve()
    snapshot = undefined
    generation += 1
    if (running === undefined) running = drain()
    return running
  }

  function wrappedAllowedRoutes() {
    let configuredRoutes
    let dynamicMode = false
    try {
      configuredRoutes = shared.original.call(service)
    } catch (error) {
      if (!isEmptyAllowlistError(error)) throw error
      dynamicMode = true
    }
    if (!dynamicMode && configuredRoutes === undefined) return undefined
    if (disposed || snapshot === undefined) return undefined
    return snapshot.map(route => ({ provider: route.provider, model: route.model }))
  }

  const owner = { read: wrappedAllowedRoutes }
  shared = attachRoutePolicy(service, owner)

  function dispose() {
    if (disposed) return
    disposed = true
    generation += 1
    snapshot = undefined
    detachRoutePolicy(service, shared, owner)
  }

  void refresh()
  return { refresh, allowedRoutes: wrappedAllowedRoutes, dispose }
}
