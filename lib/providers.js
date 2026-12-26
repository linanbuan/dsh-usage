import { createHash } from 'node:crypto'

// Only these public API roots are interchangeable. A custom gateway called
// "kimi-coding" must never send its secret to the real Kimi API.
const builtins = [
  {
    kind: 'kimi-coding', label: 'Kimi for Coding',
    roots: ['https://api.kimi.com/coding', 'https://api.kimi.com/coding/v1'],
    url: 'https://api.kimi.com/coding/v1/usages',
  },
  {
    kind: 'commandcode', label: 'Command Code',
    roots: ['https://api.commandcode.ai', 'https://api.commandcode.ai/provider/v1'],
    url: 'https://api.commandcode.ai',
  },
  {
    kind: 'opencode-go', label: 'OpenCode Go',
    roots: ['https://opencode.ai/zen/go', 'https://opencode.ai/zen/go/v1'],
    url: 'https://opencode.ai/zen/go/v1/usage',
  },
]

function adapterFor(id, profile, entry) {
  const base = profile.baseURL ?? entry?.defaultBaseURL
  if (base === undefined) return builtins.find(item => item.kind === id) ?? {}
  if (typeof base !== 'string') return {}
  let url
  try {
    url = new URL(base)
  } catch {
    return {}
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return {}
  const path = url.pathname.replace(/\/+$/, '')
  const builtin = builtins.find(item => item.roots.includes(url.origin + path))
  if (builtin) return builtin
  if (url.origin === 'https://api.stepfun.com' && /^\/step_plan(\/v1)?$/.test(path)) {
    return { kind: 'step-plan' }
  }
  // A user may explicitly ask a custom OpenAI-compatible gateway for usage.
  // Only the origin already configured for this exact profile is eligible.
  if (profile.baseURL && path === '/v1' && ['openai-completions', 'openai-responses'].includes(profile.api)) {
    return { kind: 'gateway', url: url.origin }
  }
  return {}
}

function profileOf(entry, namespaces, id) {
  if (!entry?.settingsNs) return namespaces.get('llm-pi-ai')?.providers?.[id]
  let profile = namespaces.get(entry.settingsNs)
  for (const segment of entry.settingsPath ?? []) {
    if (!profile || !Object.hasOwn(profile, segment)) return undefined
    profile = profile[segment]
  }
  return profile
}

async function keyFor(host, ref) {
  if (typeof ref !== 'string' || !ref.trim()) return
  try {
    const value = (await host.get('credentials')?.resolve(ref))?.value
    if (typeof value === 'string' && /^[\x21-\x7e]+$/.test(value.trim())) return value.trim()
  } catch {
    // An unavailable credential affects only its own route.
  }
}

/** Look up active routes first. The configurable catalog also lists dormant
 * providers, and the credential store can outlive a route by years. */
export async function discoverProviders(host) {
  const llm = host.get('llm')
  const registered = llm?.listProviders?.() ?? []
  const directory = new Map((llm?.listConfigurableProviders?.() ?? []).map(item => [item.provider, item]))
  const settings = host.get('settings')?.describe?.({ redactSecrets: true }) ?? []
  const namespaces = new Map(settings.map(item => [item.ns, item.value]))
  const routes = await Promise.all(registered.map(async ({ id, name }) => {
    if (!id || typeof id !== 'string') return
    const entry = directory.get(id)
    const profile = profileOf(entry, namespaces, id)
    if (profile?.disabled || profile?.enabled === false) return
    const adapter = profile && !entry?.error ? adapterFor(id, profile, entry) : {}
    const key = adapter.url ? await keyFor(host, profile.apiKeyEnv) : undefined
    // The fingerprint is scoped to this process and never enters an API result.
    const identity = createHash('sha256').update(JSON.stringify([
      adapter.kind, adapter.url, key, key && adapter.kind !== 'gateway' ? undefined : id,
    ])).digest('hex')
    const displayName = profile?.displayName || adapter.label || entry?.displayName || name || id
    return {
      identity, adapter, key,
      card: {
        id, name: id, displayName, providerIds: [id],
        ...(adapter.kind === 'step-plan' ? { dashboard: 'step-plan' } : {}),
        ...(adapter.kind === 'gateway' && key ? { canCheck: true } : {}),
      },
    }
  }))
  const unique = new Map()
  for (const route of routes) {
    if (!route) continue
    const previous = unique.get(route.identity)
    if (!previous) {
      unique.set(route.identity, route)
      continue
    }
    const ids = previous.card.providerIds
    ids.push(route.card.id)
    if (route.card.id === route.adapter.kind) previous.card = { ...route.card, providerIds: ids }
  }
  return [...unique.values()]
}
