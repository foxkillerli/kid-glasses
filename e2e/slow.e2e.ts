import { describe, expect, it } from 'vitest'
import { paired, until, useWorld } from './player'

const world = useWorld()

describe('slow paths: 10 s deadlines and signing out', () => {
  it('a Slack post that lands but never answers is found, not posted twice', async () => {
    const w = world()
    const g = await paired(w)
    w.slackMode = 'lands-but-hangs'
    await g.speak('只发一次')
    await g.lens('Slack 连不上', 15_000)
    w.slackMode = 'ok'
    await g.lens('我：只发一次')
    expect(w.posts).toHaveLength(1)
  })

  it('撤销配对 signs the glasses out and shows a new code', async () => {
    const w = world()
    const g = await paired(w)
    await w.fox('撤销配对')
    await g.lens('配对码：', 25_000)
  })

  it('a socket that never signs in is closed after 10 s with 4408', async () => {
    const w = world()
    const ws = new WebSocket(`${w.origin.replace('http', 'ws')}/device`, ['kg.v1'])
    const frames: string[] = []
    ws.onmessage = e => {
      frames.push(JSON.parse(String(e.data)).code)
      ws.close()
    }
    await until('close', () => frames.length, 14_000)
    expect(frames).toEqual(['auth-timeout'])
  })
})
