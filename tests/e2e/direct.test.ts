/// <reference lib="dom" />
// SPDX-License-Identifier: MIT
// Lightening the hoster's load: public files come straight from the site, and others once.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { NetworkGuard } from '../../src/companion/share.js'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

const received = (page: Page): Promise<number> => page.evaluate(() => (globalThis as unknown as { view: { traffic(): { received: number } } }).view.traffic().received)
const wide = (page: Page, id: string): Promise<number> => frameOf(page).locator(`#${id}`).evaluate(e => (e as HTMLImageElement).naturalWidth)
const film = (page: Page): Promise<string> => frameOf(page).locator('#film').innerText()

for (const record of [false, true]) test(`others load public files from the site, and the rest from the hoster (${record ? '' : 'not '}recorded)`, { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/media`, guard: new NetworkGuard({ allowPrivate: true }) })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada, { show: false, record })
  await ada.getByRole('button', { name: 'See who is here and who may control the page' }).click()
  const setting = ada.getByLabel('Others load public parts of the page straight from the site')
  assert.equal(await setting.isChecked(), true)
  assert.equal(await bob.getByText('straight from the site').count(), 0)
  await ada.getByRole('button', { name: /^Share this page as it is now/ }).click()
  if (!record) await bob.getByRole('button', { name: 'Join in' }).click({ timeout: 3_000 }).catch(() => {})
  for (const page of [ada, bob]) {
    for (const id of ['open', 'fickle', 'own']) await until(async () => (await wide(page, id)) === 40, `shows ${id}`, 20_000)
    await until(async () => (await film(page)) === 'film 300000 1', 'has the film', 20_000)
    await until(async () => (await frameOf(page).locator('body').getAttribute('data-at')) === '/media', 'the rewritten script ran')
  }
  await bob.getByText('so it sees your internet address').waitFor()
  const byBob = site.asked.filter(a => a.endsWith(room.url)).sort()
  assert.deepEqual(byBob, ['/far.js', '/fickle.svg', '/film.bin', '/open.svg', '/own.svg'].map(p => `${p} ${room.url}`))
  const before = await received(bob)
  assert.ok(before < 250_000, `the film did not come from Ada: ${before}`)

  // The same file again, for a script of the page: nobody sends it once more.
  await frameOf(ada).locator('#again').click()
  for (const page of [ada, bob]) await until(async () => (await film(page)) === 'film 300000 2', 'the film again')
  assert.ok((await received(bob)) - before < 50_000)
  assert.equal(site.asked.filter(a => a === `/film.bin ${room.url}`).length, 1)

  // A script sees where its answer came from.
  for (const page of [ada, bob]) assert.deepEqual(await frameOf(page).locator('body').evaluate(() => Promise.all(['/who?a#b', '/led'].map(async p => (await fetch(p)).url))), [`${site.url}/who?a`, `${site.url}/led-there`])

  // The setting can be taken back at any time.
  if (!(await setting.isVisible())) await ada.getByRole('button', { name: 'See who is here and who may control the page' }).click()
  await setting.click()
  await until(async () => !(await setting.isChecked()), 'switched off')
  if (!record) return
  // The recording has the files, too: it plays without the site.
  await ada.getByRole('button', { name: 'Stop sharing' }).click()
  site.close()
  await bob.getByRole('heading', { name: 'Share a browser with everyone here' }).waitFor({ timeout: 10_000 })
  await ada.waitForTimeout(1500)
  const cy = await room.open('Cy')
  await cy.getByRole('button', { name: 'Recordings' }).first().click()
  await cy.locator('.replay-body li button').last().click({ timeout: 10_000 })
  const played = cy.frameLocator('[data-testid="recording-frame"]')
  await until(async () => (await played.locator('#film').innerText()).startsWith('film 300000'), 'plays the film', 20_000)
  await until(async () => (await played.locator('#open').evaluate(e => (e as HTMLImageElement).naturalWidth)) === 40, 'plays the picture', 20_000)
})
