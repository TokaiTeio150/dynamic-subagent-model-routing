import assert from 'node:assert/strict'
import test from 'node:test'

async function optionalImport(path) {
  try {
    return await import(path)
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return {}
    throw error
  }
}

const routeModule = await optionalImport('../dynamic-routes.js')
const pluginModule = await optionalImport('../index.js')
const { createDynamicRoutePolicy } = routeModule
const { installDynamicRoutePlugin } = pluginModule

function policyFor(llm, allowedRoutes, reportError = () => {}) {
  assert.equal(typeof createDynamicRoutePolicy, 'function', 'dynamic-routes.js must export createDynamicRoutePolicy')
  return createDynamicRoutePolicy({ llm, selection: { allowedRoutes }, reportError })
}

function createHarnessContext(llm, selection) {
  const listeners = new Map()
  const effects = []
  return {
    llm,
    subagentModelSelection: selection,
    logger: { warn() {} },
    on(event, listener) {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(listener)
      listeners.set(event, handlers)
      return () => handlers.delete(listener)
    },
    effect(register) {
      const dispose = register()
      effects.push(dispose)
      return () => {
        const index = effects.indexOf(dispose)
        if (index >= 0) effects.splice(index, 1)
        dispose?.()
      }
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
  }
}

function installFor(llm, selection) {
  assert.equal(typeof installDynamicRoutePlugin, 'function', 'index.js must export installDynamicRoutePlugin')
  return installDynamicRoutePlugin(createHarnessContext(llm, selection))
}

test('returns advertised routes after initial refresh', async () => {
  const policy = policyFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => [{ id: 'vision-pro', name: 'Vision Pro' }],
  }, () => [{ provider: 'manual', model: 'old-model' }])

  await policy.refresh()

  assert.deepEqual(policy.allowedRoutes(), [{ provider: 'magpie', model: 'vision-pro' }])
  assert.notStrictEqual(policy.allowedRoutes(), policy.allowedRoutes())
  policy.dispose()
})

test('refreshes additions and removals after invalidation', async () => {
  let models = [{ id: 'first' }]
  const policy = policyFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => models,
  }, () => [{ provider: 'magpie', model: 'first' }])

  await policy.refresh()
  assert.deepEqual(policy.allowedRoutes(), [{ provider: 'magpie', model: 'first' }])

  models = [{ id: 'second' }]
  const refresh = policy.refresh()
  assert.equal(policy.allowedRoutes(), undefined, 'old routes are unavailable during refresh')
  await refresh
  assert.deepEqual(policy.allowedRoutes(), [{ provider: 'magpie', model: 'second' }])
  policy.dispose()
})

test('returns parent-only fallback while selection is disabled', async () => {
  const policy = policyFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => [{ id: 'new-model' }],
  }, () => undefined)

  await policy.refresh()

  assert.equal(policy.allowedRoutes(), undefined)
  policy.dispose()
})

test('accepts the enabled-empty-list error as a dynamic handoff', async () => {
  const error = Object.assign(
    new Error('enabled subagent model selection requires at least one allowed model'),
    { code: 'INVALID_MODEL_SELECTION_SETTINGS' },
  )
  const policy = policyFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => [{ id: 'dynamic-model' }],
  }, () => { throw error })

  await policy.refresh()

  assert.deepEqual(policy.allowedRoutes(), [{ provider: 'magpie', model: 'dynamic-model' }])
  policy.dispose()
})

test('preserves malformed-setting errors', async () => {
  const error = Object.assign(new Error('subagent model selection repeats route'), {
    code: 'INVALID_MODEL_SELECTION_SETTINGS',
  })
  const policy = policyFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => [{ id: 'dynamic-model' }],
  }, () => { throw error })

  await policy.refresh()

  assert.throws(() => policy.allowedRoutes(), candidate => candidate === error)
  policy.dispose()
})

test('omits a provider whose model catalog fails', async () => {
  const reported = []
  const policy = policyFor({
    listProviders: () => [{ id: 'good' }, { id: 'offline' }],
    listModels: async provider => {
      if (provider === 'offline') throw new Error('catalog unavailable')
      return [{ id: 'available-model' }]
    },
  }, () => [{ provider: 'good', model: 'seed' }], error => reported.push(error))

  await policy.refresh()

  assert.deepEqual(policy.allowedRoutes(), [{ provider: 'good', model: 'available-model' }])
  assert.equal(reported.length, 1)
  policy.dispose()
})

