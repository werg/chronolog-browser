// SPDX-License-Identifier: MIT
// `chronolog-browser/companion`: share a site from this computer in a room open in a tab on it.
import { EventEmitter } from 'node:events'
import type { Frame } from '../shared/wire.js'
import { SiteBrowser, type BrowserName, type SiteBrowserOptions } from './browser.js'
import { Bridge, type Tab } from './bridge.js'
import { Companion, type CompanionOptions } from './companion.js'
import { NetworkGuard } from './net-guard.js'

export interface Share extends EventEmitter {
  readonly code: string
  readonly port: number
  /** Which browser loads the site. */
  readonly browser: string
  close(): Promise<void>
}

const NAMES: Record<BrowserName, string> = { chrome: 'Google Chrome', chromium: 'Chromium', firefox: 'Firefox', safari: 'Safari’s engine, WebKit,' }

/** Emits `status` (string) and `stopped`. */
export async function share({ port = 4174, code, guard = new NetworkGuard(), browser: use = {}, ...options }: Omit<CompanionOptions, 'guard' | 'browser'> & {
  guard?: NetworkGuard; port?: number; code?: string; browser?: Omit<SiteBrowserOptions, 'guard'>
}): Promise<Share> {
  const bridge = new Bridge({ port, code })
  const browser = new SiteBrowser({ ...use, guard })
  try {
    await browser.start(options.loginOrigins?.keys().next().value)
  } catch (err) {
    await browser.close()
    throw err
  }
  const companion = new Companion({ ...options, guard, browser })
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
  try {
    await bridge.start()
  } catch (err) {
    await Promise.all([companion.close(), browser.close()])
    throw err
  }
  return Object.assign(events, {
    code: bridge.code,
    port: bridge.port,
    browser: use.cdp ? 'your running Chrome' : NAMES[browser.name!],
    close: async () => {
      await bridge.close()
      await companion.close()
      await browser.close()
    },
  })
}
export { NetworkGuard }
