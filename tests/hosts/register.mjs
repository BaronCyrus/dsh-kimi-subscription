// A DSH profile loads the running installation's copy of each host package.
// Redirect only imports made by this repository. The selected packages resolve
// their own dependencies normally, including the adapter's copy of pi-ai.
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

const repository = new URL('../../', import.meta.url).href

const packageName = specifier => {
  const [first, second] = specifier.split('/', 2)
  return specifier.startsWith('@') ? `${first}/${second}` : first
}

const fromRepository = parentURL => typeof parentURL === 'string'
  && parentURL.startsWith(repository)
  && !parentURL.includes('/node_modules/')

export function registerHost(host) {
  const manifestUrl = new URL(`./${host}/package.json`, import.meta.url)
  const hosted = new Set(Object.keys(JSON.parse(readFileSync(manifestUrl, 'utf8')).devDependencies))
  // The package contract tests check that imports actually reach this host.
  process.env.DSH_KIMI_TEST_HOST = host
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (fromRepository(context.parentURL) && hosted.has(packageName(specifier))) {
        return nextResolve(specifier, { ...context, parentURL: manifestUrl.href })
      }
      return nextResolve(specifier, context)
    },
  })
}
