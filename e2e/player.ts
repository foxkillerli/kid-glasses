import { afterEach, beforeEach, vi } from 'vitest'
import { evenHubEventFromJson, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { RELAY_TIMING } from '../src/lib/relay-config'
import type { UiLang } from '../src/lib/i18n'
import type { WsLike } from '../src/lib/relay-client'
import { MemoryStore } from '../src/lib/store'
import { EV, Page, fakeBridge, type AppView } from '../tests/app-harness'
import { startWorld, type World } from './world'

const sockets: WebSocket[] = []

export function useWorld(): () => World {
  let world: World
  beforeEach(async () => {
    Object.assign(RELAY_TIMING, { retryBaseMs: 400, pairPollMs: 100, backoffBaseMs: 200 })
    vi.stubGlobal('window', new Page())
    vi.stubGlobal('document', new Page())
    vi.spyOn(console, 'log').mockImplementation(() => {})
    world = await startWorld()
  })
  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.onclose = ws.onmessage = null
      ws.close()
    }
    await world.stop()
  })
  return () => world
}

export async function until<T>(what: string, f: () => T, ms = 8_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    const v = f()
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 15))
  }
}

export async function glasses(world: World, store = new MemoryStore(), uiLang: UiLang = 'zh') {
  const { App } = await import('../src/app')
  const { bridge } = fakeBridge()
  let ws!: WebSocket
  const app = new App(bridge as unknown as EvenAppBridge, { render() {} }, null, {
    relayOrigin: world.origin,
    uiLang,
    store,
    voiceTailMs: 20,
    ws: (u, p) => {
      ws = new WebSocket(u, p)
      sockets.push(ws)
      return ws as unknown as WsLike
    },
  })
  const a = app as unknown as AppView
  await app.start()
  const gesture = (g: keyof typeof EV) => a.onEvent({ sysEvent: { eventType: EV[g] } })
  const audio = async (frames = 3) => {
    for (let i = 0; i < frames; i++) {
      a.onEvent(evenHubEventFromJson({ type: 'audioEvent', jsonData: { audioPcm: new Array(3200).fill(1), source: 'glasses' } }))
      await new Promise(r => setTimeout(r, 10))
    }
  }
  const lens = (s: string, ms?: number) => until(`lens to show "${s}", it shows:\n${a.statusLine()}\n${a.bodyText()}\n${a.hintText()}`, () => (a.onVoiceTick(), `${a.statusLine()}\n${a.bodyText()}\n${a.hintText()}`.includes(s)), ms)
  const speak = async (text: string) => {
    world.transcript = text
    gesture('longStart')
    await until('recording', () => a.voice.active)
    await audio()
    gesture('longEnd')
  }
  const say = async (text: string) => {
    const before = world.posts.length
    await speak(text)
    await lens(`我：${text}`)
    return world.posts[before]
  }
  const menu = (index: number) => {
    a.screen = { kind: 'menu', cursor: index }
    gesture('click')
  }
  return { a, store, gesture, audio, lens, speak, say, menu, cut: () => ws.close(4000, 'test') }
}

export async function paired(world: World, command = (code: string) => `配对 ${code}`) {
  const g = await glasses(world)
  await g.lens('配对码：')
  const code = /配对码：(\d{6})/.exec(g.a.bodyText())?.[1] as string
  await world.fox(command(code))
  await g.lens('在线')
  return g
}
