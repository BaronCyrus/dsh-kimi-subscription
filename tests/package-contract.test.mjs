import assert from 'node:assert/strict'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import semver from 'semver'

const text = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

/** The pi-ai directory Node resolves from a file, the way the host loads it. */
const piAiDirectory = from => realpathSync(createRequire(from).resolve.paths('@earendil-works/pi-ai')
  .map(path => join(path, '@earendil-works', 'pi-ai'))
  .find(path => existsSync(join(path, 'package.json'))))

/** The package directory that holds a resolved module file. */
const packageDirectory = file => {
  let directory = dirname(file)
  while (!existsSync(join(directory, 'package.json'))) directory = dirname(directory)
  return realpathSync(directory)
}

/** The desktop installer's gate: every dsh peer must satisfy the runtime. */
const incompatiblePeers = (manifest, runtime) => Object.entries(manifest.peerDependencies)
  .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
  .filter(([, range]) => !semver.satisfies(runtime, range, { includePrerelease: true }))
  .map(([name]) => name)

test('bundle contributes one host row and one DSH client module', async () => {
  const [manifestText, patch, build] = await Promise.all([
    text('package.json'),
    text('cordis.patch.yml'),
    text('tsdown.config.mjs'),
  ])
  const manifest = JSON.parse(manifestText)
  assert.equal(manifest.name, 'dsh-kimi-subscription')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-model-selection'))
  assert.equal(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-runtime'), false)
  // The desktop installer and profile startup both reject a plugin unless every
  // @deepseek-ai/dsh-* peer satisfies the running runtime, prereleases included.
  // A literal enumeration that names only already-released versions silently
  // drops the plugin on the next host bump, which is why these ranges must span
  // whole minor lines rather than list the versions seen so far. The 0.1-only
  // upper bound did exactly that when the desktop app moved to 0.2.0-rc.1: the
  // gate disabled the entire bundle. Keep the declared range, the recorded
  // acceptance range, and the versions proven to mount in step.
  assert.deepEqual(incompatiblePeers(manifest, '0.1.7-rc.2'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.1.5-alpha.2'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.1.1-rc.2'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.2.0-rc.1'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.2.0-rc.2'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.2.1-rc.1'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.2.1-rc.5'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.2.2-rc.1'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.2.3-alpha.2'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.3.0-rc.4'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.3.0-rc.5'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.4.0-rc.1'), [])
  assert.deepEqual(incompatiblePeers(manifest, '0.4.0'), [])
  for (const version of ['18.3.1', '19.3.1']) {
    assert.ok(semver.satisfies(version, manifest.peerDependencies.react), `React ${version}`)
  }
  // Keep the next minor line out of the range, including its prereleases.
  assert.notDeepEqual(incompatiblePeers(manifest, '0.5.0-alpha.1'), [])
  const compatibility = JSON.parse(await text('compatibility.json'))
  // One range governs every host peer, and the recorded acceptance range must
  // name it, so the metadata cannot drift away from what the gate reads.
  for (const peerRange of Object.entries(manifest.peerDependencies)
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    .map(([, range]) => range)) {
    assert.equal(peerRange, compatibility.acceptedRuntimeRange)
  }
  assert.ok(compatibility.supported.includes(compatibility.latestTested))
  assert.ok(semver.satisfies(compatibility.latestTested, compatibility.acceptedRuntimeRange, { includePrerelease: true }))
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-client-runtime'], undefined)
  assert.match(patch, /id:\s*kimi-subscription/u)
  assert.match(patch, /name:\s*['"]dsh-kimi-subscription['"]/u)
  assert.match(build, /window\.__ModuleLoader__\.load/u)
})

if (process.env.DSH_KIMI_TEST_HOST === 'dsh-0.4.0') {
  test('DSH 0.4 app-boot accepts the plugin without a compatibility exemption', async () => {
    const { evaluatePluginCompatibility, getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot')
    const manifest = JSON.parse(await text('package.json'))
    assert.equal(getDshRuntimeVersion(), '0.4.0-rc.1')
    assert.equal(evaluatePluginCompatibility(manifest), undefined)
    assert.equal(evaluatePluginCompatibility(manifest, {}, '0.5.0-rc.1').exempted, false)
  })
}

test('host owns its OAuth so no credential depends on transport decoding', async () => {
  const [runtime, oauth] = await Promise.all([text('src/pi-ai-runtime.js'), text('src/kimi-oauth.js')])
  // pi-ai's Kimi OAuth uses the ambient fetch, whose response encoding the host
  // may not control; the plugin issues those two requests itself instead.
  assert.match(runtime, /createKimiOAuth/u)
  assert.doesNotMatch(runtime, /base\.auth\.oauth/u)
  assert.match(oauth, /accept-encoding/u)
  assert.match(oauth, /'identity'/u)
  assert.match(oauth, /classifyKimiOAuthFailure/u)
})

test('client renders a localized reason for every classified sign-in failure', async () => {
  const [client, oauth] = await Promise.all([text('src/client.jsx'), text('src/kimi-oauth.js')])
  const reasons = [...oauth.matchAll(/'oauth\/[a-z-]+': '([a-z]+)'/gu)].map(match => match[1])
  assert.ok(reasons.includes('denied'))
  for (const reason of reasons) {
    // An aborted sign-in is rendered as the cancelled phase, not as a failure.
    if (reason === 'aborted') continue
    assert.match(client, new RegExp(`${reason}: 'failed`, 'u'), `client has no copy for the ${reason} reason`)
  }
})

test('client registers a removable settings section and never stores credentials', async () => {
  const source = await text('src/client.jsx')
  assert.match(source, /slots\.inject\(['"]settings\.section['"]/u)
  assert.match(source, /slots\.inject\(['"]conversation\.input\.right['"]/u)
  assert.match(source, /id:\s*['"]kimi-subscription['"]/u)
  assert.match(source, /id:\s*['"]kimi-subscription-usage['"]/u)
  assert.match(source, /Kimi subscription/u)
  assert.match(source, /login\/start/u)
  assert.match(source, /api-key\/set/u)
  assert.match(source, /call\(['"]usage['"]/u)
  assert.match(source, /call\(['"]plugin\/version['"]/u)
  assert.match(source, /call\(['"]plugin\/update['"]/u)
  assert.match(source, /remainingPercent/u)
  assert.doesNotMatch(source, /localStorage|sessionStorage|accessToken|refreshToken/u)
})

test('client reports an update pnpm still holds back as a wait, not as a failure or a success', async () => {
  const source = await text('src/client.jsx')
  for (const [key, placeholders] of [['versionCooling', ['{version}']], ['versionCoolingUntil', ['{version}', '{time}']]]) {
    const copies = [...source.matchAll(new RegExp(`^  ${key}: '([^']*)',$`, 'gmu'))].map(match => match[1])
    assert.equal(copies.length, 2, `expected Chinese and English copy for ${key}`)
    for (const copy of copies) for (const placeholder of placeholders) assert.ok(copy.includes(placeholder), `${key} lacks ${placeholder}`)
  }
  // The pending answer is checked before anything reads it as installed.
  assert.match(source, /if \(value\?\.pending === true\) \{\s*setPending\(value\)\s*return\s*\}\s*setUpdated\(value\)/u)
  assert.match(source, /<p className="kimiSubscriptionHint" role="status">\{typeof pending\.availableAt === 'number'/u)
})

test('client keeps usage reset time readable in light and dark themes', async () => {
  const source = await text('src/client.jsx')
  const resetRule = source.match(/\.kimiUsageReset\{[^}]*\}/u)
  assert.ok(resetRule, 'expected a .kimiUsageReset style rule')
  assert.match(resetRule[0], /color:var\(--dsw-alias-label-tertiary\)/u)
  assert.doesNotMatch(resetRule[0], /label-dimmed/u)
})

// DeepSeek Harness.app ships one pi-ai, which its llm-pi-ai adapter and this
// plugin both load. Each host baseline must pair them the same way: the
// 0.2.0-rc.1 adapter on pi-ai 0.85.1 beside the plugin's 0.87.1 dropped every
// system prompt and tool from Kimi requests, and no test failed. This runs
// against whichever host the suite runs on.
test('the host baseline loads one pi-ai for the host adapter and the plugin', async () => {
  const adapterManifest = realpathSync(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai/package.json')))
  // The tests and the plugin's source resolve pi-ai the same way.
  const plugin = packageDirectory(fileURLToPath(import.meta.resolve('@earendil-works/pi-ai')))
  assert.equal(piAiDirectory(adapterManifest), plugin)
  const { version: host } = JSON.parse(await readFile(adapterManifest, 'utf8'))
  const line = `${semver.major(host)}.${semver.minor(host)}.${semver.patch(host)}`
  const installed = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'))
  // The published rc.4 fixture and the rc.5 desktop app use different pi-ai versions.
  const { piAi } = JSON.parse(await text('compatibility.json'))
  assert.equal(installed.version, piAi[host] ?? piAi[line])
  const { peerDependencies } = JSON.parse(await text('package.json'))
  assert.ok(semver.satisfies(installed.version, peerDependencies[installed.name]),
    `pi-ai ${installed.version} on DSH ${host} must be accepted by the plugin`)
})

// The extra runs under tests/hosts must reach the packages they name.
test('the suite runs on the host packages it names', async () => {
  const host = process.env.DSH_KIMI_TEST_HOST
  const manifest = JSON.parse(await text(host === undefined ? 'package.json' : `tests/hosts/${host}/package.json`))
  const { peerDependencies } = JSON.parse(await text('package.json'))
  for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-attachment-local', '@deepseek-ai/dsh-llm-pi-ai', '@earendil-works/pi-ai']) {
    const directory = packageDirectory(fileURLToPath(import.meta.resolve(name)))
    const { version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    assert.equal(version, manifest.devDependencies[name], `${name} under ${host ?? 'the root baseline'}`)
    if (peerDependencies[name]) {
      assert.ok(semver.satisfies(version, peerDependencies[name], { includePrerelease: true }), `${name}@${version}`)
    }
  }
})

test('host keeps subscription route separate from generic kimi-coding configuration', async () => {
  const [host, runtime] = await Promise.all([text('src/index.js'), text('src/pi-ai-runtime.js')])
  assert.match(host, /displayName:\s*DISPLAY_NAME/u)
  assert.match(host, /registerAdapter\(\[PROVIDER\]/u)
  assert.match(runtime, /kimiCodingProvider/u)
  assert.match(runtime, /provider:\s*PROVIDER/u)
  assert.doesNotMatch(host, /registerConfigurableProviders/u)
})

test('client localizes the monthly quota label and Code/Kimi breakdown in both locales', async () => {
  const source = await text('src/client.jsx')
  const labels = [...source.matchAll(/^  monthlyQuota: '([^']*)',$/gmu)].map(match => match[1])
  assert.equal(labels.length, 2)
  const breakdowns = [...source.matchAll(/^  codeBreakdown: '([^']*)',$/gmu)].map(match => match[1])
  assert.equal(breakdowns.length, 2)
  for (const copy of breakdowns) {
    for (const placeholder of ['{code}', '{kimi}']) assert.ok(copy.includes(placeholder), `codeBreakdown lacks ${placeholder}`)
  }
})
