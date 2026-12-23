// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { questionOf } from '../../src/shared/requests.js'
import { alike } from '../../src/shared/alike.js'

const key = (url: string, body: unknown): string => questionOf({ t: 'fetch', url, method: 'POST' }, new TextEncoder().encode(JSON.stringify(body))).key

test('what a page submits by itself is told apart by what it is about, not by ids and times', () => {
  const at = 'https://a.test/graphql'
  assert.equal(key(at, { operationName: 'map', id: 1 }), key(at, { operationName: 'map', id: 2 }))
  assert.notEqual(key(at, { operationName: 'map' }), key(at, { operationName: 'prices' }))
  assert.notEqual(key(`${at}?operationName=map`, {}), key(`${at}?operationName=prices`, {}))
  assert.equal(key(at, 'no object'), key(at, null))
})

test('copies are alike when most lines are there and nothing more lies over them', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`)
  assert.equal(alike({ lines, over: [] }, { lines: lines.slice(0, 7), over: [] }), true)
  assert.equal(alike({ lines, over: [] }, { lines: lines.slice(0, 3), over: [] }), false)
  assert.equal(alike({ lines, over: [] }, { lines, over: ['Sign in, save money'] }), false)
  assert.equal(alike({ lines, over: ['Menu'] }, { lines, over: [] }), true)
})
