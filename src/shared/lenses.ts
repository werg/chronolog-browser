// SPDX-License-Identifier: MIT
// Shared multiplayer web lenses (compatible with vitamin.web-lens.v1).

export interface LensActionGuard {
  id: string
  selector: string
  label?: string
  message: string
}

export interface SharedLens {
  id: string
  name: string
  description: string
  scope?: string
  hosts?: string[]
  policy: 'readonly' | 'autonomous'
  css?: string
  hides?: string[]
  blurs?: string[]
  actionGuards?: LensActionGuard[]
  enabled: boolean
  author?: string
  signature?: { alg: string; keyId?: string; value: string }
}

export const BUILT_IN_SHARED_LENSES: readonly SharedLens[] = [
  {
    id: 'trip-compare',
    name: 'Trip Compare',
    description: 'Highlights prices, ratings, and cancellation badges while dimming promo and upsell clutter.',
    policy: 'readonly',
    enabled: false,
    css: [
      '[data-testid*="price" i], [class*="price" i] { background: rgba(254, 240, 138, 0.45) !important; outline: 1px solid #ca8a04 !important; border-radius: 3px !important; }',
      '[data-testid*="rating" i], [aria-label*="rating" i], [class*="rating" i] { background: rgba(187, 247, 208, 0.45) !important; border-radius: 3px !important; }',
      '[class*="cancel" i], [data-testid*="cancel" i] { background: rgba(191, 219, 254, 0.5) !important; border-radius: 3px !important; }',
      '[class*="promo" i], [class*="upsell" i], [data-testid*="promo" i] { opacity: 0.4 !important; }',
    ].join('\n'),
  },
  {
    id: 'senior-simplified',
    name: 'Senior Simplified',
    description: 'Larger readable text, clear focus outlines, high-contrast buttons, and guards on destructive actions.',
    policy: 'readonly',
    enabled: false,
    css: [
      'body { line-height: 1.65 !important; }',
      'p, li, dd, td, label { font-size: max(18px, 1.12em) !important; }',
      ':focus-visible { outline: 3px solid #0b57d0 !important; outline-offset: 2px !important; }',
      'button, [role="button"], input[type="submit"] { min-height: 44px !important; font-weight: 600 !important; border: 2px solid currentColor !important; }',
    ].join('\n'),
    actionGuards: [
      {
        id: 'guard-destructive-actions',
        selector: 'button[aria-label*="delete" i], button[aria-label*="remove" i], [data-testid*="delete" i]',
        label: 'Destructive action',
        message: 'This button deletes or removes something. Confirm before proceeding.',
      },
    ],
  },
  {
    id: 'privacy-focus',
    name: 'Privacy Focus',
    description: 'Blurs sensitive financial, billing, and account email widgets while browsing together.',
    policy: 'readonly',
    enabled: false,
    blurs: [
      '[autocomplete*="cc-" i]',
      '[data-sensitive]',
      '[class*="billing" i]',
      '[class*="account-email" i]',
    ],
  },
  {
    id: 'no-dark-patterns',
    name: 'No Dark Patterns',
    description: 'Hides countdown urgency banners, fake scarcity badges, and newsletter popups while sparing main content.',
    policy: 'readonly',
    enabled: false,
    hides: [
      '[class*="countdown" i]',
      '[class*="urgency" i]',
      '[class*="scarcity" i]',
      '[data-testid*="urgency" i]',
      '[class*="newsletter-popup" i]',
      '[class*="newsletter-modal" i]',
      '[id*="newsletter-modal" i]',
    ],
  },
]

const CONTENT_ROOT_GUARD = ':not(html):not(body):not(article):not(main):not([role="main"])'

const FORBIDDEN_CSS_PATTERNS: readonly RegExp[] = [
  /@import\b/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /expression\s*\(/i,
  /-moz-binding\s*:/i,
  /\bbehavior\s*:/i,
  /<\/style/i,
  /url\s*\(\s*['"]?\s*(?:https?:|\/\/|ftp:|ws:|wss:|data:|blob:|file:|javascript:|vbscript:)/i,
  /(?:image-set|cross-fade)\s*\([^)]*(?:https?:|\/\/)/i,
]

function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) => {
      const cp = parseInt(hex, 16)
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return ''
      return String.fromCodePoint(cp)
    })
    .replace(/\\(.)/g, '$1')
}

