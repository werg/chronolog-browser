// SPDX-License-Identifier: MIT
// Multi-tab synthesis canvas / comparison board helpers.
import type { Anchor } from '../types.js'

export interface BoardCard {
  id: string
  tabId: string
  url: string
  site: string
  title: string
  subtitle?: string
  price?: string
  priceValue?: number
  rating?: number
  image?: string
  snippet?: string
  anchor?: Anchor | null
  attributes?: Record<string, string>
  tags: string[]
  notes: string
  votes: Record<string, 1 | -1>
  addedBy: string
  addedAt: number
}

export type BoardSortBy = 'recent' | 'votes' | 'price-asc' | 'price-desc' | 'rating'

export interface BoardFilterOptions {
  query?: string
  tag?: string
  site?: string
}

export interface StructuredEntity {
  type: string
  title?: string
  price?: string
  priceValue?: number
  rating?: number
  image?: string
  url?: string
  attributes: Record<string, string>
}

export interface CardMetadataInput {
  url: string
  tabId: string
  title?: string
  subtitle?: string
  text?: string
  image?: string
  anchor?: Anchor | null
  attributes?: Record<string, string>
  structuredHtml?: string
  tags?: string[]
  notes?: string
  addedBy: string
  now?: number
}

const CURRENCY_PREFIX_SOURCE =
  '(?:(?:US|CA|AU|NZ|HK|SG)\\s*\\$|[$€£¥₹₩]|(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|INR|KRW)\\b\\s*)\\s*(\\d{1,3}(?:[.,\\s]\\d{3})*(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)(?:\\s*(?:\\/\\s*(?:night|nt|mo|month|week|wk|day|person)|per\\s+(?:night|person|month)))?'
const CURRENCY_SUFFIX_SOURCE =
  '(\\d{1,3}(?:[.,\\s]\\d{3})*(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)\\s*(?:[$€£¥₹₩]|(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|INR|KRW)\\b)(?:\\s*(?:\\/\\s*(?:night|nt|mo|month|week|wk|day|person)|per\\s+(?:night|person|month)))?'

