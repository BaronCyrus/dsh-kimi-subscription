import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'

import { apply, DISPLAY_NAME, PROVIDER } from '../src/index.js'
import { apiKeyOf, kimiModelUrl, systemPromptsOf, thinkingFieldsOf, toolsOf } from './support/kimi-protocol.mjs'

// Thinking fields a request body sent, by name; empty when it sent none.
const sentThinking = body => Object.entries(thinkingFieldsOf(body)).filter(([, value]) => value !== undefined)

// Keep the search-composition editor away from the developer's real profile:
// profile detection scans $DSH_HOME/profiles, so point it at an empty sandbox.
const testHome = mkdtempSync(join(tmpdir(), 'dsh-kimi-test-'))
process.env.DSH_HOME = testHome
test.after(() => rmSync(testHome, { recursive: true, force: true }))

function fakeContext(attachments = {}) {
  const registered = []
  const handled = []
  const searchProviders = []
  let credential
  const ctx = {
    credentials: {
      async resolve() { return credential === undefined ? undefined : { value: credential } },
      async set(_ref, value) { credential = value },
      async unset() { credential = undefined },
    },
    llm: {
      registerAdapter(providers, adapter) {
        registered.push({ providers, adapter })
        return () => {}
      },
    },
    connection: {
      rpc: {
        handle(channel, handler, options) {
          handled.push({ channel, handler, options })
          return () => {}
        },
      },
    },
    web: {
      registerSearchProvider(provider) {
        searchProviders.push(provider)
        return () => {}
      },
      searchProviders: new Map(),
    },
    settings: {
      writable: true,
      register() {
        let value = { searchProvider: 'default' }
        return {
          get: () => value,
          update: async patch => { value = { ...value, ...patch } },
          watch: () => () => {},
        }
      },
    },
    loader: { entries: () => [] },
    attachments,
    get(name) { return name === 'attachments' ? attachments : undefined },
    effect(register) { return register() },
    // The account channel waits for the web server; this host already has one.
    inject(_services, callback) { return callback(ctx) },
  }
  return { ctx, registered, handled, searchProviders }
}

test('plugin registers an isolated Kimi subscription group and loopback auth RPC', async () => {
  const host = fakeContext()
  apply(host.ctx)
  assert.deepEqual(host.registered.map(item => item.providers), [[PROVIDER]])
  const adapter = host.registered[0].adapter
  assert.deepEqual(adapter.providerInfo(PROVIDER), { id: PROVIDER, name: DISPLAY_NAME })
  const retryPolicy = adapter.providerRetryPolicy(PROVIDER)
  assert.equal(retryPolicy.mode, 'normal')
  assert.equal(retryPolicy.maxRetries, 5)
  assert.ok(retryPolicy.retryableCodes.includes('AUTH'))

  assert.equal(host.handled.length, 1)
  assert.equal(host.handled[0].channel, '/kimi-subscription')
  assert.deepEqual(host.handled[0].options, { authority: 'loopback' })
  const status = await host.handled[0].handler('status', {}, new AbortController().signal)
  assert.deepEqual(status, {
    ok: true,
    value: { authenticated: false, provider: PROVIDER },
  })

  assert.deepEqual(host.searchProviders.map(provider => provider.id), [
    'kimi-subscription',
    'kimi-subscription-auto',
  ])
  const preference = await host.handled[0].handler('preferences/status', {}, new AbortController().signal)
  assert.deepEqual(preference, { ok: true, value: { searchProvider: 'default', writable: true, codexDetected: false } })
  const updated = await host.handled[0].handler('preferences/update', { searchProvider: 'auto' }, new AbortController().signal)
  assert.deepEqual(updated, { ok: true, value: { searchProvider: 'auto', writable: true, codexDetected: false } })
  const invalid = await host.handled[0].handler('preferences/update', { searchProvider: 'bogus' }, new AbortController().signal)
  assert.equal(invalid.ok, false)
})

// rpc.handle registers the route on Connection's own context, which the
// official row gives no webServer. The plugin hands Connection its own web
// context instead, so the route resolves the server the plugin waited for.
test('the account channel is registered with the plugin’s own web context as its owner', () => {
  const host = fakeContext()
  const registrations = []
  host.ctx.connection.register = (owner, channel, handler, options) => {
    registrations.push({ owner, channel, handler, options })
    return () => {}
  }
  apply(host.ctx)
  assert.equal(host.handled.length, 0)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].owner, host.ctx)
  assert.equal(registrations[0].channel, '/kimi-subscription')
  assert.equal(typeof registrations[0].handler, 'function')
  assert.deepEqual(registrations[0].options, { authority: 'loopback' })
})