/** Fail-closed CSS sanitizer: rejects @import, javascript:, expression(), and external url() exfiltration. */
export function sanitizeLensCss(css: string): string {
  if (!css || !css.trim()) return ''
  // Reject unclosed block comments so a lens cannot comment out subsequent rules.
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  if (withoutComments.includes('/*')) return ''

  const normalized = decodeCssEscapes(withoutComments).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  for (const pattern of FORBIDDEN_CSS_PATTERNS) {
    if (pattern.test(normalized)) return ''
  }

  return withoutComments.trim()
}

function isSafeSelector(selector: string): boolean {
  const s = selector.trim()
  if (!s) return false
  if (/[{};@]|<\/style/i.test(s)) return false
  const decoded = decodeCssEscapes(s)
  for (const pattern of FORBIDDEN_CSS_PATTERNS) {
    if (pattern.test(decoded)) return false
  }
  return true
}

function guardSelectors(selectors: readonly string[]): string[] {
  const guarded: string[] = []
  for (const raw of selectors) {
    if (!isSafeSelector(raw)) continue
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (!trimmed || !isSafeSelector(trimmed)) continue
      guarded.push(`${trimmed}${CONTENT_ROOT_GUARD}`)
    }
  }
  return guarded
}

/** Compiles all enabled lenses into a single sanitized CSS stylesheet with content-root-safe hide/blur rules. */
export function compileSharedLensesCss(lenses: readonly SharedLens[]): string {
  const blocks: string[] = []

  for (const lens of lenses) {
    if (!lens.enabled) continue

    if (lens.css) {
      const safeCss = sanitizeLensCss(lens.css)
      if (safeCss) blocks.push(safeCss)
    }

    if (lens.hides?.length) {
      const safeHides = guardSelectors(lens.hides)
      if (safeHides.length) {
        blocks.push(`${safeHides.join(', ')} { display: none !important; }`)
      }
    }

    if (lens.blurs?.length) {
      const safeBlurs = guardSelectors(lens.blurs)
      if (safeBlurs.length) {
        blocks.push(`${safeBlurs.join(', ')} { filter: blur(10px) !important; user-select: none !important; }`)
      }
    }
  }

  return blocks.join('\n')
}

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64URL_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < B64URL_ALPHABET.length; i++) {
  B64URL_LOOKUP[B64URL_ALPHABET.charCodeAt(i)] = i
}
B64URL_LOOKUP['+'.charCodeAt(0)] = 62
B64URL_LOOKUP['/'.charCodeAt(0)] = 63

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    const triplet = (b0 << 16) | (b1 << 8) | b2
    out += B64URL_ALPHABET[(triplet >>> 18) & 63]
    out += B64URL_ALPHABET[(triplet >>> 12) & 63]
    if (i + 1 < bytes.length) out += B64URL_ALPHABET[(triplet >>> 6) & 63]
    if (i + 2 < bytes.length) out += B64URL_ALPHABET[triplet & 63]
  }
  return out
}

function base64UrlToBytes(input: string): Uint8Array | null {
  const clean = input.replace(/=+$/, '')
  if (!clean || clean.length % 4 === 1) return null

  const outLen = Math.floor((clean.length * 3) / 4)
  const out = new Uint8Array(outLen)
  let offset = 0

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i)
    const c1 = clean.charCodeAt(i + 1)
    const c2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : -1
    const c3 = i + 3 < clean.length ? clean.charCodeAt(i + 3) : -1

    if (c0 >= 128 || c1 >= 128 || (c2 >= 128) || (c3 >= 128)) return null
    const v0 = B64URL_LOOKUP[c0]
    const v1 = B64URL_LOOKUP[c1]
    const v2 = c2 === -1 ? 0 : B64URL_LOOKUP[c2]
    const v3 = c3 === -1 ? 0 : B64URL_LOOKUP[c3]
    if (v0 < 0 || v1 < 0 || (c2 !== -1 && v2 < 0) || (c3 !== -1 && v3 < 0)) return null

    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[offset++] = (triplet >>> 16) & 0xff
    if (c2 !== -1 && offset < outLen) out[offset++] = (triplet >>> 8) & 0xff
    if (c3 !== -1 && offset < outLen) out[offset++] = triplet & 0xff
  }

  return out
}