const PROMO_BEFORE_RE = /(?:(?:^|[\s(·|•,;:–—])[-−]\s*|\b(?:save(?:\s+up\s+to)?|saving|saved|discount(?:\s+of)?|coupon|rebate|cashback|credit|minus|less)\s*[:\-]?\s*)$/i
const PROMO_AFTER_RE = /^\s*(?:off\b|discount\b|back\b|cashback\b|credit\b|rebate\b|savings?\b|less\b)/i

function normalizePriceNumber(raw: string): number | undefined {
  const compact = raw.replace(/\s+/g, '')
  if (!compact) return undefined

  const hasComma = compact.includes(',')
  const hasDot = compact.includes('.')

  let normalized = compact
  if (hasComma && hasDot) {
    if (compact.lastIndexOf(',') > compact.lastIndexOf('.')) {
      normalized = compact.replace(/\./g, '').replace(',', '.')
    } else {
      normalized = compact.replace(/,/g, '')
    }
  } else if (hasComma) {
    if (/,\d{1,2}$/.test(compact) && compact.indexOf(',') === compact.lastIndexOf(',')) {
      normalized = compact.replace(',', '.')
    } else {
      normalized = compact.replace(/,/g, '')
    }
  } else if (hasDot) {
    const dots = compact.split('.').length - 1
    if (dots > 1) normalized = compact.replace(/\./g, '')
  }

  const value = Number(normalized)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

interface PriceCandidate {
  start: number
  end: number
  display: string
  value: number
  isPromo: boolean
}

function collectPriceCandidates(text: string): PriceCandidate[] {
  const candidates: PriceCandidate[] = []

  const addMatches = (re: RegExp, skipOverlaps: boolean): void => {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const start = m.index
      const end = start + m[0].length
      if (skipOverlaps && candidates.some(c => start < c.end && end > c.start)) continue
      const value = normalizePriceNumber(m[1])
      if (value === undefined) continue
      const before = text.slice(Math.max(0, start - 28), start)
      const after = text.slice(end, Math.min(text.length, end + 20))
      const isPromo = PROMO_BEFORE_RE.test(before) || PROMO_AFTER_RE.test(after)
      candidates.push({
        start,
        end,
        display: m[0].replace(/\s+/g, ' ').trim(),
        value,
        isPromo,
      })
    }
  }

  addMatches(new RegExp(CURRENCY_PREFIX_SOURCE, 'gi'), false)
  addMatches(new RegExp(CURRENCY_SUFFIX_SOURCE, 'gi'), true)
  candidates.sort((a, b) => a.start - b.start)
  return candidates
}

function extractPriceMatch(text: string): { display: string; value: number } | undefined {
  if (!text) return undefined
  const candidates = collectPriceCandidates(text)
  if (!candidates.length) return undefined

  const primary = candidates.find(c => !c.isPromo)
  const chosen = primary ?? candidates[0]
  return { display: chosen.display, value: chosen.value }
}

/**
 * Parses a numeric price from currency-formatted text such as "$420/night", "€1,250.50", or "£89".
 * Ignores promo discount phrases like "$50 off", "save $20", or "-$15" when another primary price exists.
 */
export function parsePrice(text: string): number | undefined {
  return extractPriceMatch(text)?.value
}

/** Parses a numeric rating from text such as "4.92 ★", "4.8 out of 5", or "9.2/10". */
export function parseRating(text: string): number | undefined {
  if (!text) return undefined

  const outOfFive = /\b(\d(?:\.\d{1,2})?)\s*(?:out\s+of|\/)\s*5\b/i.exec(text)
  if (outOfFive) {
    const val = Number(outOfFive[1])
    if (Number.isFinite(val) && val >= 0 && val <= 5) return val
  }

  const outOfTen = /\b(\d{1,2}(?:\.\d{1,2})?)\s*(?:out\s+of|\/)\s*10\b/i.exec(text)
  if (outOfTen) {
    const val = Number(outOfTen[1])
    if (Number.isFinite(val) && val >= 0 && val <= 10) return val
  }

  const starAfter = /\b(\d(?:\.\d{1,2})?)\s*(?:★|⭐|☆|stars?\b)/i.exec(text)
  if (starAfter) {
    const val = Number(starAfter[1])
    if (Number.isFinite(val) && val >= 0 && val <= 5) return val
  }

  const starBefore = /(?:★|⭐|☆|rated\s+|rating\s*[:\-]?\s*)\s*(\d(?:\.\d{1,2})?)\b/i.exec(text)
  if (starBefore) {
    const val = Number(starBefore[1])
    if (Number.isFinite(val) && val >= 0 && val <= 5) return val
  }

  return undefined
}

const MAX_DATA_IMAGE_BYTES = 96 * 1024
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    if (host.includes(':')) return true
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    const c = Number(ipv4[3])
    const d = Number(ipv4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return true
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
  }

  return false
}

function isTrackingPixelUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  const path = url.pathname.toLowerCase()

  if ((host === 'facebook.com' || host.endsWith('.facebook.com')) && (path === '/tr' || path.startsWith('/tr/'))) {
    return true
  }
  if (
    (host === 'google-analytics.com' || host.endsWith('.google-analytics.com'))
    && /^\/(?:[gjr]\/)?collect(?:\/|$)/.test(path)
  ) {
    return true
  }
  if (host === 'doubleclick.net' || host.endsWith('.doubleclick.net')) {
    return true
  }
  if (host === 'bat.bing.com' || host.endsWith('.bat.bing.com')) {
    return true
  }
  return false
}

/**
 * Sanitizes an image URL for board cards: allows https://, http://, and small base64 data:image
 * (png/jpeg/webp/gif <= 96 KB); rejects javascript:/file:, private/loopback IPs, and tracking pixels.
 */
export function sanitizeBoardImageUrl(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined

  if (/^data:/i.test(trimmed)) {
    const match = DATA_IMAGE_RE.exec(trimmed)
    if (!match) return undefined
    const b64 = match[1].replace(/\s+/g, '')
    if (!b64) return undefined
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0)
    const byteLength = Math.floor((b64.length * 3) / 4) - padding
    if (byteLength <= 0 || byteLength > MAX_DATA_IMAGE_BYTES) return undefined
    return trimmed
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }

  const proto = parsed.protocol.toLowerCase()
  if (proto !== 'https:' && proto !== 'http:') return undefined
  if (isPrivateOrLoopbackHost(parsed.hostname)) return undefined
  if (isTrackingPixelUrl(parsed)) return undefined

  return trimmed
}

