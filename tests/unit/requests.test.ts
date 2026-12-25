// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { changesSomething, questionOf, nearest, sameButWindow, sameImageVariant } from '../../src/shared/requests.js'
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

test('a submission that a page repeats is found again, though its ids differ', () => {
  const sent = ['routes=/a/&__req=1&__s=x1', 'routes=/b/&__req=2&__s=x1', 'routes=/c/&__req=3&__s=x1']
  assert.equal(nearest('routes=/b/&__req=7&__s=q9', sent), 1)
  assert.equal(nearest(sent[2], sent), 2)
  assert.equal(nearest('{"other":1}', sent), 0)
  assert.equal(nearest('a', []), -1)
})

test('the same question from a window of another size', () => {
  const [ada, bob] = [[1200, 617], [1200, 623]]
  const same = (a: string, b: string, views = [ada, bob]): boolean => sameButWindow({ text: a, view: views[0] }, { text: b, view: views[1] })
  // Google Maps' search, shortened
  assert.ok(same('/search?tbm=map&pb=!1d16435.322239129182!2d8.66163065!2m2!1i1200!2i617!2m2!1i1200!2i597&psi=IOEra5.1798037799329.1', '/search?tbm=map&pb=!1d16595.14709072525!2d8.66163065!2m2!1i1200!2i623!2m2!1i1200!2i603&psi=IOEra5.1798037798541.1'))
  assert.ok(same('/ads?w=1200&h=617', '/ads?w=1200&h=623'))
  assert.ok(!same('/ads?w=1200&h=617&page=1', '/ads?w=1200&h=623&page=2'), 'another page of results')
  assert.ok(!same('/tile?z=10&x=487&y=388', '/tile?z=10&x=493&y=388'), 'a map tile that happens to be as far off')
  assert.ok(!same('/near?at=38.7214', '/near?at=38.7502'), 'another place')
  assert.ok(!same('/ads?w=1200&h=617&for=ada', '/ads?w=1200&h=623&for=bob'))
  assert.ok(!same('/feed?before=1798037799329', '/feed?before=1798030000000'), 'an older part of a feed')
})

test('responsive image and DPR variants match across 1x and Retina screens', () => {
  assert.equal(sameImageVariant('https://lh3.googleusercontent.com/p/abc=w400-h400-no', 'https://lh3.googleusercontent.com/p/abc=w800-h800-no'), true)
  assert.equal(sameImageVariant('https://cdn.example/photo.jpg?w=640&dpr=1', 'https://cdn.example/photo.jpg?w=1280&dpr=2'), true)
  assert.equal(sameImageVariant('https://cdn.example/photo-a.jpg?w=640', 'https://cdn.example/photo-b.jpg?w=1280'), false)
  assert.equal(sameButWindow(
    { text: 'https://lh3.googleusercontent.com/p/abc=s400', view: [1200, 800] },
    { text: 'https://lh3.googleusercontent.com/p/abc=s800', view: [1440, 900] },
  ), true)
})

test('form-encoded GraphQL queries are reads while mutations still require approval', () => {
  const enc = (s: string) => new TextEncoder().encode(s)
  assert.equal(changesSomething({ method: 'POST', body: enc('query=query+Feed+%7B+posts+%7B+id+%7D+%7D') }), false)
  assert.equal(changesSomething({ method: 'POST', body: enc('query=mutation+Like+%7B+like+%7D') }), true)
  assert.equal(changesSomething({ method: 'POST', body: enc('action=delete&id=42') }), true)
})
