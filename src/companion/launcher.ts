// SPDX-License-Identifier: MIT
// Protocol launcher (`chronolog-browser://share?...`) so non-technical users can start the
// local companion from a click in their call or browser extension without opening a terminal.
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type CredMode = 'none' | 'read-only' | 'interactive'

export interface ShareUriOptions {
  url: string
  signIn?: CredMode
  port?: number
  cdp?: boolean
}

export interface ParsedShareUri {
  url: string
  signIn: CredMode
  port: number
  cdp: boolean
  profile: boolean
  loginOrigins: Map<string, 'read-only' | 'interactive'>
}

export const SCHEME = 'tendril'
const ACCEPTED_SCHEMES = new Set(['tendril:', 'chronolog-browser:'])

/** Builds a safe `tendril://share?...` URI for 1-click launching. */
export function buildShareUri({ url, signIn = 'none', port = 4174, cdp = false }: ShareUriOptions): string | null {
  const clean = url.trim()
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(clean) ? clean : `https://${clean}`
  if (!URL.canParse(normalized)) return null
  const parsed = new URL(normalized)
  if (!/^https?:$/.test(parsed.protocol)) return null
  const params = new URLSearchParams({ url: parsed.href })
  if (signIn !== 'none') params.set('creds', signIn)
  if (port !== 4174 && Number.isInteger(port) && port > 0 && port <= 65535) params.set('port', String(port))
  if (cdp) params.set('cdp', '1')
  else if (signIn !== 'none') params.set('profile', '1')
  return `${SCHEME}://share?${params.toString()}`
}

/** Parses and validates a `tendril://share?...` (or legacy `chronolog-browser://share?...`) launch URI. */
export function parseShareUri(raw: string): ParsedShareUri {
  let uri: URL
  try { uri = new URL(raw) } catch { throw new Error('Invalid tendril share launch link') }
  if (!ACCEPTED_SCHEMES.has(uri.protocol)) throw new Error(`Expected ${SCHEME}:// link`)
  const action = (uri.hostname || uri.pathname.replace(/^\/+/, '')).toLowerCase()
  if (action !== 'share') throw new Error(`Unsupported launch action: ${action || '(empty)'}`)
  const target = uri.searchParams.get('url')?.trim() ?? ''
  if (!target || !URL.canParse(target)) throw new Error('Launch link is missing a valid web address')
  const site = new URL(target)
  if (!/^https?:$/.test(site.protocol)) throw new Error('Launch link may only open http or https websites')
  const creds = uri.searchParams.get('creds') ?? 'none'
  const signIn: CredMode = creds === 'read-only' || creds === 'interactive' ? creds : 'none'
  const portParam = uri.searchParams.get('port')
  const port = portParam ? Number(portParam) : 4174
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port in launch link must be between 1024 and 65535')
  const cdp = uri.searchParams.get('cdp') === '1'
  const profile = !cdp && (uri.searchParams.get('profile') === '1' || signIn !== 'none')
  const loginOrigins = new Map<string, 'read-only' | 'interactive'>()
  if (signIn !== 'none') {
    loginOrigins.set(site.origin, signIn)
    const twin = site.hostname.startsWith('www.') ? site.origin.replace('//www.', '//')
      : site.hostname.split('.').length === 2 ? site.origin.replace('//', '//www.') : null
    if (twin) loginOrigins.set(twin, signIn)
  }
  return { url: site.href, signIn, port, cdp, profile, loginOrigins }
}

export interface HandlerSpec {
  platform: string
  path: string
  content: string
  instructions: string
}

/** Generates OS registration metadata for the `chronolog-browser://` URL scheme. */
export function handlerInstallSpec(platform: NodeJS.Platform, binPath: string): HandlerSpec {
  const safeBin = binPath.replace(/"/g, '\\"')
  if (platform === 'linux') {
    const path = join(homedir(), '.local/share/applications/tendril-share.desktop')
    const content = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Tendril Shared Browser',
      `Exec="${safeBin}" share open %u`,
      'Terminal=true',
      'NoDisplay=true',
      `MimeType=x-scheme-handler/${SCHEME};`,
      '',
    ].join('\n')
    return {
      platform,
      path,
      content,
      instructions: `Written to ${path}. Run: xdg-mime default tendril-share.desktop x-scheme-handler/${SCHEME}`,
    }
  }
  if (platform === 'win32') {
    const regBin = binPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const content = [
      'Windows Registry Editor Version 5.00',
      '',
      `[HKEY_CURRENT_USER\\Software\\Classes\\${SCHEME}]`,
      '@="URL:Tendril Shared Browser"',
      '"URL Protocol"=""',
      '',
      `[HKEY_CURRENT_USER\\Software\\Classes\\${SCHEME}\\shell\\open\\command]`,
      `@="\\"${regBin}\\" share open \\"%1\\""`,
      '',
    ].join('\r\n')
    return {
      platform,
      path: join(homedir(), '.chronolog-browser/tendril-share-handler.reg'),
      content,
      instructions: 'Import the generated .reg file (double-click it) to enable 1-click launching from your browser.',
    }
  }
  const content = [
    '<!-- Add to a macOS wrapper app Info.plist (e.g. Automator / AppleScript app calling tendril share open "$1") -->',
    '<key>CFBundleURLTypes</key>',
    '<array><dict>',
    '  <key>CFBundleURLName</key><string>Tendril Shared Browser</string>',
    `  <key>CFBundleURLSchemes</key><array><string>${SCHEME}</string></array>`,
    '</dict></array>',
    '',
  ].join('\n')
  return {
    platform,
    path: join(homedir(), '.chronolog-browser/Info.plist.snippet'),
    content,
    instructions: `Saved macOS URL scheme snippet. Wrap "${binPath} share open \\"$1\\"" in a small Automator/Script app to register ${SCHEME}://.`,
  }
}

/** Writes the OS handler registration file for the current platform. */
export function installProtocolHandler(binPath: string, platform: NodeJS.Platform = process.platform): HandlerSpec {
  const spec = handlerInstallSpec(platform, binPath)
  mkdirSync(join(spec.path, '..'), { recursive: true })
  writeFileSync(spec.path, spec.content, 'utf8')
  return spec
}