const SUPPORTED_LD_TYPES = new Set([
  'Product',
  'LodgingBusiness',
  'Hotel',
  'VacationRental',
  'Flight',
  'Restaurant',
  'Event',
  'Offer',
])

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  INR: '₹',
  KRW: '₩',
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function formatCurrencyPrice(amount: number | string, currency?: string): { display: string; value?: number } {
  const num = typeof amount === 'number' ? amount : Number(String(amount).replace(/,/g, '').trim())
  const value = Number.isFinite(num) && num >= 0 ? num : undefined
  const rawStr = typeof amount === 'number' ? String(amount) : cleanText(String(amount))
  const cur = currency ? currency.trim().toUpperCase() : ''
  if (cur && CURRENCY_SYMBOLS[cur]) {
    return { display: `${CURRENCY_SYMBOLS[cur]}${rawStr}`, value }
  }
  if (cur) {
    return { display: `${cur} ${rawStr}`, value }
  }
  return { display: rawStr, value }
}

function extractImageFromLd(raw: unknown): string | undefined {
  if (typeof raw === 'string') return sanitizeBoardImageUrl(raw)
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const found = extractImageFromLd(item)
      if (found) return found
    }
    return undefined
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (typeof obj.url === 'string') return sanitizeBoardImageUrl(obj.url)
    if (typeof obj.contentUrl === 'string') return sanitizeBoardImageUrl(obj.contentUrl)
  }
  return undefined
}

function extractNameFromLd(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const s = cleanText(raw)
    return s || undefined
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (typeof obj.name === 'string' && obj.name.trim()) return cleanText(obj.name)
    if (typeof obj.iataCode === 'string' && obj.iataCode.trim()) return cleanText(obj.iataCode)
  }
  return undefined
}

function stripSchemaOrgPrefix(val: string): string {
  return val.replace(/^https?:\/\/schema\.org\//i, '').trim()
}

function matchSupportedLdType(rawType: unknown): string | null {
  if (typeof rawType === 'string') {
    const clean = stripSchemaOrgPrefix(rawType)
    return SUPPORTED_LD_TYPES.has(clean) ? clean : null
  }
  if (Array.isArray(rawType)) {
    for (const item of rawType) {
      if (typeof item === 'string') {
        const clean = stripSchemaOrgPrefix(item)
        if (SUPPORTED_LD_TYPES.has(clean)) return clean
      }
    }
  }
  return null
}

function parseOfferPrice(offer: unknown): { price: string; priceValue?: number; availability?: string; currency?: string } | undefined {
  if (!offer) return undefined
  if (Array.isArray(offer)) {
    for (const item of offer) {
      const found = parseOfferPrice(item)
      if (found) return found
    }
    return undefined
  }
  if (typeof offer !== 'object') return undefined
  const obj = offer as Record<string, unknown>
  const currency = typeof obj.priceCurrency === 'string' ? obj.priceCurrency : undefined
  const availability = typeof obj.availability === 'string' ? stripSchemaOrgPrefix(obj.availability) : undefined
  const rawAmount = obj.price ?? obj.lowPrice
  if (typeof rawAmount === 'number' || (typeof rawAmount === 'string' && rawAmount.trim())) {
    const formatted = formatCurrencyPrice(rawAmount, currency)
    return {
      price: formatted.display,
      priceValue: formatted.value,
      availability,
      currency,
    }
  }
  return undefined
}

function parseRatingFromLd(obj: Record<string, unknown>): number | undefined {
  const sources = [obj.aggregateRating, obj.starRating]
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue
    const rec = src as Record<string, unknown>
    const raw = rec.ratingValue
    const num = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Number(raw.trim()) : NaN)
    if (Number.isFinite(num) && num >= 0 && num <= 10) return num
  }
  return undefined
}

