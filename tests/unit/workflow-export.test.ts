// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Anchor, PageOp } from '../../src/types.js'
import {
  anchorToSelector,
  exportWorkflowFromLog,
  workflowToSkillMarkdown,
  type RecordedRequest,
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
