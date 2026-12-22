/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Recorded: page and actions are in the log, and play back without the site. Not recorded: neither is.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

const text = (page: Page, id: string): Promise<string> => frameOf(page).locator(id).innerText()
const shows = (page: Page, id: string, value: string): Promise<unknown> => until(async () => (await text(page, id)) === value, `${id} ${value}`, 15_000)
/** Everything this device holds of the log, as text. */
const history = (page: Page): Promise<string> => page.evaluate(async () => {
  const { app } = globalThis as unknown as { app: { sync(): Promise<unknown>; history(o: object): Promise<{ commands: unknown[] }> } }
  await app.sync()
  return JSON.stringify((await app.history({ topics: ['browser'], limit: 1000 })).commands)
})

test('a recording plays back after everything is gone', { timeout: 100_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  await shows(bob, '#socket', 'welcome;echo hi;')
  await frameOf(bob).locator('#count').click()
  await shows(ada, '#count', '1')
  await frameOf(ada).locator('#save').click()
  await shows(bob, '#saved', 'saved 1')
  await frameOf(ada).locator('#pw').pressSequentially('hunter2')
  await frameOf(ada).locator('#name').pressSequentially('hello')
  await shows(bob, '#echo', 'HELLO')
  await frameOf(ada).locator('#save').click()
  await shows(ada, '#saved', 'saved 2')
  await frameOf(bob).locator('#more').click()
  await shows(ada, '#more-out', 'lazy /lazy.js')
  const was = { random: await text(ada, '#random'), feed: await text(ada, '#feed') }
  await frameOf(ada).locator('#next').click()
  await shows(bob, 'h1', 'Next page')
  await ada.getByRole('button', { name: 'Stop sharing' }).click()
  await bob.getByRole('heading', { name: 'Share a browser with everyone here' }).waitFor({ timeout: 10_000 })
  await ada.waitForTimeout(1500)
  await ada.context().close()
  await room.share.close()
  site.close()
  const asked = JSON.stringify(site.counts)

  // Someone who was not even there.
  const cy = await room.open('Cy')
  await cy.getByRole('button', { name: 'Recordings' }).first().click()
  await cy.locator('.replay-body li').nth(1).waitFor({ timeout: 10_000 })
  await cy.locator('.replay-body li button').last().click()
  const replay = cy.frameLocator('[data-testid="recording-frame"]')
  const said = (id: string): Promise<string> => replay.locator(id).innerText()
  const caption = cy.locator('.replay-caption')
  const forward = cy.getByRole('button', { name: 'One step on' })
  await until(async () => (await said('#socket')) === 'welcome;echo hi;', 'opened', 15_000)

  await t.test('it opens as it was, with the answers of that time', async () => {
    assert.deepEqual({ random: await said('#random'), feed: await said('#feed') }, was)
    assert.equal(await said('#count'), '0')
    assert.equal(await replay.locator('h1').evaluate(e => getComputedStyle(e).color), 'rgb(1, 2, 3)')
    assert.match(await caption.innerText(), /^0 of \d+ · The page opened$/)
  })

  await t.test('step by step, forwards and backwards', async () => {
    await forward.click()
    await until(async () => (await said('#count')) === '1', 'clicked')
    await until(async () => /Bob.* clicked/.test(await caption.innerText()), 'who did what')
    await cy.getByRole('button', { name: 'One step back' }).click()
    await until(async () => (await said('#count')) === '0', 'undone')
    await forward.click()
    await until(async () => (await said('#count')) === '1', 'clicked again')
    await forward.click()
    await until(async () => (await said('#saved')) === 'saved 1', 'the answer to what was submitted')
  })

  await t.test('to the end, and nobody can act in it', async () => {
    await cy.getByLabel('Step', { exact: true }).fill(await cy.getByLabel('Step', { exact: true }).getAttribute('max') as string)
    await until(async () => (await said('#more-out')) === 'lazy /lazy.js', 'end', 20_000)
    // What a site answers once a password was typed is not kept.
    await until(async () => (await said('#saved')).trim() === 'saved', 'the answer after the password')
    assert.deepEqual([await said('#count'), await said('#echo')], ['1', 'HELLO'])
    await replay.locator('#count').click()
    assert.equal(await said('#count'), '1')
  })

  await t.test('it plays, and goes on to the page they went to', async () => {
    await cy.getByRole('button', { name: 'One step back' }).click()
    await cy.getByLabel('Speed').selectOption('4')
    await cy.getByRole('button', { name: 'Play', exact: true }).click()
    await until(async () => (await said('h1')) === 'Next page', 'next', 25_000)
  })

  await t.test('nothing was asked of the site, and no password is in the log', async () => {
    assert.equal(JSON.stringify(site.counts), asked)
    assert.ok(!(await history(cy)).includes('hunter2'))
    assert.deepEqual(room.said.filter(s => /hunter2/.test(s)), [])
  })
})

