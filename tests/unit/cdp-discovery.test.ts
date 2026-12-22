import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultProfileDirs, discoverCdpEndpoints } from '../../src/companion/cdp-discovery.js'

test('discovers endpoints by port and DevToolsActivePort, loopback only', async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/json/version' ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ Browser: 'Chrome/1.2.3' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = (server.address() as { port: number }).port

  const dir = await mkdtemp(join(tmpdir(), 'cdp-'))
  t.after(() => rm(dir, { recursive: true }))
  await writeFile(join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/abc\n`)

  const expected = [{ endpoint: `http://127.0.0.1:${port}`, browser: 'Chrome/1.2.3', port }]
  assert.deepEqual(await discoverCdpEndpoints({ ports: [port], profileDirs: [] }), expected)
  assert.deepEqual(await discoverCdpEndpoints({ ports: [], profileDirs: [dir, '/nonexistent'] }), expected)
})

test('profile directories cover Linux, macOS and Windows', () => {
  assert.ok(defaultProfileDirs('linux', '/h', {}).includes(join('/h', '.config', 'google-chrome')))
  assert.ok(defaultProfileDirs('darwin', '/h', {}).some((d) => d.includes('Microsoft Edge')))
  assert.ok(defaultProfileDirs('win32', '/h', { LOCALAPPDATA: '/l' }).some((d) => d.includes('Brave-Browser')))
})
