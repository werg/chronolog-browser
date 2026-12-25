// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Anchor, PageOp } from '../../src/types.js'
import {
  anchorToSelector,
  exportMultiPageWorkflow,
  exportWorkflowFromLog,
  workflowToSkillMarkdown,
  type RecordedRequest,
  type WorkflowChapter,
} from '../../src/shared/workflow-export.js'

test('anchorToSelector selects cleanest resilient selector in priority order', () => {
  assert.equal(anchorToSelector({ tag: 'button', path: 'div > button', testId: 'buy-now', id: 'btn1' }), '[data-testid="buy-now"]')
  assert.equal(anchorToSelector({ tag: 'input', path: 'form > input', id: 'search-box', name: 'q' }), '#search-box')
  assert.equal(anchorToSelector({ tag: 'input', path: 'form > input', id: '123:weird' }), '[id="123:weird"]')
  assert.equal(anchorToSelector({ tag: 'a', path: 'nav > a', href: '/deals', label: 'Deals' }), 'a[href="/deals"]')
  assert.equal(anchorToSelector({ tag: 'button', path: 'div > button', label: 'Close modal', name: 'close' }), 'button[aria-label="Close modal"]')
  assert.equal(anchorToSelector({ tag: 'input', path: 'form > input', name: 'destination' }), 'input[name="destination"]')
  assert.equal(anchorToSelector({ tag: 'div', path: '#app > section:nth-child(2)' }), '#app > section:nth-child(2)')
  assert.equal(anchorToSelector({ tag: 'ARTICLE', path: '' }), 'article')
  assert.equal(anchorToSelector(null), '')
})

test('exportWorkflowFromLog coalesces typing, parameterizes inputs, links causal requests, and flags mutations', () => {
  const destAnchor: Anchor = { tag: 'input', name: 'destination', label: 'Destination', path: 'form > input:nth-child(1)' }
  const searchBtn: Anchor = { tag: 'button', testId: 'search-btn', label: 'Search stays', path: 'form > button' }
  const checkoutBtn: Anchor = { tag: 'button', testId: 'checkout-btn', label: 'Confirm & Pay', path: 'main > button' }

  const ops: PageOp[] = [
    { opId: 'op-1', pageId: 'p1', kind: 'text', at: destAnchor, base: '', pos: 0, cut: 0, text: 'Lis' },
    { opId: 'op-2', pageId: 'p1', kind: 'text', at: destAnchor, base: 'Lis', pos: 3, cut: 0, text: 'bon' },
    { opId: 'op-3', pageId: 'p1', kind: 'click', at: searchBtn },
    { opId: 'op-4', pageId: 'p1', kind: 'click', at: checkoutBtn },
  ]

  const enc = (s: string) => new TextEncoder().encode(s)
  const requests: RecordedRequest[] = [
    {
      op: 'op-3',
      method: 'POST',
      url: 'https://travel.test/graphql',
      body: enc(JSON.stringify({ query: 'query SearchStays { listings { id } }' })),
    },
    {
      op: 'op-4',
      method: 'POST',
      url: 'https://travel.test/api/bookings',
      body: enc(JSON.stringify({ listingId: '42' })),
    },
  ]

  const wf = exportWorkflowFromLog({
    title: 'Book Lisbon Stay',
    startUrl: 'https://travel.test/',
    ops,
    requests,
    createdAt: '2026-12-25T12:00:00.000Z',
  })

  assert.equal(wf.schema, 'vitamin.workflow.v1')
  assert.equal(wf.steps.length, 3)

  // Step 1: coalesced + parameterized fill
  assert.equal(wf.steps[0].kind, 'fill')
  assert.equal(wf.steps[0].paramName, 'destination')
  assert.equal(wf.steps[0].value, '{{destination}}')
  assert.equal(wf.steps[0].mutative, false)
  assert.equal(wf.steps[0].requiresConfirmation, false)
  assert.deepEqual(wf.params, [{ name: 'destination', example: 'Lisbon', description: 'Destination' }])

  // Step 2: GraphQL query POST is a read, not mutative
  assert.equal(wf.steps[1].kind, 'click')
  assert.equal(wf.steps[1].selector, '[data-testid="search-btn"]')
  assert.equal(wf.steps[1].mutative, false)
  assert.equal(wf.steps[1].requiresConfirmation, false)
  assert.equal(wf.steps[1].causalRequests.length, 1)
  assert.equal(wf.steps[1].causalRequests[0].writes, false)

  // Step 3: POST booking + destructive label -> mutative + requiresConfirmation
  assert.equal(wf.steps[2].kind, 'click')
  assert.equal(wf.steps[2].mutative, true)
  assert.equal(wf.steps[2].requiresConfirmation, true)
  assert.equal(wf.steps[2].causalRequests[0].writes, true)
})

