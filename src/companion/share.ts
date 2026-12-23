// SPDX-License-Identifier: MIT
// `chronolog-browser/companion`: share a site from this computer in a room open in a tab on it.
import { EventEmitter } from 'node:events'
import type { Frame } from '../shared/wire.js'
import { Bridge, type Tab } from './bridge.js'
import { Companion, type CompanionOptions } from './companion.js'
import { NetworkGuard } from './net-guard.js'

export interface Share extends EventEmitter {
  readonly code: string
  readonly port: number
  close(): Promise<void>
}

/** Emits `status` (string) and `stopped`. */
export async function share({ port = 4174, code, guard = new NetworkGuard(), ...options }: Omit<CompanionOptions, 'guard'> & { guard?: NetworkGuard; port?: number; code?: string }): Promise<Share> {
  const bridge = new Bridge({ port, code })
  const companion = new Companion({ ...options, guard })
  const events = new EventEmitter()
  const status = (message: string): void => { events.emit('status', message) }
  bridge.on('tab', ({ device, origin }: Tab) => {
    status(`Sharing in ${origin}`)
    companion.attach(device)
  })
  bridge.on('frame', (frame: Frame) => {
    if (frame.head.t === 'stop') {
      companion.stopped()
      events.emit('stopped')
    } else void companion.receive(frame)
  })
  bridge.on('gone', () => status('The tab closed. Open it again and enter the same code to continue, or press Ctrl+C.'))
  bridge.on('locked', () => {
    status('Too many wrong codes. Stopping.')
    events.emit('stopped')
  })
  companion.on('frame', (bytes: Uint8Array) => bridge.send(bytes))
  companion.on('opened', (url: string) => status(`Showing ${url}`))
  await bridge.start()
  return Object.assign(events, {
    code: bridge.code,
    port: bridge.port,
    close: async () => {
      await bridge.close()
      await companion.close()
    },
  })
}
export { NetworkGuard }
