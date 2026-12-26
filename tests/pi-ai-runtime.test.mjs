import assert from 'node:assert/strict'
import test from 'node:test'

import { kimiCodingProvider } from '@earendil-works/pi-ai/providers/kimi-coding'

import { DISPLAY_NAME, PROVIDER } from '../src/constants.js'
import {
  createKimiSubscriptionProvider,
  explainKimiModelEntitlement,
  guardKimiStreamAuthRejection,
  withAdditionalK3Models,
} from '../src/pi-ai-runtime.js'
import { effortOf, KIMI_API, KIMI_CATALOG_BASE_URL, kimiBaseUrl, kimiModelUrl, thinkingFieldsOf } from './support/kimi-protocol.mjs'

// Thinking fields a request body sent, by name; empty when it sent none.
const sentThinking = body => Object.entries(thinkingFieldsOf(body)).filter(([, value]) => value !== undefined)

const LOW_HIGH_MAX = {
  off: null,
  minimal: null,
  low: 'low',
  medium: null,
  high: 'high',
  xhigh: null,
  max: 'max',
}

test('provider keeps Kimi Code protocol behavior under a distinct DSH route', () => {
  const provider = createKimiSubscriptionProvider()
  assert.equal(provider.id, PROVIDER)
  assert.equal(provider.name, DISPLAY_NAME)
  assert.equal(provider.baseUrl, KIMI_CATALOG_BASE_URL)
  assert.ok(provider.auth.oauth)
  assert.ok(provider.auth.apiKey)
  const models = provider.getModels()
  assert.ok(models.length >= 1)
  assert.ok(models.some(model => model.id === 'k3' || model.id === 'kimi-for-coding'))
  assert.ok(models.every(model => model.provider === PROVIDER))
  assert.ok(models.every(model => model.api === KIMI_API))
})

test('kimi-for-coding carries K2.8 Preview metadata', () => {
  const provider = createKimiSubscriptionProvider()
  const model = provider.getModels().find(entry => entry.id === 'kimi-for-coding')
  assert.ok(model)
  assert.equal(model.name, 'Kimi K2.8 Preview')
  assert.equal(model.contextWindow, 1048576)
  assert.deepEqual(model.thinkingLevelMap, LOW_HIGH_MAX)
})

// https://www.kimi.com/code/docs/kimi-code/models.html lists these seven IDs,
// in this order, with these model versions and context windows. The Open
// Platform's IDs (`kimi-k3.1-pro`, `kimi-k2.7-code-highspeed`, ...) are not
// Kimi Code's: Kimi Code serves an ID outside its table with K2.8 Preview
// without thinking.
test('the model list follows Kimi Code model documentation', () => {
  const models = createKimiSubscriptionProvider().getModels()
  assert.deepEqual(models.map(model => [model.id, model.name, model.contextWindow]), [
    ['k3.2-flash', 'Kimi K3.2 Flash', 1048576],
    ['k3.1-pro', 'Kimi K3.1 Pro', 1048576],
    ['k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed', 1048576],
    ['k3', 'Kimi K3', 1048576],
    ['k3-256k', 'Kimi K3-256K', 262144],
    ['kimi-for-coding', 'Kimi K2.8 Preview', 1048576],
    ['kimi-for-coding-highspeed', 'Kimi K2.7 Code Highspeed', 262144],
  ])
})

