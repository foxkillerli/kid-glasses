import { describe, expect, it } from 'vitest'
import { paired, until, useWorld } from './player'

const world = useWorld()

describe('trouble: every failure is recovered or explained', () => {
  it('live words show while talking; the language choice reaches the transcriber', async () => {
    const w = world()
    const g = await paired(w)
    g.menu(1)
    g.menu(0)
    w.transcript = '现场字幕'
    g.gesture('click')
    await until('recording', () => g.a.voice.active)
    await g.audio()
    await g.lens('你说：现')
    g.gesture('click')
    await g.lens('我：现场字幕')
    expect(w.listens[0].url.searchParams.get('language')).toBe('zh-CN')
  })

  it('a transcriber that drops mid-sentence is replaced without losing audio', async () => {
    const w = world()
    const g = await paired(w)
    w.transcript = '断线也不丢'
    g.gesture('longStart')
    await until('recording', () => g.a.voice.active)
    await g.audio(2)
    await until('listen', () => w.listens[0]?.audioBytes === 6400)
    w.listens[0].drop()
    await until('second listen', () => w.listens[1])
    await g.audio(1)
    g.gesture('longEnd')
    await g.lens('我：断线也不丢')
    expect(w.listens[1].audioBytes).toBe(9600)
    expect(w.posts).toHaveLength(1)
  })

  it('transcriber problems: refused language hints fall back; no credit and silence are explained', async () => {
    const w = world()
    const g = await paired(w)
    w.dgMode = 'no-hints'
    await g.say('退回默认')
    w.dgMode = 'no-credit'
    await g.speak('不会发出')
    await g.lens('转写服务拒绝了')
    w.dgMode = 'ok'
    await g.speak('')
    await g.lens('没听清')
    expect(w.posts).toHaveLength(1)
  })

  it('a rate-limited Slack: the turn waits as 重发 and is sent once Slack recovers', async () => {
    const w = world()
    const g = await paired(w)
    w.slackMode = 'ratelimited'
    await g.speak('稍后送达')
    await g.lens('重发1')
    await g.lens('稍后重发')
    w.slackMode = 'ok'
    await g.lens('我：稍后送达')
    expect(w.posts.map(p => p.text)).toEqual(['〔眼镜〕稍后送达'])
  })

  it('a Slack answer from the wrong channel is a configuration error and is not retried', async () => {
    const w = world()
    const g = await paired(w)
    w.slackMode = 'no-channel'
    await g.speak('错频道')
    await g.lens('频道配置有问题')
    expect(g.a.relay.pending).toEqual([])
  })

  it('a hanging KK webhook does not hold up the next turn; a refused one is reported', async () => {
    const w = world()
    const g = await paired(w)
    w.hookMode = 'hang'
    await g.say('第一句')
    await g.say('第二句')
    w.hookMode = 'refuse'
    await g.say('第三句')
    await g.lens('没叫醒 KK')
  })

  it('losing the connection while talking cancels the turn and says so', async () => {
    const w = world()
    const g = await paired(w)
    g.gesture('longStart')
    await until('listen', () => w.listens.length)
    await g.audio()
    g.cut()
    await g.lens('这句没发出去')
    await g.lens('在线')
    await g.say('重新说')
    expect(w.posts).toHaveLength(1)
  })
})
