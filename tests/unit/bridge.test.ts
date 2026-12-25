// SPDX-License-Identifier: MIT
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../../src/companion/bridge.js'

test('bridge /status lets the viewer detect a running companion without exposing the code', async (t: TestContext) => {
  const bridge = new Bridge({ port: 0, code: '12345678', info: () => ({ browser: 'Chromium', url: 'https://example.com' }) })
  await bridge.start()
  t.after(() => bridge.close())

  const ok = await fetch(`http://127.0.0.1:${bridge.port}/status`, { headers: { origin: 'http://127.0.0.1:3000' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3000')
  const body = await ok.text()
  assert.doesNotMatch(body, /12345678/, 'must never expose the pairing code')
  assert.deepEqual(JSON.parse(body), { ok: true, running: true, paired: false, extHostSessions: 0, browser: 'Chromium', url: 'https://example.com' })

  const badOrigin = await fetch(`http://127.0.0.1:${bridge.port}/status`, { headers: { origin: 'http://evil.example' } })
  assert.equal(badOrigin.status, 404)

  const received: unknown[] = []
  bridge.on('share-tab', payload => received.push(payload))
  const ext = await fetch(`http://127.0.0.1:${bridge.port}/share-tab`, {
    method: 'POST',
    headers: { origin: 'chrome-extension://abcdefghijklmnop', 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/photos', title: 'Family Photos', mirror: true, html: '<!doctype html><body>Hi</body>' }),
  })
  assert.equal(ext.status, 200)
  assert.equal(received.length, 1)

  const badExt = await fetch(`http://127.0.0.1:${bridge.port}/share-tab`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/' }),
  })
  assert.equal(badExt.status, 404)
})
