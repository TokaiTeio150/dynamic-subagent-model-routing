import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// This integration check uses the installed DSH runtime, so run it with the
// Desktop executable under ELECTRON_RUN_AS_NODE=1 rather than plain Node.
if (!process.env.DSH_INSTALL_DIR) {
  throw new Error('DSH_INSTALL_DIR must point to the installed @deepseek-ai/dsh package directory')
}
const modules = path.resolve(process.env.DSH_INSTALL_DIR, '../..')
const load = specifier => import(pathToFileURL(path.join(modules, specifier)).href)
const { Context, Service } = await load('@deepseek-ai/cordis/lib/index.js')
const { LlmRuntime, LlmAdapter } = await load('@deepseek-ai/dsh-llm/lib/index.js')
const { default: settingsPlugin } = await load('@deepseek-ai/dsh-tool-subagent/lib/model-selection-settings.js')
const plugin = await import('../index.js')
const RAW = Symbol.for('cordis.original')
const observe = () => new Promise(resolve => setImmediate(resolve))
const tick = async () => { await observe(); await observe() }

async function settled(read) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return read()
    } catch {
      await tick()
    }
  }
  return read()
}

class CatalogAdapter extends LlmAdapter {
  constructor(catalogs) {
    super()
    this.catalogs = catalogs
  }

  async listModels(provider) {
    const ids = this.catalogs.get(provider)
    if (ids === undefined) throw new Error(`catalog unavailable: ${provider}`)
    return ids.map(id => ({ provider, id, name: id }))
  }
}

// A real Host service, a real settings owner, and real directory events. Only
// the provider adapter is local: no external account or model request is used.
const root = new Context()
await root.plugin(LlmRuntime)
await root.plugin(settingsPlugin, {
  enabled: true,
  allowedModels: [],
  defaultModel: { provider: 'default-provider', model: 'default-model' },
})
const llm = root.llm
const selection = root.subagentModelSelection
const originalDefault = selection.defaultRoute()
assert.throws(() => selection.allowedRoutes(), { code: 'INVALID_MODEL_SELECTION_SETTINGS' })

const magpieCatalogs = new Map([['magpie', ['alpha']]])
const registerMagpie = llm.registerAdapter(['magpie'], new CatalogAdapter(magpieCatalogs))
const fiber = await root.plugin(plugin)
await tick()
assert.deepEqual(selection.allowedRoutes(), [{ provider: 'magpie', model: 'alpha' }])
assert.deepEqual(selection.defaultRoute(), originalDefault)
assert.equal(typeof fiber.dispose, 'function')
// A second activation on the same underlying service must share one wrapper.
const secondActivation = await import('../index.js?second-activation')
const secondFiber = await root.plugin(secondActivation)
await tick()

// A model catalog change is advertised through the installed runtime API.
magpieCatalogs.set('magpie', ['alpha', 'beta'])
root.emit('llm/models-updated', 'magpie')
assert.equal(selection.allowedRoutes(), undefined, 'old snapshot is withdrawn while refreshing')
await tick()
assert.deepEqual(selection.allowedRoutes(), [
  { provider: 'magpie', model: 'alpha' },
  { provider: 'magpie', model: 'beta' },
])

// Registering and unregistering real adapters fires llm/adapters-updated.
const registerOther = llm.registerAdapter(['other'], new CatalogAdapter(new Map([['other', ['gamma']]])))
await tick()
assert.deepEqual(selection.allowedRoutes().map(route => `${route.provider}/${route.model}`), [
  'magpie/alpha',
  'magpie/beta',
  'other/gamma',
])
registerMagpie()
await tick()
assert.deepEqual(selection.allowedRoutes(), [{ provider: 'other', model: 'gamma' }])
registerOther()
await tick()
assert.deepEqual(selection.allowedRoutes(), [])

// Runtime tests also verify cleanup of the exact underlying method.
const service = selection[RAW]
const installedMethod = service.allowedRoutes
assert.equal(typeof installedMethod, 'function')
// Dispose the older activation first: the newer one must remain fully active.
await fiber.dispose()
assert.deepEqual(selection.allowedRoutes(), [], 'second activation must survive disposal of the first')
assert.strictEqual(service.allowedRoutes, installedMethod, 'both activations share one physical wrapper')
await secondFiber.dispose()
assert.notStrictEqual(service.allowedRoutes, installedMethod)
assert.throws(() => selection.allowedRoutes(), { code: 'INVALID_MODEL_SELECTION_SETTINGS' })
assert.deepEqual(selection.defaultRoute(), originalDefault)
await root.fiber.dispose()

// Disabled global selection must remain parent-only even with dynamic routes.
const disabledRoot = new Context()
await disabledRoot.plugin(settingsPlugin, { enabled: false, allowedModels: [] })
await disabledRoot.plugin(plugin)
await tick()
assert.equal(disabledRoot.subagentModelSelection.allowedRoutes(), undefined)
assert.equal(disabledRoot.subagentModelSelection.defaultRoute(), undefined)
await disabledRoot.fiber.dispose()

console.log('Installed DSH runtime integration passed: catalogs, events, cleanup, disabled switch')
