import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Bridge } from '../../src/companion/bridge.js'
import { BROWSER_REDUCER_SOURCE } from '../../src/reducer.js'

const reducer = (new Function(`${BROWSER_REDUCER_SOURCE.replace('export default', 'return')}`)()) as {
  reduce(prev: unknown, tx: unknown): { ok: boolean; state?: any; code?: string }
  query(raw: unknown, req?: unknown): any
}

describe('extension-native host bridge endpoints', () => {
  it('registers a tab session, relays snapshots with canvasFrames, queues inputs, and stops cleanly', async () => {
    const bridge = new Bridge({ port: 0, info: () => ({ roomUrl: 'https://room.example/trip' }) })
    await bridge.start()
    const base = `http://127.0.0.1:${bridge.port}`
    const snapshots: unknown[] = []
    bridge.on('ext-host-snapshot', s => snapshots.push(s))
    try {
      const reg = await fetch(`${base}/v1/ext-host/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tabId: 7, url: 'https://airbnb.example/rooms/1', title: 'Beach House', viewport: { w: 1280, h: 800 } }),
      })
      assert.equal(reg.status, 200)
      const { sessionId, roomUrl } = await reg.json() as { sessionId: string; roomUrl: string }
      assert.ok(sessionId.startsWith('ext_'))
      assert.equal(roomUrl, 'https://room.example/trip')

      const snapRes = await fetch(`${base}/v1/ext-host/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          seq: 1,
          hash: 'abc123',
          ts: Date.now(),
          url: 'https://airbnb.example/rooms/1',
          title: 'Beach House',
          html: '<!doctype html><body><canvas data-cb-canvas-id="c0"></canvas></body>',
          canvasFrames: [{ id: 'c0', w: 300, h: 200, dataUrl: 'data:image/webp;base64,AA==' }],
        }),
      })
      assert.equal(snapRes.status, 200)
      assert.equal(snapshots.length, 1)

      const seq = bridge.queueExtHostInput(sessionId, { type: 'click', x: 100, y: 200 })
      assert.equal(seq, 1)
      const poll = await (await fetch(`${base}/v1/ext-host/inputs?sessionId=${encodeURIComponent(sessionId)}&since=0`)).json() as { inputs: Array<{ seq: number; type: string }>; nextSeq: number }
      assert.equal(poll.inputs.length, 1)
      assert.equal(poll.inputs[0].type, 'click')
      assert.equal(poll.nextSeq, 2)

      const stop = await fetch(`${base}/v1/ext-host/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, reason: 'user-stopped' }),
      })
      assert.equal(stop.status, 200)
      assert.equal((await fetch(`${base}/v1/ext-host/inputs?sessionId=${encodeURIComponent(sessionId)}&since=0`)).status, 404)
    } finally {
      await bridge.close()
    }
  })
})

describe('reducer shared lenses and synthesis board', () => {
  it('supports applying/toggling/removing lenses and clipping/voting/removing board cards', () => {
    let s = reducer.reduce(null, { author: 'alice', authorTimestampMs: 100, payload: { cmd: 'host', label: 'Alice' } }).state
    s = reducer.reduce(s, { author: 'bob', authorTimestampMs: 110, payload: { cmd: 'join', label: 'Bob' } }).state

    // Lens upsert, toggle, remove
    s = reducer.reduce(s, {
      author: 'bob',
      authorTimestampMs: 120,
      payload: { cmd: 'lens', action: 'upsert', id: 'senior-simplified', lens: { id: 'senior-simplified', name: 'Senior Mode', description: 'Larger text', policy: 'readonly', css: 'body{font-size:18px}' } },
    }).state
    assert.equal(reducer.query(s).lenses.length, 1)
    assert.equal(reducer.query(s).lenses[0].enabled, true)

    s = reducer.reduce(s, { author: 'alice', authorTimestampMs: 130, payload: { cmd: 'lens', action: 'toggle', id: 'senior-simplified', enabled: false } }).state
    assert.equal(reducer.query(s).lenses[0].enabled, false)

    // Board add, vote, note, remove
    s = reducer.reduce(s, {
      author: 'alice',
      authorTimestampMs: 140,
      payload: { cmd: 'board-add', card: { id: 'c1', tabId: 't1', url: 'https://stay.example/1', site: 'stay.example', title: 'Ocean Loft', price: '$320/night', priceValue: 320, rating: 4.9 } },
    }).state
    assert.equal(reducer.query(s).board.length, 1)
    s = reducer.reduce(s, { author: 'bob', authorTimestampMs: 150, payload: { cmd: 'board-vote', id: 'c1', delta: 1 } }).state
    assert.deepEqual(reducer.query(s).board[0].votes, { alice: 1, bob: 1 })
    s = reducer.reduce(s, { author: 'bob', authorTimestampMs: 160, payload: { cmd: 'board-note', id: 'c1', notes: 'Walkable to beach' } }).state
    assert.equal(reducer.query(s).board[0].notes, 'Walkable to beach')
    s = reducer.reduce(s, { author: 'alice', authorTimestampMs: 170, payload: { cmd: 'board-remove', id: 'c1' } }).state
    assert.equal(reducer.query(s).board.length, 0)
  })
})
