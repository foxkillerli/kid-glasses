import type { AsyncStore } from './store'

const envOrigin = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_RELAY_ORIGIN?.trim()

/** Only set in custom builds. The store build has no relay of its own: each user enters theirs on the phone page. */
export const BUILD_RELAY_ORIGIN: string | null = envOrigin ? envOrigin.replace(/\/+$/, '') : null

/** Must stay in step with the network whitelist in app.json. */
export const RELAY_HOST_SUFFIX = '.workers.dev'

/** Accepts a bare host or a pasted https link and returns the https origin, or null when the store build could not reach it. */
export function normalizeRelayOrigin(input: string): string | null {
  const m = /^(?:https:\/\/)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]+)(?:[/?#].*)?$/i.exec(input.trim())
  const host = m?.[1].toLowerCase()
  if (!host || !host.endsWith(RELAY_HOST_SUFFIX)) return null
  return ['https:', '', host].join('/')
}

export function relayWsUrl(origin: string): string {
  return origin.replace(/^http/, 'ws') + '/device'
}

export const RELAY_PROTOCOL = 'kg.v1'

export const RELAY_TIMING = {
  pingMs: 25_000,
  idleMs: 70_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
  outboxTtlMs: 12 * 60 * 60 * 1000,
  outboxMax: 20,
  maxSendTries: 4,
  pairPollMs: 2_500,
  connectTimeoutMs: 10_000,
  probeMs: 5_000,
  retryBaseMs: 10_000,
  httpTimeoutMs: 10_000,
} as const

export const STORE_KEYS = {
  token: 'kg.relay.token',
  lastSeq: 'kg.relay.lastSeq',
  outbox: 'kg.relay.outbox',
  pairing: 'kg.relay.pairing',
  asrLang: 'kg.asr.lang',
  origin: 'kg.relay.origin',
} as const

/** Saves a new relay address. Everything tied to the previous relay goes, so its token is never sent to the new one. */
export async function saveRelayOrigin(store: AsyncStore, origin: string): Promise<void> {
  for (const key of [STORE_KEYS.token, STORE_KEYS.lastSeq, STORE_KEYS.outbox, STORE_KEYS.pairing]) await store.remove(key)
  await store.set(STORE_KEYS.origin, origin)
}

export async function loadRelayOrigin(store: AsyncStore): Promise<string | null> {
  const saved = await store.get(STORE_KEYS.origin).catch(() => null)
  return (saved && normalizeRelayOrigin(saved)) || BUILD_RELAY_ORIGIN
}