test('leaves routes unavailable when provider discovery fails', async () => {
  const reported = []
  const policy = policyFor({
    listProviders: () => { throw new Error('provider directory unavailable') },
    listModels: async () => [{ id: 'unreachable' }],
  }, () => [{ provider: 'manual', model: 'stale' }], error => reported.push(error))

  await policy.refresh()

  assert.equal(policy.allowedRoutes(), undefined)
  assert.equal(reported.length, 1)
  policy.dispose()
})

test('does not publish stale results from overlapping refreshes', async () => {
  let calls = 0
  let releaseFirst
  const policy = policyFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: () => {
      calls += 1
      if (calls === 1) return new Promise(resolve => { releaseFirst = resolve })
      return Promise.resolve([{ id: 'latest' }])
    },
  }, () => [{ provider: 'magpie', model: 'seed' }])

  const first = policy.refresh()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof releaseFirst, 'function')
  const second = policy.refresh()
  releaseFirst([{ id: 'stale' }])
  await Promise.all([first, second])

  assert.deepEqual(policy.allowedRoutes(), [{ provider: 'magpie', model: 'latest' }])
  assert.equal(calls, 2)
  policy.dispose()
})

test('refreshes on catalog events and restores the service method on dispose', async () => {
  let models = [{ id: 'old-model' }]
  const original = () => [{ provider: 'magpie', model: 'seed' }]
  const selection = { allowedRoutes: original }
  const llm = {
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => models,
  }
  const context = createHarnessContext(llm, selection)

  assert.equal(typeof installDynamicRoutePlugin, 'function', 'index.js must export installDynamicRoutePlugin')
  const plugin = installDynamicRoutePlugin(context)
  await plugin.refresh()
  assert.deepEqual(selection.allowedRoutes(), [{ provider: 'magpie', model: 'old-model' }])

  models = [{ id: 'new-model' }]
  context.emit('llm/models-updated', 'magpie')
  await plugin.refresh()
  assert.deepEqual(selection.allowedRoutes(), [{ provider: 'magpie', model: 'new-model' }])

  plugin.dispose()
  assert.strictEqual(selection.allowedRoutes, original)
})

test('dispose does not overwrite a later method owner', async () => {
  const original = () => [{ provider: 'magpie', model: 'seed' }]
  const selection = { allowedRoutes: original }
  const plugin = installFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => [{ id: 'model' }],
  }, selection)
  await plugin.refresh()
  const laterOwner = () => [{ provider: 'later', model: 'route' }]
  selection.allowedRoutes = laterOwner

  plugin.dispose()

  assert.strictEqual(selection.allowedRoutes, laterOwner)
})

test('restores the original method through a Cordis-style using-site proxy', async () => {
  let models = [{ id: 'alpha' }]
  let enabled = true
  const raw = {
    allowedRoutes() {
      if (!enabled) return undefined
      throw Object.assign(
        new Error('enabled subagent model selection requires at least one allowed model'),
        { code: 'INVALID_MODEL_SELECTION_SETTINGS' },
      )
    },
  }
  const original = raw.allowedRoutes
  const rawSymbol = Symbol.for('cordis.original')
  const proxy = new Proxy(raw, {
    get(target, prop) {
      if (prop === rawSymbol) return target
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target)
    },
  })
  const plugin = installFor({
    listProviders: () => [{ id: 'magpie' }],
    listModels: async () => models,
  }, proxy)

  await plugin.refresh()

  assert.deepEqual(proxy.allowedRoutes(), [{ provider: 'magpie', model: 'alpha' }])
  models = [{ id: 'beta' }]
  await plugin.refresh()
  assert.deepEqual(proxy.allowedRoutes(), [{ provider: 'magpie', model: 'beta' }])
  enabled = false
  assert.equal(proxy.allowedRoutes(), undefined)
  enabled = true
  plugin.dispose()
  assert.strictEqual(raw.allowedRoutes, original)
  assert.throws(() => proxy.allowedRoutes(), { code: 'INVALID_MODEL_SELECTION_SETTINGS' })
})