test('plugin activates on DSH 0.1.7 settings, which has no register method', async () => {
  const host = fakeContext()
  let stored = 'default'
  const configured = []
  host.ctx.settings = {
    writable: true,
    configure(presentation, owner) { configured.push({ presentation, owner }) },
    async update(ns, patch) {
      assert.equal(ns, 'kimi-subscription')
      stored = patch.searchProvider
    },
  }
  host.ctx.fiber = { entry: { options: { id: 'kimi-subscription' } } }
  apply(host.ctx, { searchProvider: { get: () => stored } })
  const status = await host.handled[0].handler('status', {}, new AbortController().signal)
  assert.deepEqual(status, { ok: true, value: { authenticated: false, provider: PROVIDER } })
  assert.deepEqual(configured, [{ presentation: { auto: false }, owner: host.ctx.fiber }])
  const preference = await host.handled[0].handler('preferences/status', {}, new AbortController().signal)
  assert.equal(preference.value.searchProvider, 'default')
  const updated = await host.handled[0].handler('preferences/update', { searchProvider: 'kimi' }, new AbortController().signal)
  assert.equal(updated.value.searchProvider, 'kimi')
  assert.equal(stored, 'kimi')
})

const TEST_API_KEY = JSON.stringify({ type: 'api_key', key: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS' })

// DSH 0.2.1 asks resolveApiKey before listing and shows nothing for
// MISSING_CREDENTIAL; 0.2.0 lists the catalog without asking. Neither fails.
test('an unconnected subscription never fails the model listing', async () => {
  const host = fakeContext()
  apply(host.ctx)
  const models = await host.registered[0].adapter.listModels(PROVIDER)
  assert.ok(models.every(model => model.provider === PROVIDER))
})

test('a connected subscription lists only Kimi models', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const models = await host.registered[0].adapter.listModels(PROVIDER)
  assert.ok(models.length > 0)
  assert.ok(models.every(model => model.provider === PROVIDER))
})

// Listing succeeds even when model resolution is incompatible with the host.
// Exercise the same resolution step used by DSH's browser model catalog, plus
// call preparation, without opening a stream or reading any credentials. Since
// DSH 0.2.1 the listing itself checks for a credential, so list while connected.
test('every advertised Kimi model resolves and prepares on the real host adapter', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const adapter = host.registered[0].adapter
  const models = await adapter.listModels(PROVIDER)
  assert.ok(models.length > 0)
  host.ctx.credentials.resolve = async () => assert.fail('model metadata must not read credentials')
  for (const model of models) {
    const resolved = await adapter.resolveModel(PROVIDER, model.id)
    assert.equal(resolved.provider, PROVIDER)
    assert.equal(resolved.id, model.id)
    assert.equal(resolved.name, model.name)
    assert.ok(resolved.context.contextWindow > 0)
    const prepared = await adapter.prepareCall(PROVIDER, model.id)
    assert.deepEqual(prepared.model, resolved)
    assert.equal(typeof prepared.stream, 'function')
  }
})

// The adapter hands pi-ai the system prompt and tools beside the messages. If
// the plugin's pi-ai and the adapter's disagree on that context shape, pi-ai
// drops both without an error, and Kimi then answers every turn without tools.
// A desktop install shadowed by a stale local copy ran exactly that pairing.
test('a Kimi request through the host adapter carries the system prompt and tools', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const adapter = host.registered[0].adapter
  const tool = {
    name: 'bash',
    description: 'Run a shell command.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  }
  const requests = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'offline test' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const stream = adapter.stream({
      provider: PROVIDER,
      model: 'k3.1-pro',
      system: 'Answer as the offline test agent.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Is the repository up to date?' }] }],
      tools: [tool],
    })
    // The canned 400 ends the stream; only the request that left matters here.
    await (async () => { for await (const _ of stream); })().catch(() => {})
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(requests.length, 1)
  const { url, body } = requests[0]
  assert.ok(url.startsWith(kimiModelUrl()), url)
  assert.equal(body.model, 'k3.1-pro')
  assert.deepEqual(systemPromptsOf(body), ['Answer as the offline test agent.'])
  assert.deepEqual(toolsOf(body), [[tool.name, tool.description, tool.parameters]])
})

