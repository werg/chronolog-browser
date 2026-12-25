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

export interface CardMetadataInput {
  url: string
  tabId: string
  title?: string
  subtitle?: string
  text?: string
  image?: string
  anchor?: Anchor | null
  tags?: string[]
  notes?: string
  addedBy: string
  now?: number
}

const CURRENCY_PREFIX_RE = /(?:(?:US|CA|AU|NZ|HK|SG)\s*\$|[$€£¥₹₩]|(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|INR|KRW)\b\s*)\s*(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?:\s*(?:\/\s*(?:night|nt|mo|month|week|wk|day|person)|per\s+(?:night|person|month)))?/i
const CURRENCY_SUFFIX_RE = /(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:[$€£¥₹₩]|(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|INR|KRW)\b)(?:\s*(?:\/\s*(?:night|nt|mo|month|week|wk|day|person)|per\s+(?:night|person|month)))?/i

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

function extractPriceMatch(text: string): { display: string; value: number } | undefined {
  const prefix = CURRENCY_PREFIX_RE.exec(text)
  if (prefix) {
    const value = normalizePriceNumber(prefix[1])
    if (value !== undefined) return { display: prefix[0].replace(/\s+/g, ' ').trim(), value }
  }

  const suffix = CURRENCY_SUFFIX_RE.exec(text)
  if (suffix) {
    const value = normalizePriceNumber(suffix[1])
    if (value !== undefined) return { display: suffix[0].replace(/\s+/g, ' ').trim(), value }
  }

  return undefined
}

/** Parses a numeric price from currency-formatted text such as "$420/night", "€1,250.50", or "£89". */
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

function siteFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    return url.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]?.replace(/^www\./i, '').toLowerCase() || ''
  }
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function makeSnippet(text: string | undefined, maxLen = 200): string | undefined {
  if (!text) return undefined
  const cleaned = cleanText(text)
  if (!cleaned) return undefined
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`
}

/** Builds an unsaved board card from page/element metadata, extracting site, price, rating, and snippet. */
export function extractCardFromMetadata({
  url,
  tabId,
  title,
  subtitle,
  text,
  image,
  anchor,
  tags,
  notes,
  addedBy,
  now,
}: CardMetadataInput): Omit<BoardCard, 'id'> {
  const site = siteFromUrl(url)
  const cleanTitle = cleanText(title ?? '')
    || cleanText(anchor?.label ?? '')
    || cleanText(anchor?.text ?? '')
    || site
    || url

  const searchSources = [text ?? '', subtitle ?? '', title ?? '']
  let priceMatch: { display: string; value: number } | undefined
  for (const src of searchSources) {
    priceMatch = extractPriceMatch(src)
    if (priceMatch) break
  }

  let rating: number | undefined
  for (const src of searchSources) {
    rating = parseRating(src)
    if (rating !== undefined) break
  }

  const snippet = makeSnippet(text)
  const cleanSubtitle = subtitle ? cleanText(subtitle) : undefined
  const uniqueTags = Array.from(new Set((tags ?? []).map(t => cleanText(t)).filter(Boolean)))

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
  if (priceMatch) {
    card.price = priceMatch.display
    card.priceValue = priceMatch.value
  }
  if (rating !== undefined) card.rating = rating
  if (image?.trim()) card.image = image.trim()
  if (snippet) card.snippet = snippet
  if (anchor !== undefined) card.anchor = anchor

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
      const haystack = [
        card.title,
        card.subtitle ?? '',
        card.site,
        card.price ?? '',
        card.snippet ?? '',
        card.notes,
        card.url,
        ...card.tags,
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

/** Exports board cards to RFC-4180 escaped CSV. */
export function exportBoardCsv(cards: readonly BoardCard[]): string {
  const header = ['Title', 'Site', 'Price', 'Rating', 'Votes', 'Tags', 'Notes', 'URL']
  const rows: string[] = [header.join(',')]

  for (const card of cards) {
    const cells = [
      card.title,
      card.site,
      card.price ?? (card.priceValue !== undefined ? String(card.priceValue) : ''),
      card.rating !== undefined ? String(card.rating) : '',
      String(scoreOfCard(card)),
      card.tags.join(', '),
      card.notes,
      card.url,
    ]
    rows.push(cells.map(escapeCsvCell).join(','))
  }

  return rows.join('\r\n')
}

/** Exports board cards to formatted JSON. */
export function exportBoardJson(cards: readonly BoardCard[]): string {
  return JSON.stringify(cards, null, 2)
}