test('exportWorkflowFromLog flags destructive buttons even without recorded network requests and renders SKILL.md', () => {
  const wf = exportWorkflowFromLog({
    title: 'Remove Saved Listing',
    startUrl: 'https://travel.test/saved',
    ops: [
      { opId: 'o1', pageId: 'p1', kind: 'text', at: { tag: 'input', path: 'input' }, text: 'Old trip' },
      { opId: 'o2', pageId: 'p1', kind: 'click', at: { tag: 'button', label: 'Delete listing', path: 'button.del' } },
    ],
    createdAt: '2026-12-25T12:00:00.000Z',
  })

  assert.equal(wf.params[0].name, 'input_1')
  assert.equal(wf.steps[0].value, '{{input_1}}')
  assert.equal(wf.steps[1].mutative, true)
  assert.equal(wf.steps[1].requiresConfirmation, true)

  const md = workflowToSkillMarkdown(wf)
  assert.ok(md.includes('schema: vitamin.workflow.v1'))
  assert.ok(md.includes('# Remove Saved Listing'))
  assert.ok(md.includes('`{{input_1}}`'))
  assert.ok(md.includes('[REQUIRES CONFIRMATION]'))
  assert.ok(md.includes('## Safety'))
})

test('exportMultiPageWorkflow compiles chapters with navigate + wait_for transitions, deduplicated params, and causal mutations', () => {
  const enc = (s: string) => new TextEncoder().encode(s)
  const emailInput: Anchor = { tag: 'input', name: 'email', label: 'Email', path: 'form > input[name="email"]' }
  const cityInput: Anchor = { tag: 'input', name: 'city', label: 'City', path: 'form > input[name="city"]' }
  const searchBtn: Anchor = { tag: 'button', testId: 'search-submit', label: 'Find hotels', path: 'form > button' }
  const pickRoomBtn: Anchor = { tag: 'button', testId: 'select-room', label: 'Select Suite', path: 'main > button' }
  const payBtn: Anchor = { tag: 'button', testId: 'pay-now', label: 'Complete Payment', path: 'form > button.pay' }

  const chapters: WorkflowChapter[] = [
    {
      title: 'Search Hotels',
      url: 'https://stays.test/search',
      ops: [
        { opId: 'c1-1', pageId: 'p1', kind: 'text', at: cityInput, text: 'Lisbon' },
        { opId: 'c1-2', pageId: 'p1', kind: 'text', at: emailInput, text: 'alice@example.com' },
        { opId: 'c1-3', pageId: 'p1', kind: 'click', at: searchBtn },
      ],
      requests: [
        { op: 'c1-3', method: 'GET', url: 'https://stays.test/api/search?city=Lisbon' },
      ],
    },
    {
      title: 'Select Room',
      url: 'https://stays.test/hotel/alfama-loft',
      ops: [
        { opId: 'c2-1', pageId: 'p2', kind: 'click', at: pickRoomBtn },
      ],
      requests: [
        { op: 'c2-1', method: 'POST', url: 'https://stays.test/api/hold-room', body: enc('{"roomId":"suite-1"}') },
      ],
    },
    {
      title: 'Checkout',
      url: 'https://stays.test/checkout',
      ops: [
        // Same param name + same example -> deduplicated into {{email}}
        { opId: 'c3-1', pageId: 'p3', kind: 'text', at: emailInput, text: 'alice@example.com' },
        // Same param name + different example -> disambiguated into {{city_2}}
        { opId: 'c3-2', pageId: 'p3', kind: 'text', at: cityInput, text: 'Porto' },
        { opId: 'c3-3', pageId: 'p3', kind: 'click', at: payBtn },
      ],
      requests: [
        { op: 'c3-3', method: 'POST', url: 'https://stays.test/api/charge', body: enc('{"amount":420}') },
      ],
    },
  ]

  const wf = exportMultiPageWorkflow({
    title: 'Multi-Page Lisbon Booking',
    chapters,
    createdAt: '2026-12-25T13:00:00.000Z',
  })

  assert.equal(wf.schema, 'vitamin.workflow.v1')
  assert.equal(wf.startUrl, 'https://stays.test/search')

  // Sequential numbering 1..N across all chapters + transition steps:
  // Ch1: fill city, fill email, click search (3)
  // Ch2: navigate, wait_for, click select-room (3)
  // Ch3: navigate, wait_for, fill email, fill city_2, click pay (5) -> total 11 steps
  assert.equal(wf.steps.length, 11)
  assert.deepEqual(wf.steps.map(s => s.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])

  // Chapter 1 steps
  assert.equal(wf.steps[0].chapter, 1)
  assert.equal(wf.steps[0].pageTitle, 'Search Hotels')
  assert.equal(wf.steps[2].mutative, false)
  assert.equal(wf.steps[2].causalRequests[0].writes, false)

  // Transition into Chapter 2: navigate + wait_for
  assert.equal(wf.steps[3].kind, 'navigate')
  assert.equal(wf.steps[3].url, 'https://stays.test/hotel/alfama-loft')
  assert.equal(wf.steps[3].chapter, 2)
  assert.equal(wf.steps[4].kind, 'wait_for')
  assert.equal(wf.steps[4].selector, '[data-testid="select-room"]')
  assert.equal(wf.steps[4].chapter, 2)

  // Chapter 2 mutative POST propagates properly
  assert.equal(wf.steps[5].kind, 'click')
  assert.equal(wf.steps[5].mutative, true)
  assert.equal(wf.steps[5].requiresConfirmation, true)
  assert.equal(wf.steps[5].causalRequests[0].writes, true)

  // Transition into Chapter 3: navigate + wait_for
  assert.equal(wf.steps[6].kind, 'navigate')
  assert.equal(wf.steps[6].url, 'https://stays.test/checkout')
  assert.equal(wf.steps[6].chapter, 3)
  assert.equal(wf.steps[7].kind, 'wait_for')
  assert.equal(wf.steps[7].selector, 'input[aria-label="Email"]')
  assert.equal(wf.steps[7].chapter, 3)

  // Deduplicated params: email reused, city disambiguated to city_2
  assert.deepEqual(wf.params.map(p => ({ name: p.name, example: p.example })), [
    { name: 'city', example: 'Lisbon' },
    { name: 'email', example: 'alice@example.com' },
    { name: 'city_2', example: 'Porto' },
  ])
  assert.equal(wf.steps[8].paramName, 'email')
  assert.equal(wf.steps[8].value, '{{email}}')
  assert.equal(wf.steps[9].paramName, 'city_2')
  assert.equal(wf.steps[9].value, '{{city_2}}')

  // Chapter 3 checkout mutation flagged
  assert.equal(wf.steps[10].mutative, true)
  assert.equal(wf.steps[10].requiresConfirmation, true)
  assert.equal(wf.steps[10].causalRequests[0].writes, true)

  // Markdown renders chapters, wait_for transitions, and safety section
  const md = workflowToSkillMarkdown(wf)
  assert.ok(md.includes('### Chapter 1: Search Hotels'))
  assert.ok(md.includes('### Chapter 2: Select Room'))
  assert.ok(md.includes('### Chapter 3: Checkout'))
  assert.ok(md.includes('Wait for `[data-testid="select-room"]`'))
  assert.ok(md.includes('Steps #6, #11'))
})