// Kimi rejects requests that turn thinking off on these models. With no
// effort chosen, Kimi applies the model default (high).
test('the host adapter offers K3.2 Flash and K3.1 Pro with low, high, and max effort only', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const adapter = host.registered[0].adapter
  const models = await adapter.listModels(PROVIDER)
  const expected = [
    ['k3.2-flash', 'Kimi K3.2 Flash'],
    ['k3.1-pro', 'Kimi K3.1 Pro'],
    ['k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed'],
  ]
  assert.deepEqual(models.slice(0, expected.length).map(model => [model.id, model.name]), expected)
  for (const [id] of expected) {
    const resolved = await adapter.resolveModel(PROVIDER, id)
    assert.equal(resolved.context.contextWindow, 1048576)
    assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'high', 'max'])
    assert.equal(resolved.reasoning.defaultEffort, undefined)
  }
})

// DSH resolves every listed model through LlmRuntime before the model picker
// shows the group, and one model it rejects hides every Kimi model. Run the
// catalog through that validator instead of restating its rules here.
test('DSH validates the metadata of every Kimi subscription model', async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.plugin(LlmRuntime)
  const llm = root.get('llm')
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  llm.registerAdapter([PROVIDER], host.registered[0].adapter)
  const resolved = []
  for (const { id } of await llm.listModels(PROVIDER)) resolved.push(await llm.resolveModelInfo(PROVIDER, id))
  assert.deepEqual(resolved.map(model => [model.id, model.reasoning?.efforts.map(effort => effort.id)]), [
    ['k3.2-flash', ['low', 'high', 'max']],
    ['k3.1-pro', ['low', 'high', 'max']],
    ['k3.1-pro-highspeed', ['low', 'high', 'max']],
    ['k3', ['low', 'high', 'max']],
    ['k3-256k', ['low', 'high', 'max']],
    ['kimi-for-coding', ['low', 'high', 'max']],
    ['kimi-for-coding-highspeed', undefined],
  ])
})

// K2.7 Code Highspeed always thinks and takes no effort level, and Kimi serves
// a request that disables thinking with K2.8 Preview instead. The picker then
// shows no Effort row for it, and the request leaves thinking to Kimi.
test('the host adapter offers K2.7 Code Highspeed with the default effort only', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const adapter = host.registered[0].adapter
  const resolved = await adapter.resolveModel(PROVIDER, 'kimi-for-coding-highspeed')
  assert.equal(resolved.name, 'Kimi K2.7 Code Highspeed')
  assert.equal(resolved.context.contextWindow, 262144)
  assert.equal(resolved.reasoning, undefined)

  const requests = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'offline test' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Is the repository up to date?' }] }]
  try {
    const stream = adapter.stream({ provider: PROVIDER, model: 'kimi-for-coding-highspeed', messages })
    await (async () => { for await (const _ of stream); })().catch(() => {})
    // A conversation that picked a level for this model before is refused
    // before any request leaves, so it cannot be served by another model.
    await assert.rejects(
      async () => { for await (const _ of adapter.stream({ provider: PROVIDER, model: 'kimi-for-coding-highspeed', messages, reasoningEffort: 'high' })); },
      error => error.code === 'UNSUPPORTED_REASONING_EFFORT',
    )
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(requests.length, 1)
  const { url, body } = requests[0]
  assert.ok(url.startsWith(kimiModelUrl()), url)
  assert.equal(body.model, 'kimi-for-coding-highspeed')
  assert.deepEqual(sentThinking(body), [])
})

// Kimi answers an overloaded engine with HTTP 429. The host must read that as
// a rate limit it retries, not as an exhausted quota, which it reports at once.
test('Kimi\'s overloaded engine reaches the host as a retryable rate limit', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const adapter = host.registered[0].adapter
  let requests = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    requests++
    return new Response(JSON.stringify({ error: { type: 'rate_limit_error', message: 'The engine is currently overloaded, please try again later' } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    })
  }
  const chunks = []
  try {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'Is the repository up to date?' }] }]
    for await (const chunk of adapter.stream({ provider: PROVIDER, model: 'kimi-for-coding', messages })) chunks.push(chunk)
  } finally {
    globalThis.fetch = realFetch
  }
  // One request per attempt: the retries belong to the host, under this policy.
  assert.equal(requests, 1)
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'RATE_LIMIT')
  assert.match(finish.reason.failure.message, /engine is currently overloaded/u)
  const policy = adapter.providerRetryPolicy(PROVIDER)
  assert.ok(policy.retryableCodes.includes('RATE_LIMIT'))
  assert.equal(policy.maxRetries, 5)
})

/** One request header, whatever shape the caller passed the headers in. */
function headerOf(init, name) {
  const headers = init?.headers
  if (headers === undefined) return undefined
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const entries = Array.isArray(headers) ? headers : Object.entries(headers)
  return entries.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}