test('catalog events refresh automatically and replace removed adapters', async () => {
  let providers = [{ id: 'magpie' }]
  let catalogs = new Map([['magpie', [{ id: 'alpha' }]]])
  const selection = {
    allowedRoutes: () => {
      throw Object.assign(
        new Error('enabled subagent model selection requires at least one allowed model'),
        { code: 'INVALID_MODEL_SELECTION_SETTINGS' },
      )
    },
  }
  const context = createHarnessContext({
    listProviders: () => providers,
    listModels: async provider => catalogs.get(provider),
  }, selection)
  const plugin = installDynamicRoutePlugin(context)
  await plugin.refresh()
  assert.deepEqual(selection.allowedRoutes(), [{ provider: 'magpie', model: 'alpha' }])

  catalogs = new Map([['magpie', [{ id: 'beta' }, { id: 'gamma' }]]])
  context.emit('llm/models-updated', 'magpie')
  assert.equal(selection.allowedRoutes(), undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(selection.allowedRoutes(), [
    { provider: 'magpie', model: 'beta' },
    { provider: 'magpie', model: 'gamma' },
  ])

  providers = [{ id: 'other' }]
  catalogs = new Map([['other', [{ id: 'delta' }]]])
  context.emit('llm/adapters-updated')
  assert.equal(selection.allowedRoutes(), undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(selection.allowedRoutes(), [{ provider: 'other', model: 'delta' }])
  plugin.dispose()
})

test('dispose during a pending catalog read ignores late results and reports nothing', async () => {
  let resolveModels
  const reported = []
  const raw = {
    allowedRoutes: () => {
      throw Object.assign(
        new Error('enabled subagent model selection requires at least one allowed model'),
        { code: 'INVALID_MODEL_SELECTION_SETTINGS' },
      )
    },
  }
  const original = raw.allowedRoutes
  const policy = createDynamicRoutePolicy({
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: () => new Promise(resolve => { resolveModels = resolve }),
    },
    selection: raw,
    reportError: error => reported.push(error),
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof resolveModels, 'function')

  policy.dispose()
  resolveModels([{ id: 'late-model' }])
  await new Promise(resolve => setImmediate(resolve))

  assert.strictEqual(raw.allowedRoutes, original)
  assert.equal(reported.length, 0)
  assert.throws(() => raw.allowedRoutes(), { code: 'INVALID_MODEL_SELECTION_SETTINGS' })
})

test('overlapping policies keep the newer active owner after the older one disposes', async () => {
  const original = () => [{ provider: 'manual', model: 'legacy' }]
  const service = { allowedRoutes: original }
  const older = createDynamicRoutePolicy({
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: async () => [{ id: 'alpha' }],
    },
    selection: service,
  })
  await older.refresh()
  const newer = createDynamicRoutePolicy({
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: async () => [{ id: 'beta' }],
    },
    selection: service,
  })
  await newer.refresh()
  assert.deepEqual(service.allowedRoutes(), [{ provider: 'magpie', model: 'beta' }])

  older.dispose()

  assert.deepEqual(service.allowedRoutes(), [{ provider: 'magpie', model: 'beta' }],
    'the still-active newer policy must not delegate through a disposed wrapper')
  newer.dispose()
  assert.strictEqual(service.allowedRoutes, original)
  assert.deepEqual(service.allowedRoutes(), [{ provider: 'manual', model: 'legacy' }])
})

test('overlapping policies restore the original after reverse-order disposal', async () => {
  const original = () => [{ provider: 'manual', model: 'legacy' }]
  const service = { allowedRoutes: original }
  const older = createDynamicRoutePolicy({
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: async () => [{ id: 'alpha' }],
    },
    selection: service,
  })
  await older.refresh()
  const newer = createDynamicRoutePolicy({
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: async () => [{ id: 'beta' }],
    },
    selection: service,
  })
  await newer.refresh()
  assert.deepEqual(service.allowedRoutes(), [{ provider: 'magpie', model: 'beta' }])

  newer.dispose()

  assert.deepEqual(service.allowedRoutes(), [{ provider: 'magpie', model: 'alpha' }],
    'the remaining active policy resumes when the newer one unloads')
  older.dispose()
  assert.strictEqual(service.allowedRoutes, original)
  assert.deepEqual(service.allowedRoutes(), [{ provider: 'manual', model: 'legacy' }])
})
