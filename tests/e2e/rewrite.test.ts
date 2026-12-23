/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Scripts the page builds, writes or evals still see the shared address, in every copy.
import test, { type TestContext } from 'node:test'
import { frameOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('rewritten scripts the page produces itself', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/dyn` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  const text = (page: typeof ada, id: string) => frameOf(page).locator(id).innerText()
  const both = async (id: string, expected: string) => {
    for (const page of [ada, bob]) await until(async () => (await text(page, id)) === expected, `${id} ${expected}`, 15_000)
  }

  await both('#eval', '/dyn /dyn /dyn /dyn')
  await both('#made', '/dyn')
  await both('#written', '/dyn')
  await both('#worker', 'lib/dyn-worker.js')
  await both('#blob', '/dyn')
  await both('#blobsrc', '/dyn')
  await both('#tick', 'tick 2')
  await both('#self', 'p1,1')
  await both('#added', 'lazy')
})
