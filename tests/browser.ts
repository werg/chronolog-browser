// SPDX-License-Identifier: MIT
// The browser that loads the site in tests. `COMPANION=firefox npm test` tries another one.
import { SiteBrowser, type BrowserName } from '../src/companion/browser.js'
import type { NetworkGuard } from '../src/companion/net-guard.js'

export const LOADS = { name: (process.env.COMPANION ?? 'chromium') as BrowserName, headless: true }
export const siteBrowser = (guard: NetworkGuard, more: { profile?: string } = {}): SiteBrowser => new SiteBrowser({ guard, ...LOADS, ...more })