/** Answer every Kimi endpoint offline and record where each request went. */
function recordKimiRequests() {
  const requests = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    requests.push({ url, init, authorization: headerOf(init, 'authorization') })
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/api/oauth/token')) return reply({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 900 })
    if (url.endsWith('/v1/usages')) return reply({ usage: { used: '1', limit: '10' } })
    if (url.endsWith('/v1/search')) return reply({ search_results: [{ url: 'https://example.com/a', title: 'A' }] })
    return reply({ type: 'error', error: { type: 'invalid_request_error', message: 'offline test' } }, 400)
  }
  return { requests, restore: () => { globalThis.fetch = realFetch } }
}

const drain = async stream => { for await (const _ of stream); }
const question = [{ role: 'user', content: [{ type: 'text', text: 'Is the repository up to date?' }] }]

test('the adapter supplies the host image limits for a screenshot', () => {
  const host = fakeContext()
  apply(host.ctx)
  const { adapter } = host.registered[0]
  const screenshot = { width: 726, height: 1286, mediaType: 'image/png', bytes: 1024 * 1024 }
  const target = adapter.imageRequestTarget(PROVIDER, 'k3.1-pro', screenshot)
  // 0.2.3 and later reserve 1/20 of the 20 MiB request budget including base64 overhead.
  const limits = ['dsh-0.2.3', 'dsh-0.3.0', 'dsh-0.3.0-rc.5', 'dsh-0.4.0'].includes(process.env.DSH_KIMI_TEST_HOST)
    ? { maxImageBytes: 768 * 1024, imageTargetBytes: 768 * 1024 }
    : { maxBytes: 1024 * 1024 }
  assert.deepEqual(target, { width: 726, height: 1286, ...limits })
  if (process.env.DSH_KIMI_TEST_HOST === 'dsh-0.4.0') {
    // The 0.4 adapter also honors the Kimi catalog's 2000-pixel edge limit,
    // even when a tall screenshot fits the total pixel budget.
    const tall = { ...screenshot, width: 800, height: 4000 }
    assert.deepEqual(adapter.imageRequestTarget(PROVIDER, 'k3.2-flash', tall), { width: 400, height: 2000, ...limits })
  }
})

async function imageHost(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const attachments = new LocalAttachmentStore(ctx, { dshHome: testHome })
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const attachment = await attachments.saveImage({ data, mediaType: 'image/png' })
  const host = fakeContext(attachments)
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const recorder = recordKimiRequests()
  t.after(recorder.restore)
  return { adapter: host.registered[0].adapter, attachments, attachment, requests: recorder.requests }
}

