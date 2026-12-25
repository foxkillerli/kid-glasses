import {
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type AudioEventPayload,
  type DeviceStatus,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { DisplayQueue, type Layout, type TextBox } from './lib/display'
import { classify, type Gesture } from './lib/events'
import { RingLog, MemoryKV, type KV } from './lib/ringlog'
import { newHeartbeat, tick, expectedTicks, lostTicks, formatDuration, hhmm, hhmmss, type HeartbeatState } from './lib/heartbeat'
import { checkFrameSource, closeGlassesMic, openGlassesMic } from './lib/mic-control'
import { SCREEN_W, SCREEN_H } from './lib/limits'
import { RelayClient, newCid, type RelayState, type WsFactory, type WsLike } from './lib/relay-client'
import { PairingClient } from './lib/pairing-client'
import { Conversation, oneLine } from './lib/conversation'
import { BridgeStore, type AsyncStore } from './lib/store'
import { ASR_LANG_LABEL, ASR_LANG_SHORT, nextAsrLang, parseAsrLang, type AsrLang } from './lib/asr-lang'
import { RELAY_TIMING, STORE_KEYS, relayWsUrl } from './lib/relay-config'
export const APP_NAME = 'Grok Connector'
const HEARTBEAT_MS = 1000
export const ID = { cap: 1, status: 2, body: 3, hint: 4 } as const
const STATUS_H = 32
const HINT_H = 32
const BODY_Y = STATUS_H
const BODY_H = SCREEN_H - STATUS_H - HINT_H
function captureBox(): TextBox {
  return { id: ID.cap, name: 'cap', x: 0, y: 0, w: SCREEN_W, h: SCREEN_H, content: ' ', capture: true, padding: 0 }
}

export function standardLayout(key: string, status: string, body: string, hint: string): Layout {
  return {
    key,
    boxes: [
      captureBox(),
      { id: ID.status, name: 'status', x: 0, y: 0, w: SCREEN_W, h: STATUS_H, content: status, padding: 2 },
      { id: ID.body, name: 'body', x: 0, y: BODY_Y, w: SCREEN_W, h: BODY_H, content: body, padding: 4 },
      { id: ID.hint, name: 'hint', x: 0, y: SCREEN_H - HINT_H, w: SCREEN_W, h: HINT_H, content: hint, padding: 2 },
    ],
  }
}

type Screen =
  | { kind: 'kid' }
  | { kind: 'menu'; cursor: number }

const MENU: Array<{ label: string; open?: () => Screen; action?: 'lang' | 'session' }> = [
  { label: 'KK', open: () => ({ kind: 'kid' }) },
  { label: '语言', action: 'lang' },
  { label: '新对话（Slack 新话题）', action: 'session' },
]

interface BootInfo {
  boot: number
  bootAt: number
  prevLastTickAt: number
  prevBoot: number
}

export interface Mirror {
  render(layout: Layout | null, extra: string): void
}

export interface AppOptions {
  /** Origin of the user's own relay; without it the lens asks for setup on the phone. */
  relayOrigin?: string | null
  ws?: WsFactory
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  store?: AsyncStore
  voiceTailMs?: number
  micCloseWaitMs?: number
  liveWaitMs?: number
}

const VOICE_MAX_MS = 60_000
const VOICE_TAIL_MS = 250
const MIC_CLOSE_WAIT_MS = 1_000
const LIVE_WAIT_MS = 15_000
const FLASH_MS = 12_000

const ERROR_TEXT: Record<string, string> = {
  'asr-interrupted': '语音中断，这句没发出去',
  'asr-empty': '没听清，这句没发出去',
  'asr-connect-failed': '转写服务连不上，这句没发出去',
  'asr-not-configured': 'relay 没配转写服务',
  'kid-webhook-failed': '已发到 Slack，但没叫醒 KK',
  'slack-unreachable': 'Slack 连不上，稍后自动重发',
  SlackApiError: 'Slack 拒绝了这条，稍后重发',
  'outbox-expired': '12 小时都没发出去，已放弃这句',
  SlackConfigError: 'relay 的 Slack 配置有问题',
  ChannelNotAllowedError: 'relay 的频道配置有问题',
  'empty-text': '内容是空的，没发',
  'asr-busy': '另一副眼镜正在说话',
  'asr-rejected': '转写服务拒绝了（密钥或额度），这句没发出去',
  'asr-no-audio': '眼镜的声音断了，这句没发出去',
}

const STATE_TEXT: Record<RelayState, string> = {
  starting: '启动中',
  'need-pair': '未配对',
  connecting: '连接中',
  online: '在线',
  offline: '离线',
}

interface VoiceState {
  active: boolean
  mode: 'long' | 'tap'
  cid: string | null
  startedAt: number
  frames: number
  dropped: number
  partial: string
  lastLongEndAt: number
  tailing: boolean
}

export class App {
  private readonly display: DisplayQueue
  private readonly log: RingLog
  private readonly kv: KV
  private screen: Screen = { kind: 'kid' }
  private readonly relay: RelayClient
  private readonly pairing: PairingClient
  private readonly conv = new Conversation()
  private liveCid: string | null = null
  private relayDetail = ''
  private flash: { text: string; until: number } | null = null
  private readonly voice: VoiceState = { active: false, mode: 'tap', cid: null, startedAt: 0, frames: 0, dropped: 0, partial: '', lastLongEndAt: 0, tailing: false }
  private asrLang: AsrLang = 'auto'
  private readonly store: AsyncStore
  private readonly voiceTailMs: number
  private readonly micCloseWaitMs: number
  private readonly liveWaitLimitMs: number
  private liveWaitedMs = 0
  private lastLiveTick = 0
  private readonly origin: string | null
  private hb: HeartbeatState
  private readonly bootInfo: BootInfo
  private created = false
  private lastGesture = '-'
  private eventsSeen = 0

  constructor(
    private readonly bridge: EvenAppBridge,
    private readonly mirror: Mirror,
    storage: KV | null,
    opts: AppOptions = {},
  ) {
    this.kv = storage ?? new MemoryKV()
    this.log = new RingLog(this.kv, 'kg.log', 1000)
    this.bootInfo = this.registerBoot()
    this.hb = newHeartbeat(Date.now())
    this.display = new DisplayQueue({
      rebuild: layout => this.sendLayout(layout),
      upgrade: box =>
        this.bridge.textContainerUpgrade(
          new TextContainerUpgrade({ containerID: box.id, containerName: box.name, content: box.content }),
        ),
    })
    this.display.onRebuildFailed = key => {
      this.note(`rebuild ${key} failed (${this.display.lastError || 'false'}), will retry`)
      if (this.pendingKey === key) this.pendingKey = ''
    }
    const store = opts.store ?? new BridgeStore(this.bridge as unknown as Partial<import('./lib/store').BridgeStorage>, storage)
    this.store = store
    this.origin = opts.relayOrigin ?? null
    this.voiceTailMs = opts.voiceTailMs ?? VOICE_TAIL_MS
    this.micCloseWaitMs = opts.micCloseWaitMs ?? MIC_CLOSE_WAIT_MS
    this.liveWaitLimitMs = opts.liveWaitMs ?? LIVE_WAIT_MS
    const timers = {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: unknown) => clearInterval(id as ReturnType<typeof setInterval>),
    }
    const c = (globalThis as { crypto?: Crypto }).crypto
    this.relay = new RelayClient({
      url: this.origin ? relayWsUrl(this.origin) : '',
      ws: opts.ws ?? ((url, protocols) => new WebSocket(url, protocols) as unknown as WsLike),
      store,
      timers,
      now: () => Date.now(),
      random: () => Math.random(),
      uuid: () => newCid(c?.randomUUID ? () => c.randomUUID() : undefined, c?.getRandomValues ? a => c.getRandomValues(a) : undefined),
      log: m => this.note(m),
      events: {
        state: (st, detail) => this.onRelayState(st, detail),
        items: (items, kind) => {
          if (this.liveCid && items.some(i => i.cid === this.liveCid)) this.clearLive()
          const kid = this.conv.upsert(items, kind)
          if (kid && this.screen.kind === 'menu') this.screen = { kind: 'kid' }
          if (kid) this.note(`kid reply seq=${kid.seq} len=${kid.text.length}`)
          this.render()
        },
        outbox: entries => {
          this.conv.setPending(entries)
          this.render()
        },
        posted: (seq, cid, dup) => this.note(`posted seq=${seq}${cid ? ' cid' : ''}${dup ? ' dup' : ''}`),
        error: (code, _message, cid) => {
          this.note(`relay error ${code}${cid ? ' cid' : ''}`)
          if (cid && cid === this.voice.cid && this.voice.active) void this.stopVoice('relay-error', false)
          if (cid && cid === this.liveCid) this.clearLive()
          this.showFlash(ERROR_TEXT[code] ?? `出错了：${code}`)
        },
        asr: (kind, text, cid) => {
          if (cid !== this.liveCid) return
          this.voice.partial = text
          if (kind === 'final' && !text) this.voice.partial = ''
          if (this.liveCid) {
            if (kind === 'final' && !text) this.clearLive()
            else this.conv.setLive(text)
          }
          this.render()
        },
        webhook: (result, status) => {
          if (result !== 'ok') this.note(`kid webhook ${result}${status !== null ? ` ${status}` : ''}`)
        },
      },
    })
    this.pairing = new PairingClient({
      origin: this.origin ?? '',
      fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
      store,
      now: () => Date.now(),
      pollMs: RELAY_TIMING.pairPollMs,
      timeoutMs: RELAY_TIMING.httpTimeoutMs,
      timers,
      log: m => this.note(m),
      onView: v => {
        this.note(`pairing ${v.phase}${v.detail ? ` (${v.detail})` : ''}`)
        this.render()
      },
      onToken: async token => {
        this.note('pairing done, token stored')
        await this.relay.setToken(token)
      },
    })
  }

  private registerBoot(): BootInfo {
    const prevBoot = Number(this.kv.getItem('kg.boot') ?? '0') || 0
    let prevLastTickAt = 0
    try {
      const prevHb = JSON.parse(this.kv.getItem('kg.hb') ?? 'null') as HeartbeatState | null
      prevLastTickAt = prevHb?.lastTickAt ?? 0
    } catch {
      prevLastTickAt = 0
    }
    const boot = prevBoot + 1
    this.kv.setItem('kg.boot', String(boot))
    return { boot, bootAt: Date.now(), prevLastTickAt, prevBoot }
  }

  note(message: string): void {
    const e = this.log.add(Date.now(), this.bootInfo.boot, message)
    console.log(`[kg] ${hhmmss(e.t)} b${e.b} ${e.m}`)
  }

  async start(): Promise<void> {
    const w = window as unknown as Record<string, unknown>
    const since = this.bootInfo.prevLastTickAt ? ` prevBoot#${this.bootInfo.prevBoot} lastTick ${formatDuration(this.bootInfo.bootAt - this.bootInfo.prevLastTickAt)} ago` : ''
    this.note(`BOOT #${this.bootInfo.boot}${since} vis=${document.visibilityState} snapHook=${typeof w.__getStateSnapshot} restoreHook=${typeof w.__restoreState}`)
    this.installLifecycleLogging()
    this.bridge.onEvenHubEvent(ev => this.onEvent(ev))
    this.render()
    setInterval(() => this.onHeartbeat(), HEARTBEAT_MS)
    setInterval(() => this.onVoiceTick(), 250)
    this.asrLang = parseAsrLang(await this.store.get(STORE_KEYS.asrLang).catch(() => null))
    if (!this.origin) {
      this.note('no relay address yet')
      this.render()
      return
    }
    await this.relay.init()
    this.relay.start()
  }

  private onRelayState(st: RelayState, detail: string): void {
    this.relayDetail = detail
    this.note(`relay ${st}${detail ? ` (${detail})` : ''}`)
    if (st !== 'online' && this.voice.active) {
      void this.stopVoice('offline', false)
      this.showFlash('连接断了，这句没发出去')
    }
    if (st !== 'online' && this.voice.tailing) {
      this.voice.tailing = false
      this.clearLive()
      this.showFlash('连接断了，这句没发出去')
    }
    if (st === 'need-pair') void this.pairing.begin()
    else this.pairing.cancel()
    this.render()
  }

  private showFlash(text: string): void {
    this.flash = { text, until: Date.now() + FLASH_MS }
    this.render()
  }

  private installLifecycleLogging(): void {
    document.addEventListener('visibilitychange', () => {
      this.note(`visibility=${document.visibilityState}`)
      if (document.visibilityState === 'visible') {
        this.forceRedraw()
        this.relay.nudge('visible')
      }
    })
    window.addEventListener('pagehide', e => this.note(`pagehide persisted=${(e as PageTransitionEvent).persisted}`))
    window.addEventListener('pageshow', e => {
      this.note(`pageshow persisted=${(e as PageTransitionEvent).persisted}`)
      this.relay.nudge('pageshow')
    })
    document.addEventListener('freeze', () => this.note('freeze'))
    document.addEventListener('resume', () => this.note('resume'))
    window.addEventListener('online', () => {
      this.note('online')
      this.relay.nudge('online')
    })
    window.addEventListener('offline', () => this.note('offline'))
    window.addEventListener('focus', () => this.note('window focus'))
    window.addEventListener('blur', () => this.note('window blur'))
    try {
      this.bridge.onLaunchSource(src => this.note(`launchSource=${src}`))
    } catch (err) {
      this.note(`onLaunchSource failed ${String(err).slice(0, 40)}`)
    }
    let lastStatus = ''
    const onStatus = (st: DeviceStatus, via: string) => {
      const s = `conn=${st.connectType} wear=${st.isWearing} bat=${st.batteryLevel} chg=${st.isCharging} case=${st.isInCase}`
      if (s !== lastStatus) this.note(`device${via} ${s}`)
      lastStatus = s
    }
    try {
      this.bridge.onDeviceStatusChanged(st => onStatus(st, ''))
    } catch (err) {
      this.note(`onDeviceStatusChanged failed ${String(err).slice(0, 40)}`)
    }
    this.bridge
      .getDeviceInfo()
      .then(info => {
        if (info?.status) onStatus(info.status, `(info ${info.model})`)
        else this.note('getDeviceInfo -> null')
      })
      .catch(err => this.note(`getDeviceInfo failed ${String(err).slice(0, 40)}`))
  }

  private async sendLayout(layout: Layout): Promise<boolean> {
    const textObject = layout.boxes.map(
      b =>
        new TextContainerProperty({
          xPosition: b.x,
          yPosition: b.y,
          width: b.w,
          height: b.h,
          borderWidth: b.border ?? 0,
          borderColor: 5,
          paddingLength: b.padding ?? 0,
          containerID: b.id,
          containerName: b.name,
          content: b.content,
          isEventCapture: b.capture ? 1 : 0,
        }),
    )
    if (!this.created) {
      const res = await this.bridge.createStartUpPageContainer(
        new CreateStartUpPageContainer({ containerTotalNum: textObject.length, textObject }),
      )
      this.note(`createStartUpPageContainer -> ${String(res)}`)
      this.created = true
      if (Number(res) === 0) return true
      const rebuilt = await this.bridge.rebuildPageContainer(
        new RebuildPageContainer({ containerTotalNum: textObject.length, textObject }),
      )
      this.note(`create failed, fallback rebuildPageContainer -> ${rebuilt}`)
      return rebuilt
    }
    const ok = await this.bridge.rebuildPageContainer(
      new RebuildPageContainer({ containerTotalNum: textObject.length, textObject }),
    )
    if (!ok) this.note(`rebuildPageContainer(${layout.key}) -> false`)
    return ok
  }

  private pageName(): string {
    switch (this.screen.kind) {
      case 'kid':
        return 'KK'
      case 'menu':
        return 'Menu'
    }
  }

  private statusLine(): string {
    if (this.screen.kind === 'kid') return this.kidStatus()
    return `${APP_NAME} · ${this.pageName()} · ${hhmm(Date.now())}`
  }

  private kidStatus(): string {
    const st = this.relay.state
    const parts = ['KK', this.origin ? STATE_TEXT[st] : '未设置']
    if (st === 'offline' && this.relayDetail) {
      const m = /retry in (\d+)s/.exec(this.relayDetail)
      if (m) parts[1] = `离线·${m[1]}秒后重连`
    }
    const pending = this.relay.pending
    if (pending.length) {
      const retrying = st === 'online' && pending.some(e => e.tries > 0)
      parts.push(`${retrying ? '重发' : '待发'}${pending.length}`)
    }
    if (ASR_LANG_SHORT[this.asrLang]) parts.push(ASR_LANG_SHORT[this.asrLang])
    if (this.voice.active) parts.push(`● 录音 ${Math.floor((Date.now() - this.voice.startedAt) / 1000)}s`)
    parts.push(hhmm(Date.now()))
    return parts.join(' · ')
  }

  private setupBody(): string {
    return ['还没有填写 relay 地址。', '', '请在手机上的 Even App 里打开', 'Grok Connector 页面，', '填好你自己的 relay 地址并保存。'].join('\n')
  }

  private kidBody(): string {
    if (!this.origin) return this.setupBody()
    if (this.relay.state === 'need-pair') return this.pairBody()
    const v = this.conv.view()
    if (!v.pages) return ['按住说话，松开就发给 KK。', 'KK 的回复会显示在这里。', '', '上下滑动翻页，双击回菜单。', `识别语言：${ASR_LANG_LABEL[this.asrLang]}（菜单里切换）`].join('\n')
    return v.body
  }

  private pairBody(): string {
    const p = this.pairing.view
    switch (p.phase) {
      case 'waiting': {
        const left = Math.max(0, Math.floor((p.expiresAt - Date.now()) / 1000))
        return [
          `配对码：${p.code}`,
          '',
          '请在 Slack 里，和 KK 的私信中',
          `亲手输入并发送：配对 ${p.code}`,
          '',
          `剩余 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}${p.detail ? `  ${p.detail}` : ''}`,
        ].join('\n')
      }
      case 'expired':
        return ['配对码已过期。', '', '单击重新获取配对码。'].join('\n')
      case 'error':
        return ['拿不到配对码：', p.detail, '', '单击重试。'].join('\n')
      case 'paired':
        return '配对成功，正在连接…'
      default:
        return '正在获取配对码…'
    }
  }

  private kidHint(): string {
    const now = Date.now()
    if (!this.origin) return '在手机上设置  双击：菜单'
    if (this.voice.active) return '● 正在听… 松开或单击发送'
    if (this.flash && this.flash.until > now) return oneLine(`!! ${this.flash.text}`)
    if (this.relay.state === 'need-pair') return '单击：重新获取  双击：菜单'
    const v = this.conv.view()
    const page = v.pages > 1 ? ` ${v.page}/${v.pages}` : ''
    if (this.liveCid) return `… 正在转写${page}`
    if (v.pages > 1 && v.page < v.pages) return `↓ 下面还有 下滑查看${page}`
    return `按住说话 滑动翻页 双击菜单${page}`
  }

  private layout(): Layout {
    return standardLayout(this.screen.kind, this.statusLine(), this.bodyText(), this.hintText())
  }

  private render(): void {
    const layout = this.layout()
    if (this.pendingKey !== layout.key) {
      this.pendingKey = layout.key
      this.display.setLayout(layout)
    } else {
      for (const b of layout.boxes) if (b.id !== ID.cap) this.display.setText(b.id, b.content)
    }
    this.mirror.render(layout, this.mirrorExtra())
  }

  private pendingKey = ''

  private forceRedraw(): void {
    this.pendingKey = ''
    this.render()
  }

  private hintText(): string {
    switch (this.screen.kind) {
      case 'kid':
        return this.kidHint()
      case 'menu':
        return 'swipe: move  tap: open  2tap: exit'
    }
  }

  private bodyText(): string {
    const s = this.screen
    switch (s.kind) {
      case 'kid':
        return this.kidBody()
      case 'menu':
        return [
          '菜单',
          ...MENU.map((m, i) => `${i === s.cursor ? '>' : ' '} ${i + 1}. ${m.action === 'lang' ? `语言：${ASR_LANG_LABEL[this.asrLang]}（单击切换）` : m.label}`),
          `boot #${this.bootInfo.boot}  last: ${this.lastGesture}`,
        ].join('\n')
    }
  }

  private diagnostics(): string {
    const now = Date.now()
    const exp = expectedTicks(this.hb, now, HEARTBEAT_MS)
    return [
      `ticks ${this.hb.ticks}/${exp} lost ${lostTicks(this.hb, now, HEARTBEAT_MS)} maxgap ${(this.hb.maxGapMs / 1000).toFixed(1)}s`,
      `relay ${this.relay.state}${this.relayDetail ? ` ${this.relayDetail}` : ''}`.slice(0, 44),
      `boot #${this.bootInfo.boot} up ${formatDuration(now - this.hb.startedAt)} log ${this.log.size}`,
    ].join('\n')
  }

  private mirrorExtra(): string {
    const lines = [
      `events seen: ${this.eventsSeen}  last gesture: ${this.lastGesture}`,
      `display writes: ${this.display.writes}  failures: ${this.display.failures}  timeouts: ${this.display.timeouts} ${this.display.lastError}`,
      '',
      this.diagnostics(),
      '',
      '--- log (newest last) ---',
      ...this.log.last(40).map(e => `${hhmmss(e.t)} b${e.b} ${e.m}`),
    ]
    return lines.join('\n')
  }

  private onHeartbeat(): void {
    const now = Date.now()
    const r = tick(this.hb, now, HEARTBEAT_MS)
    this.hb = r.state
    if (r.isLongGap) this.note(`tick gap ${(r.gapMs / 1000).toFixed(1)}s at tick ${this.hb.ticks}`)
    if (this.hb.ticks % 30 === 0) this.note(`tick ${this.hb.ticks} exp ${expectedTicks(this.hb, now, HEARTBEAT_MS)}`)
    this.kv.setItem('kg.hb', JSON.stringify(this.hb))
    this.render()
  }

  private onVoiceTick(): void {
    if (this.voice.active && Date.now() - this.voice.startedAt > VOICE_MAX_MS) {
      void this.stopVoice('max-length', true)
      this.showFlash('说满 60 秒，已自动发送')
    }
    if (this.voice.active && this.screen.kind === 'kid') this.render()
    if (this.conv.revealing && this.conv.tick() && this.screen.kind === 'kid') this.render()
    this.checkLiveWait()
  }

  private checkLiveWait(): void {
    const now = Date.now()
    const waiting = !!this.liveCid && !this.voice.active && !this.voice.tailing
    if (!waiting) this.liveWaitedMs = 0
    else if (this.relay.state === 'online' && this.lastLiveTick) this.liveWaitedMs += now - this.lastLiveTick
    this.lastLiveTick = now
    if (waiting && this.liveWaitedMs > this.liveWaitLimitMs) {
      this.note('live transcript wait expired')
      this.liveWaitedMs = 0
      this.clearLive()
      this.showFlash('转写超时，这句可能没发出去，请看 Slack')
    }
  }

  private clearLive(): void {
    this.liveCid = null
    this.conv.setLive(null)
  }

  private onEvent(ev: EvenHubEvent): void {
    if (ev.audioEvent) {
      this.onAudio(ev.audioEvent, ev.jsonData)
      return
    }
    if (ev.menuItemClickEvent) {
      this.note(`menuItemClick ${JSON.stringify(ev.menuItemClickEvent).slice(0, 60)}`)
      return
    }
    const c = classify(ev)
    if (!c) {
      this.note(`unclassified event ${JSON.stringify(ev.jsonData ?? ev).slice(0, 80)}`)
      return
    }
    if (c.gesture === 'imu') return
    this.eventsSeen++
    const src = ev.sysEvent?.eventSource
    this.lastGesture = `${c.gesture}(${c.via}${src !== undefined ? ' src' + src : ''})`
    if (['fgEnter', 'fgExit', 'abnormalExit', 'systemExit', 'longStart', 'longEnd'].includes(c.gesture)) {
      this.note(`event ${this.lastGesture}`)
    }
    this.onGesture(c.gesture)
  }

  private onAudio(a: AudioEventPayload, raw: unknown): void {
    const pcm = a.audioPcm
    if (!pcm) return
    if (!this.voice.active && !this.voice.tailing) return
    const verdict = checkFrameSource(a.source, raw)
    if (!verdict.accept) {
      this.voice.dropped++
      if (this.voice.dropped === 1) this.note(`!! voice dropped non-glasses frame (${verdict.reason})`)
      return
    }
    if (!this.relay.audioFrame(pcm)) {
      if (this.voice.active) {
        void this.stopVoice('send-failed', false)
        this.showFlash('连接断了，这句没发出去')
      }
      return
    }
    this.voice.frames++
  }

  private onGesture(g: Gesture): void {
    switch (g) {
      case 'fgEnter':
        this.relay.nudge('fgEnter')
        if (this.voice.active) void openGlassesMic(this.bridge).then(r => this.note(`voice re-arm audioControl -> ${r}`))
        this.forceRedraw()
        return
      case 'fgExit':
        this.kv.setItem('kg.hb', JSON.stringify(this.hb))
        return
      case 'abnormalExit':
      case 'systemExit':
        if (this.voice.active) void this.stopVoice('exit', false)
        return
      default:
        break
    }
    const s = this.screen
    if (g === 'double') {
      if (s.kind === 'menu') {
        this.note('double on menu -> shutDownPageContainer(1)')
        void this.bridge.shutDownPageContainer(1)
        return
      }
      if (s.kind === 'kid' && this.voice.active) void this.stopVoice('leave', false)
      this.screen = { kind: 'menu', cursor: Math.max(0, MENU.findIndex(m => m.open?.().kind === s.kind)) }
      this.render()
      return
    }
    switch (s.kind) {
      case 'kid':
        this.onKidGesture(g)
        break
      case 'menu':
        if (g === 'down') s.cursor = (s.cursor + 1) % MENU.length
        else if (g === 'up') s.cursor = (s.cursor + MENU.length - 1) % MENU.length
        else if (g === 'click') {
          const item = MENU[s.cursor]
          if (item.action === 'lang') this.cycleAsrLang()
          else if (item.action === 'session') this.startNewSession()
          else if (item.open) this.screen = item.open()
        }
        break
    }
    this.render()
  }

  private onKidGesture(g: Gesture): void {
    const v = this.voice
    if (!this.origin) return
    if (this.relay.state === 'need-pair') {
      const ph = this.pairing.view.phase
      if (g === 'click' && (ph === 'expired' || ph === 'error')) void this.pairing.restart()
      return
    }
    if (this.conv.revealing && (g === 'click' || g === 'up' || g === 'down')) {
      this.conv.skipReveal()
      if (g === 'click' && !v.active) return
    }
    if (g === 'up') this.conv.prev()
    else if (g === 'down') this.conv.next()
    else if (g === 'longStart') {
      if (!v.active) void this.startVoice('long')
    } else if (g === 'longEnd') {
      v.lastLongEndAt = Date.now()
      if (v.active && v.mode === 'long') void this.stopVoice('release', true)
    } else if (g === 'click') {
      if (Date.now() - v.lastLongEndAt < 700) return
      if (v.active) void this.stopVoice('tap', true)
      else void this.startVoice('tap')
    }
  }

  private startNewSession(): void {
    this.screen = { kind: 'kid' }
    if (this.relay.state !== 'online') {
      this.showFlash(`现在${STATE_TEXT[this.relay.state]}，等连上再开新对话`)
      return
    }
    if (!this.relay.newSession()) {
      this.showFlash('没发出去，等连上再开新对话')
      return
    }
    this.note('session.new sent')
    this.showFlash('已开始新对话（Slack 新话题）')
  }

  private cycleAsrLang(): void {
    this.asrLang = nextAsrLang(this.asrLang)
    this.note(`asr lang ${this.asrLang}`)
    void this.store.set(STORE_KEYS.asrLang, this.asrLang).catch(() => this.note('asr lang save failed'))
  }

  private async startVoice(mode: 'long' | 'tap'): Promise<void> {
    const v = this.voice
    if (v.active || v.tailing) return
    if (this.relay.state !== 'online') {
      this.showFlash(`现在${STATE_TEXT[this.relay.state]}，不能说话`)
      return
    }
    const cid = this.relay.audioStart(this.asrLang)
    if (!cid) {
      this.showFlash('连不上 relay，不能说话')
      return
    }
    Object.assign(v, { active: true, mode, cid, startedAt: Date.now(), frames: 0, dropped: 0, partial: '' })
    this.flash = null
    this.conv.skipReveal()
    this.conv.setLive(null)
    this.liveCid = cid
    this.render()
    let r: unknown
    try {
      r = await openGlassesMic(this.bridge)
    } catch (err) {
      r = `throw ${String(err).slice(0, 40)}`
    }
    this.note(`voice start ${mode} src=glasses audioControl -> ${String(r)}`)
    if (r !== true && v.active && v.cid === cid) {
      await this.stopVoice('mic-failed', false)
      this.showFlash('眼镜麦克风没打开')
    }
  }

  private async stopVoice(reason: string, userEnded: boolean): Promise<void> {
    const v = this.voice
    if (!v.active) return
    v.active = false
    const cid = v.cid
    if (userEnded) v.tailing = true
    else {
      this.relay.audioCancel()
      this.clearLive()
    }
    let r: unknown
    try {
      r = await Promise.race([closeGlassesMic(this.bridge), new Promise(res => setTimeout(() => res('pending'), this.micCloseWaitMs))])
    } catch (err) {
      r = `throw ${String(err).slice(0, 40)}`
    }
    if (userEnded) {
      if (this.voiceTailMs > 0) await new Promise(res => setTimeout(res, this.voiceTailMs))
      if (!v.tailing || v.cid !== cid) return
      v.tailing = false
      this.relay.audioStop()
    }
    this.note(`voice stop ${reason} frames=${v.frames} dropped=${v.dropped} ${((Date.now() - v.startedAt) / 1000).toFixed(1)}s audioControl -> ${String(r)}`)
    if (userEnded && v.frames === 0) {
      this.clearLive()
      this.showFlash('没收到眼镜的声音，这句没发出去')
    }
    this.render()
  }
}