const LENS_URI_PREFIX = 'vitamin-lens://v1/'

/** Encodes a SharedLens into a browser-safe vitamin-lens://v1/<base64url> share token. */
export function encodeSharedLens(lens: SharedLens): string {
  const payload = {
    schema: 'vitamin.web-lens.v1',
    ...lens,
  }
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  return `${LENS_URI_PREFIX}${bytesToBase64Url(bytes)}`
}

function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every(item => typeof item === 'string')
}

function isActionGuardArray(val: unknown): val is LensActionGuard[] {
  return Array.isArray(val) && val.every(item => (
    typeof item === 'object'
    && item !== null
    && typeof (item as LensActionGuard).id === 'string'
    && typeof (item as LensActionGuard).selector === 'string'
    && typeof (item as LensActionGuard).message === 'string'
    && ((item as LensActionGuard).label === undefined || typeof (item as LensActionGuard).label === 'string')
  ))
}

/** Decodes a vitamin-lens://v1/<base64url> or raw base64url token back into a validated SharedLens. */
export function decodeSharedLens(token: string): SharedLens | null {
  if (typeof token !== 'string') return null
  const trimmed = token.trim()
  if (!trimmed) return null

  const encoded = trimmed.startsWith(LENS_URI_PREFIX)
    ? trimmed.slice(LENS_URI_PREFIX.length)
    : trimmed

  const bytes = base64UrlToBytes(encoded)
  if (!bytes) return null

  let raw: unknown
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    raw = JSON.parse(json)
  } catch {
    return null
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  if (obj.schema !== undefined && obj.schema !== 'vitamin.web-lens.v1') return null
  if (typeof obj.id !== 'string' || !obj.id.trim()) return null
  if (typeof obj.name !== 'string' || !obj.name.trim()) return null
  if (typeof obj.description !== 'string') return null
  if (obj.policy !== 'readonly' && obj.policy !== 'autonomous') return null
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') return null
  if (obj.scope !== undefined && typeof obj.scope !== 'string') return null
  if (obj.hosts !== undefined && !isStringArray(obj.hosts)) return null
  if (obj.css !== undefined && typeof obj.css !== 'string') return null
  if (obj.hides !== undefined && !isStringArray(obj.hides)) return null
  if (obj.blurs !== undefined && !isStringArray(obj.blurs)) return null
  if (obj.actionGuards !== undefined && !isActionGuardArray(obj.actionGuards)) return null
  if (obj.author !== undefined && typeof obj.author !== 'string') return null

  let signature: SharedLens['signature']
  if (obj.signature !== undefined) {
    if (typeof obj.signature !== 'object' || obj.signature === null || Array.isArray(obj.signature)) return null
    const sig = obj.signature as Record<string, unknown>
    if (typeof sig.alg !== 'string' || typeof sig.value !== 'string') return null
    if (sig.keyId !== undefined && typeof sig.keyId !== 'string') return null
    signature = sig.keyId !== undefined
      ? { alg: sig.alg, keyId: sig.keyId, value: sig.value }
      : { alg: sig.alg, value: sig.value }
  }

  const lens: SharedLens = {
    id: obj.id,
    name: obj.name,
    description: obj.description,
    policy: obj.policy,
    enabled: obj.enabled ?? true,
  }

  if (obj.scope !== undefined) lens.scope = obj.scope
  if (obj.hosts !== undefined) lens.hosts = [...obj.hosts]
  if (obj.css !== undefined) lens.css = obj.css
  if (obj.hides !== undefined) lens.hides = [...obj.hides]
  if (obj.blurs !== undefined) lens.blurs = [...obj.blurs]
  if (obj.actionGuards !== undefined) lens.actionGuards = obj.actionGuards.map(g => ({ ...g }))
  if (obj.author !== undefined) lens.author = obj.author
  if (signature !== undefined) lens.signature = signature

  return lens
}
