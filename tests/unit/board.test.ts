// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  exportBoardCsv,
  exportBoardJson,
  extractCardFromMetadata,
  extractStructuredEntities,
  filterBoardCards,
  parsePrice,
  parseRating,
  sanitizeBoardImageUrl,
  scoreOfCard,
  sortBoardCards,
  type BoardCard,
} from '../../src/shared/board.js'

test('parsePrice extracts numeric values across currencies and ignores promo discounts when primary price exists', () => {
  assert.equal(parsePrice('$420/night'), 420)
  assert.equal(parsePrice('€1,250.50'), 1250.5)
  assert.equal(parsePrice('£89'), 89)
  assert.equal(parsePrice('EUR 1.250,50 total'), 1250.5)
  assert.equal(parsePrice('49,95 €'), 49.95)
  assert.equal(parsePrice('USD 349.99'), 349.99)
  assert.equal(parsePrice('$50 off · $240/night'), 240)
  assert.equal(parsePrice('Save $20 today · $180/night'), 180)
  assert.equal(parsePrice('-$15 · $99.99'), 99.99)
  assert.equal(parsePrice('Get $30 off $210 total'), 210)
  assert.equal(parsePrice('$125 ($25 off)'), 125)
  assert.equal(parsePrice('No price listed here'), undefined)
})

test('parseRating extracts star, out-of-5, and out-of-10 ratings', () => {
  assert.equal(parseRating('4.92 ★ (128 reviews)'), 4.92)
  assert.equal(parseRating('4.8 out of 5'), 4.8)
  assert.equal(parseRating('9.2/10 Wonderful'), 9.2)
  assert.equal(parseRating('★ 4.65'), 4.65)
  assert.equal(parseRating('Rated 4.5 by travelers'), 4.5)
  assert.equal(parseRating('99/5 invalid'), undefined)
  assert.equal(parseRating('Free cancellation'), undefined)
})

test('sanitizeBoardImageUrl allows safe http(s)/small data images and rejects unsafe schemes, private IPs, and trackers', () => {
  assert.equal(sanitizeBoardImageUrl('https://cdn.example.com/hotel.jpg'), 'https://cdn.example.com/hotel.jpg')
  assert.equal(sanitizeBoardImageUrl('http://images.example.org/pic.webp'), 'http://images.example.org/pic.webp')
  assert.equal(sanitizeBoardImageUrl('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=')

  // Oversized (> 96 KB) or SVG data URIs rejected
  const hugeB64 = 'A'.repeat(140_000)
  assert.equal(sanitizeBoardImageUrl(`data:image/png;base64,${hugeB64}`), undefined)
  assert.equal(sanitizeBoardImageUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), undefined)

  // Unsafe schemes rejected
  assert.equal(sanitizeBoardImageUrl('javascript:alert(1)'), undefined)
  assert.equal(sanitizeBoardImageUrl('file:///etc/passwd'), undefined)

  // Private / loopback hosts rejected
  assert.equal(sanitizeBoardImageUrl('http://127.0.0.1:8080/a.png'), undefined)
  assert.equal(sanitizeBoardImageUrl('http://localhost/a.png'), undefined)
  assert.equal(sanitizeBoardImageUrl('http://10.0.0.12/internal.png'), undefined)
  assert.equal(sanitizeBoardImageUrl('http://192.168.1.50/cam.jpg'), undefined)
  assert.equal(sanitizeBoardImageUrl('http://169.254.169.254/latest/meta-data/'), undefined)
  assert.equal(sanitizeBoardImageUrl('http://[::1]/a.png'), undefined)

  // Known tracking pixels rejected
  assert.equal(sanitizeBoardImageUrl('https://www.facebook.com/tr?id=123&ev=PageView'), undefined)
  assert.equal(sanitizeBoardImageUrl('https://www.google-analytics.com/collect?v=1'), undefined)
  assert.equal(sanitizeBoardImageUrl('https://googleads.g.doubleclick.net/pagead/viewthroughconversion/1/'), undefined)
  assert.equal(sanitizeBoardImageUrl('https://bat.bing.com/action/0?ti=12345'), undefined)
})

