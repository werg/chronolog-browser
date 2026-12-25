// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyCanvasFrames,
  morphAttributes,
  morphChildren,
  morphElement,
  nodeKey,
  type CanvasImageLike,
  type MorphAttr,
  type MorphCanvas2DContext,
  type MorphDocument,
  type MorphElement,
  type MorphNode,
} from '../../src/shared/morph.js'

class MockDocument implements MorphDocument {
  activeElement: MorphElement | null = null
}

class MockNode implements MorphNode {
  readonly nodeType: number
  nodeValue: string | null
  readonly childNodes: MockNode[] = []
  parentNode: MockNode | null = null
  ownerDocument: MockDocument | null

  constructor(nodeType: number, nodeValue: string | null = null, doc: MockDocument | null = null) {
    this.nodeType = nodeType
    this.nodeValue = nodeValue
    this.ownerDocument = doc
  }

  appendChild(node: MorphNode): MorphNode {
    const child = node as MockNode
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    child.ownerDocument = this.ownerDocument
    this.childNodes.push(child)
    return child
  }

  insertBefore(node: MorphNode, ref: MorphNode | null): MorphNode {
    if (!ref) return this.appendChild(node)
    const child = node as MockNode
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref as MockNode)
    child.parentNode = this
    child.ownerDocument = this.ownerDocument
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: MorphNode): MorphNode {
    const idx = this.childNodes.indexOf(child as MockNode)
    if (idx !== -1) {
      this.childNodes.splice(idx, 1)
      ;(child as MockNode).parentNode = null
    }
    return child
  }

  replaceChild(node: MorphNode, child: MorphNode): MorphNode {
    const idx = this.childNodes.indexOf(child as MockNode)
    const next = node as MockNode
    if (next.parentNode) next.parentNode.removeChild(next)
    next.parentNode = this
    next.ownerDocument = this.ownerDocument
    if (idx !== -1) {
      this.childNodes[idx] = next
      ;(child as MockNode).parentNode = null
    }
    return child
  }

  cloneNode(deep = false): MockNode {
    const copy = new MockNode(this.nodeType, this.nodeValue, this.ownerDocument)
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true))
    }
    return copy
  }
}

class MockElement extends MockNode implements MorphElement {
  readonly tagName: string
  private readonly attrMap = new Map<string, string>()
  value?: string
  checked?: boolean
  open?: boolean
  width = 0
  height = 0
  readonly drawCalls: Array<{ op: string; args: unknown[] }> = []
  private readonly ctx2d: MorphCanvas2DContext | null

  constructor(
    tag: string,
    attrs: Record<string, string> = {},
    children: MockNode[] = [],
    doc: MockDocument | null = null,
    withCanvas2d = false,
  ) {
    super(1, null, doc)
    this.tagName = tag.toUpperCase()
    for (const [k, v] of Object.entries(attrs)) {
      this.attrMap.set(k, v)
    }
    if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') {
      this.value = attrs.value ?? ''
      if (this.tagName === 'INPUT') this.checked = 'checked' in attrs
    }
    if (this.tagName === 'CANVAS') {
      this.width = Number(attrs.width ?? 0)
      this.height = Number(attrs.height ?? 0)
    }
    this.ctx2d = withCanvas2d
      ? {
          clearRect: (x, y, w, h) => {
            this.drawCalls.push({ op: 'clearRect', args: [x, y, w, h] })
          },
          drawImage: (img, dx, dy, dw, dh) => {
            this.drawCalls.push({ op: 'drawImage', args: [img, dx, dy, dw, dh] })
          },
        }
      : null
    for (const child of children) this.appendChild(child)
  }

  get attributes(): MorphAttr[] {
    return [...this.attrMap.entries()].map(([name, value]) => ({ name, value }))
  }

  getAttribute(name: string): string | null {
    return this.attrMap.has(name) ? (this.attrMap.get(name) ?? null) : null
  }

  setAttribute(name: string, value: string): void {
    this.attrMap.set(name, value)
  }

  removeAttribute(name: string): void {
    this.attrMap.delete(name)
  }

  hasAttribute(name: string): boolean {
    return this.attrMap.has(name)
  }

  getContext(contextId: '2d'): MorphCanvas2DContext | null {
    return contextId === '2d' ? this.ctx2d : null
  }

  override cloneNode(deep = false): MockElement {
    const attrs: Record<string, string> = {}
    for (const [k, v] of this.attrMap.entries()) attrs[k] = v
    const copy = new MockElement(this.tagName, attrs, [], this.ownerDocument, this.ctx2d !== null)
    copy.value = this.value
    copy.checked = this.checked
    copy.open = this.open
    copy.width = this.width
    copy.height = this.height
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true))
    }
    return copy
  }
}

const el = (tag: string, attrs?: Record<string, string>, children?: MockNode[], doc?: MockDocument | null, with2d = false) =>
  new MockElement(tag, attrs, children, doc ?? null, with2d)
const text = (v: string) => new MockNode(3, v)
const comment = (v: string) => new MockNode(8, v)

test('nodeKey prioritizes data-cb-key, canvas id, non-generated id, then data-testid', () => {
  assert.equal(nodeKey(el('div', { 'data-cb-key': 'row-1', id: 'main', 'data-testid': 't1' })), 'cb:row-1')
  assert.equal(nodeKey(el('canvas', { 'data-cb-canvas-id': 'map-gl' })), 'canvas:map-gl')
  assert.equal(nodeKey(el('section', { id: 'pricing-grid' })), 'id:pricing-grid')
  assert.equal(nodeKey(el('button', { id: ':r0:', 'data-testid': 'book-btn' })), 'testid:book-btn')
  assert.equal(nodeKey(el('div', { id: '550e8400-e29b-41d4-a716-446655440000' })), null)
  assert.equal(nodeKey(el('div', { id: 'radix-:r1:' })), null)
  assert.equal(nodeKey(el('div', { id: 'ember42' })), null)
  assert.equal(nodeKey(text('hello')), null)
})

