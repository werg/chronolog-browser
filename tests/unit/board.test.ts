// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  exportBoardCsv,
  exportBoardJson,
  extractCardFromMetadata,
  filterBoardCards,
  parsePrice,
  parseRating,
  scoreOfCard,
  sortBoardCards,
  type BoardCard,
} from '../../src/shared/board.js'

test('parsePrice extracts numeric values across currencies and formats', () => {
  assert.equal(parsePrice('$420/night'), 420)
  assert.equal(parsePrice('€1,250.50'), 1250.5)
  assert.equal(parsePrice('£89'), 89)
  assert.equal(parsePrice('EUR 1.250,50 total'), 1250.5)
  assert.equal(parsePrice('49,95 €'), 49.95)
  assert.equal(parsePrice('USD 349.99'), 349.99)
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

test('extractCardFromMetadata derives clean site, price, rating, and snippet', () => {
  const card = extractCardFromMetadata({
    url: 'https://www.airbnb.com/rooms/12345?adults=2',
    tabId: 'tab-1',
    title: '  Sunny Loft in Alfama  ',
    text: 'Entire loft · $420/night · 4.92 ★ · Free cancellation before May 10 with terrace views.',
    image: 'https://cdn.example/loft.jpg',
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
  assert.deepEqual(card.tags, ['lisbon', 'terrace'])
  assert.equal(card.notes, 'Close to tram 28')
  assert.equal(card.addedAt, 1700000000000)
  assert.ok(card.snippet?.includes('Free cancellation'))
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

test('exportBoardCsv follows RFC-4180 escaping and exportBoardJson round-trips', () => {
  const csv = exportBoardCsv(sampleCards)
  const lines = csv.split('\r\n')
  assert.equal(lines[0], 'Title,Site,Price,Rating,Votes,Tags,Notes,URL')
  assert.equal(
    lines[1],
    'Alfama Loft,airbnb.com,$420/night,4.9,2,"lisbon, view","Has balcony, ""quiet"" street",https://airbnb.com/rooms/1',
  )
  assert.equal(lines.length, 4)

  const parsed = JSON.parse(exportBoardJson(sampleCards)) as BoardCard[]
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].title, 'Alfama Loft')
})
