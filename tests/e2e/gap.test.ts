/// <reference lib="dom" />
// SPDX-License-Identifier: MIT
// A script the site does not have must not freeze the copies.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('a missing script leaves the copies usable', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/gap` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  for (const page of [ada, bob]) await until(async () => (await frameOf(page).locator('#miss').innerText()) === 'missed', 'missed')
  await frameOf(ada).locator('#alive').click()
  for (const page of [ada, bob]) await until(async () => (await frameOf(page).locator('#alive').innerText()) === '1', 'alive')
  assert.equal(site.counts['GET /no-such-chunk.js']! > 0, true)
})
