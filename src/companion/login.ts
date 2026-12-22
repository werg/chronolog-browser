// SPDX-License-Identifier: MIT
// The hoster's own browser, opened only to sign in: the shared page borrows its cookies for the
// sites named with --allow-creds, and no one else ever sees this window.
import type { BrowserContext } from 'playwright'
import type { BrowserCookie } from '../types.js'
import type { LoginBrowser, PageStorage } from './fetcher.js'
import { discoverCdpEndpoints } from './cdp-discovery.js'

export async function openLogin({ profile, cdp, url }: { profile: string | null; cdp: string | null; url: string }): Promise<LoginBrowser & { close(): Promise<void> }> {
  const { chromium } = await import('playwright')
  let context: BrowserContext
  let close: () => Promise<void>
  if (cdp) {
    const endpoint = cdp === 'auto' ? (await discoverCdpEndpoints())[0]?.endpoint : cdp
    if (!endpoint) throw new Error('No browser with remote debugging was found. Start Chrome with --remote-debugging-port=9222 and its own --user-data-dir, or use --profile.')
    const browser = await chromium.connectOverCDP(endpoint)
    context = browser.contexts()[0]
    close = () => browser.close() // only disconnects
  } else {
    context = await chromium.launchPersistentContext(profile!, { headless: false, viewport: null })
    const page = context.pages()[0] ?? (await context.newPage())
    void page.goto(url).catch(() => {})
    close = () => context.close()
  }

  async function readStorage(context: BrowserContext, target: string): Promise<PageStorage> {
    const origin = new URL(target).origin
    const state = await context.storageState()
    const local = Object.fromEntries((state.origins.find(item => item.origin === origin)?.localStorage ?? []).map(({ name, value }) => [name, value]))
    const page = context.pages().find(item => {
      try { return new URL(item.url()).origin === origin } catch { return false }
    })
    const session = page ? await page.evaluate(() => ({ ...sessionStorage })).catch(() => ({})) : {}
    return { local, session }
  }

  return {
    cookies: async target => (await context.cookies(target)) as BrowserCookie[],
    setCookies: cookies => context.addCookies(cookies),
    storage: target => readStorage(context, target),
    close,
  }
}
