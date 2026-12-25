// SPDX-License-Identifier: MIT
// Off-the-shelf EasyList and uBlock Origin lists, used for every copy of a shared page: cookie
// notices, annoyances, ads and trackers. Lists are fetched onto this computer and cached; a built-in
// fallback still covers the usual cookie boxes when the lists cannot be reached.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isCruftPixel, isCruftUrl } from '../rewriter/ux.js'

export interface Heard {
  url: string
  method: string
  status: number
  headers: Record<string, string>
  bytes: Uint8Array
  body: Uint8Array | null
}

export interface Source {
  url: string
  type: string
  bytes: Uint8Array
  kind: string
  headers?: Record<string, string>
}

/** A listener, timer or DOM change the companion page made, and the script that did it. */
export interface Hook {
  kind: string
  script: string
  type?: string
}

const LISTS = [
  'https://easylist.to/easylist/easylist.txt',
  'https://easylist.to/easylist/easyprivacy.txt',
  'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',
  'https://secure.fanboy.co.nz/fanboy-annoyance.txt',
  'https://ublockorigin.github.io/uAssets/filters/filters.txt',
  'https://ublockorigin.github.io/uAssets/filters/privacy.txt',
  'https://ublockorigin.github.io/uAssets/filters/annoyances-cookies.txt',
  'https://ublockorigin.github.io/uAssets/filters/annoyances.txt',
]

const FALLBACK = `
||googletagmanager.com^
||google-analytics.com^
||doubleclick.net^
||googlesyndication.com^
||facebook.net^
||hotjar.com^
||cookielaw.org^
||cookiebot.com^
||onetrust.com^
||didomi.io^
###global-cookie-message
##.govuk-cookie-banner
##.cookie-banner
###cookie-banner
##.cc-banner
###onetrust-banner-sdk
###CybotCookiebotDialog
##.qc-cmp2-container
`

const SKIP_COSMETIC = /#\?#|#@\?#|:-abp-|:has\(|:has-text|:xpath|:style|:remove|:matches-css|:nth-ancestor|:upward|:watch-attr|##\^/
const TYPE_OF: Record<string, string> = {
  script: 'script', stylesheet: 'stylesheet', image: 'image', font: 'font', media: 'media',
  xhr: 'xmlhttprequest', fetch: 'xmlhttprequest', websocket: 'websocket', eventsource: 'xmlhttprequest',
  document: 'document', subdocument: 'subdocument', ping: 'ping', other: 'other',
}

/** Options that change rule semantics beyond simple URL blocking, so we skip rather than misapply. */
const UNSUPPORTED_OPT = /^(?:badfilter|csp(?:=.*)?|redirect(?:-rule)?(?:=.*)?|removeparam(?:=.*)?|popup|popunder|generichide|ghide|elemhide|ehide|specifichide|shide|inline-script|inline-font|webrtc|cname|all|denyallow=.*|replace=.*|uritransform=.*|header=.*|permissions=.*|method=.*|to=.*|from=.*)$/

/** Two-part public suffixes so `cdn.bbc.co.uk` and `www.bbc.co.uk` are first-party, while `ad.co.uk` is third-party. */
const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au',
  'co.jp', 'ne.jp', 'or.jp',
  'com.br', 'net.br', 'org.br',
  'co.nz', 'co.in', 'com.sg', 'com.hk', 'com.mx', 'co.kr', 'com.tw',
])

/** Generic selectors kept even without a domain: cookie/consent/annoyance overlays, never tens of thousands of ad slots. */
const GENERIC_COOKIE_RE = /cookie|consent|gdpr|onetrust|cookiebot|didomi|usercentrics|qc-cmp|sp_message|truste|osano|iubenda|cc-banner|cc-window|privacy-banner/i
const MAX_GENERIC_HIDES = 400

interface NetRule {
  raw: string
  allow: boolean
  regex: RegExp
  types: Set<string> | null
  notTypes: Set<string>
  thirdParty: boolean | null
  domains: string[] | null
  notDomains: string[]
  /** Anchored host for fast bucket lookup (`||example.com...`). */
  hostKey: string | null
  /** Longest alphanumeric token in the pattern for fast bucket lookup. */
  tokenKey: string | null
}

interface HideRule {
  selector: string
  domains: string[] | null
  notDomains: string[]
  allow: boolean
}

const hostOf = (url: string): string => {
  try { return new URL(url).hostname.toLowerCase() } catch { return '' }
}

