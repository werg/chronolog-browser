// SPDX-License-Identifier: MIT
// Cookie, annoyance and tracker lists from EasyList and uBlock Origin.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Filters } from '../../src/companion/filters.js'

test('cookie, annoyance and tracker rules decide what a shared page loads and hides', () => {
  const filters = new Filters()
  filters.use(`
||googletagmanager.com^
||google-analytics.com^$third-party
@@||googletagmanager.com/gtm.js$domain=keep.example
example.com##.cookie-banner
##.ad-slot
example.com#@#.ad-slot
`)
  assert.equal(filters.blocked('https://www.googletagmanager.com/gtm.js', 'https://news.example/story', 'script'), true)
  assert.equal(filters.blocked('https://www.google-analytics.com/g/collect', 'https://news.example/story', 'fetch'), true)
  assert.equal(filters.blocked('https://news.example/app.js', 'https://news.example/story', 'script'), false)
  assert.equal(filters.blocked('https://www.googletagmanager.com/gtm.js', 'https://keep.example/', 'script'), false)
  assert.match(filters.css('https://example.com/'), /\.cookie-banner/)
  assert.doesNotMatch(filters.css('https://example.com/'), /\.ad-slot/)
  assert.match(filters.css('https://other.example/'), /\.ad-slot/)
})

test('cosmetic rules for a site and its other domains hide that site\'s cookie box', () => {
  const filters = new Filters()
  filters.use(`
airbnb.*##[data-testid="main-cookies-banner-container"]
###main-cookies-banner-container
`)
  assert.match(filters.css('https://www.airbnb.com/s/Lisbon'), /\[data-testid="main-cookies-banner-container"\]/)
  assert.match(filters.css('https://www.airbnb.de/'), /\[data-testid="main-cookies-banner-container"\]/)
  assert.doesNotMatch(filters.css('https://example.com/'), /\[data-testid="main-cookies-banner-container"\]/)
  assert.match(filters.css('https://example.com/'), /#main-cookies-banner-container/)
})

test('badfilter, unsupported modifiers, and two-part public suffixes behave accurately', () => {
  const filters = new Filters()
  filters.use(`
||tracker.example^
||tracker.example^$badfilter
||news.example^$generichide
||ads.example^$popup
||cdn.co.uk^$third-party
`)
  assert.equal(filters.blocked('https://tracker.example/a.js', 'https://site.example/', 'script'), false, '$badfilter disables its matching rule')
  assert.equal(filters.blocked('https://news.example/app.js', 'https://news.example/', 'script'), false, '$generichide does not block scripts')
  assert.equal(filters.blocked('https://ads.example/img.png', 'https://site.example/', 'image'), false, '$popup does not block normal images')
  assert.equal(filters.blocked('https://cdn.co.uk/script.js', 'https://www.bbc.co.uk/', 'script'), true, 'distinct .co.uk sites are third-party')
  assert.equal(filters.blocked('https://static.cdn.co.uk/script.js', 'https://www.cdn.co.uk/', 'script'), false, 'same .co.uk site is first-party')
})
