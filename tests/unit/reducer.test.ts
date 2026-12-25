// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { BROWSER_REDUCER_SOURCE } from '../../src/reducer.js'
import type { BrowserSummary, PageOp } from '../../src/types.js'

interface Reducer {
  reduce(state: unknown, tx: { author: string; authorTimestampMs: number; payload: Record<string, unknown> }): { ok: boolean; code?: string; state?: unknown }
  query(state: unknown, request?: unknown): unknown
}
const { default: reducer } = (await import(`data:text/javascript,${encodeURIComponent(BROWSER_REDUCER_SOURCE)}`)) as { default: Reducer }

function room() {
  let state: unknown = null
  return {
    do(author: string, cmd: string, input: Record<string, unknown> = {}): string {
      const r = reducer.reduce(state, { author, authorTimestampMs: 1, payload: { ...input, cmd } })
      if (r.ok) state = r.state
      return r.ok ? 'ok' : r.code!
    },
    get summary() { return reducer.query(state) as BrowserSummary },
    ops: (pageId: string, after = 0) => reducer.query(state, { query: 'ops', arguments: { pageId, after } }) as PageOp[],
  }
}
const click = (opId: string, pageId = 'p1') => ({ opId, pageId, kind: 'click', at: { tag: 'a', path: 'a' } })

test('only the hoster opens pages and gives seats; only controllers act', () => {
  const r = room()
  assert.equal(r.do('ada', 'host', { session: 's1', newcomers: 'viewer' }), 'ok')
  assert.equal(r.do('bob', 'host'), 'browser:host_taken')
  assert.equal(r.do('ada', 'page', { id: 'p1', url: 'https://a.example/' }), 'ok')
  assert.equal(r.do('bob', 'page', { id: 'p2' }), 'browser:host_only')
  assert.equal(r.do('bob', 'join', { label: 'Bob' }), 'ok')
  assert.equal(r.do('bob', 'op', click('o1')), 'browser:seat_required')
  assert.equal(r.do('bob', 'seat', { member: 'bob', role: 'controller' }), 'browser:host_only')
  assert.equal(r.do('ada', 'seat', { member: 'bob', role: 'controller' }), 'ok')
  assert.equal(r.do('bob', 'op', click('o1')), 'ok')
  assert.equal(r.do('mal', 'op', click('o2')), 'browser:seat_required')
  assert.equal(r.do('ada', 'seat', { member: '__proto__', role: 'controller' }), 'browser:unknown_member')
})

test('actions belong to a page, count once and stay in order', () => {
  const r = room()
  r.do('ada', 'host')
  r.do('ada', 'page', { id: 'p1', url: 'u' })
  for (const id of ['o1', 'o2', 'o2']) assert.equal(r.do('ada', 'op', click(id)), 'ok')
  r.do('bob', 'join')
  assert.equal(r.do('bob', 'op', click('o2')), 'browser:op_id_taken')
  assert.equal(r.do('bob', 'op', { ...click('o3'), author: 'ada', seq: 99, atMs: 5 }), 'ok')
  assert.deepEqual(r.ops('p1').map(o => [o.opId, o.author, o.seq]), [['o1', 'ada', 1], ['o2', 'ada', 2], ['o3', 'bob', 3]])
  assert.equal(r.ops('p1', 2).length, 1)
  assert.equal(r.do('ada', 'op', { ...click('o4'), text: 'x'.repeat(70_000) }), 'browser:too_large')
  assert.equal(r.do('ada', 'op', { ...click('o4'), kind: 'format-disk' }), 'browser:invalid_op')
  assert.equal(r.do('ada', 'op', { ...click('o5'), kind: 'wheel', path: [0, 100, 0] }), 'ok')
  assert.equal(r.do('ada', 'op', { ...click('o6'), kind: 'media', media: { action: 'play', time: 12.5 } }), 'ok')
  assert.equal(r.do('ada', 'op', { ...click('o7'), kind: 'dnd', to: { tag: 'div', path: 'body>div:nth-of-type(2)' } }), 'ok')
  r.do('ada', 'page', { id: 'p2', url: 'u2' })
  assert.equal(r.do('ada', 'op', click('o5')), 'browser:stale_page')
  assert.deepEqual(r.ops('p2'), [])
  assert.equal(r.do('bob', 'keep', { pageId: 'p1', ref: { hash: 'x' } }), 'browser:unknown_page', 'only who shared it adds its contents')
  assert.equal(r.do('bob', 'host', { takeOver: true }), 'ok')
  assert.equal(r.do('ada', 'keep', { pageId: 'p2', ref: { hash: 'x' } }), 'ok', 'the end of a recording may come late')
  assert.equal(r.do('ada', 'keep', { pageId: 'p2', ref: 'x'.repeat(3000) }), 'browser:invalid_content')
  assert.deepEqual([r.summary.host, r.summary.page, Object.keys(r.summary.seats)], ['bob', null, ['bob']])
})

test('shared shortlist pins, votes, moment bookmarks, and seamless host handoff', () => {
  const r = room()
  assert.equal(r.do('ada', 'host', { label: 'Ada' }), 'ok')
  assert.equal(r.do('bob', 'join', { label: 'Bob' }), 'ok')
  assert.equal(r.do('ada', 'page', { id: 'p1', url: 'https://airbnb.example/rooms/1' }), 'ok')
  assert.equal(r.do('bob', 'pin', { id: 'pin1', url: 'https://airbnb.example/rooms/1', title: 'Alfama Loft', note: 'Sunny balcony' }), 'ok')
  assert.equal(r.summary.pins?.length, 1)
  assert.deepEqual(r.summary.pins?.[0]?.votes, ['bob'])
  assert.equal(r.do('ada', 'vote', { id: 'pin1' }), 'ok')
  assert.deepEqual(r.summary.pins?.[0]?.votes, ['bob', 'ada'])
  assert.equal(r.do('ada', 'vote', { id: 'pin1' }), 'ok')
  assert.deepEqual(r.summary.pins?.[0]?.votes, ['bob'])
  assert.equal(r.do('ada', 'mark', { id: 'm1', label: 'Agreed on loft' }), 'ok')
  assert.equal(r.summary.marks?.length, 1)
  assert.equal(r.summary.marks?.[0]?.pageId, 'p1')
  // Handoff keeps existing seats and pins intact.
  assert.equal(r.do('bob', 'host', { takeOver: true, keepRoom: true, label: 'Bob' }), 'ok')
  assert.equal(r.summary.host, 'bob')
  assert.ok('ada' in r.summary.seats)
  assert.equal(r.summary.pins?.length, 1)
  assert.equal(r.do('bob', 'unpin', { id: 'pin1' }), 'ok')
  assert.equal(r.summary.pins?.length, 0)
})
