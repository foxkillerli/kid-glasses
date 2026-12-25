import { vi } from 'vitest'
import { evenHubEventFromJson, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import type { AppOptions } from '../src/app'
import type { KV } from '../src/lib/ringlog'
import { STORE_KEYS } from '../src/lib/relay-config'
import { MemoryStore } from '../src/lib/store'
import { FakeWs, tick } from './relay-fakes'

export const ORIGIN = 'https://kid-glasses-relay.your-subdomain.workers.dev'
export const EV = { click: 0, up: 1, down: 2, double: 3, fgEnter: 4, fgExit: 5, abnormalExit: 6, systemExit: 7, imu: 8, longStart: 9, longEnd: 10 } as const

export const settle = async () => {
  for (let i = 0; i < 10; i++) await tick()
}

export class Page {
  visibilityState = 'visible'
  private readonly listeners = new Map<string, Array<(e: unknown) => void>>()
  addEventListener = (type: string, fn: (e: unknown) => void) => void this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  emit(type: string, e: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(e)
  }
}

export interface AppView {
  bodyText(): string
  hintText(): string
  statusLine(): string
  mirrorExtra(): string
  onEvent(e: unknown): void
  onHeartbeat(): void
  onVoiceTick(): void
  flash: { text: string } | null
  screen: { kind: string; cursor?: number }
  voice: { active: boolean; tailing: boolean; startedAt: number; cid: string | null; frames: number; dropped: number }
  conv: { revealing: boolean }
  hb: { ticks: number; lastTickAt: number }
  pairing: { view: { phase: string }; poll(): Promise<void> }
  relay: { state: string; pending: unknown[] }
  log: { last(n: number): Array<{ m: string }> }
}

export function fakeBridge(over: Record<string, unknown> = {}) {
  const handlers: { event?: (e: unknown) => void; launch?: (s: string) => void; status?: (s: unknown) => void } = {}
  const bridge = {
    audioControl: vi.fn(async (_open: boolean, _source?: string): Promise<unknown> => true),
    createStartUpPageContainer: vi.fn(async () => 0),
    rebuildPageContainer: vi.fn(async () => true),
    textContainerUpgrade: vi.fn(async () => true),
    shutDownPageContainer: vi.fn(async () => true),
    onEvenHubEvent: vi.fn((fn: (e: unknown) => void) => void (handlers.event = fn)),
    onLaunchSource: vi.fn((fn: (s: string) => void) => void (handlers.launch = fn)),
    onDeviceStatusChanged: vi.fn((fn: (s: unknown) => void) => void (handlers.status = fn)),
    getDeviceInfo: vi.fn(async (): Promise<unknown> => null),
    ...over,
  }
  return { bridge, handlers }
}

export interface HarnessOptions {
  token?: string | null
  kv?: KV | null
  bridge?: Record<string, unknown>
  app?: Partial<AppOptions>
  online?: boolean
}

export async function bootApp(o: HarnessOptions = {}) {
  const win = new Page()
  const doc = new Page()
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  const { App } = await import('../src/app')
  const { bridge, handlers } = fakeBridge(o.bridge)
  const store = new MemoryStore()
  if (o.token !== null) store.map.set(STORE_KEYS.token, o.token ?? 'kgd_saved')
  const sockets: FakeWs[] = []
  const app = new App(bridge as unknown as EvenAppBridge, { render() {} }, o.kv ?? null, {
    relayOrigin: ORIGIN,
    uiLang: 'zh',
    store,
    fetch: vi.fn(async () => Response.json({})),
    ws: (url, protocols) => {
      const ws = new FakeWs(url, protocols)
      sockets.push(ws)
      return ws
    },
    voiceTailMs: 0,
    ...o.app,
  })
  await app.start()
  await settle()
  const a = app as unknown as AppView
  const ws = () => sockets[sockets.length - 1]
  const online = async () => {
    ws().open()
    ws().frame({ t: 'auth.ok' })
    ws().frame({ t: 'replay.done', upTo: 0 })
    await settle()
  }
  if (o.online !== false && sockets.length) await online()
  const gesture = async (g: keyof typeof EV) => {
    a.onEvent({ sysEvent: { eventType: EV[g] } })
    await settle()
  }
  const audio = (pcm: number[] = [1, 0]) => a.onEvent(evenHubEventFromJson({ type: 'audioEvent', jsonData: { audioPcm: pcm, source: 'glasses' } }))
  const notes = () => a.log.last(1000).map(e => e.m)
  return { app, a, bridge, handlers, store, sockets, ws, online, gesture, audio, notes, win, doc }
}
