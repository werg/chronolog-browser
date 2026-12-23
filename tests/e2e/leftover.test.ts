/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// A leftover overlay the standing filter does not know can still be hidden after looking at the live copy.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('the hoster can hide a leftover overlay for every copy', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/leftover` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  await ada.getByRole('button', { name: 'Show the page to everyone as it is' }).click()

  for (const page of [ada, bob]) {
    await until(async () => (await frameOf(page).locator('#story').innerText()) === 'The page itself stays readable.', 'story')
    await until(async () => (await frameOf(page).locator('#acme-gate').count()) > 0, 'overlay')
  }

  // Offered, not laid over the page
  await ada.getByRole('button', { name: /^Take something off the page/ }).click()
  const hide = ada.getByRole('button', { name: /^Take “/ })
  await until(async () => (await hide.count()) > 0, 'hoster leftover')
  await hide.first().click()

  for (const page of [ada, bob]) {
    await until(async () => {
      const look = await frameOf(page).locator('html').evaluate(() => {
        const gate = document.querySelector('#acme-gate')
        const story = document.querySelector('article')
        return {
          hidden: !gate || getComputedStyle(gate).display === 'none',
          storyShown: !!story && getComputedStyle(story).display !== 'none',
          overflow: getComputedStyle(document.documentElement).overflowY,
          bodyOverflow: getComputedStyle(document.body).overflowY,
        }
      })
      return look.hidden && look.storyShown && look.overflow !== 'hidden' && look.bodyOverflow !== 'hidden'
    }, 'hidden leftover')
    await frameOf(page).locator('#story').hover()
    await page.mouse.wheel(0, 1200)
    await until(async () => (await frameOf(page).locator('html').evaluate(() => window.scrollY)) > 0, 'scrolled')
    assert.equal(await frameOf(page).locator('#story').innerText(), 'The page itself stays readable.')
  }
})
