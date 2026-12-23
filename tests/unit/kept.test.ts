// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Kept } from '../../src/companion/kept.js'
import { aboutCookies, refuses } from '../../src/shared/consent.js'

test('buttons that say no to cookies are known, and none that says yes to more', () => {
  for (const no of ['Only necessary', 'Reject all', 'Decline', 'Reject All Cookies', 'Decline optional cookies', 'Use necessary cookies only', 'Accept only essential cookies', 'Continue without accepting →',
    'Nur notwendige Cookies', 'Alle ablehnen', 'Nur erforderliche Cookies zulassen', 'Tout refuser', 'Continuer sans accepter', 'Rechazar todo', 'Solo necesarias', 'Rejeitar tudo', 'Rifiuta tutti', 'Alles weigeren']) assert.ok(refuses(no), no)
  for (const other of ['Accept all', 'Accept', 'OK', 'Got it', 'Necessary cookies', 'Necessary', 'Manage options', 'Accept necessary and analytics cookies', 'Alle akzeptieren', 'Alle Cookies erlauben', 'Tout accepter', 'Cookie settings', 'Reject invitation', '']) assert.equal(refuses(other), false, other)
  assert.ok(aboutCookies('We use cookies to improve'))
  assert.equal(aboutCookies('Do you want to decline this invitation?'), false)
})

test('what was taken off is kept per site, next to what another share wrote', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-kept-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'deep', 'kept.json')
  const [one, two] = [new Kept(file), new Kept(file)]
  one.take('https://a.test', { selector: '#promo', label: 'Get our app', by: 'device key' })
  two.take('https://b.test', { selector: '.ad', label: '', by: 'x' })
  two.setRefuse(true)
  assert.equal(one.loadDirectly, true, 'unless the hoster does not want it')
  one.setDirect(false)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /device key/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const again = new Kept(file)
  assert.deepEqual(again.hides('https://a.test'), [{ selector: '#promo', label: 'Get our app', by: '' }])
  assert.deepEqual([again.refuseCookies, again.loadDirectly], [true, false])
  again.putBack('https://a.test', '#promo')
  assert.deepEqual(new Kept(file).hides('https://a.test'), [])
  assert.equal(new Kept(file).hides('https://b.test').length, 1)
  writeFileSync(file, JSON.stringify({ sites: { 'https://a.test': [{ selector: 'x{}body', label: '' }, { selector: '#fine', label: 5 }, null] } }))
  assert.deepEqual(new Kept(file).hides('https://a.test').map(h => h.selector), ['#fine'])
  writeFileSync(file, 'not json')
  assert.deepEqual(new Kept(file).hides('https://a.test'), [])
})
