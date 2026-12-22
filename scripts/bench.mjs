// SPDX-License-Identifier: MIT
// What a shared page costs the second person, on public sites, against opening the site themselves
// and against video. Prints Markdown. Usage: npm run bench [-- <url>…]
import { chromium } from 'playwright'
import { frameOf, openRoom } from '../dist/tests/e2e/room.js'

const SITES = process.argv.length > 2 ? process.argv.slice(2) : ['https://en.wikipedia.org/wiki/Alan_Turing', 'https://github.com/facebook/react', 'https://excalidraw.com/', 'https://react.dev/']
const AT_ONCE = 2
/** Megabits per second of a sharp 1080p screen share, an assumption and not a measurement. */
const VIDEO_MBIT = 1.5
const wait = ms => new Promise(r => setTimeout(r, ms))
const kB = n => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} kB`)

/** Until nothing more arrives for three seconds. */
async function settled(count) {
  const start = performance.now()
  for (let last = -1, since = start; performance.now() - start < 25_000; await wait(250)) {
    const n = await count()
    if (n !== last) { last = n; since = performance.now() }
    if (n && performance.now() - since > 3000) break
  }
  return count()
}

async function plain(url) {
  const browser = await chromium.launch()
  try {
    const page = await (await browser.newContext({ viewport: { width: 1200, height: 700 } })).newPage()
    const cdp = await page.context().newCDPSession(page)
    let bytes = 0
    cdp.on('Network.loadingFinished', e => { bytes += e.encodedDataLength })
    await cdp.send('Network.enable')
    await page.goto(url, { timeout: 30_000 }).catch(() => {})
    return await settled(() => bytes)
  } finally { await browser.close() }
}

async function shared(url) {
  const room = await openRoom({ site: url })
  try {
    const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
    await room.linked(ada, bob)
    await room.pair(ada)
    const start = performance.now()
    await frameOf(bob).locator('body *').first().waitFor({ state: 'attached', timeout: 25_000 })
    const first = performance.now() - start
    const traffic = () => bob.evaluate(() => globalThis.view.traffic())
    const opened = await settled(async () => (await traffic()).received)
    // A minute of nobody doing anything, from ten seconds of it.
    const before = await traffic()
    await wait(10_000)
    const after = await traffic()
    return { opened, first, idle: (after.received + after.sent - before.received - before.sent) * 6 }
  } finally { await room.close() }
}

const rows = []
const queue = [...SITES]
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let url = queue.shift(); url; url = queue.shift()) {
    try {
      const [s, p] = [await shared(url), await plain(url)]
      rows.push([url, kB(s.opened), kB(p), kB(s.idle), `${Math.round(s.opened * 8 / (VIDEO_MBIT * 1e6))} s`, `${(s.first / 1000).toFixed(1)} s`])
    } catch (err) { rows.push([url, `failed: ${String(err.message).split('\n')[0]}`, '', '', '', '']) }
  }
}))
console.log(['Site', 'Shared page, second person', 'Opened directly', 'Idle, per minute', `Same data as video of`, 'First content'].join(' | ').replace(/^|$/g, '|'))
console.log('|---|---|---|---|---|---|')
for (const url of SITES) console.log(`| ${rows.find(r => r[0] === url)?.join(' | ')} |`)
process.exit()