function extractLdEntity(obj: Record<string, unknown>, type: string): StructuredEntity {
  const attributes: Record<string, string> = {}

  const title = extractNameFromLd(obj.name) ?? extractNameFromLd(obj.headline)
  const url = typeof obj.url === 'string' && obj.url.trim() ? obj.url.trim() : undefined
  const image = extractImageFromLd(obj.image)
  const rating = parseRatingFromLd(obj)

  let price: string | undefined
  let priceValue: number | undefined

  const offerInfo = parseOfferPrice(obj.offers) ?? (type === 'Offer' ? parseOfferPrice(obj) : undefined)
  if (offerInfo) {
    price = offerInfo.price
    priceValue = offerInfo.priceValue
    if (offerInfo.availability) attributes.availability = offerInfo.availability
  } else if (typeof obj.priceRange === 'string' && obj.priceRange.trim()) {
    const range = cleanText(obj.priceRange)
    attributes.priceRange = range
    const parsed = extractPriceMatch(range)
    if (parsed) {
      price = parsed.display
      priceValue = parsed.value
    }
  }

  const brand = extractNameFromLd(obj.brand)
  if (brand) attributes.brand = brand
  if (typeof obj.sku === 'string' && obj.sku.trim()) attributes.sku = cleanText(obj.sku)
  if (typeof obj.category === 'string' && obj.category.trim()) attributes.category = cleanText(obj.category)
  if (typeof obj.checkinTime === 'string' && obj.checkinTime.trim()) attributes.checkIn = cleanText(obj.checkinTime)
  if (typeof obj.checkoutTime === 'string' && obj.checkoutTime.trim()) attributes.checkOut = cleanText(obj.checkoutTime)
  if (typeof obj.numberOfRooms === 'number' || typeof obj.numberOfRooms === 'string') {
    attributes.rooms = String(obj.numberOfRooms)
  }
  if (typeof obj.petsAllowed === 'boolean') {
    attributes.petsAllowed = obj.petsAllowed ? 'Yes' : 'No'
  }
  if (typeof obj.flightNumber === 'string' && obj.flightNumber.trim()) attributes.flightNumber = cleanText(obj.flightNumber)
  const departureAirport = extractNameFromLd(obj.departureAirport)
  if (departureAirport) attributes.departureAirport = departureAirport
  const arrivalAirport = extractNameFromLd(obj.arrivalAirport)
  if (arrivalAirport) attributes.arrivalAirport = arrivalAirport
  if (typeof obj.departureTime === 'string' && obj.departureTime.trim()) attributes.departureTime = cleanText(obj.departureTime)
  if (typeof obj.arrivalTime === 'string' && obj.arrivalTime.trim()) attributes.arrivalTime = cleanText(obj.arrivalTime)
  const airline = extractNameFromLd(obj.airline) ?? extractNameFromLd(obj.provider)
  if (airline && type === 'Flight') attributes.airline = airline
  if (typeof obj.servesCuisine === 'string' && obj.servesCuisine.trim()) attributes.cuisine = cleanText(obj.servesCuisine)
  if (typeof obj.startDate === 'string' && obj.startDate.trim()) attributes.startDate = cleanText(obj.startDate)
  if (typeof obj.endDate === 'string' && obj.endDate.trim()) attributes.endDate = cleanText(obj.endDate)
  const loc = extractNameFromLd(obj.location)
  if (loc) attributes.location = loc

  if (obj.address && typeof obj.address === 'object' && !Array.isArray(obj.address)) {
    const addr = obj.address as Record<string, unknown>
    const parts = [addr.addressLocality, addr.addressRegion, addr.addressCountry]
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .map(cleanText)
    if (parts.length > 0) attributes.location = parts.join(', ')
  }

  if (Array.isArray(obj.additionalProperty)) {
    for (const prop of obj.additionalProperty) {
      if (!prop || typeof prop !== 'object') continue
      const rec = prop as Record<string, unknown>
      if (typeof rec.name === 'string' && rec.name.trim() && rec.value !== undefined && rec.value !== null) {
        attributes[cleanText(rec.name)] = cleanText(String(rec.value))
      }
    }
  }

  const entity: StructuredEntity = { type, attributes }
  if (title) entity.title = title
  if (price) entity.price = price
  if (priceValue !== undefined) entity.priceValue = priceValue
  if (rating !== undefined) entity.rating = rating
  if (image) entity.image = image
  if (url) entity.url = url
  return entity
}