test('extractStructuredEntities parses JSON-LD lodging/product/flight entities and OpenGraph meta tags', () => {
  const html = `
    <html>
      <head>
        <meta property="og:title" content="Miradouro Boutique Hotel" />
        <meta property="og:type" content="website" />
        <meta property="og:image" content="https://cdn.example.com/miradouro.jpg" />
        <meta property="og:site_name" content="StayLisbon" />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              {
                "@type": "Hotel",
                "name": "Miradouro Boutique Hotel",
                "url": "https://staylisbon.example/miradouro",
                "image": ["https://www.facebook.com/tr?id=99", "https://cdn.example.com/hotel-hero.jpg"],
                "checkinTime": "15:00",
                "checkoutTime": "11:00",
                "address": { "addressLocality": "Lisbon", "addressCountry": "PT" },
                "aggregateRating": { "@type": "AggregateRating", "ratingValue": "4.85" },
                "offers": { "@type": "Offer", "price": "240", "priceCurrency": "EUR", "availability": "https://schema.org/InStock" }
              },
              {
                "@type": "Flight",
                "name": "TP 1024",
                "flightNumber": "TP1024",
                "departureAirport": { "iataCode": "LHR" },
                "arrivalAirport": { "iataCode": "LIS" },
                "offers": { "price": 189, "priceCurrency": "USD" }
              }
            ]
          }
        </script>
      </head>
    </html>
  `

  const entities = extractStructuredEntities(html)
  assert.equal(entities.length, 3)

  const hotel = entities[0]
  assert.equal(hotel.type, 'Hotel')
  assert.equal(hotel.title, 'Miradouro Boutique Hotel')
  assert.equal(hotel.price, '€240')
  assert.equal(hotel.priceValue, 240)
  assert.equal(hotel.rating, 4.85)
  // Tracking pixel was skipped in favor of clean CDN image!
  assert.equal(hotel.image, 'https://cdn.example.com/hotel-hero.jpg')
  assert.equal(hotel.attributes.checkIn, '15:00')
  assert.equal(hotel.attributes.checkOut, '11:00')
  assert.equal(hotel.attributes.location, 'Lisbon, PT')
  assert.equal(hotel.attributes.availability, 'InStock')

  const flight = entities[1]
  assert.equal(flight.type, 'Flight')
  assert.equal(flight.price, '$189')
  assert.equal(flight.priceValue, 189)
  assert.equal(flight.attributes.departureAirport, 'LHR')
  assert.equal(flight.attributes.arrivalAirport, 'LIS')

  const og = entities[2]
  assert.equal(og.title, 'Miradouro Boutique Hotel')
  assert.equal(og.image, 'https://cdn.example.com/miradouro.jpg')
  assert.equal(og.attributes.siteName, 'StayLisbon')
})

test('extractCardFromMetadata derives clean site, price, rating, structured attributes, and sanitizes images', () => {
  const card = extractCardFromMetadata({
    url: 'https://www.airbnb.com/rooms/12345?adults=2',
    tabId: 'tab-1',
    title: '  Sunny Loft in Alfama  ',
    text: 'Entire loft · $50 off · $420/night · 4.92 ★ · Free cancellation before May 10 with terrace views.',
    image: 'https://cdn.example/loft.jpg',
    attributes: { Bedrooms: '2', Cancellation: 'Free until May 10' },
    tags: ['lisbon', 'terrace', 'lisbon'],
    notes: 'Close to tram 28',
    addedBy: 'alice',
    now: 1700000000000,
  })

  assert.equal(card.site, 'airbnb.com')
  assert.equal(card.title, 'Sunny Loft in Alfama')
  assert.equal(card.price, '$420/night')
  assert.equal(card.priceValue, 420)
  assert.equal(card.rating, 4.92)
  assert.equal(card.image, 'https://cdn.example/loft.jpg')
  assert.deepEqual(card.attributes, { Bedrooms: '2', Cancellation: 'Free until May 10' })
  assert.deepEqual(card.tags, ['lisbon', 'terrace'])
  assert.equal(card.notes, 'Close to tram 28')
  assert.equal(card.addedAt, 1700000000000)
  assert.ok(card.snippet?.includes('Free cancellation'))

  // Rejects tracking pixel image and hydrates from structuredHtml with clean fallback.
  const structuredCard = extractCardFromMetadata({
    url: 'https://shop.example.com/p/backpack',
    tabId: 'tab-2',
    image: 'https://www.facebook.com/tr?id=123',
    structuredHtml: `
      <script type="application/ld+json">
        {"@type":"Product","name":"Aero Pack 35L","brand":{"name":"Peak"},"image":"https://cdn.example.com/pack.jpg","offers":{"price":295,"priceCurrency":"USD"},"aggregateRating":{"ratingValue":4.9}}
      </script>
    `,
    attributes: { Weight: '1.2kg' },
    addedBy: 'bob',
    now: 1700000000001,
  })
  assert.equal(structuredCard.title, 'Aero Pack 35L')
  assert.equal(structuredCard.price, '$295')
  assert.equal(structuredCard.priceValue, 295)
  assert.equal(structuredCard.rating, 4.9)
  assert.equal(structuredCard.image, 'https://cdn.example.com/pack.jpg')
  assert.deepEqual(structuredCard.attributes, { brand: 'Peak', Weight: '1.2kg' })
})

