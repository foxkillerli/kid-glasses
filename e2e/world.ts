import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions, Response as MfResponse, WebSocketPair, type Request as MfRequest } from 'miniflare'
import { kidWebhookSignature } from '../relay/src/kid-webhook'
import { slackSignature } from '../relay/src/slack-verify'

export const KID = 'D0123ABCDEF'
export const FOX = 'UFOX00001'
const KK_BOT = 'B0KK00001'
const SIGNING = 'e2e-signing'
const HOOK_SECRET = 'e2e-hook'

export interface Post {
  text: string
  threadTs: string | null
  ts: string
}

export interface Listen {
  url: URL
  audioBytes: number
  drop(): void
}

export async function startWorld() {
  const bundle = await build({ entryPoints: ['e2e/worker.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false })
  const w = {
    posts: [] as Post[],
    hooks: [] as Array<{ text: string; thread_ts: string; signed: boolean }>,
    listens: [] as Listen[],
    slackMode: 'ok' as 'ok' | 'ratelimited' | 'lands-but-hangs' | 'no-channel',
    hookMode: 'ok' as 'ok' | 'hang' | 'refuse',
    dgMode: 'ok' as 'ok' | 'no-credit' | 'no-hints',
    transcript: '你好',
  }
  let n = 0
  const hang = () => new Promise<never>(() => {})
  const slack = async (req: MfRequest, url: URL) => {
    if (url.pathname.endsWith('auth.test')) return MfResponse.json({ ok: true, user_id: FOX })
    if (url.pathname.endsWith('chat.postMessage')) {
      if (w.slackMode === 'ratelimited') return new MfResponse('', { status: 429, headers: { 'Retry-After': '1' } })
      if (w.slackMode === 'no-channel') return MfResponse.json({ ok: true, ts: '1.1', channel: 'C0OTHER000' })
      const b = (await req.json()) as { text: string; thread_ts?: string }
      const ts = `${Math.floor(Date.now() / 1000)}.${String(++n).padStart(6, '0')}`
      w.posts.push({ text: b.text, threadTs: b.thread_ts ?? null, ts })
      if (w.slackMode === 'lands-but-hangs') return hang()
      return MfResponse.json({ ok: true, ts, channel: KID })
    }
    const thread = url.searchParams.get('ts')
    return MfResponse.json({ ok: true, messages: w.posts.filter(p => !thread || p.threadTs === thread || p.ts === thread).map(p => ({ ts: p.ts, user: FOX, text: p.text })) })
  }
  const deepgram = (url: URL) => {
    if (w.dgMode === 'no-credit') return new MfResponse('', { status: 402 })
    if (w.dgMode === 'no-hints' && url.searchParams.has('language_hint')) return new MfResponse('', { status: 400 })
    const [client, server] = Object.values(new WebSocketPair())
    server.accept()
    const s: Listen = { url, audioBytes: 0, drop: () => server.close(1011, 'boom') }
    w.listens.push(s)
    const say = (transcript: string, extra: object) => server.send(JSON.stringify({ type: 'Results', start: 0, duration: s.audioBytes / 32_000, channel: { alternatives: [{ transcript }] }, ...extra }))
    server.addEventListener('message', ev => {
      if (typeof ev.data !== 'string') {
        s.audioBytes += (ev.data as ArrayBuffer).byteLength
        say(Array.from(w.transcript).slice(0, 1).join(''), { is_final: false })
      } else if (JSON.parse(ev.data).type === 'Finalize') say(w.transcript, { is_final: true, from_finalize: true })
    })
    return new MfResponse(null, { status: 101, webSocket: client })
  }
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-11-01',
    durableObjects: { HUB: { className: 'RelayHub', useSQLite: true } },
    bindings: {
      SLACK_USER_TOKEN: ['xoxp', 'e2e'].join('-'),
      SLACK_SIGNING_SECRET: SIGNING,
      KID_DM_CHANNEL_ID: KID,
      DEEPGRAM_API_KEY: 'e2e',
      DEVICE_TOKEN: 'e'.repeat(40),
      KID_WEBHOOK_URL: 'https://hook.e2e',
      KID_WEBHOOK_SECRET: HOOK_SECRET,
      KID_BOT_ID: KK_BOT,
    },
    outboundService: async (req: MfRequest) => {
      const url = new URL(req.url)
      if (url.host === 'slack.com') return slack(req, url)
      if (url.host === 'api.deepgram.com') return deepgram(url)
      const raw = await req.text()
      const sig = req.headers.get('X-Kid-Signature') ?? ''
      const t = Number(/^t=(\d+),/.exec(sig)?.[1])
      w.hooks.push({ ...(JSON.parse(raw) as { text: string; thread_ts: string }), signed: sig === (await kidWebhookSignature(HOOK_SECRET, t, raw)) })
      if (w.hookMode === 'hang') return hang()
      return new MfResponse('', { status: w.hookMode === 'refuse' ? 403 : 200 })
    },
  }))
  const origin = (await mf.ready).origin
  let ev = 0
  const event = async (e: Record<string, unknown>, secret = SIGNING) => {
    const body = JSON.stringify({ type: 'event_callback', event_id: `Ev${++ev}`, authorizations: [{ user_id: FOX, is_bot: false }], event: { type: 'message', channel: KID, channel_type: 'im', ts: `${Date.now() / 1000}`, ...e } })
    const ts = String(Math.floor(Date.now() / 1000))
    return fetch(`${origin}/slack/events`, { method: 'POST', body, headers: { 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': await slackSignature(secret, ts, body) } })
  }
  return Object.assign(w, {
    origin,
    fox: (text: string) => event({ user: FOX, text }),
    kk: (text: string, more: Record<string, unknown> = {}, secret?: string) => event({ subtype: 'bot_message', bot_id: KK_BOT, text, ...more }, secret),
    event,
    stop: () => mf.dispose(),
  })
}

export type World = Awaited<ReturnType<typeof startWorld>>