function collectLdNodes(node: unknown, out: StructuredEntity[]): void {
  if (!node) return
  if (Array.isArray(node)) {
    for (const item of node) collectLdNodes(item, out)
    return
  }
  if (typeof node !== 'object') return
  const obj = node as Record<string, unknown>

  if (Array.isArray(obj['@graph'])) {
    collectLdNodes(obj['@graph'], out)
  }

  const matchedType = matchSupportedLdType(obj['@type'])
  if (matchedType) {
    out.push(extractLdEntity(obj, matchedType))
    return
  }

  if (obj.mainEntity) collectLdNodes(obj.mainEntity, out)
  if (Array.isArray(obj.itemListElement)) {
    for (const entry of obj.itemListElement) {
      if (entry && typeof entry === 'object' && 'item' in (entry as Record<string, unknown>)) {
        collectLdNodes((entry as Record<string, unknown>).item, out)
      } else {
        collectLdNodes(entry, out)
      }
    }
  }
}

function parseMetaAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let m: RegExpExecArray | null
  while ((m = attrRe.exec(tag)) !== null) {
    const key = m[1].toLowerCase()
    const val = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '')
    attrs[key] = val
  }
  return attrs
}

/**
 * Extracts structured entities from HTML via `<script type="application/ld+json">`
 * (Product, LodgingBusiness, Hotel, VacationRental, Flight, Restaurant, Event, Offer)
 * and `<meta property="og:...">` OpenGraph tags.
 */
export function extractStructuredEntities(html: string): StructuredEntity[] {
  if (typeof html !== 'string' || !html.trim()) return []

  const entities: StructuredEntity[] = []

  // 1. JSON-LD blocks
  const ldRe = /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let scriptMatch: RegExpExecArray | null
  while ((scriptMatch = ldRe.exec(html)) !== null) {
    const body = scriptMatch[1].trim()
    if (!body) continue
    try {
      const parsed: unknown = JSON.parse(body)
      collectLdNodes(parsed, entities)
    } catch {
      // Ignore malformed JSON-LD blocks safely.
    }
  }

  // 2. OpenGraph meta tags
  const og = new Map<string, string>()
  const metaRe = /<meta\b[^>]*>/gi
  let metaMatch: RegExpExecArray | null
  while ((metaMatch = metaRe.exec(html)) !== null) {
    const attrs = parseMetaAttributes(metaMatch[0])
    const prop = (attrs.property ?? attrs.name ?? '').trim().toLowerCase()
    const content = (attrs.content ?? '').trim()
    if (!prop || !content) continue
    if (prop.startsWith('og:') || prop.startsWith('product:price:')) {
      if (!og.has(prop)) og.set(prop, content)
    }
  }

  if (og.size > 0) {
    const attributes: Record<string, string> = {}
    const siteName = og.get('og:site_name')
    if (siteName) attributes.siteName = cleanText(siteName)
    const description = og.get('og:description')
    if (description) attributes.description = cleanText(description)

    const title = og.get('og:title') ? cleanText(og.get('og:title') as string) : undefined
    const image = sanitizeBoardImageUrl(og.get('og:image:secure_url') ?? og.get('og:image'))
    const url = og.get('og:url')?.trim() || undefined
    const rawAmount = og.get('og:price:amount') ?? og.get('product:price:amount')
    const rawCurrency = og.get('og:price:currency') ?? og.get('product:price:currency')

    let price: string | undefined
    let priceValue: number | undefined
    if (rawAmount) {
      const formatted = formatCurrencyPrice(rawAmount, rawCurrency)
      price = formatted.display
      priceValue = formatted.value
    }

    if (title || image || url || price) {
      const ogEntity: StructuredEntity = {
        type: og.get('og:type') ? cleanText(og.get('og:type') as string) : 'OpenGraph',
        attributes,
      }
      if (title) ogEntity.title = title
      if (price) ogEntity.price = price
      if (priceValue !== undefined) ogEntity.priceValue = priceValue
      if (image) ogEntity.image = image
      if (url) ogEntity.url = url
      entities.push(ogEntity)
    }
  }

  return entities
}

function siteFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    return url.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]?.replace(/^www\./i, '').toLowerCase() || ''
  }
}