// Kimi Code serves a request that disables thinking on K2.7 Code Highspeed
// with K2.8 Preview without thinking, and this model takes no effort level.
test('K2.7 Code Highspeed offers no thinking level and never disables thinking', async () => {
  const provider = createKimiSubscriptionProvider()
  const model = provider.getModels().find(entry => entry.id === 'kimi-for-coding-highspeed')
  // No selectable effort capability; the backend still always thinks.
  assert.equal(model.reasoning, false)
  assert.deepEqual(model.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  })
  const requests = []
  const fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'offline test' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }
  const context = { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }
  const options = { apiKey: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS', fetch, maxRetries: 0 }
  for (const reasoning of [undefined, 'off', 'high', 'max']) {
    const events = []
    for await (const event of provider.streamSimple(model, context, { ...options, reasoning })) events.push(event)
    assert.equal(events.at(-1).type, 'error')
  }
  assert.equal(requests.length, 4)
  for (const { url, body } of requests) {
    assert.ok(url.startsWith(kimiModelUrl()), url)
    assert.equal(body.model, 'kimi-for-coding-highspeed')
    // Even forced pi-ai options cannot disable the backend's thinking.
    assert.deepEqual(sentThinking(body), [])
  }
})

const additionalK3Ids = ['k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed']

test('K3.2 Flash and K3.1 Pro share the installed Kimi Code protocol and require thinking', () => {
  const models = createKimiSubscriptionProvider().getModels()
  // pi-ai 1.11 (DSH 0.3) lists K3.1 Pro and K3.1 Pro Highspeed itself; the
  // plugin keeps those upstream entries and only synthesizes the missing ones.
  const upstream = new Map(kimiCodingProvider().getModels().map(model => [model.id, model]))
  const ids = models.map(model => model.id)
  assert.equal(new Set(ids).size, ids.length, 'model ids must be unique')
  const k3 = models.find(model => model.id === 'k3')
  for (const id of additionalK3Ids) {
    const model = models.find(entry => entry.id === id)
    assert.equal(model.provider, PROVIDER)
    assert.equal(model.contextWindow, 1048576)
    assert.deepEqual(model.thinkingLevelMap, LOW_HIGH_MAX)
    assert.equal(model.reasoning, true)
    assert.deepEqual(model.cost, upstream.has(id) ? upstream.get(id).cost : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
    // The wire protocol, endpoint, and limits are k3's.
    assert.equal(model.api, k3.api)
    assert.equal(model.baseUrl, k3.baseUrl)
    assert.deepEqual(model.compat, k3.compat)
    assert.deepEqual(model.input, ['text', 'image'])
    assert.equal(model.maxTokens, k3.maxTokens)
  }
})

test('missing K3 models are filled in document order without replacing upstream entries', () => {
  const k3 = { id: 'k3', name: 'Kimi K3', api: 'anthropic-messages', contextWindow: 1048576 }
  const upstream = { id: 'k3.1-pro', name: 'Upstream K3.1 Pro', api: 'anthropic-messages', contextWindow: 1048576 }
  const merged = withAdditionalK3Models([upstream, k3])
  assert.deepEqual(merged.map(model => model.id), [...additionalK3Ids, 'k3'])
  assert.equal(merged[1], upstream)
  assert.equal(merged[2].name, 'Kimi K3.1 Pro Highspeed')

  const flash = { ...k3, id: 'k3.2-flash', name: 'Upstream Flash' }
  const supplied = withAdditionalK3Models([flash, k3])
  assert.deepEqual(supplied.map(model => model.id), [...additionalK3Ids, 'k3'])
  assert.equal(supplied[0], flash)

  // Without k3 there is no Kimi Code protocol entry to start from.
  const legacy = [{ id: 'kimi-for-coding' }]
  assert.equal(withAdditionalK3Models(legacy), legacy)
})

test('K3.2 Flash and K3.1 Pro requests keep their IDs and send only the chosen effort', async () => {
  const provider = createKimiSubscriptionProvider()
  const requests = []
  const fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'offline test' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }
  const context = { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }
  const options = { apiKey: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS', fetch, maxRetries: 0 }
  for (const id of additionalK3Ids) {
    const model = provider.getModels().find(entry => entry.id === id)
    for (const reasoning of [undefined, 'low', 'high', 'max']) {
      const events = []
      for await (const event of provider.streamSimple(model, context, { ...options, reasoning })) events.push(event)
      assert.equal(events.at(-1).type, 'error')
      assert.equal(requests.length, 1)
      const { url, body } = requests.pop()
      assert.ok(url.startsWith(kimiModelUrl()), url)
      assert.equal(body.model, id)
      if (reasoning === undefined) assert.deepEqual(sentThinking(body), [])
      else assert.equal(effortOf(body), reasoning)
    }
  }
})

async function* failingStream(error) { throw error }
async function* failAfterChunk(error) { yield { type: 'chunk' }; throw error }
async function* okStream() { yield { type: 'chunk' } }

test('stream guard marks a pre-chunk 401 and stays silent otherwise', async () => {
  let marks = 0
  const onAuthRejected = () => { marks += 1 }
  const authError = new Error('401 {"error":{"message":"The API Key appears to be invalid or may have expired.","type":"invalid_authentication_error"}}')

  const guarded = guardKimiStreamAuthRejection(failingStream(authError), onAuthRejected)
  await assert.rejects(() => guarded[Symbol.asyncIterator]().next(), /401/u)
  assert.equal(marks, 1)

  // The same error after a produced chunk is not an auth rejection of a fresh request.
  marks = 0
  const late = guardKimiStreamAuthRejection(failAfterChunk(authError), onAuthRejected)
  const iterator = late[Symbol.asyncIterator]()
  await iterator.next()
  await assert.rejects(() => iterator.next(), /401/u)
  assert.equal(marks, 0)

  // Non-auth failures never mark the token.
  marks = 0
  const other = guardKimiStreamAuthRejection(failingStream(new Error('500 {"error":{"message":"upstream"}}')), onAuthRejected)
  await assert.rejects(() => other[Symbol.asyncIterator]().next(), /500/u)
  assert.equal(marks, 0)

  // Ancillary stream members such as .result() survive the proxy.
  const stream = okStream()
  stream.result = async () => 'done'
  const wrapped = guardKimiStreamAuthRejection(stream, onAuthRejected)
  assert.equal(await wrapped.result(), 'done')
  const chunks = []
  for await (const chunk of wrapped) chunks.push(chunk)
  assert.deepEqual(chunks, [{ type: 'chunk' }])
})

// The host classifies a failure by matching the provider text: any 401 or 403
// becomes AUTH, and its chat surface then prints a fixed "API key is invalid".
// A replacement sentence is only useful if none of those patterns match it, so
// this mirrors the host's own categories.
const HOST_FAILURE_PATTERNS = [
  /\b(?:401|403)\b/u,
  /\b(?:400|413|429)\b|\b5\d\d\b/u,
  /quota|rate.?limit|invalid.?request|time(?:d)?\s*out|timeout/iu,
  /network|connection|socket|fetch|ECONN[A-Z]+/iu,
  /stream ended (?:before|without)/iu,
]

const kimiPlanRejection = model =>
  `401 {"error":{"type":"authentication_error","message":"Your current subscription does not have access to ${model}.`
  + '  Upgrade to higher-tier Kimi Code plans. Upgrade: Upgrade: https://www.kimi.com/code?from=server_highspeed_error#pricing"},"type":"error"}'

test('a plan rejection is explained instead of being read as an invalid key', () => {
  const explained = explainKimiModelEntitlement(kimiPlanRejection('k3'))
  assert.ok(explained)
  assert.match(explained, /k3/u)
  assert.match(explained, /kimi-for-coding/u)
  for (const pattern of HOST_FAILURE_PATTERNS) {
    assert.doesNotMatch(explained, pattern, `the replacement must not match ${String(pattern)}`)
  }
  // A dotted ID is named whole, without the period that ends Kimi's sentence.
  const highspeed = explainKimiModelEntitlement(kimiPlanRejection('k3.1-pro-highspeed'))
  assert.match(highspeed, /「k3\.1-pro-highspeed」/u)
  assert.match(highspeed, /"k3\.1-pro-highspeed";/u)
})

test('a plan rejection from the international site is explained too', () => {
  // The international site links its upgrade page on kimi.ai.
  const generic = explainKimiModelEntitlement('401 {"error":{"message":"Upgrade: https://www.kimi.ai/code?from=server_highspeed_error#pricing"}}')
  assert.ok(generic)
  assert.match(generic, /本次请求的模型/u)
  for (const pattern of HOST_FAILURE_PATTERNS) assert.doesNotMatch(generic, pattern)
})

test('a stored API key names the base URL of its region', async () => {
  const provider = createKimiSubscriptionProvider()
  const resolve = credential => provider.auth.apiKey.resolve({
    ctx: { env: async () => undefined, fileExists: async () => false },
    credential,
    signal: new AbortController().signal,
  })
  const international = await resolve({ type: 'api_key', key: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS', region: 'global' })
  assert.deepEqual(international.auth, { apiKey: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS', baseUrl: kimiBaseUrl('https://api.kimi.ai') })
  const legacy = await resolve({ type: 'api_key', key: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS' })
  assert.deepEqual(legacy.auth, { apiKey: 'FAKE_SUBSCRIPTION_KEY_FOR_TESTS', baseUrl: kimiBaseUrl('https://api.kimi.com') })
  // No stored key and no ambient one: nothing to resolve.
  assert.equal(await resolve(undefined), undefined)
  // pi-ai's own API-key auth keeps its name and login.
  assert.equal(provider.auth.apiKey.name, 'Kimi API key')
  assert.equal(typeof provider.auth.apiKey.login, 'function')
})

test('only a plan rejection is rewritten', () => {
  assert.equal(explainKimiModelEntitlement(undefined), undefined)
  assert.equal(explainKimiModelEntitlement(''), undefined)
  assert.equal(explainKimiModelEntitlement('500 {"error":{"message":"upstream"}}'), undefined)
  assert.equal(explainKimiModelEntitlement('401 {"error":{"message":"The API Key appears to be invalid."}}'), undefined)
  // Kimi's tier wording alone, without naming a model, still explains the limit.
  const generic = explainKimiModelEntitlement('401 {"error":{"message":"Upgrade to higher-tier Kimi Code plans."}}')
  assert.ok(generic)
  assert.match(generic, /本次请求的模型/u)
  for (const pattern of HOST_FAILURE_PATTERNS) assert.doesNotMatch(generic, pattern)
})

test('the stream guard rewrites a plan rejection in the terminal event only', async () => {
  const rejection = kimiPlanRejection('k3')
  async function* planLimited() {
    yield { type: 'chunk' }
    yield { type: 'error', reason: 'error', error: { stopReason: 'error', errorMessage: rejection } }
  }
  const events = []
  for await (const event of guardKimiStreamAuthRejection(planLimited())) events.push(event)
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], { type: 'chunk' })
  assert.notEqual(events[1].error.errorMessage, rejection)
  assert.match(events[1].error.errorMessage, /k3/u)
  for (const pattern of HOST_FAILURE_PATTERNS) assert.doesNotMatch(events[1].error.errorMessage, pattern)
  // Everything else about the event and its carrier is preserved.
  assert.equal(events[1].reason, 'error')
  assert.equal(events[1].error.stopReason, 'error')

  async function* otherFailure() {
    yield { type: 'error', reason: 'error', error: { errorMessage: '500 upstream' } }
  }
  for await (const event of guardKimiStreamAuthRejection(otherFailure())) {
    assert.equal(event.error.errorMessage, '500 upstream')
  }

  // A success event carries its assistant message under `message`.
  async function* planLimitedDone() {
    yield { type: 'done', reason: 'error', message: { stopReason: 'error', errorMessage: rejection } }
  }
  for await (const event of guardKimiStreamAuthRejection(planLimitedDone())) {
    assert.match(event.message.errorMessage, /k3/u)
  }
})
