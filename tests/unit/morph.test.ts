// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyCanvasFrames,
  bindCanvasVideoOverlay,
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
  type MorphParentNode,
  type MorphStyleDeclaration,
  type MorphVideoElement,
} from '../../src/shared/morph.js'

class MockDocument implements MorphDocument {
  activeElement: MorphElement | null = null
  private readonly allowCreateElement: boolean

  constructor(allowCreateElement = true) {
    this.allowCreateElement = allowCreateElement
  }

  get createElement(): ((tagName: string) => MorphElement) | undefined {
    if (!this.allowCreateElement) return undefined
    return (tagName: string) => new MockElement(tagName, {}, [], this, false, true)
  }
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

class MockDocumentFragment extends MockNode implements MorphParentNode {
  constructor(children: MockNode[] = [], doc: MockDocument | null = null) {
    super(11, null, doc)
    for (const child of children) this.appendChild(child)
  }

  override cloneNode(deep = false): MockDocumentFragment {
    const copy = new MockDocumentFragment([], this.ownerDocument)
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true))
    }
    return copy
  }
}

class MockElement extends MockNode implements MorphElement, MorphVideoElement {
  readonly tagName: string
  private readonly attrMap = new Map<string, string>()
  value?: string
  checked?: boolean
  open?: boolean
  shadowRoot: MockDocumentFragment | null = null
  content: MockDocumentFragment | null = null
  style?: MorphStyleDeclaration
  offsetLeft?: number
  offsetTop?: number
  offsetWidth?: number
  offsetHeight?: number
  width = 0
  height = 0
  srcObject?: unknown
  muted?: boolean
  autoplay?: boolean
  playsInline?: boolean
  playCalls = 0
  readonly drawCalls: Array<{ op: string; args: unknown[] }> = []
  private readonly ctx2d: MorphCanvas2DContext | null

