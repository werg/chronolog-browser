/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Copies are allowed to differ: on purpose with "Just me", or because the page went another way.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { frameOf, logOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('a page of one\'s own', { timeout: 80_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  const text = (page: typeof ada, id: string) => frameOf(page).locator(id).innerText()
  const shows = (page: typeof ada, id: string, value: string | RegExp) => until(async () => { const v = await text(page, id); return typeof value === 'string' ? v === value : value.test(v) }, `${id} ${value}`, 15_000)
  await shows(bob, '#socket', 'welcome;echo hi;')
  await shows(ada, '#socket', 'welcome;echo hi;')
  const justMe = (page: typeof ada) => page.getByRole('button', { name: /^Use the page by yourself/ })

  await t.test('each copy reads for itself', async () => {
    await new Promise(r => setTimeout(r, 3100))
    const read = (page: typeof ada) => frameOf(page).locator('body').evaluate(() => fetch('/api/feed').then(r => r.text()))
    const first = await read(ada)
    await new Promise(r => setTimeout(r, 3100))
    assert.notEqual(await read(bob), first)
  })

  await t.test('"Just me" keeps the page as it is, and what happens there stays there', async () => {
    await frameOf(ada).locator('#count').click()
    await shows(bob, '#count', '1')
    const logged = (await logOf(ada)).length
    await justMe(bob).click()
    await shows(bob, '#count', '1')
    await frameOf(bob).locator('#count').click()
    await frameOf(bob).locator('#name').pressSequentially('secret plan')
    await shows(bob, '#count', '2')
    await frameOf(bob).locator('#save').click()
    await shows(bob, '#saved', 'refused')
    await frameOf(ada).locator('#more').click()
    await shows(ada, '#more-out', 'lazy /lazy.js')
    assert.equal(await text(ada, '#count'), '1')
    assert.equal(await text(ada, '#echo'), '')
    assert.equal(site.counts['POST /api/save'], undefined)
    assert.equal((await logOf(ada)).length, logged + 1)
  })

  await t.test('links and the address bar lead only this person', async () => {
    await frameOf(bob).locator('#next').click()
    await shows(bob, 'h1', 'Next page')
    assert.equal(await text(ada, 'h1'), 'Home')
    await bob.getByLabel('Address').fill(`${site.url}/inner`)
    await bob.getByLabel('Address').press('Enter')
    await frameOf(bob).locator('#in').waitFor()
    assert.equal(await text(ada, 'h1'), 'Home')
  })

  await t.test('and back: the shared page, with what happened meanwhile', async () => {
    await justMe(bob).click()
    await shows(bob, 'h1', 'Home')
    for (const [id, value] of [['#count', '1'], ['#more-out', 'lazy /lazy.js'], ['#echo', '']]) await shows(bob, id, value)
    await frameOf(bob).locator('#count').click()
    await shows(ada, '#count', '2')
  })

  await t.test('the hoster can do it too, and the others notice nothing', async () => {
    await justMe(ada).click()
    await frameOf(ada).locator('#next').click()
    await shows(ada, 'h1', 'Next page')
    await frameOf(bob).locator('#count').click()
    await shows(bob, '#count', '3')
    await justMe(ada).click()
    await shows(ada, '#count', '3')
  })

  await t.test('a field that the page swaps in mid-word holds the same text everywhere', async () => {
    await frameOf(bob).locator('.find').click()
    await bob.keyboard.type('enigma machine', { delay: 60 })
    const value = (page: typeof ada) => frameOf(page).locator('.find').inputValue()
    // The swap may cost the person typing a letter; the others then lack the same one.
    await until(async () => { const [a, b] = [await value(ada), await value(bob)]; if (a !== b) throw new Error(`${a} / ${b}`); return b.length > 10 && (await logOf(bob)).at(-1)?.text?.includes('machine') }, 'same')
  })

  await t.test('a copy that lacks what someone used says so, and catches up when asked', async () => {
    const catchUp = bob.getByRole('button', { name: /^Someone did something/ })
    assert.equal(await catchUp.isVisible(), false)
    await frameOf(bob).locator('body').evaluate(() => { for (const el of document.querySelectorAll('button')) el.remove(); document.querySelector('h1')!.textContent = 'Mine' })
    await frameOf(ada).locator('#count').click()
    await catchUp.waitFor({ timeout: 10_000 })
    assert.equal(await text(bob, 'h1'), 'Mine', 'nothing is taken away unasked')
    await catchUp.click()
    await shows(bob, 'h1', 'Home')
    await shows(bob, '#count', '4')
    assert.equal(await catchUp.isVisible(), false)
  })
})