test('without a record, the log never hears of it', { timeout: 80_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  const before = await history(ada)
  await room.pair(ada, { record: false })
  await shows(bob, '#socket', 'welcome;echo hi;')
  await ada.getByText('You are sharing · not recorded').waitFor()

  await t.test('everything else works the same', async () => {
    await frameOf(bob).locator('#count').click()
    await frameOf(ada).locator('#count').click()
    for (const page of [ada, bob]) await shows(page, '#count', '2')
    await frameOf(bob).locator('#name').pressSequentially('off the record')
    await shows(ada, '#echo', 'OFF THE RECORD')
    await frameOf(ada).locator('#next').click()
    await shows(bob, 'h1', 'Next page')
    await frameOf(bob).locator('#home').click()
    await shows(ada, 'h1', 'Home')
    await frameOf(bob).locator('#count').click()
    await shows(ada, '#count', '1')
  })

  await t.test('someone who comes later is told', async () => {
    const cy = await room.open('Cy')
    await shows(cy, '#count', '1')
    await frameOf(cy).locator('#count').click()
    await shows(ada, '#count', '2')
    await cy.context().close()
  })

  await t.test('watching only holds here too', async () => {
    await ada.getByRole('button', { name: 'Who may control the page' }).click()
    await ada.locator('.people label', { hasText: 'Bob' }).locator('select').selectOption('viewer')
    await bob.getByText('watching only', { exact: false }).first().waitFor({ timeout: 10_000 })
    await frameOf(bob).locator('#count').click()
    await bob.getByText('You are watching only').waitFor()
    assert.equal(await text(ada, '#count'), '2')
  })

  await t.test('when it stops, nothing is left', async () => {
    await ada.getByRole('button', { name: 'Stop sharing' }).click()
    await bob.getByRole('heading', { name: 'Share a browser with everyone here' }).waitFor({ timeout: 10_000 })
    assert.equal(await bob.locator('iframe').count(), 0)
    assert.equal(await history(ada), before)
    assert.equal(await history(bob), before)
    assert.equal(await bob.getByRole('button', { name: 'Recordings' }).count(), 0)
  })

  await t.test('a recorded one can follow, by someone else', async () => {
    await room.pair(bob)
    await shows(ada, '#count', '0')
    await ada.getByText('recorded').first().waitFor()
    assert.notEqual(await history(ada), before)
  })
})

test('what was typed right before the end is still recorded', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const ada = await room.open('Ada')
  await room.pair(ada)
  await shows(ada, '#socket', 'welcome;echo hi;')
  await frameOf(ada).locator('#name').pressSequentially('last words')
  await ada.getByRole('button', { name: 'Stop sharing' }).click()
  await ada.getByRole('heading', { name: 'Share a browser with everyone here' }).waitFor({ timeout: 10_000 })
  await ada.waitForTimeout(1000)
  const parts = (JSON.parse(await history(ada)) as Array<{ parts: Array<{ input: { text?: string }; outcome: string }> }>).flatMap(c => c.parts)
  assert.deepEqual(parts.filter(p => p.outcome !== 'accepted'), [])
  assert.ok(parts.some(p => p.input.text === 'last words'))
})
