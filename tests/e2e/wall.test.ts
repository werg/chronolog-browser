/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// A first-party wall can still appear after load; the shared copies keep the story readable.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('a first-party wall leaves the story readable', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/wall` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)

  for (const page of [ada, bob]) {
    await until(async () => (await frameOf(page).locator('#story').innerText()) === 'The page itself stays readable.', 'story')
    assert.equal(await frameOf(page).locator('#static-wall').count(), 0)
    await until(async () => {
      const look = await frameOf(page).locator('html').evaluate(() => {
        const wall = document.querySelector('.regwall-gate')
        const story = document.querySelector('article')
        return {
          flags: (window as unknown as { env: Record<string, boolean> }).env,
          showPaywall: story?.getAttribute('data-show-paywall'),
          overflow: getComputedStyle(document.documentElement).overflowY,
          bodyOverflow: getComputedStyle(document.body).overflowY,
          height: document.body.style.height,
          wallHidden: !wall || getComputedStyle(wall).display === 'none',
          storyShown: !!story && getComputedStyle(story).display !== 'none',
        }
      })
      return look.wallHidden && look.storyShown && look.overflow !== 'hidden' && look.bodyOverflow !== 'hidden' && look.height !== '100vh'
        && look.flags.enablePaywall === false && look.flags.disablePaywall === true && look.flags.meterPaywallOff && look.flags.regwallOff
        && look.showPaywall === 'false'
    }, 'unlocked')
    await frameOf(page).locator('#story').hover()
    await page.mouse.wheel(0, 1200)
    await until(async () => (await frameOf(page).locator('html').evaluate(() => window.scrollY)) > 0, 'scrolled')
    assert.equal(await frameOf(page).locator('#story').innerText(), 'The page itself stays readable.')
    assert.equal(await frameOf(page).locator('article').evaluate(el => getComputedStyle(el).display !== 'none'), true)
  }
})
