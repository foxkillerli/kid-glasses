import { describe, expect, it } from 'vitest'
import { glasses, paired, until, useWorld } from './player'

const world = useWorld()

describe('everyday use: glasses, relay and Slack end to end', () => {
  it('pairs with a pasted command, sends speech, wakes KK and shows the reply', async () => {
    const w = world()
    const g = await paired(w, code => `\`配对 ${code}\``)
    const post = await g.say('今天几点放学')
    expect(post).toMatchObject({ text: '〔眼镜〕今天几点放学', threadTs: null })
    await until('webhook', () => w.hooks.length)
    expect(w.hooks[0]).toMatchObject({ text: '今天几点放学', thread_ts: post.ts, signed: true })
    expect(w.listens[0].audioBytes).toBe(9600)
    expect(w.listens[0].url.searchParams.getAll('language_hint')).toEqual(['zh', 'en'])
    await w.kk('三点半', { thread_ts: post.ts })
    await g.lens('KK：三点半')
  })

  it('a saved pairing survives a restart, and history is shown again', async () => {
    const w = world()
    const g = await paired(w)
    await g.say('记住这句')
    const again = await glasses(w, g.store)
    await again.lens('在线')
    await again.lens('我：记住这句')
  })

  it('one conversation is one Slack thread, and 新对话 starts another', async () => {
    const w = world()
    const g = await paired(w)
    g.menu(3)
    await g.lens('已开始新对话')
    const a = await g.say('第一句')
    const b = await g.say('第二句')
    g.menu(3)
    const c = await g.say('新话题')
    expect([a.threadTs, b.threadTs, c.threadTs]).toEqual([null, a.ts, null])
  })

  it('a reply sent while the phone is offline is shown whole after reconnecting', async () => {
    const w = world()
    const g = await paired(w)
    g.cut()
    await g.lens('离线')
    await w.kk('你离线时的回复')
    await g.lens('KK：你离线时的回复')
    expect(g.a.conv.revealing).toBe(false)
  })

  it('an edited reply is shown as changed, and forged Slack events are refused', async () => {
    const w = world()
    const g = await paired(w)
    await w.event({ subtype: 'message_changed', message: { bot_id: 'B0KK00001', text: '改成四点', ts: '5.5' }, previous_message: { text: '三点' } })
    await g.lens('（已修改）改成四点')
    expect((await w.kk('假的', {}, 'wrong-secret')).status).toBe(401)
    expect(await (await w.kk('别的机器人', { bot_id: 'B0OTHER01' })).text()).toBe('ignored: not-kid')
    expect(g.a.bodyText()).not.toMatch(/假的|别的机器人/)
  })

  it('two glasses: only one can talk at a time, both see the conversation', async () => {
    const w = world()
    const one = await paired(w)
    const two = await paired(w)
    one.gesture('longStart')
    await until('one recording', () => w.listens.length)
    two.gesture('longStart')
    await two.lens('另一副眼镜正在说话')
    w.transcript = '大家都看到'
    await one.audio()
    one.gesture('longEnd')
    await one.lens('我：大家都看到')
    await two.lens('我：大家都看到')
  })

  it('the whole first run works in English: pair, talk, reply, edit, unpair', async () => {
    const w = world()
    const g = await glasses(w, undefined, 'en')
    await g.lens('type and send: pair ')
    await w.fox(`pair ${/pair (\d{6})/.exec(g.a.bodyText())?.[1]}`)
    await g.lens('Online')
    await g.speak('what time is pickup')
    await g.lens('Me: what time is pickup')
    await w.kk('Half past three')
    await g.lens('KK: Half past three')
    await w.event({ subtype: 'message_changed', message: { bot_id: 'B0KK00001', text: 'Four', ts: '5.5' }, previous_message: { text: 'Three' } })
    await g.lens('KK: (edited) Four')
    await w.fox('unpair')
    await g.lens('Pairing code: ', 25_000)
  })
})