const registrable = (host: string): string => {
  const h = host.replace(/\.$/, '')
  if (!h || h === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h
  const parts = h.split('.')
  if (parts.length < 2) return h
  const lastTwo = parts.slice(-2).join('.')
  return TWO_PART_SUFFIXES.has(lastTwo) && parts.length >= 3 ? parts.slice(-3).join('.') : lastTwo
}

const domainMatch = (host: string, domain: string): boolean => {
  if (!domain.includes('*')) return host === domain || host.endsWith(`.${domain}`)
  const want = domain.split('.')
  const have = host.split('.')
  if (have.length < want.length) return false
  const tail = have.slice(-want.length)
  return want.every((part, i) => part === '*' || part === tail[i])
}

const thirdParty = (url: string, from: string): boolean => {
  const a = hostOf(url)
  const b = hostOf(from)
  if (!a || !b) return false
  return registrable(a) !== registrable(b)
}

const escapeRe = (s: string): string => s.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')

function extractHostKey(raw: string): string | null {
  if (!raw.startsWith('||')) return null
  const m = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?:[/:^?]|$)/i.exec(raw.slice(2))
  return m ? m[1].toLowerCase() : null
}

function extractTokenKey(raw: string): string | null {
  const tokens = raw.toLowerCase().match(/[a-z0-9]{4,}/g)
  if (!tokens?.length) return null
  let best = tokens[0]!
  for (const t of tokens) if (t.length > best.length) best = t
  return best
}

function patternOf(raw: string): RegExp | null {
  let p = raw
  if (!p || p === '*' || p === '||') return null
  let start = false
  let host = false
  if (p.startsWith('||')) { host = true; p = p.slice(2) }
  else if (p.startsWith('|')) { start = true; p = p.slice(1) }
  const end = p.endsWith('|')
  if (end) p = p.slice(0, -1)
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*') re += '.*'
    else if (c === '^') re += '(?:[^\\w.%_-]|$)'
    else re += escapeRe(c)
  }
  try {
    return new RegExp(`${start || host ? '^' : ''}${host ? '(?:[^:/?#]+://)?(?:[^/?#]*\\.)?' : ''}${re}${end ? '$' : ''}`, 'i')
  } catch { return null }
}

