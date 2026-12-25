import { afterEach, describe, expect, it, vi } from 'vitest'
import { getTextWidth } from '@evenrealities/pretext'
import { STRINGS, loadUiLang, type UiLang } from '../src/lib/i18n'
import { LENS_TEXT } from '../src/lib/lens-text'
import { applyPageText } from '../src/lib/page-text'
import { STORE_KEYS } from '../src/lib/relay-config'
import { MemoryStore } from '../src/lib/store'
import { bootApp, settle } from './app-harness'

afterEach(() => vi.unstubAllGlobals())

const LANGS: UiLang[] = ['en', 'zh']
const HAN = /\p{Script=Han}/u

function lines(lang: UiLang) {
  const t = STRINGS[lang]
  const states = Object.values(t.state)
  const details = [...Object.values(t.pairDetail), 'relay 503']
  const bodies = [
    t.setup,
    ...Object.values(t.asr).map(a => t.welcome(a)),
    t.pairExpired,
    [t.pairStarting],
    ...details.flatMap(d => [t.pairError(d), t.pairCode('888888', '4:59', d)]),
    [t.menuTitle, ...['KK', ...Object.values(t.asr).map(t.menuAsr), t.menuUi, t.menuNew].map((m, i) => `> ${i + 1}. ${m}`)],
  ]
  const flashes = [
    ...Object.values(t.errors),
    ...states.flatMap(s => [t.noNewSession(s), t.cannotTalk(s)]),
    t.unknownError('asr-something-new'),
    t.connectionLost, t.maxLength, t.transcribeTimeout, t.newSessionFailed, t.newSession, t.relayUnreachable, t.micFailed, t.noAudio,
  ].map(f => `!! ${f}`)
  const hints = [t.hintSetup, t.hintListening, t.hintPair, t.hintPairWaiting, t.hintMenu, ...[t.hintTranscribing, t.hintMore, t.hintReady].map(h => `${h} 88/88`)]
  const status = [...states, t.notSet, t.retryIn('30')].map(s => ['KK', s, t.resending(20), t.asrShort.zh, '20:58'].join(' · '))
  return { bodies, single: [...flashes, ...hints, ...status, ['KK', t.state.online, t.waiting(20), t.asrShort.en, t.recording(60), '20:58'].join(' · ')] }
}

describe.each(LANGS)('lens text in %s', lang => {
  const { bodies, single } = lines(lang)

  it('every line fits the lens width and every screen fits the body', () => {
    for (const l of [...bodies.flat(), ...single]) expect(getTextWidth(l), l).toBeLessThanOrEqual(568)
    for (const b of bodies) expect(b.length).toBeLessThanOrEqual(LENS_TEXT.bodyLines)
  })
})

describe('English', () => {
  it('has no Chinese left, except the name of the other language', () => {
    const { bodies, single } = lines('en')
    const t = STRINGS.en
    const all = [...bodies.flat(), ...single, t.edited, ...Object.values(t.prefix), ...Object.values(t.page), ...Object.values(t.form)]
    expect(all.filter(l => HAN.test(l))).toEqual([`> 5. ${t.menuUi}`])
  })

  it('covers the same error codes and pairing problems as Chinese', () => {
    expect(Object.keys(STRINGS.en.errors)).toEqual(Object.keys(STRINGS.zh.errors))
    expect(Object.keys(STRINGS.en.pairDetail)).toEqual(Object.keys(STRINGS.zh.pairDetail))
  })
})

describe('choosing the language', () => {
  it.each([
    [null, 'zh-CN', 'zh'],
    [null, 'zh', 'zh'],
    [null, 'en-NZ', 'en'],
    [null, 'fr-FR', 'en'],
    [null, undefined, 'en'],
    ['en', 'zh-CN', 'en'],
    ['zh', 'en-NZ', 'zh'],
    ['xx', 'zh-TW', 'zh'],
  ])('saved %s, phone %s → %s', async (saved, phone, want) => {
    const store = new MemoryStore()
    if (saved) store.map.set(STORE_KEYS.uiLang, saved)
    expect(await loadUiLang(store, phone)).toBe(want)
  })

  it('an unreadable store falls back to the phone language', async () => {
    expect(await loadUiLang({ get: async () => Promise.reject(new Error('x')), set: async () => {}, remove: async () => {} }, 'zh')).toBe('zh')
  })

  it('the menu switches the lens at once, tells the page and is remembered', async () => {
    const onUiLang = vi.fn()
    const h = await bootApp({ app: { uiLang: undefined, onUiLang } })
    expect(h.a.bodyText()).toContain('Hold to talk, release to send to KK.')
    expect(h.a.statusLine()).toMatch(/^KK · Online · /)
    await h.gesture('double')
    h.a.screen.cursor = 2
    expect(h.a.bodyText()).toContain('> 3. Display: English')
    await h.gesture('click')
    expect(h.a.bodyText()).toContain('> 3. 界面：中文')
    expect(h.store.map.get(STORE_KEYS.uiLang)).toBe('zh')
    expect(onUiLang).toHaveBeenCalledWith('zh')
    await h.gesture('click')
    expect(h.store.map.get(STORE_KEYS.uiLang)).toBe('en')
  })

  it('a store that is full does not stop the switch, with no page listening', async () => {
    const store = new MemoryStore()
    store.map.set(STORE_KEYS.token, 't')
    store.set = async () => Promise.reject(new Error('full'))
    const h = await bootApp({ app: { store } })
    h.a.screen = { kind: 'menu', cursor: 2 }
    await h.gesture('click')
    await settle()
    expect(h.a.bodyText()).toContain('Menu')
    expect(h.notes()).toContain('ui lang save failed')
  })
})

describe('English screens', () => {
  it('pairing shows the English command and an honest hint; an edited reply is marked in English', async () => {
    const fetch = async (url: string) => Response.json(url.endsWith('/pair/start') ? { pairId: 'f'.repeat(32), code: '246810', expiresAt: Date.now() + 300_500 } : { status: 'expired' })
    const p = await bootApp({ token: null, app: { uiLang: 'en', fetch } })
    expect(p.a.bodyText()).toBe('Pairing code: 246810\n\nIn Slack, in your DM with KK,\ntype and send: pair 246810\n\n5:00 left')
    expect(p.a.hintText()).toBe('Waiting for Slack   2x tap: menu')
    await p.a.pairing.poll()
    expect(p.a.hintText()).toBe('Tap: new code   2x tap: menu')
    const h = await bootApp({ app: { uiLang: 'en' } })
    h.ws().frame({ t: 'history', items: [{ seq: 1, from: 'kid', text: '（已修改）Four', edited: true, at: 1, session: null }] })
    expect(h.a.bodyText()).toBe('KK: (edited) Four')
  })
})

describe('phone page', () => {
  it('fills the labels it finds and sets the page language', () => {
    const label = { textContent: '' }
    const doc = { documentElement: { lang: '' }, getElementById: (id: string) => (id === 'relay-label' ? label : null) }
    applyPageText(doc as unknown as Document, 'zh', STRINGS.zh)
    expect([doc.documentElement.lang, label.textContent]).toEqual(['zh', '你自己的 relay 地址'])
  })
})
