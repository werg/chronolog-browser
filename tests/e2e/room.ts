// SPDX-License-Identifier: MIT
// An app with a Chronolog room, as a video call or the Desktop is one: a log service, and members'
// tabs that mount the shared browser and link to each other over real WebRTC.
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { chromium, firefox, type Browser, type FrameLocator, type Page } from 'playwright'
import { WebSocketServer } from 'ws'
import {
  LOG_SIGNAL_PROTOCOL, MemoryBytesStore, createLogServiceHandler, decodeLogWire, encodeLogWire, openLogServiceHost, type LogServiceHost,
} from '@chronolog/peer-session/log-service'
import { LogApplicationSession, createLog, createLogIdentity, generateEpochKey, groupEpoch, notaryPolicy } from '@chronolog/peer-session'
import { NetworkGuard, share, type Share } from '../../src/companion/share.js'
import type { CompanionOptions } from '../../src/companion/companion.js'
import { LOADS } from '../browser.js'
import type { PageOp } from '../../src/types.js'
import { BROWSER_TOPIC, browserImports } from '../../src/domain.js'

export const ROOT = join(import.meta.dirname, '../../..')
const SESSION = join(ROOT, 'node_modules/@chronolog/peer-session')

const APP = `
import { QuickJsSandbox } from '@chronolog/peer-session/kernel'
import { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity, decodeLogWire, encodeLogWire } from '@chronolog/peer-session/log-service'
import { mountSharedBrowser } from './dist/client/viewer.js'
const host = connectLogService(location.origin + '/log')
// A tab that reloads is the same device.
const known = sessionStorage.identity
const identity = known ? decodeLogWire(known) : createLogIdentity()
sessionStorage.identity = encodeLogWire(identity)
const app = await LogApplicationSession.open({ genesis: decodeLogWire(GENESIS_WIRE), identity, host, store: new MemoryBytesStore(), sandbox: new QuickJsSandbox(), peers: {} })
if (!known) await app.join({ inviteToken: await (await fetch('/invite')).text() })
while (!app.isMember() || app.status.missingKeys.length) { await app.sync(); await new Promise(r => setTimeout(r, 50)) }
// What a page's \`attachment.rtc\` is.
const handles = new Map(), listeners = new Set()
const look = () => {
  const open = new Map(app.peers.list().map(p => [p.peer + p.session, app.peers.connection(p.peer, p.session)]).filter(([, c]) => c))
  for (const [k, h] of handles) if (open.get(k)?.signal !== h.signal) { handles.delete(k); for (const l of listeners) l({ type: 'disconnected', peer: h }) }
  for (const [k, c] of open) if (!handles.has(k)) {
    const h = { peerId: c.peer, peerSession: c.peerSession, streams: c.session.streams, signal: c.signal }
    handles.set(k, h)
    for (const l of listeners) l({ type: 'connected', peer: h })
  }
}
app.peers.onChange(look)
const links = {
  peers: () => [...handles.values()], getPeer: (p, s) => [...handles.values()].find(h => h.peerId === p && (!s || h.peerSession === s)),
  onPeer: l => { listeners.add(l); return () => listeners.delete(l) },
  connect: async (p, s) => { await app.peers.connect(p, { session: s }); look() },
}
const place = document.body.appendChild(document.createElement('div'))
place.style.cssText = 'height:700px'
globalThis.app = app
// A room where something else always changes, on a computer with a lot to do
const heard = new Set()
const { onChange, readView } = app
app.onChange = l => { heard.add(l); const off = onChange.call(app, l); return () => { heard.delete(l); off() } }
globalThis.stir = () => {
  app.readView = async (...a) => { await new Promise(r => setTimeout(r, 30)); return readView.apply(app, a) }
  setInterval(() => heard.forEach(l => l()), 10)
}
globalThis.view = mountSharedBrowser(place.attachShadow({ mode: 'open' }), { session: app, links, label: location.hash.slice(1) })
`

