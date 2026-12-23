/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Whoever shares has the page alone first: cookie boxes, pop-ups and signing in are over before anyone looks.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { frameOf, logOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

const CLEAN = /^Take something off the page/
const SHOW = /^Share this page as it is now/
const history = (page: Page): Promise<string> => page.evaluate(async () => {
  const { app } = globalThis as unknown as { app: { readView(): Promise<{ query(topic: string, q: unknown): Promise<unknown>; release(): Promise<void> }> } }
  const view = await app.readView()
  const found = JSON.stringify([await view.query('browser', {}), await view.query('browser', { query: 'pages' })])
  await view.release()
  return found
})

test('getting a page ready before the others see it', { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/welcome` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada, { show: false })
  const waits = bob.getByRole('heading', { name: /is getting the page ready/ })

  await t.test('the others wait, and nothing of it reaches them or the log', async () => {
    await frameOf(ada).locator('#close').click()
    await frameOf(ada).locator('#necessary').click()
    await frameOf(ada).locator('#search').fill('a surprise')
    await waits.waitFor()
    await bob.waitForTimeout(800)
    assert.equal(await bob.locator('iframe').count(), 0)
    assert.equal(await bob.getByLabel('Address').inputValue(), '')
    assert.doesNotMatch(await history(ada), /welcome|surprise/)
  })

  await t.test('what has no way to close comes off', async () => {
    await ada.getByRole('button', { name: CLEAN }).click()
    await ada.getByRole('button', { name: /^Take “Get our app/ }).click()
    await ada.getByRole('button', { name: CLEAN }).click()
    await until(async () => !(await frameOf(ada).locator('#promo-banner').isVisible()), 'gone')
  })

  await t.test('then everyone gets the page as it was left', async () => {
    await ada.getByRole('button', { name: SHOW }).click()
    for (const page of [bob, ada]) {
      await until(async () => (await frameOf(page).locator('#search').inputValue()) === 'a surprise', 'what was filled in', 20_000)
      for (const id of ['#cookies', '#genius-modal', '#promo-banner']) await until(async () => !(await frameOf(page).locator(id).isVisible()), `${id} stays closed`)
    }
    assert.equal(await waits.count(), 0)
    // The page asked for this by itself before Bob had it: he gets the same answer, and the site is not asked again.
    await until(async () => (await frameOf(bob).locator('#rates').innerText()) === 'rate 1, tax 1', 'what the page had asked for by itself', 15_000)
    assert.match(await history(ada), /welcome/)
    assert.equal(site.counts['GET /welcome'], 1)
  })

  await t.test('the hoster hears that the others see the same', async () => {
    await ada.getByText('Bob sees the page as you do.').waitFor({ timeout: 15_000 })
  })

  await t.test('anyone who may click can point at something to take it off, and put it back', async () => {
    await bob.getByRole('button', { name: CLEAN }).click()
    await bob.getByRole('button', { name: /^Point at something/ }).click()
    await frameOf(bob).locator('#on').hover()
    await bob.locator('.aim:not(.hidden)').waitFor()
    await frameOf(bob).locator('#on').click()
    for (const page of [bob, ada]) await until(async () => !(await frameOf(page).locator('#on').isVisible()), 'taken off')
    assert.match(await ada.getByLabel('Address').inputValue(), /welcome/, 'the click did nothing else')
    await ada.getByText('Bob took “On” off the page.').waitFor()
    await ada.getByRole('button', { name: CLEAN }).click()
    await ada.getByRole('button', { name: /^Put “On” back/ }).click()
    await ada.getByRole('button', { name: CLEAN }).click()
    for (const page of [bob, ada]) await until(async () => frameOf(page).locator('#on').isVisible(), 'back')
  })

  await t.test('after signing in it opens anew, and nothing typed there goes along', async () => {
    await ada.getByRole('button', { name: /^Have the browser to yourself/ }).click()
    await waits.waitFor()
    await until(async () => (await frameOf(ada).locator('#search').inputValue()) === '', 'a page of her own')
    await frameOf(ada).locator('#close').click()
    await frameOf(ada).locator('#search').fill('ada@mail.test')
    await frameOf(ada).locator('#pass').fill('geheim')
    await ada.getByRole('button', { name: SHOW }).click()
    await until(async () => (await frameOf(bob).locator('#seen').innerText()) === 'lang pt', 'what the site stored', 20_000)
    assert.equal(await frameOf(bob).locator('#cookies').isVisible(), false)
    await bob.waitForTimeout(500)
    assert.equal(await frameOf(bob).locator('#search').inputValue(), '')
    assert.doesNotMatch(JSON.stringify(await logOf(bob)), /mail|geheim/)
  })

  await t.test('and again later, on the way to another page', async () => {
    await ada.getByRole('button', { name: /^Have the browser to yourself/ }).click()
    await waits.waitFor()
    await ada.getByRole('button', { name: SHOW }).waitFor()
    await frameOf(ada).locator('#close').click()
    await frameOf(ada).locator('#on').click()
    await until(async () => (await ada.getByLabel('Address').inputValue()).endsWith('/next?x=1'), 'went on')
    await bob.waitForTimeout(500)
    assert.doesNotMatch(await bob.getByLabel('Address').inputValue(), /next/)
    assert.doesNotMatch(await history(bob), /next/)
    const cleo = await room.open('Cleo')
    await cleo.getByRole('heading', { name: /is getting the page ready/ }).waitFor({ timeout: 20_000 })
    await ada.getByRole('button', { name: SHOW }).click()
    for (const page of [bob, cleo]) await until(async () => (await page.getByLabel('Address').inputValue()).endsWith('/next?x=1') && (await page.locator('iframe').count()) > 0, 'there too', 20_000)
  })

  await t.test('sharing again starts alone again', async () => {
    await ada.getByRole('button', { name: 'Stop sharing' }).click()
    await room.pair(ada, { show: false })
    await ada.getByRole('button', { name: SHOW }).waitFor()
    await waits.waitFor()
  })
})

test('a copy that came out different is put right by itself', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/moody` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada, { show: false })
  await ada.getByRole('button', { name: SHOW }).waitFor()
  await ada.getByRole('button', { name: SHOW }).click()
  await until(async () => /Room 7/.test(await frameOf(bob).locator('body').innerText()), 'opened')
  // As when a script of the site gives up in one copy only
  await frameOf(bob).locator('html').evaluate(() => { document.body.innerHTML = '<p>Something went wrong here</p>' })
  await until(async () => /Room 7/.test(await frameOf(bob).locator('body').innerText()), 'put right', 25_000)
  await ada.getByText('Bob sees the page as you do.').waitFor({ timeout: 15_000 })
})

for (const [path, when] of [['dawdle', 'comes late'], ['early', 'shows before its button works']]) test(`a pop-up closed while getting ready stays closed, even where it ${when}`, { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/${path}` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada, { show: false })
  await frameOf(ada).locator('#dismiss').waitFor({ timeout: 25_000 })
  await ada.waitForTimeout(4000)
  await frameOf(ada).locator('#dismiss').click()
  await ada.getByRole('button', { name: SHOW }).click()
  await frameOf(bob).locator('#closed').waitFor({ timeout: 20_000 })
  await until(async () => (await frameOf(bob).locator('#closed').innerText()) === '1', 'closed for Bob, too', 30_000)
  assert.equal(await frameOf(bob).locator('#dismiss').count(), 0)
  assert.equal(await frameOf(ada).locator('#closed').innerText(), '1')
})