const sampleCards: BoardCard[] = [
  {
    id: 'c1',
    tabId: 't1',
    url: 'https://airbnb.com/rooms/1',
    site: 'airbnb.com',
    title: 'Alfama Loft',
    price: '$420/night',
    priceValue: 420,
    rating: 4.9,
    tags: ['lisbon', 'view'],
    notes: 'Has balcony, "quiet" street',
    votes: { alice: 1, bob: 1 },
    addedBy: 'alice',
    addedAt: 100,
  },
  {
    id: 'c2',
    tabId: 't2',
    url: 'https://booking.com/hotel/2',
    site: 'booking.com',
    title: 'Baixa Boutique Hotel',
    price: '€210/night',
    priceValue: 210,
    rating: 4.5,
    tags: ['lisbon', 'breakfast'],
    notes: 'Walkable center',
    votes: { alice: 1, bob: -1, carol: -1 },
    addedBy: 'bob',
    addedAt: 300,
  },
  {
    id: 'c3',
    tabId: 't3',
    url: 'https://vrbo.com/3',
    site: 'vrbo.com',
    title: 'Chiado Studio',
    tags: ['quiet'],
    notes: 'Price TBD',
    votes: { carol: 1 },
    addedBy: 'carol',
    addedAt: 200,
  },
]

test('scoreOfCard and sortBoardCards handle votes, prices, ratings, and missing fields', () => {
  assert.equal(scoreOfCard(sampleCards[0]), 2)
  assert.equal(scoreOfCard(sampleCards[1]), -1)
  assert.equal(scoreOfCard(sampleCards[2]), 1)

  assert.deepEqual(sortBoardCards(sampleCards, 'recent').map(c => c.id), ['c2', 'c3', 'c1'])
  assert.deepEqual(sortBoardCards(sampleCards, 'votes').map(c => c.id), ['c1', 'c3', 'c2'])
  assert.deepEqual(sortBoardCards(sampleCards, 'price-asc').map(c => c.id), ['c2', 'c1', 'c3'])
  assert.deepEqual(sortBoardCards(sampleCards, 'price-desc').map(c => c.id), ['c1', 'c2', 'c3'])
  assert.deepEqual(sortBoardCards(sampleCards, 'rating').map(c => c.id), ['c1', 'c2', 'c3'])
})

test('filterBoardCards filters by query, tag, and site', () => {
  assert.deepEqual(filterBoardCards(sampleCards, { tag: 'LISBON' }).map(c => c.id), ['c1', 'c2'])
  assert.deepEqual(filterBoardCards(sampleCards, { site: 'booking.com' }).map(c => c.id), ['c2'])
  assert.deepEqual(filterBoardCards(sampleCards, { query: 'balcony alfama' }).map(c => c.id), ['c1'])
  assert.deepEqual(filterBoardCards(sampleCards, { tag: 'lisbon', query: 'hotel' }).map(c => c.id), ['c2'])
})

test('exportBoardCsv follows RFC-4180 escaping, appends sorted dynamic attribute columns, and exportBoardJson round-trips', () => {
  const csv = exportBoardCsv(sampleCards)
  const lines = csv.split('\r\n')
  assert.equal(lines[0], 'Title,Site,Price,Rating,Votes,Tags,Notes,URL')
  assert.equal(
    lines[1],
    'Alfama Loft,airbnb.com,$420/night,4.9,2,"lisbon, view","Has balcony, ""quiet"" street",https://airbnb.com/rooms/1',
  )
  assert.equal(lines.length, 4)

  const cardsWithAttrs: BoardCard[] = [
    { ...sampleCards[0], attributes: { WiFi: 'Fast, 500Mbps', Bedrooms: '2' } },
    { ...sampleCards[1], attributes: { Cancellation: 'Free', WiFi: 'Included' } },
  ]
  const attrCsv = exportBoardCsv(cardsWithAttrs)
  const attrLines = attrCsv.split('\r\n')
  assert.equal(attrLines[0], 'Title,Site,Price,Rating,Votes,Tags,Notes,URL,Bedrooms,Cancellation,WiFi')
  assert.ok(attrLines[1].endsWith(',2,,"Fast, 500Mbps"'))
  assert.ok(attrLines[2].endsWith(',,Free,Included'))

  const parsed = JSON.parse(exportBoardJson(sampleCards)) as BoardCard[]
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].title, 'Alfama Loft')
})
