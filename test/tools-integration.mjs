import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// Run with the installed Desktop executable under ELECTRON_RUN_AS_NODE=1.
// This mounts the real DSH delegation and discovery tools against local
// service substitutes; it does not contact a provider or start a real child.
if (!process.env.DSH_INSTALL_DIR) {
  throw new Error('DSH_INSTALL_DIR must point to the installed @deepseek-ai/dsh package directory')
}
const modules = path.resolve(process.env.DSH_INSTALL_DIR, '../..')
const load = specifier => import(pathToFileURL(path.join(modules, specifier)).href)
const { Context, Service } = await load('@deepseek-ai/cordis/lib/index.js')
const { LlmRuntime, LlmAdapter } = await load('@deepseek-ai/dsh-llm/lib/index.js')
const { default: settingsPlugin } = await load('@deepseek-ai/dsh-tool-subagent/lib/model-selection-settings.js')
const toolPlugin = await load('@deepseek-ai/dsh-tool-subagent/lib/index.js')
const plugin = await import('../index.js')
const observe = () => new Promise(resolve => setImmediate(resolve))
const tick = async () => { await observe(); await observe() }

class CatalogAdapter extends LlmAdapter {
  constructor(catalogs) {
    super()
    this.catalogs = catalogs
  }
  async listModels(provider) {
    return this.catalogs.get(provider).map(id => ({ provider, id, name: id }))
  }
}

class Tools extends Service {
  constructor(ctx) {
    super(ctx, 'tools')
    this.registered = new Map()
  }
  register(definition) {
    this.registered.set(definition.name, definition)
    return () => { this.registered.delete(definition.name) }
  }
  get(name) { return this.registered.get(name) }
}

class Prompts extends Service {
  constructor(ctx) { super(ctx, 'systemPrompt') }
  context() { return () => {} }
  getContextOrder() { return 0 }
}

class Subagents extends Service {
  constructor(ctx) {
    super(ctx, 'subagents')
    this.started = []
  }
  getProvider(name) {
    if (name !== 'fake') return undefined
    return {
      name,
      inheritsParentContext: false,
      continuable: true,
      capabilities: { depthLimit: false, agentOptions: true },
    }
  }
  resolveMaxDepth() { return undefined }
  async startActivation(request) {
    this.started.push(request)
    return { name: 'agent-1' }
  }
}

const root = new Context()
await root.plugin(LlmRuntime)
await root.plugin(settingsPlugin, {
  enabled: true,
  allowedModels: [],
  defaultModel: { provider: 'magpie', model: 'alpha' },
})
await root.plugin(Tools)
await root.plugin(Prompts)
await root.plugin(Subagents)
const llm = root.llm
const catalogs = new Map([['magpie', ['alpha', 'beta']]])
const unregisterAdapter = llm.registerAdapter(['magpie'], new CatalogAdapter(catalogs))
const pluginFiber = await root.plugin(plugin)
const toolFiber = await root.plugin(toolPlugin, {
  provider: 'fake',
  modelSelection: true,
  modelDiscovery: true,
  maxDepth: 'provider-managed',
})
await tick()

const parent = {
  id: 'parent',
  options: { provider: 'magpie', model: 'alpha' },
  model: { current: () => ({ provider: 'magpie', model: 'alpha' }) },
}
const exec = { agent: parent, signal: new AbortController().signal }
const discovery = root.tools.get('list_subagent_models')
const delegation = root.tools.get('subagent')
assert.ok(discovery, 'real DSH model discovery tool must be registered')
assert.ok(delegation, 'real DSH delegation tool must be registered')

assert.equal(await discovery.execute({}, exec), 'magpie — magpie')
assert.equal(
  await discovery.execute({ provider: 'magpie' }, exec),
  'magpie/alpha — alpha\nmagpie/beta — beta',
)
assert.equal(
  await discovery.execute({ provider: 'magpie', model: 'beta' }, exec),
  'magpie/beta — beta\nReasoning efforts:\n(no advertised reasoning efforts)',
)

const accepted = await delegation.execute({
  description: 'integration probe',
  prompt: 'hello',
  provider: 'magpie',
  model: 'beta',
}, exec)
assert.deepEqual(accepted, { kind: 'activation', name: 'agent-1' })
assert.equal(root.subagents.started.length, 1)
assert.deepEqual({
  provider: root.subagents.started[0].agentOptions.provider,
  model: root.subagents.started[0].agentOptions.model,
}, { provider: 'magpie', model: 'beta' })

const rejected = await delegation.execute({
  description: 'integration probe',
  prompt: 'hello',
  provider: 'magpie',
  model: 'missing',
}, exec).then(() => undefined, error => error)
assert.equal(rejected?.code, 'MODEL_ROUTE_NOT_ALLOWED')
assert.equal(root.subagents.started.length, 1, 'rejected route must not dispatch')

await delegation.execute({ description: 'default route probe', prompt: 'hello' }, exec)
assert.equal(root.subagents.started.length, 2)
assert.deepEqual(
  root.subagents.started[1].agentOptions,
  { provider: 'magpie', model: 'alpha', reasoningEffort: undefined },
  'no explicit route still uses the configured default child route',
)

// Adapter updates are reflected by both the discovery tool and dispatch check.
catalogs.set('magpie', ['beta', 'new-model'])
root.emit('llm/models-updated', 'magpie')
await tick()
assert.equal(
  await discovery.execute({ provider: 'magpie' }, exec),
  'magpie/beta — beta\nmagpie/new-model — new-model',
)
await delegation.execute({
  description: 'added route probe',
  prompt: 'hello',
  provider: 'magpie',
  model: 'new-model',
}, exec)
assert.equal(root.subagents.started.length, 3)
const removed = await delegation.execute({
  description: 'removed route probe',
  prompt: 'hello',
  provider: 'magpie',
  model: 'alpha',
}, exec).then(() => undefined, error => error)
assert.equal(removed?.code, 'MODEL_ROUTE_NOT_ALLOWED')
assert.equal(root.subagents.started.length, 3, 'removed route must not dispatch')

await toolFiber.dispose()
await pluginFiber.dispose()
unregisterAdapter()
await root.fiber.dispose()
console.log('Installed DSH tools integration passed: discovery and dispatch share the refreshed routes')
