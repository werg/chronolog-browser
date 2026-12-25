// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildShareUri, handlerInstallSpec, parseShareUri } from '../../src/companion/launcher.js'
import { shareUri } from '../../src/client/address.js'

test('protocol launch URIs round-trip safely and reject unsafe schemes or ports', () => {
  const uri = buildShareUri({ url: 'photos.google.com', signIn: 'interactive', port: 4200 })!
  assert.match(uri, /^tendril:\/\/share\?/)
  const parsed = parseShareUri(uri)
  assert.equal(parsed.url, 'https://photos.google.com/')
  assert.equal(parsed.signIn, 'interactive')
  assert.equal(parsed.port, 4200)
  assert.equal(parsed.profile, true)
  assert.equal(parsed.loginOrigins.get('https://photos.google.com'), 'interactive')

  const clientUri = shareUri('airbnb.com', 'read-only')!
  assert.match(clientUri, /^tendril:\/\/share\?/)
  const clientParsed = parseShareUri(clientUri)
  assert.equal(clientParsed.url, 'https://airbnb.com/')
  assert.equal(clientParsed.loginOrigins.get('https://www.airbnb.com'), 'read-only')

  // Legacy scheme still accepted for backwards compatibility.
  assert.equal(parseShareUri('chronolog-browser://share?url=https://example.com').url, 'https://example.com/')

  assert.throws(() => parseShareUri('tendril://share?url=file:///etc/passwd'), /http or https/)
  assert.throws(() => parseShareUri('tendril://share?url=https://a.test&port=80'), /1024/)
  assert.throws(() => parseShareUri('tendril://exec?url=https://a.test'), /Unsupported/)
})

test('handler install specs cover Linux, macOS, and Windows', () => {
  const linux = handlerInstallSpec('linux', '/usr/local/bin/tendril')
  assert.match(linux.content, /MimeType=x-scheme-handler\/tendril;/)
  assert.match(linux.content, /share open %u/)
  const win = handlerInstallSpec('win32', 'C:\\tools\\tendril.exe')
  assert.match(win.content, /URL Protocol/)
  const mac = handlerInstallSpec('darwin', '/opt/homebrew/bin/tendril')
  assert.match(mac.content, /CFBundleURLSchemes/)
})
