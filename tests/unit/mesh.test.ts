// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { pack } from '../../src/companion/site.js'
import { priorityOf } from '../../src/client/peers.js'
import { blobHashOf, verifyPeerBlob } from '../../src/client/mesh.js'

test('bulk priority puts pages, scripts and CSS ahead of large media blobs', () => {
  assert.equal(priorityOf({ t: 'page' }, 50_000), 0)
  assert.equal(priorityOf({ t: 'mirror-patch' }, 40_000), 0)
  assert.equal(priorityOf({ t: 'blob', type: 'text/javascript' }, 250_000), 0)
  assert.equal(priorityOf({ t: 'blob', type: 'image/jpeg' }, 24_000), 1)
  assert.equal(priorityOf({ t: 'blob', type: 'image/jpeg' }, 500_000), 2)
  assert.equal(priorityOf({ t: 'part' }, 16_000), 2)
})

test('peer blob verification matches companion SHA-256 hashes and rejects tampered bytes', async () => {
  const data = new TextEncoder().encode('hello shared photo metadata '.repeat(40))
  const packed = pack(data, 'text/plain')
  assert.equal(await blobHashOf('text/plain', data), packed.hash)
  const valid = await verifyPeerBlob({ head: { t: 'blob', hash: packed.hash, type: 'text/plain', gz: packed.gz }, body: packed.bytes }, packed.hash)
  assert.equal(valid, true)
  const tamperedBytes = new Uint8Array(packed.bytes)
  tamperedBytes[tamperedBytes.length - 1] ^= 0xff
  const tampered = await verifyPeerBlob({ head: { t: 'blob', hash: packed.hash, type: 'text/plain', gz: packed.gz }, body: tamperedBytes }, packed.hash)
  assert.equal(tampered, false)
})
