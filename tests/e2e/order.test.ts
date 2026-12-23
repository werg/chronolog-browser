/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// People act at the same moment. Everyone sees their own action at once; in the end all copies went
// the way the log says.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { frameOf, logOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

for (const record of [true, false]) {
  test(`two people at once end up with the same page (${record ? 'recorded' : 'not recorded'})`, { timeout: 80_000 }, async (t: TestContext) => {
    const site = await startSite()
    t.after(() => site.close())
    const room = await openRoom({ site: site.url })
    t.after(() => room.close())
    const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
    await room.linked(ada, bob)
    await room.pair(ada, { record })
    const look = (page: Page) => frameOf(page).locator('body').evaluate(() => JSON.stringify([[...document.querySelectorAll('#todos li')].map(l => l.textContent), (document.querySelector('#todo') as HTMLInputElement).value, document.querySelector('#count')!.textContent, document.querySelector('#feed')!.textContent]))
    const same = (what: string): Promise<string> => until(async () => {
      const seen = await Promise.all([look(ada), look(bob)])
      if (seen[0] !== seen[1]) throw new Error(seen.join(' / '))
      // Still the same after everything had time to arrive.
      await new Promise(r => setTimeout(r, 1200))
      const again = await Promise.all([look(ada), look(bob)])
      if (again[0] !== seen[0] || again[1] !== seen[0]) throw new Error(again.join(' / '))
      return seen[0]
    }, what, 30_000)
    for (const page of [ada, bob]) await frameOf(page).locator('#socket').getByText('echo hi').waitFor({ timeout: 20_000 })

    await t.test('both type into one field and press Enter', async () => {
      for (let round = 0; round < 3; round++) {
        await Promise.all([ada, bob].map(async (page, i) => {
          await frameOf(page).locator('#todo').pressSequentially(`${'ab'[i]}${round}`, { delay: 20 })
          await frameOf(page).locator('#todo').press('Enter')
        }))
      }
      const [things] = JSON.parse(await same('one list')) as [string[]]
      assert.ok(things.length, 'something is on it')
    })

    await t.test('one goes back in the page while the other clicks', async () => {
      await frameOf(ada).locator('#push').click()
      await same('pushed')
      await Promise.all([frameOf(ada).locator('#count').click(), bob.getByRole('button', { name: 'Back', exact: true }).click(), frameOf(bob).locator('#save').click()])
      await ada.getByRole('button', { name: 'Allow once' }).click({ timeout: 10_000 })
      await same('one state')
      assert.equal(site.counts['POST /api/save'], 1, 'starting over submits nothing again')
    })

    await t.test('the one typing keeps the caret, and loses no letter', async () => {
      const name = frameOf(ada).locator('#name')
      await name.pressSequentially('one two', { delay: 30 })
      for (let i = 0; i < 4; i++) await Promise.all([frameOf(bob).locator('#push').click(), frameOf(ada).locator('#count').click()])
      await name.click()
      await name.press('End')
      await ada.keyboard.type(' three four five six', { delay: 90 })
      await until(async () => (await frameOf(bob).locator('#name').inputValue()) === 'one two three four five six', 'all letters', 15_000)
      assert.equal(await name.inputValue(), 'one two three four five six')
      await same('still one state')
    })
    if (record) assert.ok((await logOf(ada)).length > 10)
    assert.equal(await ada.getByRole('button', { name: /^Someone did something/ }).isVisible(), false, 'nobody has to ask for it')
  })
}

test('a page that never comes to rest can still be caught up with', { timeout: 80_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/restless` })
  t.after(() => room.close())
  const ada = await room.open('Ada')
  await room.pair(ada)
  const count = (page: Page) => frameOf(page).locator('#count')
  await count(ada).waitFor()
  for (let i = 0; i < 12; i++) await count(ada).click()
  await until(async () => (await logOf(ada)).length === 12, 'in the log')
  const bob = await room.open('Bob')
  await count(bob).waitFor()
  const began = Date.now()
  await until(async () => (await count(bob).innerText()) === '12', 'caught up', 50_000)
  const took = Date.now() - began
  t.diagnostic(`${took} ms`)
  assert.ok(took < 15_000, `${took} ms`)
})

test('sharing starts and works in a room that never stops changing', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  for (const page of [ada, bob]) await page.evaluate(() => (globalThis as unknown as { stir(): void }).stir())
  await room.pair(ada)
  await frameOf(bob).locator('#count').click({ timeout: 15_000 })
  await until(async () => (await frameOf(ada).locator('#count').innerText()) === '1', 'the click')
  await ada.getByRole('button', { name: 'Stop sharing' }).click()
  await ada.getByRole('heading', { name: 'Share a browser with everyone here' }).waitFor({ timeout: 10_000 })
})

test('letters typed while someone else is typing in the same field are there once', { timeout: 80_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  const field = (page: Page) => frameOf(page).locator('#name')
  for (const page of [ada, bob]) await frameOf(page).locator('#socket').getByText('echo hi').waitFor({ timeout: 20_000 })
  await field(ada).focus()
  await field(bob).pressSequentially('b')
  await until(async () => (await field(ada).inputValue()) === 'b', 'the first letter')
  // Ada is done while Bob is still in the middle of it.
  await Promise.all([field(ada).pressSequentially('aa', { delay: 100 }), field(bob).pressSequentially('cccccccccc', { delay: 200 })])
  await until(async () => {
    const [one, other] = await Promise.all([ada, bob].map(p => field(p).inputValue()))
    if ([...one].sort().join('') !== 'aabcccccccccc' || one !== other) throw new Error(`${one} / ${other}`)
    return true
  }, 'every letter once, and the same for both', 12_000)
  // Someone who comes now repeats it from the log.
  const cy = await room.open('Cy')
  await until(async () => (await field(cy).inputValue()) !== '', 'repeated', 20_000)
  await cy.waitForTimeout(1000)
  assert.equal(await field(cy).inputValue(), await field(ada).inputValue())
})