test('K3.2 Flash accepts an image and rejects Off before sending a request', async t => {
  const { adapter, attachment, requests } = await imageHost(t)
  const call = {
    provider: PROVIDER,
    model: 'k3.2-flash',
    messages: [{ role: 'user', content: [{ type: 'image', attachment }] }],
  }
  await assert.rejects(drain(adapter.stream({ ...call, reasoningEffort: 'off' })), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  assert.equal(requests.length, 0)
  await drain(adapter.stream(call))
  assert.equal(requests.length, 1)
  const { url, init } = requests[0]
  assert.ok(url.startsWith(kimiModelUrl()))
  const body = JSON.parse(init.body)
  assert.equal(body.model, 'k3.2-flash')
  assert.deepEqual(sentThinking(body), [])
  assert.match(init.body, /image\/(png|jpeg|webp)/u)
})

// #8: a tool's image is projected again on every turn that retains it.
test('a read_image result reaches Kimi again on the next text turn', async t => {
  const { adapter, attachments, attachment, requests } = await imageHost(t)
  const model = 'k3.1-pro'
  const history = [
    ...question,
    { role: 'assistant', source: { kind: 'model', provider: PROVIDER, model },
      content: [{ type: 'tool-call', id: 'call1', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call1', content: [{ type: 'image', attachment }] },
  ]
  const followUp = { role: 'user', content: [{ type: 'text', text: 'What did you see?' }] }
  for (const messages of [history, [...history, followUp]]) {
    await drain(adapter.stream({ provider: PROVIDER, model, messages }))
  }
  assert.equal(requests.length, 2)
  // The local attachment store may transcode the PNG before sending it.
  const target = adapter.imageRequestTarget(PROVIDER, model, attachment)
  const projected = await attachments.readImageRequest(attachment, target)
  const encoded = Buffer.from(projected.data).toString('base64')
  for (const { url, init } of requests) {
    assert.ok(url.startsWith(kimiModelUrl()))
    assert.ok(init.body.includes(encoded), 'request must contain the projected tool image')
  }
  assert.ok(requests[1].init.body.includes('What did you see?'))
})

test('hosts with image count limits ask to offload ten images above fifty', async t => {
  const { adapter, attachment, requests } = await imageHost(t)
  const send = count => drain(adapter.stream({
    provider: PROVIDER,
    model: 'k3.1-pro',
    messages: [{ role: 'user', content: Array.from({ length: count }, () => ({ type: 'image', attachment })) }],
  }))
  await send(50)
  assert.equal(requests.length, 1)
  if (process.env.DSH_KIMI_TEST_HOST === 'dsh-0.2.1') {
    // This adapter enforces only the total byte limit.
    await send(51)
    assert.equal(requests.length, 2)
    return
  }
  await assert.rejects(send(51), error => error.code === 'IMAGE_OFFLOAD_REQUIRED' && error.failure.offloadImages === 10)
  assert.equal(requests.length, 1)
})

// Kimi Code's international site has its own API host. A key connected there
// must reach it for every request, not only the model call.
test('an international API key sends model, usage, and search requests to kimi.ai', async () => {
  const host = fakeContext()
  apply(host.ctx)
  const handler = host.handled[0].handler
  const signal = new AbortController().signal
  const saved = await handler('api-key/set', { apiKey: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS', region: 'global' }, signal)
  assert.deepEqual(saved.value, { authenticated: true, provider: PROVIDER, method: 'api-key', region: 'global' })
  const recorder = recordKimiRequests()
  try {
    await drain(host.registered[0].adapter.stream({ provider: PROVIDER, model: 'kimi-for-coding', messages: question })).catch(() => {})
    const usage = await handler('usage', { force: true }, signal)
    assert.equal(usage.ok, true)
    assert.equal(usage.value.summary.used, 1)
    const search = await host.searchProviders.find(provider => provider.id === 'kimi-subscription').search({ query: 'kimi' })
    assert.equal(search.sources.length, 1)
  } finally {
    recorder.restore()
  }
  assert.deepEqual(recorder.requests.map(request => new URL(request.url).origin + new URL(request.url).pathname), [
    kimiModelUrl('https://api.kimi.ai'),
    'https://api.kimi.ai/coding/v1/usages',
    'https://api.kimi.ai/coding/v1/search',
  ])
  // The model call carries the stored key although the adapter no longer
  // passes it as a request override.
  assert.equal(apiKeyOf(recorder.requests[0].init), 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS')
  assert.equal(recorder.requests[1].authorization, 'Bearer FAKE_SUBSCRIPTION_KEY_FOR_TESTS')
})

test('an international sign-in refreshes on auth.kimi.ai and calls kimi.ai', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, JSON.stringify({
    type: 'oauth',
    access: 'expired-access',
    refresh: 'stale-refresh',
    expires: Date.now() - 1000,
    region: 'global',
  }))
  apply(host.ctx)
  const status = await host.handled[0].handler('status', {}, new AbortController().signal)
  assert.equal(status.value.region, 'global')
  const recorder = recordKimiRequests()
  try {
    await drain(host.registered[0].adapter.stream({ provider: PROVIDER, model: 'kimi-for-coding', messages: question })).catch(() => {})
  } finally {
    recorder.restore()
  }
  assert.deepEqual(recorder.requests.map(request => request.url.replace(/\?.*$/u, '')), [
    'https://auth.kimi.ai/api/oauth/token',
    kimiModelUrl('https://api.kimi.ai'),
  ])
  assert.equal(recorder.requests[1].authorization, 'Bearer fresh-access')
  // The refreshed token stays with the region that issued it.
  const stored = JSON.parse((await host.ctx.credentials.resolve()).value)
  assert.equal(stored.access, 'fresh-access')
  assert.equal(stored.region, 'global')
})

test('a key connected before regions existed still calls the mainland-China site', async () => {
  const host = fakeContext()
  await host.ctx.credentials.set(undefined, TEST_API_KEY)
  apply(host.ctx)
  const status = await host.handled[0].handler('status', {}, new AbortController().signal)
  assert.equal(status.value.region, 'mainland-cn')
  const recorder = recordKimiRequests()
  try {
    await drain(host.registered[0].adapter.stream({ provider: PROVIDER, model: 'kimi-for-coding', messages: question })).catch(() => {})
    await host.handled[0].handler('usage', { force: true }, new AbortController().signal)
  } finally {
    recorder.restore()
  }
  assert.deepEqual(recorder.requests.map(request => request.url.replace(/\?.*$/u, '')), [
    kimiModelUrl('https://api.kimi.com'),
    'https://api.kimi.com/coding/v1/usages',
  ])
})