/** Splits pattern and `$options` on the last `$` when the tail looks like filter options. */
function splitOptions(text: string): [string, string] {
  const at = text.lastIndexOf('$')
  if (at === -1) return [text, '']
  const tail = text.slice(at + 1)
  if (!tail || /[/?#]/.test(tail.split(',')[0] ?? '')) return [text, '']
  return [text.slice(0, at), tail]
}

function parseNet(line: string, badFilters: Set<string>): NetRule | null {
  let allow = false
  let text = line
  if (text.startsWith('@@')) { allow = true; text = text.slice(2) }
  if (!text || text.startsWith('!') || text.startsWith('[') || text.includes('##') || text.includes('#@#') || text.includes('#$#')) return null
  if (text.startsWith('/') && text.lastIndexOf('/') > 0) return null
  const [rawPattern, optionText] = splitOptions(text)
  const pattern = rawPattern.trim()
  const opts = optionText ? optionText.split(',').map(s => s.trim()).filter(Boolean) : []
  if (opts.some(o => o.toLowerCase() === 'badfilter')) {
    const clean = opts.filter(o => o.toLowerCase() !== 'badfilter').join(',')
    badFilters.add(`${allow ? '@@' : ''}${pattern}${clean ? `$${clean}` : ''}`)
    return null
  }
  const types = new Set<string>()
  const notTypes = new Set<string>()
  let third: boolean | null = null
  let domains: string[] | null = null
  const notDomains: string[] = []
  for (const opt of opts) {
    const not = opt.startsWith('~')
    const name = (not ? opt.slice(1) : opt).toLowerCase()
    if (name === 'important' || name === 'match-case') continue
    if (name === 'third-party' || name === '3p') third = !not
    else if (name === 'first-party' || name === '1p') third = not
    else if (name.startsWith('domain=')) {
      domains = []
      for (const d of name.slice(7).split('|')) {
        if (!d) continue
        if (d.startsWith('~')) notDomains.push(d.slice(1))
        else domains.push(d)
      }
      if (!domains.length) domains = null
    } else if (TYPE_OF[name] || /^(?:xmlhttprequest|subdocument|stylesheet|websocket|document|script|image|font|media|ping|other)$/.test(name)) {
      const normalized = TYPE_OF[name] ?? name
      if (normalized === 'document' && !not) return null
      ;(not ? notTypes : types).add(normalized)
    } else if (UNSUPPORTED_OPT.test(name)) {
      return null
    } else {
      return null
    }
  }
  const regex = patternOf(pattern)
  if (!regex) return null
  const hostKey = extractHostKey(pattern)
  const tokenKey = hostKey ? null : extractTokenKey(pattern)
  return { raw: line, allow, regex, types: types.size ? types : null, notTypes, thirdParty: third, domains, notDomains, hostKey, tokenKey }
}

function parseHide(line: string): HideRule | null {
  const allow = line.includes('#@#')
  const sep = allow ? '#@#' : '##'
  const at = line.indexOf(sep)
  if (at === -1 || SKIP_COSMETIC.test(line)) return null
  const selector = line.slice(at + sep.length).trim()
  if (!selector || selector.length > 400) return null
  const head = line.slice(0, at)
  const domains: string[] = []
  const notDomains: string[] = []
  if (head) {
    for (const d of head.split(',')) {
      const name = d.trim().toLowerCase()
      if (!name) continue
      if (name.startsWith('~')) notDomains.push(name.slice(1))
      else domains.push(name)
    }
  }
  return { selector, domains: domains.length ? domains : null, notDomains, allow }
}

function domainOk(host: string, domains: string[] | null, notDomains: string[]): boolean {
  if (notDomains.some(d => domainMatch(host, d))) return false
  if (!domains) return true
  return domains.some(d => domainMatch(host, d))
}

interface NetIndex {
  byHost: Map<string, NetRule[]>
  byToken: Map<string, NetRule[]>
  fallback: NetRule[]
}

function indexRules(rules: NetRule[]): NetIndex {
  const byHost = new Map<string, NetRule[]>()
  const byToken = new Map<string, NetRule[]>()
  const fallback: NetRule[] = []
  const push = (map: Map<string, NetRule[]>, key: string, rule: NetRule): void => {
    const list = map.get(key)
    if (list) list.push(rule)
    else map.set(key, [rule])
  }
  for (const rule of rules) {
    if (rule.hostKey) push(byHost, rule.hostKey, rule)
    else if (rule.tokenKey) push(byToken, rule.tokenKey, rule)
    else fallback.push(rule)
  }
  return { byHost, byToken, fallback }
}

function hostSuffixes(host: string): string[] {
  const parts = host.split('.')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(i).join('.'))
  return out
}

function matchIndex(index: NetIndex, url: string, urlHost: string, fromHost: string, type: string, third: boolean): boolean {
  const check = (rules: NetRule[] | undefined): boolean => {
    if (!rules) return false
    for (const rule of rules) {
      if (rule.types && !rule.types.has(type)) continue
      if (rule.notTypes.has(type)) continue
      if (rule.thirdParty !== null && rule.thirdParty !== third) continue
      if (!domainOk(fromHost, rule.domains, rule.notDomains)) continue
      if (rule.regex.test(url)) return true
    }
    return false
  }
  for (const suffix of hostSuffixes(urlHost)) {
    if (check(index.byHost.get(suffix))) return true
  }
  if (index.byToken.size) {
    const seen = new Set<string>()
    for (const token of url.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []) {
      if (seen.has(token)) continue
      seen.add(token)
      if (check(index.byToken.get(token))) return true
    }
  }
  return check(index.fallback)
}

async function fetchList(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { 'user-agent': 'chronolog-browser' } })
    if (!res.ok) return null
    const text = await res.text()
    return text.length > 40 ? text : null
  } catch { return null }
}

/** Cookie, annoyance and tracker lists shared by every copy. */
export class Filters {
  private blockIndex: NetIndex = { byHost: new Map(), byToken: new Map(), fallback: [] }
  private allowIndex: NetIndex = { byHost: new Map(), byToken: new Map(), fallback: [] }
  private hidesByDomain = new Map<string, HideRule[]>()
  private wildcardHides: HideRule[] = []
  private genericHides: HideRule[] = []
  private loading: Promise<void> | null = null
  readonly ready: Promise<void>

  constructor(private readonly folder = join(homedir(), '.chronolog-browser/filters')) {
    this.use(FALLBACK)
    this.ready = this.load()
  }

