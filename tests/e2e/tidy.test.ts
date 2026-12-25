/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// What spares the hoster work before showing a page: refused cookies, clean-ups that are kept, and a warning.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

const CLEAN = /^Take something off the page/
const SHOW = /^Share this page as it is now/
const REFUSE = /^Answer cookie boxes by itself/

test('cookie boxes are refused for the hoster, on every page and for everyone, if they want that', { timeout: 120_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/jar` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada, { show: false })
  const saved = (page: Page): Promise<string> => frameOf(page).locator('#saved').innerText()
  const now = async (page: Page, sel: string): Promise<string> => frameOf(page).locator(sel).innerText({ timeout: 400 }).catch(() => '')
  await frameOf(ada).locator('#jar').waitFor()
  await ada.waitForTimeout(2500)
  assert.equal(await saved(ada), '', 'nothing is answered unasked')
  await ada.getByRole('button', { name: REFUSE }).click()
  await until(async () => (await now(ada, '#saved')) === 'necessary 1 kept', 'refused')
  assert.equal(await ada.getByRole('button', { name: REFUSE }).getAttribute('aria-pressed'), 'true')
  await ada.getByText('Answered a cookie box with “Only necessary”.').waitFor()
  await ada.getByRole('button', { name: SHOW }).click()
  await until(async () => (await now(bob, '#saved')) === 'necessary 1 kept', 'refused for Bob, too', 20_000)
  assert.equal(await frameOf(bob).locator('#jar').count(), 0)
  await frameOf(bob).locator('#next').click()
  for (const page of [ada, bob]) {
    await until(async () => (await now(page, '#at')) === '/jar2', 'next page', 30_000)
    await until(async () => (await now(page, '#saved')) === 'necessary 1 kept', 'refused on the next page', 30_000)
  }
  await ada.waitForTimeout(1500)
  for (const page of [ada, bob]) assert.equal(await saved(page), 'necessary 1 kept', 'and only once')
  assert.equal(site.counts['POST /save-choice'], 2)
  assert.equal(await ada.locator('.request').count(), 0, 'nobody is asked for leave')
  assert.equal(await bob.getByRole('button', { name: REFUSE }).isVisible(), false)
})

test('the hoster is warned before showing a page that something covers', { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/yes` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada, { show: false })
  await ada.getByRole('button', { name: REFUSE }).click()
  await frameOf(ada).locator('#jar').waitFor()
  await ada.waitForTimeout(2500)
  assert.equal(await frameOf(ada).locator('#saved').innerText(), '', 'never agrees to more')
  await ada.getByRole('button', { name: SHOW }).click()
  const warning = ada.getByRole('alertdialog', { name: 'Something still covers the page' })
  await warning.getByText('A cookie box is still open').waitFor()
  assert.equal(await bob.locator('iframe').count(), 0, 'nobody sees it yet')
  await warning.getByRole('button', { name: 'Go back to the page' }).click()
  await frameOf(ada).locator('#all').click()
  await ada.getByRole('button', { name: SHOW }).click()
  await until(async () => (await frameOf(bob).locator('#saved').innerText()) === 'everything', 'shown at once now', 20_000)
  await ada.getByRole('button', { name: /^Have the browser to yourself/ }).click()
  await ada.getByLabel('Address').fill(`${site.url}/pinned`)
  await ada.getByLabel('Address').press('Enter')
  await frameOf(ada).locator('#more').waitFor()
  await ada.getByRole('button', { name: SHOW }).click()
  await frameOf(bob).locator('#more').waitFor({ timeout: 20_000 })
  await ada.getByRole('button', { name: /^Have the browser to yourself/ }).click()
  await ada.getByLabel('Address').fill(`${site.url}/welcome`)
  await ada.getByLabel('Address').press('Enter')
  await frameOf(ada).locator('#genius-modal').waitFor()
  await ada.getByRole('button', { name: SHOW }).click()
  await warning.getByText('Sign in, save money').waitFor()
  await warning.getByRole('button', { name: 'Show the page to everyone as it is' }).click()
  await frameOf(bob).locator('#genius-modal').waitFor({ timeout: 20_000 })
})

test('what was taken off a site stays off the next time, until it is put back', { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const dir = await mkdtemp(join(tmpdir(), 'cb-kept-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keepIn = join(dir, 'kept.json')
  const banner = (page: Page) => frameOf(page).locator('#promo-banner')
  const share = async () => {
    const room = await openRoom({ site: `${site.url}/welcome`, keepIn })
    t.after(() => room.close())
    const ada = await room.open('Ada')
    await room.pair(ada, { show: false })
    await frameOf(ada).locator('#on').waitFor()
    return ada
  }
  const first = await share()
  await first.getByRole('button', { name: CLEAN }).click()
  await first.getByRole('button', { name: /^Take “Get our app/ }).click()
  await banner(first).waitFor({ state: 'hidden' })
  await first.getByRole('button', { name: REFUSE }).click()
  await until(async () => JSON.parse(await readFile(keepIn, 'utf8')).refuseCookies, 'written down')

  const next = await share()
  await next.getByText('One thing stays off this site, as last time.').waitFor()
  await banner(next).waitFor({ state: 'hidden' })
  assert.equal(await next.getByRole('button', { name: REFUSE }).getAttribute('aria-pressed'), 'true')
  await next.getByRole('button', { name: CLEAN }).click()
  await next.getByRole('button', { name: /^Put “Get our app” back/ }).click()
  await banner(next).waitFor()
  assert.deepEqual(JSON.parse(await readFile(keepIn, 'utf8')), { refuseCookies: true, loadDirectly: true, sites: {} })
})
