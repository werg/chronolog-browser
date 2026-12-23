// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { zoomOf, apart, shareCommand, toAddress } from '../../src/client/address.js'

const SEARCH = 'https://search.test/?q=%s'
const RUN = 'npx chronolog-browser share https://example.com'

test('an address leads there, anything else is looked up', () => {
  for (const [typed, to] of [
    ['airbnb.com', 'https://airbnb.com'], [' www.example.co.uk/a?b=c d'.replace(' d', ''), 'https://www.example.co.uk/a?b=c'], ['http://a.test/x', 'http://a.test/x'],
    ['example.com:8080/x', 'https://example.com:8080/x'], ['localhost:3000', 'http://localhost:3000'], ['127.0.0.1:80/a', 'http://127.0.0.1:80/a'], ['münchen.de', 'https://münchen.de'],
    ['beach house lisbon', 'https://search.test/?q=beach%20house%20lisbon'], ['lisbon', 'https://search.test/?q=lisbon'], ['3.5 rooms', 'https://search.test/?q=3.5%20rooms'],
    ['2.5', 'https://search.test/?q=2.5'], ['ada@example.com', 'https://search.test/?q=ada%40example.com'], ['site:airbnb.com porto', 'https://search.test/?q=site%3Aairbnb.com%20porto'],
    ['javascript:alert(1)', 'https://search.test/?q=javascript%3Aalert(1)'], ['what is $& ?', 'https://search.test/?q=what%20is%20%24%26%20%3F'],
  ]) assert.equal(toAddress(typed!, SEARCH), to, typed)
})

test('the command names the site, and the account if it is to be used', () => {
  assert.equal(shareCommand(RUN, '', 'none'), null)
  assert.equal(shareCommand(RUN, 'beach house', 'none'), null)
  assert.equal(shareCommand(RUN, 'airbnb.com', 'none'), 'npx chronolog-browser share https://airbnb.com/')
  assert.equal(shareCommand(RUN, 'instagram.com', 'read-only'), 'npx chronolog-browser share https://instagram.com/ --allow-creds "https://instagram.com=read-only,https://www.instagram.com=read-only" --profile')
  assert.equal(shareCommand(RUN, 'www.a.test/x', 'interactive'), 'npx chronolog-browser share https://www.a.test/x --allow-creds "https://www.a.test=interactive,https://a.test=interactive" --profile')
})

test('a pasted address cannot say anything else to the shell', () => {
  const made = shareCommand(RUN, 'https://a.test/?q=1&b=$(id)`id`;rm"!', 'none')!
  const [, inside] = /^npx chronolog-browser share "([^"]*)"$/.exec(made) ?? []
  assert.ok(inside, made)
  assert.doesNotMatch(inside, /[$`!\\]/)
})

test('maps in windows of different sizes are not apart; another zoom or place is', () => {
  const at = (rest: string): string => `https://www.google.com/maps/@${rest}?hl=en`
  assert.equal(apart(at('38.7172605,-9.136919,15z'), at('38.7181475,-9.1361155,15z')), false)
  assert.equal(apart(at('38.7172605,-9.136919,15z'), at('38.7172605,-9.136919,16z')), true)
  assert.equal(apart(at('38.7172605,-9.136919,15z'), at('38.7572605,-9.136919,15z')), true)
  assert.equal(apart('https://a.test/rooms/1', 'https://a.test/rooms/2'), true)
  assert.equal(apart('https://a.test/x', 'https://a.test/x?photo=1.5'), true)
})

test('how far a map is zoomed in is read from its address', () => {
  assert.equal(zoomOf('https://www.google.com/maps/@38.7213039,-9.1092593,16z?hl=en'), 16)
  assert.equal(zoomOf('https://www.openstreetmap.org/#map=15/38.7213/-9.1393'), 15)
  assert.equal(zoomOf('https://maps.test/#15.25/38.7213/-9.1393'), 15.25)
  assert.equal(zoomOf('https://www.airbnb.com/s/Lisbon--Portugal/homes'), null)
  assert.equal(zoomOf('https://news.test/2026/12/23'), null)
})