async function sealGroupKeys(ownerApp: LogApplicationSession): Promise<void> {
  await ownerApp.sync()
  await ownerApp.whenFinal("authority")
  await ownerApp.sync()
}

export interface TestRoom {
  readonly url: string
  readonly share: Share
  readonly said: string[]
  open(name: string): Promise<Page>
  /** `record: false`: without a trace in the log. `show: false`: the page stays the hoster's until they show it. */
  pair(page: Page, options?: { code?: string; record?: boolean; show?: boolean }): Promise<void>
  /** Members of a call are linked long before someone shares. */
  linked(...pages: Page[]): Promise<void>
  close(): Promise<void>
}

export const frameOf = (page: Page): FrameLocator => page.frameLocator('[data-testid="shared-browser-frame"]')

/** What the log holds about the open page. */
export const logOf = (page: Page): Promise<PageOp[]> => page.evaluate(async () => {
  const { app } = globalThis as unknown as { app: LogApplicationSession }
  const view = await app.readView()
  const { page: open } = (await view.query('browser', {})) as { page: { id: string } }
  const ops = (await view.query('browser', { query: 'ops', arguments: { pageId: open.id } })) as PageOp[]
  await view.release()
  return ops
})

export async function until<T>(check: () => Promise<T>, what: string, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const v = last = await check()
      if (v) return v
    } catch (err) { last = err }
    if (Date.now() > end) throw new Error(`Waited in vain: ${what} (${String(last).slice(0, 300)})`)
    await new Promise(r => setTimeout(r, 25))
  }
}