function makeSnippet(text: string | undefined, maxLen = 200): string | undefined {
  if (!text) return undefined
  const cleaned = cleanText(text)
  if (!cleaned) return undefined
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`
}

/** Builds an unsaved board card from page/element metadata and optional structured HTML. */
export function extractCardFromMetadata({
  url,
  tabId,
  title,
  subtitle,
  text,
  image,
  anchor,
  attributes,
  structuredHtml,
  tags,
  notes,
  addedBy,
  now,
}: CardMetadataInput): Omit<BoardCard, 'id'> {
  const site = siteFromUrl(url)
  const entities = structuredHtml ? extractStructuredEntities(structuredHtml) : []
  const primaryEntity = entities[0]
  const fallbackEntity = entities.find(e => e !== primaryEntity)

  const structuredTitle = primaryEntity?.title ?? fallbackEntity?.title
  const structuredImage = primaryEntity?.image ?? fallbackEntity?.image
  const structuredPrice = primaryEntity?.price ?? fallbackEntity?.price
  const structuredPriceValue = primaryEntity?.priceValue ?? fallbackEntity?.priceValue
  const structuredRating = primaryEntity?.rating ?? fallbackEntity?.rating

  const cleanTitle = cleanText(title ?? '')
    || cleanText(structuredTitle ?? '')
    || cleanText(anchor?.label ?? '')
    || cleanText(anchor?.text ?? '')
    || site
    || url

  const searchSources = [text ?? '', subtitle ?? '', title ?? '']
  let priceDisplay: string | undefined = structuredPrice
  let priceValue: number | undefined = structuredPriceValue
  if (priceValue === undefined) {
    for (const src of searchSources) {
      const priceMatch = extractPriceMatch(src)
      if (priceMatch) {
        priceDisplay = priceMatch.display
        priceValue = priceMatch.value
        break
      }
    }
  }

  let rating: number | undefined = structuredRating
  if (rating === undefined) {
    for (const src of searchSources) {
      rating = parseRating(src)
      if (rating !== undefined) break
    }
  }

  const safeImage = sanitizeBoardImageUrl(image) ?? structuredImage
  const snippet = makeSnippet(text) ?? makeSnippet(primaryEntity?.attributes.description ?? fallbackEntity?.attributes.description)
  const cleanSubtitle = subtitle ? cleanText(subtitle) : undefined
  const uniqueTags = Array.from(new Set((tags ?? []).map(t => cleanText(t)).filter(Boolean)))

  const mergedAttributes: Record<string, string> = {}
  if (fallbackEntity?.attributes) {
    for (const [k, v] of Object.entries(fallbackEntity.attributes)) {
      if (k !== 'description' && v.trim()) mergedAttributes[k] = v.trim()
    }
  }
  if (primaryEntity?.attributes) {
    for (const [k, v] of Object.entries(primaryEntity.attributes)) {
      if (k !== 'description' && v.trim()) mergedAttributes[k] = v.trim()
    }
  }
  if (attributes) {
    for (const [k, v] of Object.entries(attributes)) {
      const ck = cleanText(k)
      const cv = cleanText(v)
      if (ck && cv) mergedAttributes[ck] = cv
    }
  }

  const card: Omit<BoardCard, 'id'> = {
    tabId,
    url,
    site,
    title: cleanTitle,
    tags: uniqueTags,
    notes: notes ? notes.trim() : '',
    votes: {},
    addedBy,
    addedAt: now ?? Date.now(),
  }

  if (cleanSubtitle) card.subtitle = cleanSubtitle
  if (priceDisplay) card.price = priceDisplay
  if (priceValue !== undefined) card.priceValue = priceValue
  if (rating !== undefined) card.rating = rating
  if (safeImage) card.image = safeImage
  if (snippet) card.snippet = snippet
  if (anchor !== undefined) card.anchor = anchor
  if (Object.keys(mergedAttributes).length > 0) card.attributes = mergedAttributes

  return card
}

/** Computes net vote score for a board card. */
export function scoreOfCard(card: BoardCard): number {
  let score = 0
  for (const vote of Object.values(card.votes)) score += vote
  return score
}

/** Returns a new array of board cards sorted by the chosen criterion without mutating input. */
export function sortBoardCards(cards: readonly BoardCard[], by: BoardSortBy): BoardCard[] {
  const copy = [...cards]
  copy.sort((a, b) => {
    switch (by) {
      case 'recent':
        return b.addedAt - a.addedAt
      case 'votes': {
        const diff = scoreOfCard(b) - scoreOfCard(a)
        return diff !== 0 ? diff : b.addedAt - a.addedAt
      }
      case 'price-asc': {
        const aHas = a.priceValue !== undefined
        const bHas = b.priceValue !== undefined
        if (aHas && bHas) return (a.priceValue as number) - (b.priceValue as number)
        if (aHas) return -1
        if (bHas) return 1
        return b.addedAt - a.addedAt
      }
      case 'price-desc': {
        const aHas = a.priceValue !== undefined
        const bHas = b.priceValue !== undefined
        if (aHas && bHas) return (b.priceValue as number) - (a.priceValue as number)
        if (aHas) return -1
        if (bHas) return 1
        return b.addedAt - a.addedAt
      }
      case 'rating': {
        const aHas = a.rating !== undefined
        const bHas = b.rating !== undefined
        if (aHas && bHas) {
          const diff = (b.rating as number) - (a.rating as number)
          return diff !== 0 ? diff : scoreOfCard(b) - scoreOfCard(a)
        }
        if (aHas) return -1
        if (bHas) return 1
        return b.addedAt - a.addedAt
      }
    }
  })
  return copy
}

/** Filters board cards by free-text query, exact tag, and/or site hostname. */
export function filterBoardCards(cards: readonly BoardCard[], { query, tag, site }: BoardFilterOptions): BoardCard[] {
  const tokens = query ? cleanText(query).toLowerCase().split(' ').filter(Boolean) : []
  const wantTag = tag ? cleanText(tag).toLowerCase() : ''
  const wantSite = site ? cleanText(site).toLowerCase().replace(/^www\./, '') : ''

  return cards.filter(card => {
    if (wantTag && !card.tags.some(t => t.toLowerCase() === wantTag)) return false

    if (wantSite) {
      const cardSite = card.site.toLowerCase().replace(/^www\./, '')
      if (cardSite !== wantSite && !cardSite.endsWith(`.${wantSite}`)) return false
    }

    if (tokens.length > 0) {
      const attrParts = card.attributes
        ? Object.entries(card.attributes).flatMap(([k, v]) => [k, v])
        : []
      const haystack = [
        card.title,
        card.subtitle ?? '',
        card.site,
        card.price ?? '',
        card.snippet ?? '',
        card.notes,
        card.url,
        ...card.tags,
        ...attrParts,
      ].join(' ').toLowerCase()
      if (!tokens.every(token => haystack.includes(token))) return false
    }

    return true
  })
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

/** Exports board cards to RFC-4180 escaped CSV, dynamically appending sorted attribute columns. */
export function exportBoardCsv(cards: readonly BoardCard[]): string {
  const dynamicKeysSet = new Set<string>()
  for (const card of cards) {
    if (!card.attributes) continue
    for (const key of Object.keys(card.attributes)) {
      if (key.trim()) dynamicKeysSet.add(key)
    }
  }
  const dynamicKeys = Array.from(dynamicKeysSet).sort()

  const header = ['Title', 'Site', 'Price', 'Rating', 'Votes', 'Tags', 'Notes', 'URL', ...dynamicKeys]
  const rows: string[] = [header.map(escapeCsvCell).join(',')]

  for (const card of cards) {
    const baseCells = [
      card.title,
      card.site,
      card.price ?? (card.priceValue !== undefined ? String(card.priceValue) : ''),
      card.rating !== undefined ? String(card.rating) : '',
      String(scoreOfCard(card)),
      card.tags.join(', '),
      card.notes,
      card.url,
    ]
    const dynamicCells = dynamicKeys.map(key => card.attributes?.[key] ?? '')
    rows.push([...baseCells, ...dynamicCells].map(escapeCsvCell).join(','))
  }

  return rows.join('\r\n')
}

/** Exports board cards to formatted JSON. */
export function exportBoardJson(cards: readonly BoardCard[]): string {
  return JSON.stringify(cards, null, 2)
}