test('morphAttributes skips internal data-cb attrs and protects focused input values', () => {
  const doc = new MockDocument()
  const target = el('input', {
    type: 'text',
    class: 'old',
    value: 'initial',
    'data-cb-redacted': '1',
    'data-cb-highlight': 'alice',
  }, [], doc)
  target.value = 'user typing live'
  doc.activeElement = target

  const source = el('input', {
    type: 'text',
    class: 'new',
    placeholder: 'Search',
    value: 'server-stale',
  })

  const changed = morphAttributes(target, source)
  assert.equal(changed, 2) // class updated, placeholder added
  assert.equal(target.getAttribute('class'), 'new')
  assert.equal(target.getAttribute('placeholder'), 'Search')
  assert.equal(target.getAttribute('data-cb-redacted'), '1')
  assert.equal(target.getAttribute('data-cb-highlight'), 'alice')
  assert.equal(target.getAttribute('value'), 'initial')
  assert.equal(target.value, 'user typing live')

  // Once unfocused, value syncs cleanly.
  doc.activeElement = null
  morphAttributes(target, source)
  assert.equal(target.getAttribute('value'), 'server-stale')
  assert.equal(target.value, 'server-stale')
})

test('morphChildren preserves keyed node identity across reorder, insert, and remove', () => {
  const cardA = el('article', { 'data-cb-key': 'a' }, [text('Card A')])
  const cardB = el('article', { 'data-cb-key': 'b' }, [text('Card B')])
  const cardC = el('article', { 'data-cb-key': 'c' }, [text('Card C')])
  const root = el('div', {}, [cardA, cardB, cardC])

  const nextRoot = el('div', {}, [
    el('article', { 'data-cb-key': 'c', class: 'promoted' }, [text('Card C updated')]),
    el('article', { 'data-cb-key': 'a' }, [text('Card A')]),
    el('article', { 'data-cb-key': 'd' }, [text('Card D')]),
  ])

  const stats = morphChildren(root, nextRoot)
  assert.equal(root.childNodes.length, 3)
  assert.strictEqual(root.childNodes[0], cardC)
  assert.strictEqual(root.childNodes[1], cardA)
  assert.equal((root.childNodes[2] as MockElement).getAttribute('data-cb-key'), 'd')
  assert.equal(cardC.getAttribute('class'), 'promoted')
  assert.equal(cardC.childNodes[0].nodeValue, 'Card C updated')
  assert.equal(stats.removed, 1)
  assert.equal(stats.inserted, 1)
  assert.ok(stats.kept >= 4) // cardC, cardA, and their text nodes
  assert.ok(stats.updated >= 2) // cardC attr + cardC text
})

test('morphElement preserves canvas, video, details, and updates comment/text nodes in place', () => {
  const video = el('video', { src: '/clip.mp4' })
  const details = el('details', { open: '' }, [el('summary', {}, [text('More')])])
  details.open = true
  const canvas = el('canvas', { 'data-cb-canvas-id': 'gl-1', width: '640', height: '480' })
  const note = comment('v1')
  const container = el('main', { class: 'stage' }, [video, details, canvas, note])

  const next = el('main', { class: 'stage' }, [
    el('video', { src: '/clip.mp4' }),
    el('details', { open: '' }, [el('summary', {}, [text('More info')])]),
    el('canvas', { 'data-cb-canvas-id': 'gl-1', width: '640', height: '480' }),
    comment('v2'),
  ])

  const stats = morphElement(container, next)
  assert.strictEqual(container.childNodes[0], video)
  assert.strictEqual(container.childNodes[1], details)
  assert.strictEqual(container.childNodes[2], canvas)
  assert.strictEqual(container.childNodes[3], note)
  assert.equal(details.open, true)
  assert.equal(note.nodeValue, 'v2')
  assert.equal(stats.inserted, 0)
  assert.equal(stats.removed, 0)
  assert.equal(stats.attrsChanged, 0)
})

test('applyCanvasFrames draws matching WebGL frames and gracefully no-ops without Image', () => {
  const canvas = el('canvas', { 'data-cb-canvas-id': 'scene-1', width: '300', height: '150' }, [], null, true)
  const root = el('div', {}, [canvas])

  // Without Image constructor in Node, gracefully returns 0.
  assert.equal(applyCanvasFrames(root, [{ id: 'scene-1', w: 640, h: 360, dataUrl: 'data:image/png;base64,AA==' }]), 0)

  class SyncMockImage implements CanvasImageLike {
    private _src = ''
    width = 640
    height = 360
    onload: ((this: never, ev: never) => unknown) | null = null
    get src(): string { return this._src }
    set src(value: string) {
      this._src = value
      const handler = this.onload as (() => void) | null
      if (handler) handler()
    }
  }

  const count = applyCanvasFrames(
    root,
    [
      { id: 'scene-1', w: 640, h: 360, dataUrl: 'data:image/png;base64,AA==' },
      { id: 'missing-id', w: 100, h: 100, dataUrl: 'data:image/png;base64,BB==' },
    ],
    { ImageCtor: SyncMockImage },
  )

  assert.equal(count, 1)
  assert.equal(canvas.width, 640)
  assert.equal(canvas.height, 360)
  assert.equal(canvas.drawCalls.length, 2)
  assert.deepEqual(canvas.drawCalls[0], { op: 'clearRect', args: [0, 0, 640, 360] })
  assert.equal(canvas.drawCalls[1].op, 'drawImage')
  assert.deepEqual(canvas.drawCalls[1].args.slice(1), [0, 0, 640, 360])
})