export async function openRoom({ site, visibility = 'private', ...options }: { site: string; visibility?: 'private' | 'public' } & Partial<Omit<CompanionOptions, 'browser'>>): Promise<TestRoom> {
  const closers: Array<() => unknown> = []
  const said: string[] = []
  const owner = createLogIdentity()
  let url = ''
  const host: LogServiceHost = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore(), origins: origin => origin === url })
  const group = randomBytes(32).toString('hex')
  const key = generateEpochKey()
  const secret = visibility === 'private'
  const genesis = await createLog(host, {
    finality: notaryPolicy(host.service.info().voterId, { quietMs: 5000, intervalMs: 0 }), creator: owner, creatorAccountId: 'app-owner', grants: [],
    domains: [{ domain: 'app', privacy: { content: secret ? { group } : 'public' }, isDefaultDomain: true, topics: [BROWSER_TOPIC] }], ...(secret ? { initialGroups: [groupEpoch(group, key)] } : {}),
  } as Parameters<typeof createLog>[1])
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  closers.push(() => app.close())
  if (secret) app.session.setGroupKey(group, key)
  /** A page's host seals the room's key to new members. */
  const serve = async (): Promise<void> => {
    await app.sync()
    if (secret) await sealGroupKeys(app)
  }
  const hash = await app.cas.put(new TextEncoder().encode(browserImports['app/browser']!), [], 'public')
  await app.bindTopic({ topic: BROWSER_TOPIC, module: `cas:sha256-${hash}` })
  await app.sync()

  const bundle = await build({
    stdin: { contents: APP, resolveDir: ROOT, loader: 'js' }, define: { GENESIS_WIRE: JSON.stringify(encodeLogWire(genesis)) }, absWorkingDir: ROOT, bundle: true, format: 'esm',
    platform: 'browser', target: 'es2022', splitting: true, outdir: '/out', write: false, external: ['module', 'node:*'], chunkNames: 'chunks/[name]-[hash]', logLevel: 'error',
  })
  const files = new Map(bundle.outputFiles.map(f => [f.path.replace(/^\/out/, ''), f.contents]))
  const wasm = new Map([
    ...['mldsa65.wasm', 'sqlite-cas.wasm'].map(f => [f, join(SESSION, 'wasm', f)] as const),
    ['emscripten-module.wasm', join(ROOT, 'node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm')],
  ])
  const log = createLogServiceHandler(host, { prefix: '/log' })
  const server = http.createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]
      if (path === '/') return res.setHeader('content-type', 'text/html').end('<!doctype html><title>An app</title><body style="margin:0"><script type="module" src="/stdin.js"></script>')
      if (path === '/invite') {
        const { token } = await app.createInvite({ role: 'writer', maxUses: 1, expiresAtMs: Date.now() + 60_000 })
        await app.sync()
        return res.end(token)
      }
      if (path.startsWith('/log/')) {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(c as Buffer)
        const answer = await log(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : null }))
        if (req.method === 'POST') setTimeout(() => void serve().catch(() => {}), 5)
        if (!answer) return res.writeHead(404).end()
        res.writeHead(answer.status, Object.fromEntries(answer.headers))
        for await (const c of answer.body ?? []) res.write(c)
        return res.end()
      }
      const file = wasm.get(path.split('/').pop()!)
      const bytes = file ? await readFile(file) : files.get(path)
      if (!bytes) return res.writeHead(404).end()
      return res.setHeader('content-type', file ? 'application/wasm' : 'text/javascript').end(bytes)
    })().catch(() => res.destroy())
  })
  const wss = new WebSocketServer({ server, path: '/log/signals', handleProtocols: () => LOG_SIGNAL_PROTOCOL })
  wss.on('connection', ws => {
    const watch = new AbortController()
    const reply = (body: unknown): void => { if (ws.readyState === 1) ws.send(encodeLogWire(body)) }
    ws.on('close', () => watch.abort())
    ws.on('message', raw => {
      const input = decodeLogWire(String(raw)) as { relay?: number; args: [string, Uint8Array, string | null] }
      if (input.relay === undefined) void host.watchSignals(input as never, batch => reply(batch), watch.signal).catch((err: Error) => reply({ error: err.message }))
      else host.relaySignalFrame(...input.args).then(result => reply({ relayed: input.relay, result }), (err: Error) => reply({ relayed: input.relay, error: err.message }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  closers.push(() => { wss.clients.forEach(c => c.terminate()); server.closeAllConnections(); server.close() })

  const origin = new URL(site).origin
  const shared = await share({ url: site, port: 0, browser: LOADS, guard: new NetworkGuard({ allowOrigins: /127\.0\.0\.1|localhost/.test(origin) ? [origin] : [] }), ...options })
  closers.push(() => shared.close())
  shared.on('status', (m: string) => said.push(m))
  const browser: Browser = await (process.env.BROWSER === 'firefox' ? firefox : chromium).launch()
  closers.push(() => browser.close())

  return {
    url, share: shared, said,
    async open(name) {
      const page = await (await browser.newContext({ viewport: { width: 1200, height: 740 } })).newPage()
      page.on('pageerror', err => said.push(`${name}: ${err.stack?.slice(0, 700)}`))
      page.on('console', msg => { if (msg.type() === 'error') said.push(`${name}: ${msg.text().slice(0, 300)}`) })
      await page.goto(`${url}/#${name}`)
      await page.locator('.cb-shared[aria-busy="false"]').waitFor({ timeout: 30_000 })
      return page
    },
    async pair(page, { code = shared.code, record = true, show = code === shared.code } = {}) {
      await page.getByText('Port', { exact: true }).click()
      await page.getByLabel('Port').fill(String(shared.port))
      await page.getByLabel('Pairing code').fill(code)
      if (!record) await page.getByRole('radio', { name: 'Do not record' }).check()
      const warned = page.locator('.warn input')
      if (await warned.count()) await warned.check()
      await page.getByRole('button', { name: 'Start sharing' }).click()
      if (show) await page.getByRole('button', { name: /^Share this page as it is now/ }).click({ timeout: 60_000 })
    },
    async linked(...pages) {
      await Promise.all(pages.map(p => p.waitForFunction(n => (globalThis as unknown as { app: LogApplicationSession }).app.peers.list().length >= n, pages.length - 1, { timeout: 30_000 })))
    },
    async close() { for (const c of closers.reverse()) await c() },
  }
}
