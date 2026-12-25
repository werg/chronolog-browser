/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Some sites do not let a shared browser in. Nobody loses the page they have over that.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

const go = async (page: Page, url: string): Promise<void> => {
  await page.getByLabel('Address').fill(url)
  await page.getByLabel('Address').press('Enter')
}
const address = (page: Page): Promise<string> => page.getByLabel('Address').inputValue()

test('a site that lets no shared browser in', { timeout: 110_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const { host } = new URL(site.url)
  const room = await openRoom({ site: `${site.url}/away` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  const card = (page: Page) => page.getByRole('alertdialog', { name: `${host} can’t be shared` })
  await room.linked(ada, bob)
  await room.pair(ada, { show: false })

  await t.test('as the first page: an explanation, not what the site shows instead', async () => {
    await card(ada).waitFor({ timeout: 20_000 })
    assert.match(await frameOf(ada).locator('body').innerText(), /can’t be shared/)
    assert.equal(await bob.locator('iframe').count(), 0)
    await go(ada, `${site.url}/welcome`)
    await frameOf(ada).locator('#search').waitFor({ timeout: 20_000 })
    assert.equal(await card(ada).count(), 0)
  })

  await t.test('later on: everyone keeps the page, and hears why', async () => {
    await ada.getByRole('button', { name: /^Share this page as it is now/ }).click()
    const anyway = ada.getByRole('button', { name: 'Show the page to everyone as it is' })
    await anyway.click({ timeout: 4_000 }).catch(() => {})
    await frameOf(bob).locator('#search').waitFor({ timeout: 20_000 })
    await go(bob, `${site.url}/away`)
    for (const page of [ada, bob]) {
      await card(page).waitFor({ timeout: 20_000 })
      assert.equal(await frameOf(page).locator('#search').count(), 1)
      await until(async () => (await address(page)) === `${site.url}/welcome`, 'the address of what is shown')
      assert.equal(await page.locator('.opening').count(), 0)
    }
    assert.match(await card(ada).innerText(), /in the window that the companion opened/)
    assert.doesNotMatch(await card(bob).innerText(), /companion/)
  })

  await t.test('each can open it on their own, or close the message', async () => {
    const [tab] = await Promise.all([bob.context().waitForEvent('page'), card(bob).getByRole('button', { name: `Open ${host} in a new tab, only for you` }).click()])
    await until(async () => tab.url() === `${site.url}/away`, 'the tab')
    await tab.close()
    assert.equal(await card(bob).count(), 0)
    await card(ada).getByRole('button', { name: 'Close' }).click()
    assert.equal(await card(ada).count(), 0)
  })

  await t.test('looking around alone, only that person hears of it', async () => {
    await bob.getByRole('button', { name: /^Use the page by yourself/ }).click()
    await go(bob, `${site.url}/away`)
    await card(bob).waitFor({ timeout: 20_000 })
    assert.equal(await card(ada).count(), 0)
    assert.equal(await address(bob), `${site.url}/welcome`)
  })
})