  /** Parse lists already in memory, for tests and the fallback. */
  use(raw: string): void {
    const badFilters = new Set<string>()
    const parsed: NetRule[] = []
    const hidesByDomain = new Map<string, HideRule[]>()
    const wildcardHides: HideRule[] = []
    const genericAllows: HideRule[] = []
    const genericPriority: HideRule[] = []
    const genericOther: HideRule[] = []
    const addDomainHide = (d: string, rule: HideRule): void => {
      if (d.includes('*')) { wildcardHides.push(rule); return }
      const list = hidesByDomain.get(d)
      if (list) list.push(rule)
      else hidesByDomain.set(d, [rule])
    }
    for (const line of raw.split(/\n/)) {
      const text = line.trim()
      if (!text || text.startsWith('!') || text.startsWith('[')) continue
      const hide = parseHide(text)
      if (hide) {
        if (hide.domains) {
          for (const d of hide.domains) addDomainHide(d, hide)
        } else if (hide.allow) {
          genericAllows.push(hide)
        } else if (GENERIC_COOKIE_RE.test(hide.selector)) {
          if (genericPriority.length < MAX_GENERIC_HIDES) genericPriority.push(hide)
        } else if (genericOther.length < MAX_GENERIC_HIDES) {
          genericOther.push(hide)
        }
        continue
      }
      const net = parseNet(text, badFilters)
      if (net) parsed.push(net)
    }
    const genericHides = [...genericAllows, ...genericPriority, ...genericOther.slice(0, Math.max(0, MAX_GENERIC_HIDES - genericPriority.length))]
    const blocks: NetRule[] = []
    const allows: NetRule[] = []
    for (const rule of parsed) {
      if (badFilters.has(rule.raw)) continue
      if (rule.allow) allows.push(rule)
      else blocks.push(rule)
    }
    this.blockIndex = indexRules(blocks)
    this.allowIndex = indexRules(allows)
    this.hidesByDomain = hidesByDomain
    this.wildcardHides = wildcardHides
    this.genericHides = genericHides
  }

  load(): Promise<void> {
    return this.loading ??= this.read().catch(() => {})
  }

  private async read(): Promise<void> {
    if (process.env.CHRONOLOG_FILTERS === 'off') return
    await mkdir(this.folder, { recursive: true })
    const parts = await Promise.all(LISTS.map(async url => {
      const name = url.split('/').pop()!
      const path = join(this.folder, name)
      const cached = await readFile(path, 'utf8').catch(() => '')
      if (cached.length > 40) {
        void fetchList(url).then(fresh => { if (fresh) return writeFile(path, fresh) }).catch(() => {})
        return cached
      }
      const fresh = await fetchList(url)
      if (fresh) await writeFile(path, fresh).catch(() => {})
      return fresh ?? ''
    }))
    const raw = [FALLBACK, ...parts].filter(Boolean).join('\n')
    if (raw.length > FALLBACK.length) this.use(raw)
  }

  blocked(url: string, from: string, kind = 'other'): boolean {
    if (!/^https?:/i.test(url)) return false
    const type = TYPE_OF[kind] ?? kind
    const urlHost = hostOf(url)
    const fromHost = hostOf(from)
    const third = thirdParty(url, from)
    const hit = isCruftUrl(url, from) || isCruftPixel(url, from) || matchIndex(this.blockIndex, url, urlHost, fromHost, type, third)
    if (!hit) return false
    return !matchIndex(this.allowIndex, url, urlHost, fromHost, type, third)
  }

  /** Cosmetic rules for this page, as a stylesheet every copy can apply. */
  css(pageUrl: string): string {
    const host = hostOf(pageUrl)
    const hide = new Set<string>()
    const show = new Set<string>()
    const collect = (rules: HideRule[] | undefined): void => {
      if (!rules) return
      for (const rule of rules) {
        if (!domainOk(host, rule.domains, rule.notDomains)) continue
        if (rule.allow) show.add(rule.selector)
        else hide.add(rule.selector)
      }
    }
    collect(this.genericHides)
    for (const suffix of hostSuffixes(host)) collect(this.hidesByDomain.get(suffix))
    collect(this.wildcardHides)
    const kept = [...hide].filter(s => !show.has(s))
    if (!kept.length) return ''
    const chunks: string[] = []
    for (let i = 0; i < kept.length; i += 200) {
      chunks.push(`${kept.slice(i, i + 200).join(',')}{display:none!important;visibility:hidden!important;pointer-events:none!important}`)
    }
    return chunks.join('')
  }
}