  constructor(
    tag: string,
    attrs: Record<string, string> = {},
    children: MockNode[] = [],
    doc: MockDocument | null = null,
    withCanvas2d = false,
    withStyle = false,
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
    if (withStyle) {
      this.style = {}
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
    if (this.tagName === 'TEMPLATE') {
      this.content = new MockDocumentFragment(children, doc)
    } else {
      for (const child of children) this.appendChild(child)
    }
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

  attachShadow(_init: { mode: 'open' | 'closed' }): MockDocumentFragment {
    if (this.shadowRoot) throw new Error('Shadow root already attached')
    this.shadowRoot = new MockDocumentFragment([], this.ownerDocument)
    return this.shadowRoot
  }

  getContext(contextId: '2d'): MorphCanvas2DContext | null {
    return contextId === '2d' ? this.ctx2d : null
  }

  play(): Promise<void> {
    this.playCalls++
    return Promise.resolve()
  }

  override cloneNode(deep = false): MockElement {
    const attrs: Record<string, string> = {}
    for (const [k, v] of this.attrMap.entries()) attrs[k] = v
    const copy = new MockElement(
      this.tagName,
      attrs,
      [],
      this.ownerDocument,
      this.ctx2d !== null,
      this.style !== undefined,
    )
    copy.value = this.value
    copy.checked = this.checked
    copy.open = this.open
    copy.width = this.width
    copy.height = this.height
    if (deep) {
      if (this.tagName === 'TEMPLATE' && this.content) {
        copy.content = this.content.cloneNode(true)
      } else {
        for (const child of this.childNodes) copy.appendChild(child.cloneNode(true))
      }
    }
    return copy
  }
}

const el = (
  tag: string,
  attrs?: Record<string, string>,
  children?: MockNode[],
  doc?: MockDocument | null,
  with2d = false,
  withStyle = false,
) => new MockElement(tag, attrs, children, doc ?? null, with2d, withStyle)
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

test('morphElement hydrates Declarative Shadow DOM into target.shadowRoot without leaving inert <template>', () => {
  const host = el('x-widget', { 'data-cb-key': 'w1' }, [el('span', { slot: 'title' }, [text('Old slot')])])

  const dsdSource1 = el('x-widget', { 'data-cb-key': 'w1' }, [
    el('template', { shadowrootmode: 'open' }, [
      el('style', {}, [text(':host { display: block; }')]),
      el('div', { 'data-cb-key': 'panel', class: 'v1' }, [text('Shadow v1')]),
    ]),
    el('span', { slot: 'title' }, [text('New slot')]),
  ])

  morphElement(host, dsdSource1)

  // Light DOM contains only the slotted span — no inert <template shadowrootmode="open">!
  assert.equal(host.childNodes.length, 1)
  assert.equal((host.childNodes[0] as MockElement).tagName, 'SPAN')
  assert.equal(host.childNodes[0].childNodes[0].nodeValue, 'New slot')

  // Shadow DOM was created and populated from template.content.
  assert.ok(host.shadowRoot)
  assert.equal(host.shadowRoot.childNodes.length, 2)
  const panelNode = host.shadowRoot.childNodes[1] as MockElement
  assert.equal(panelNode.getAttribute('class'), 'v1')
  assert.equal(panelNode.childNodes[0].nodeValue, 'Shadow v1')

  // Second DSD morph updates existing shadowRoot in place preserving keyed shadow node identity!
  const dsdSource2 = el('x-widget', { 'data-cb-key': 'w1' }, [
    el('template', { shadowrootmode: 'open' }, [
      el('style', {}, [text(':host { display: block; }')]),
      el('div', { 'data-cb-key': 'panel', class: 'v2' }, [text('Shadow v2')]),
    ]),
    el('span', { slot: 'title' }, [text('New slot')]),
  ])

  morphElement(host, dsdSource2)
  assert.strictEqual(host.shadowRoot.childNodes[1], panelNode)
  assert.equal(panelNode.getAttribute('class'), 'v2')
  assert.equal(panelNode.childNodes[0].nodeValue, 'Shadow v2')
  assert.equal(host.childNodes.length, 1)
})

test('morphElement recursively morphs shadow children when both target.shadowRoot and source.shadowRoot exist', () => {
  const target = el('x-card', {})
  const targetShadow = target.attachShadow({ mode: 'open' })
  const header = el('h2', { 'data-cb-key': 'hdr' }, [text('Alpha')])
  const nestedHost = el('x-badge', { 'data-cb-key': 'b1' })
  const nestedShadow = nestedHost.attachShadow({ mode: 'open' })
  const badgeText = el('span', { 'data-cb-key': 'lbl' }, [text('1')])
  nestedShadow.appendChild(badgeText)
  targetShadow.appendChild(header)
  targetShadow.appendChild(nestedHost)

  const source = el('x-card', {})
  const sourceShadow = source.attachShadow({ mode: 'open' })
  const nextNested = el('x-badge', { 'data-cb-key': 'b1' })
  const nextNestedShadow = nextNested.attachShadow({ mode: 'open' })
  nextNestedShadow.appendChild(el('span', { 'data-cb-key': 'lbl', class: 'hot' }, [text('2')]))
  sourceShadow.appendChild(el('h2', { 'data-cb-key': 'hdr' }, [text('Beta')]))
  sourceShadow.appendChild(nextNested)

  morphElement(target, source)

  assert.strictEqual(targetShadow.childNodes[0], header)
  assert.equal(header.childNodes[0].nodeValue, 'Beta')
  assert.strictEqual(targetShadow.childNodes[1], nestedHost)
  assert.strictEqual(nestedShadow.childNodes[0], badgeText)
  assert.equal(badgeText.getAttribute('class'), 'hot')
  assert.equal(badgeText.childNodes[0].nodeValue, '2')
})

test('morphChildren hydrates Declarative Shadow DOM on newly inserted elements', () => {
  const container = el('div', {})
  const nextContainer = el('div', {}, [
    el('x-chip', { 'data-cb-key': 'c1' }, [
      el('template', { shadowrootmode: 'open' }, [el('em', {}, [text('Hydrated')])]),
      text('Light label'),
    ]),
  ])

  morphChildren(container, nextContainer)
  const inserted = container.childNodes[0] as MockElement
  assert.equal(inserted.tagName, 'X-CHIP')
  assert.equal(inserted.childNodes.length, 1)
  assert.equal(inserted.childNodes[0].nodeValue, 'Light label')
  assert.ok(inserted.shadowRoot)
  assert.equal(inserted.shadowRoot.childNodes.length, 1)
  assert.equal((inserted.shadowRoot.childNodes[0] as MockElement).tagName, 'EM')
  assert.equal(inserted.shadowRoot.childNodes[0].childNodes[0].nodeValue, 'Hydrated')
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

test('bindCanvasVideoOverlay docks muted autoplay video overlay over canvas and degrades cleanly without DOM createElement', () => {
  // 1. Gracefully returns false when ownerDocument / createElement is unavailable.
  const bareCanvas = el('canvas', { 'data-cb-canvas-id': 'map-1', width: '400', height: '300' })
  const bareRoot = el('div', {}, [bareCanvas])
  assert.equal(bindCanvasVideoOverlay(bareRoot, 'map-1', { id: 'stream-1' }), false)

  // 2. Creates and binds docked video overlay when document.createElement is available.
  const doc = new MockDocument(true)
  const canvas = el('canvas', { 'data-cb-canvas-id': 'map-1', width: '640', height: '360' }, [], doc)
  canvas.offsetLeft = 12
  canvas.offsetTop = 24
  canvas.offsetWidth = 640
  canvas.offsetHeight = 360
  const wrapper = el('div', {}, [canvas], doc, false, true)

  const streamA = { id: 'webrtc-stream-a' }
  assert.equal(bindCanvasVideoOverlay(wrapper, 'missing-canvas', streamA), false)
  assert.equal(bindCanvasVideoOverlay(wrapper, 'map-1', streamA), true)

  assert.equal(wrapper.childNodes.length, 2)
  assert.equal(wrapper.style?.position, 'relative')
  const overlay = wrapper.childNodes[1] as MockElement
  assert.equal(overlay.tagName, 'VIDEO')
  assert.equal(overlay.getAttribute('data-cb-canvas-video'), 'map-1')
  assert.equal(overlay.muted, true)
  assert.equal(overlay.autoplay, true)
  assert.equal(overlay.playsInline, true)
  assert.strictEqual(overlay.srcObject, streamA)
  assert.equal(overlay.style?.position, 'absolute')
  assert.equal(overlay.style?.pointerEvents, 'none')
  assert.equal(overlay.style?.left, '12px')
  assert.equal(overlay.style?.top, '24px')
  assert.equal(overlay.style?.width, '640px')
  assert.equal(overlay.style?.height, '360px')
  assert.equal(overlay.playCalls, 1)

  // 3. Re-binding updates existing overlay in place without duplicating <video>.
  const streamB = { id: 'webrtc-stream-b' }
  assert.equal(bindCanvasVideoOverlay(wrapper, 'map-1', streamB), true)
  assert.equal(wrapper.childNodes.length, 2)
  assert.strictEqual(wrapper.childNodes[1], overlay)
  assert.strictEqual(overlay.srcObject, streamB)
  assert.equal(overlay.playCalls, 2)
})
