// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { mayLoad } from '../../src/client/direct.js'

test('a tab loads public files from the open web only', () => {
  const app = { protocol: 'https:', hostname: 'app.example' }
  assert.ok(mayLoad('https://cdn.example/a.jpg?w=1', app))
  for (const no of ['http://cdn.example/a.jpg', 'https://192.168.0.1/a', 'https://[fe80::1]/a', 'https://localhost/a', 'https://router/a', 'https://nas.local/a', 'https://nas.local./a', 'https://a:b@cdn.example/a', 'https://2130706433/a', 'file:///etc/passwd', 'nonsense'])
    assert.equal(mayLoad(no, app), false, no)
  assert.ok(mayLoad('http://127.0.0.1:8000/a', { protocol: 'http:', hostname: 'localhost' }), 'an app under development')
})
