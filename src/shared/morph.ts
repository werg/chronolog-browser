// SPDX-License-Identifier: MIT
// Keyed incremental DOM morpher, Shadow DOM hydrator, and hybrid WebGL canvas helpers.
// Uses structural DOM interfaces so it runs both in browsers and in pure Node unit tests.

export interface CanvasFrame {
  id: string
  w: number
  h: number
  dataUrl: string
}

export interface MorphStats {
  kept: number
  updated: number
  inserted: number
  removed: number
  attrsChanged: number
}

export interface MorphAttr {
  readonly name: string
  readonly value: string
}

export interface MorphStyleDeclaration {
  position?: string
  top?: string
  left?: string
  width?: string
  height?: string
  pointerEvents?: string
  objectFit?: string
  zIndex?: string
}

export interface MorphDocument {
  readonly activeElement?: MorphElement | null
  importNode?(node: MorphNode, deep?: boolean): MorphNode
  createElement?(tagName: string): MorphElement
}

export interface MorphParentNode {
  readonly childNodes?: ArrayLike<MorphNode>
  readonly ownerDocument?: MorphDocument | null
  appendChild?(node: MorphNode): unknown
  insertBefore?(node: MorphNode, child: MorphNode | null): unknown
  removeChild?(child: MorphNode): unknown
  replaceChild?(node: MorphNode, child: MorphNode): unknown
}

export interface MorphNode {
  readonly nodeType: number
  nodeValue: string | null
  readonly childNodes: ArrayLike<MorphNode>
  readonly parentNode: MorphParentNode | null
  readonly ownerDocument?: MorphDocument | null
  appendChild(node: MorphNode): unknown
  insertBefore(node: MorphNode, child: MorphNode | null): unknown
  removeChild(child: MorphNode): unknown
  replaceChild(node: MorphNode, child: MorphNode): unknown
  cloneNode(deep?: boolean): MorphNode
}

export interface MorphElement extends MorphNode {
  readonly tagName: string
  readonly attributes: ArrayLike<MorphAttr>
  value?: string
  checked?: boolean
  open?: boolean
  shadowRoot?: MorphParentNode | null
  attachShadow?: (init: { mode: 'open' | 'closed' }) => MorphParentNode
  readonly content?: MorphParentNode | null
  readonly style?: MorphStyleDeclaration
  readonly offsetLeft?: number
  readonly offsetTop?: number
  readonly offsetWidth?: number
  readonly offsetHeight?: number
  getBoundingClientRect?(): { left: number; top: number; width: number; height: number }
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  hasAttribute(name: string): boolean
  querySelectorAll?(selectors: string): ArrayLike<MorphElement>
}

export interface MorphCanvas2DContext {
  clearRect(x: number, y: number, w: number, h: number): void
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void
}

export interface MorphCanvasElement extends MorphElement {
  width: number
  height: number
  getContext(contextId: '2d'): MorphCanvas2DContext | null
}

export interface MorphVideoElement extends MorphElement {
  srcObject?: unknown
  muted?: boolean
  autoplay?: boolean
  playsInline?: boolean
  play?(): unknown
}

export interface MorphRoot {
  readonly childNodes?: ArrayLike<MorphNode>
  readonly ownerDocument?: MorphDocument | null
  createElement?(tagName: string): MorphElement
  querySelectorAll?(selectors: string): ArrayLike<MorphElement>
}

export interface CanvasImageLike {
  src: string
  width?: number
  height?: number
  naturalWidth?: number
  naturalHeight?: number
  complete?: boolean
  onload: ((this: never, ev: never) => unknown) | null
  onerror?: ((this: never, ev: never) => unknown) | null
}

export type CanvasImageConstructor = new () => CanvasImageLike

const ELEMENT_NODE = 1
const TEXT_NODE = 3
const COMMENT_NODE = 8

const SKIPPED_ATTRS = new Set(['data-cb-redacted', 'data-cb-highlight'])

/** Recognizes ephemeral/auto-generated DOM ids (React useId, UUIDs, pure numbers, framework prefixes). */
const GENERATED_ID_RE = /^(?::r[a-z0-9]+:|«r[a-z0-9]+»|\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|(?:ember|mui|radix|headlessui|react-aria|react-select|auto|gen|uid|guid|uuid|tmp|anon)[-_:]?[a-z0-9:_-]*\d+)$/i

function isElement(node: MorphNode | null | undefined): node is MorphElement {
  return Boolean(node && node.nodeType === ELEMENT_NODE)
}

function isGeneratedId(id: string): boolean {
  if (!id) return true
  if (id.startsWith(':') || id.includes(':r') || id.includes(':R')) return true
  return GENERATED_ID_RE.test(id)
}

/** Returns a stable reconciliation key from data-cb-key, non-generated id, data-testid, or canvas id. */
export function nodeKey(node: MorphNode): string | null {
  if (!isElement(node)) return null
  const cbKey = node.getAttribute('data-cb-key')?.trim()
  if (cbKey) return `cb:${cbKey}`

  const canvasId = node.getAttribute('data-cb-canvas-id')?.trim()
  if (canvasId && node.tagName.toUpperCase() === 'CANVAS') return `canvas:${canvasId}`

  const id = node.getAttribute('id')?.trim()
  if (id && !isGeneratedId(id)) return `id:${id}`

  const testId = node.getAttribute('data-testid')?.trim()
  if (testId) return `testid:${testId}`

  return null
}

function isFocusedTextControl(el: MorphElement): boolean {
  const tag = el.tagName.toUpperCase()
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false
  return Boolean(el.ownerDocument && el.ownerDocument.activeElement === el)
}

function createStats(stats?: MorphStats): MorphStats {
  return stats ?? { kept: 0, updated: 0, inserted: 0, removed: 0, attrsChanged: 0 }
}

function isMutableParent(node: MorphParentNode | null | undefined): node is Required<Pick<MorphParentNode, 'childNodes' | 'appendChild' | 'insertBefore' | 'removeChild'>> & MorphParentNode {
  return Boolean(
    node
    && node.childNodes
    && typeof node.appendChild === 'function'
    && typeof node.insertBefore === 'function'
    && typeof node.removeChild === 'function',
  )
}

function isDeclarativeShadowTemplate(node: MorphNode | null | undefined): node is MorphElement {
  if (!isElement(node)) return false
  if (node.tagName.toUpperCase() !== 'TEMPLATE') return false
  const mode = node.getAttribute('shadowrootmode')?.trim().toLowerCase()
  return mode === 'open'
}

function findDeclarativeShadowTemplate(el: MorphElement): MorphElement | null {
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes[i]
    if (isDeclarativeShadowTemplate(child)) return child
  }
  return null
}

function getTemplateShadowSource(template: MorphElement): MorphParentNode {
  if (template.content && template.content.childNodes) {
    return template.content
  }
  return template
}

function ensureOpenShadowRoot(el: MorphElement): MorphParentNode | null {
  if (el.shadowRoot) return el.shadowRoot
  if (typeof el.attachShadow === 'function') {
    const created = el.attachShadow({ mode: 'open' })
    return el.shadowRoot ?? created ?? null
  }
  return null
}

/** Minimally syncs attributes from source onto target, preserving internal attrs and focused input values. */
export function morphAttributes(target: MorphElement, source: MorphElement, stats?: MorphStats): number {
  const focusedText = isFocusedTextControl(target)
  const sourceAttrs = new Map<string, string>()

  for (let i = 0; i < source.attributes.length; i++) {
    const attr = source.attributes[i]
    if (!attr || SKIPPED_ATTRS.has(attr.name)) continue
    if (focusedText && attr.name === 'value') continue
    sourceAttrs.set(attr.name, attr.value)
  }

  const targetNames: string[] = []
  for (let i = 0; i < target.attributes.length; i++) {
    const attr = target.attributes[i]
    if (attr) targetNames.push(attr.name)
  }

  let changed = 0

  for (const name of targetNames) {
    if (SKIPPED_ATTRS.has(name)) continue
    if (focusedText && name === 'value') continue
    if (!sourceAttrs.has(name)) {
      target.removeAttribute(name)
      changed++
    }
  }

  for (const [name, value] of sourceAttrs) {
    if (target.getAttribute(name) !== value) {
      target.setAttribute(name, value)
      changed++
    }
  }

  const tag = target.tagName.toUpperCase()
  if (!focusedText && (tag === 'INPUT' || tag === 'TEXTAREA')) {
    const nextValue = typeof source.value === 'string'
      ? source.value
      : (source.getAttribute('value') ?? undefined)
    if (nextValue !== undefined && typeof target.value === 'string' && target.value !== nextValue) {
      target.value = nextValue
      changed++
    }
    if (tag === 'INPUT') {
      const nextChecked = typeof source.checked === 'boolean'
        ? source.checked
        : source.hasAttribute('checked')
      if (typeof target.checked === 'boolean' && target.checked !== nextChecked) {
        target.checked = nextChecked
        changed++
      }
    }
  }

  if (stats) stats.attrsChanged += changed
  return changed
}

function canReuseNode(oldNode: MorphNode, newNode: MorphNode): boolean {
  if (oldNode.nodeType !== newNode.nodeType) return false
  if (oldNode.nodeType === TEXT_NODE || oldNode.nodeType === COMMENT_NODE) return true
  if (!isElement(oldNode) || !isElement(newNode)) return false

  const oldTag = oldNode.tagName.toUpperCase()
  const newTag = newNode.tagName.toUpperCase()
  if (oldTag !== newTag) return false

  if (oldTag === 'CANVAS') {
    const oldCid = oldNode.getAttribute('data-cb-canvas-id')
    const newCid = newNode.getAttribute('data-cb-canvas-id')
    if (oldCid !== newCid) return false
  }

  if (oldTag === 'INPUT') {
    const oldType = (oldNode.getAttribute('type') ?? 'text').toLowerCase()
    const newType = (newNode.getAttribute('type') ?? 'text').toLowerCase()
    if (oldType !== newType) return false
  }

  return true
}

function importOrClone(parent: MorphParentNode, node: MorphNode): MorphNode {
  const doc = parent.ownerDocument
  if (doc && typeof doc.importNode === 'function' && node.ownerDocument !== doc) {
    return doc.importNode(node, true)
  }
  return node.cloneNode(true)
}

function isPreservedCanvas(el: MorphElement): boolean {
  return el.tagName.toUpperCase() === 'CANVAS' && Boolean(el.getAttribute('data-cb-canvas-id'))
}

/** Hydrates Declarative Shadow DOM templates and clones attached shadowRoots on a newly inserted subtree. */
function hydrateInsertedShadowTree(inserted: MorphNode, source: MorphNode, stats: MorphStats): void {
  if (!isElement(inserted) || !isElement(source)) return

  const dsdTemplate = findDeclarativeShadowTemplate(source)
  const sourceShadow: MorphParentNode | null = source.shadowRoot ?? (dsdTemplate ? getTemplateShadowSource(dsdTemplate) : null)

  if (sourceShadow) {
    const targetShadow = ensureOpenShadowRoot(inserted)
    if (isMutableParent(targetShadow) && sourceShadow.childNodes) {
      // Remove any cloned inert <template shadowrootmode="open"> from light DOM before hydrating.
      const insertedDsd = findDeclarativeShadowTemplate(inserted)
      if (insertedDsd) {
        inserted.removeChild(insertedDsd)
      }
      morphParentChildren(targetShadow, sourceShadow, stats)
    }
  }

  // Recursively hydrate matching light DOM element descendants.
  const sourceLightEls: MorphElement[] = []
  for (let i = 0; i < source.childNodes.length; i++) {
    const child = source.childNodes[i]
    if (child && child !== dsdTemplate && isElement(child)) {
      sourceLightEls.push(child)
    }
  }
  const insertedLightEls: MorphElement[] = []
  for (let i = 0; i < inserted.childNodes.length; i++) {
    const child = inserted.childNodes[i]
    if (child && isElement(child)) {
      insertedLightEls.push(child)
    }
  }
  const count = Math.min(sourceLightEls.length, insertedLightEls.length)
  for (let i = 0; i < count; i++) {
    hydrateInsertedShadowTree(insertedLightEls[i], sourceLightEls[i], stats)
  }
}

/** Hydrates Declarative Shadow DOM or morphs live shadowRoot children; returns any DSD template to omit from light DOM. */
function morphShadowDom(target: MorphElement, source: MorphElement, stats: MorphStats): MorphElement | null {
  const dsdTemplate = findDeclarativeShadowTemplate(source)

  if (source.shadowRoot && target.shadowRoot) {
    if (isMutableParent(target.shadowRoot) && source.shadowRoot.childNodes) {
      morphParentChildren(target.shadowRoot, source.shadowRoot, stats)
    }
    return dsdTemplate
  }

  const sourceShadow: MorphParentNode | null = source.shadowRoot ?? (dsdTemplate ? getTemplateShadowSource(dsdTemplate) : null)
  if (!sourceShadow || !sourceShadow.childNodes) return null

  const targetShadow = ensureOpenShadowRoot(target)
  if (isMutableParent(targetShadow)) {
    morphParentChildren(targetShadow, sourceShadow, stats)
    return dsdTemplate
  }

  return null
}

function morphElementInPlace(target: MorphElement, source: MorphElement, out: MorphStats): void {
  const attrChanges = morphAttributes(target, source, out)
  if (attrChanges > 0) out.updated++

  const hydratedTemplate = morphShadowDom(target, source, out)

  if (!isPreservedCanvas(target) || target.childNodes.length > 0 || source.childNodes.length > 0) {
    const skipNodes = hydratedTemplate ? new Set<MorphNode>([hydratedTemplate]) : undefined
    morphParentChildren(target, source, out, skipNodes)
  }
}

function morphParentChildren(
  parent: MorphParentNode,
  nextParent: MorphParentNode,
  out: MorphStats,
  skipSourceNodes?: Set<MorphNode>,
): MorphStats {
  if (!isMutableParent(parent) || !nextParent.childNodes) return out

  const oldChildren: MorphNode[] = []
  for (let i = 0; i < parent.childNodes.length; i++) {
    const child = parent.childNodes[i]
    if (child) oldChildren.push(child)
  }

  const newChildren: MorphNode[] = []
  for (let i = 0; i < nextParent.childNodes.length; i++) {
    const child = nextParent.childNodes[i]
    if (!child) continue
    if (skipSourceNodes && skipSourceNodes.has(child)) continue
    newChildren.push(child)
  }

  const oldByKey = new Map<string, MorphNode>()
  for (const oldChild of oldChildren) {
    const key = nodeKey(oldChild)
    if (key !== null && !oldByKey.has(key)) oldByKey.set(key, oldChild)
  }

  const usedOld = new Set<MorphNode>()
  const matches: Array<MorphNode | null> = new Array(newChildren.length).fill(null)

  // Pass 1: exact keyed matches.
  for (let i = 0; i < newChildren.length; i++) {
    const newChild = newChildren[i]
    const key = nodeKey(newChild)
    if (key === null) continue
    const candidate = oldByKey.get(key)
    if (candidate && !usedOld.has(candidate) && canReuseNode(candidate, newChild)) {
      matches[i] = candidate
      usedOld.add(candidate)
    }
  }

  // Pass 2: positional and tag-matched unkeyed matches.
  for (let i = 0; i < newChildren.length; i++) {
    if (matches[i]) continue
    const newChild = newChildren[i]
    if (nodeKey(newChild) !== null) continue

    const samePos = oldChildren[i]
    if (samePos && !usedOld.has(samePos) && nodeKey(samePos) === null && canReuseNode(samePos, newChild)) {
      matches[i] = samePos
      usedOld.add(samePos)
      continue
    }

    for (const oldChild of oldChildren) {
      if (usedOld.has(oldChild)) continue
      if (nodeKey(oldChild) !== null) continue
      if (canReuseNode(oldChild, newChild)) {
        matches[i] = oldChild
        usedOld.add(oldChild)
        break
      }
    }
  }

  // Pass 3: remove unmatched old nodes before inserting/reordering.
  for (const oldChild of oldChildren) {
    if (!usedOld.has(oldChild)) {
      parent.removeChild(oldChild)
      out.removed++
    }
  }

  // Pass 4: place and morph matched/new children in target order with minimal DOM moves.
  for (let i = 0; i < newChildren.length; i++) {
    const newChild = newChildren[i]
    const matched = matches[i]
    const currentAtI = parent.childNodes[i] ?? null

    if (matched) {
      if (matched !== currentAtI) {
        if (currentAtI) parent.insertBefore(matched, currentAtI)
        else parent.appendChild(matched)
      }
      out.kept++

      if (isElement(matched) && isElement(newChild)) {
        morphElementInPlace(matched, newChild, out)
      } else if (matched.nodeType === TEXT_NODE || matched.nodeType === COMMENT_NODE) {
        if (matched.nodeValue !== newChild.nodeValue) {
          matched.nodeValue = newChild.nodeValue
          out.updated++
        }
      }
    } else {
      const inserted = importOrClone(parent, newChild)
      if (currentAtI) parent.insertBefore(inserted, currentAtI)
      else parent.appendChild(inserted)
      hydrateInsertedShadowTree(inserted, newChild, out)
      out.inserted++
    }
  }

  return out
}

/** Reconciles children of parent against nextParent in place, preserving keyed and tag-matched nodes. */
export function morphChildren(parent: MorphNode, nextParent: MorphNode, stats?: MorphStats): MorphStats {
  const out = createStats(stats)
  return morphParentChildren(parent, nextParent, out)
}

/** Morphs a target element in place to match source, including Shadow DOM hydration and morphing. */
export function morphElement(target: MorphElement, source: MorphElement, stats?: MorphStats): MorphStats {
  const out = createStats(stats)

  if (target.tagName.toUpperCase() !== source.tagName.toUpperCase()) {
    if (target.parentNode && typeof target.parentNode.replaceChild === 'function') {
      const replacement = importOrClone(target, source)
      target.parentNode.replaceChild(replacement, target)
      hydrateInsertedShadowTree(replacement, source, out)
      out.inserted++
      out.removed++
    }
    return out
  }

  out.kept++
  morphElementInPlace(target, source, out)
  return out
}

function collectCanvasElements(root: MorphRoot): Map<string, MorphCanvasElement> {
  const byId = new Map<string, MorphCanvasElement>()
  const addIfCanvas = (el: MorphElement): void => {
    if (el.tagName.toUpperCase() !== 'CANVAS') return
    const cid = el.getAttribute('data-cb-canvas-id')?.trim()
    if (cid && !byId.has(cid)) byId.set(cid, el as MorphCanvasElement)
  }

  if (typeof root.querySelectorAll === 'function') {
    const found = root.querySelectorAll('canvas[data-cb-canvas-id]')
    for (let i = 0; i < found.length; i++) {
      const el = found[i]
      if (el) addIfCanvas(el)
    }
    if (!root.childNodes) return byId
  }

  const walk = (node: MorphNode): void => {
    if (isElement(node)) {
      addIfCanvas(node)
      if (node.shadowRoot?.childNodes) {
        for (let i = 0; i < node.shadowRoot.childNodes.length; i++) {
          const shadowChild = node.shadowRoot.childNodes[i]
          if (shadowChild) walk(shadowChild)
        }
      }
    }
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i]
      if (child) walk(child)
    }
  }

  if (root.childNodes) {
    for (let i = 0; i < root.childNodes.length; i++) {
      const child = root.childNodes[i]
      if (child) walk(child)
    }
  }
  return byId
}

/** Draws incoming WebGL canvas snapshot frames onto matching <canvas data-cb-canvas-id="..."> elements. */
export function applyCanvasFrames(
  root: MorphRoot,
  frames: readonly CanvasFrame[],
  options?: { ImageCtor?: CanvasImageConstructor },
): number {
  if (!frames.length) return 0

  const ImageCtor = options?.ImageCtor ?? (globalThis as unknown as { Image?: CanvasImageConstructor }).Image
  if (typeof ImageCtor !== 'function') return 0

  const canvases = collectCanvasElements(root)
  if (!canvases.size) return 0

  let scheduled = 0

  for (const frame of frames) {
    if (!frame.id || !frame.dataUrl) continue
    const canvas = canvases.get(frame.id)
    if (!canvas || typeof canvas.getContext !== 'function') continue
    const ctx = canvas.getContext('2d')
    if (!ctx) continue

    const img = new ImageCtor()
    let drawn = false
    const draw = (): void => {
      if (drawn) return
      drawn = true
      const w = frame.w > 0 ? frame.w : (canvas.width || img.naturalWidth || img.width || 0)
      const h = frame.h > 0 ? frame.h : (canvas.height || img.naturalHeight || img.height || 0)
      if (w > 0 && canvas.width !== w) canvas.width = w
      if (h > 0 && canvas.height !== h) canvas.height = h
      if (w > 0 && h > 0) {
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(img, 0, 0, w, h)
      }
    }

    img.onload = draw
    img.src = frame.dataUrl
    if (img.complete) draw()
    scheduled++
  }

  return scheduled
}

function findExistingCanvasVideo(root: MorphRoot, parent: MorphParentNode | null, canvasId: string): MorphVideoElement | null {
  const matchesVideo = (node: MorphNode | null | undefined): node is MorphVideoElement => (
    isElement(node)
    && node.tagName.toUpperCase() === 'VIDEO'
    && node.getAttribute('data-cb-canvas-video')?.trim() === canvasId
  )

  if (parent?.childNodes) {
    for (let i = 0; i < parent.childNodes.length; i++) {
      const child = parent.childNodes[i]
      if (matchesVideo(child)) return child
    }
  }

  if (typeof root.querySelectorAll === 'function') {
    const found = root.querySelectorAll('video[data-cb-canvas-video]')
    for (let i = 0; i < found.length; i++) {
      const el = found[i]
      if (matchesVideo(el)) return el
    }
  }

  return null
}

function resolveDocumentForElement(canvas: MorphCanvasElement, root: MorphRoot): MorphDocument | null {
  if (canvas.ownerDocument && typeof canvas.ownerDocument.createElement === 'function') {
    return canvas.ownerDocument
  }
  if (root.ownerDocument && typeof root.ownerDocument.createElement === 'function') {
    return root.ownerDocument
  }
  if (typeof root.createElement === 'function') {
    return root
  }
  const globalDoc = (globalThis as unknown as { document?: MorphDocument }).document
  if (globalDoc && typeof globalDoc.createElement === 'function') {
    return globalDoc
  }
  return null
}

function applyOverlayGeometry(video: MorphVideoElement, canvas: MorphCanvasElement): void {
  const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null
  const left = typeof canvas.offsetLeft === 'number' ? canvas.offsetLeft : 0
  const top = typeof canvas.offsetTop === 'number' ? canvas.offsetTop : 0
  const width = (typeof canvas.offsetWidth === 'number' && canvas.offsetWidth > 0)
    ? canvas.offsetWidth
    : (rect && rect.width > 0 ? rect.width : (canvas.width > 0 ? canvas.width : 0))
  const height = (typeof canvas.offsetHeight === 'number' && canvas.offsetHeight > 0)
    ? canvas.offsetHeight
    : (rect && rect.height > 0 ? rect.height : (canvas.height > 0 ? canvas.height : 0))

  const widthCss = width > 0 ? `${width}px` : '100%'
  const heightCss = height > 0 ? `${height}px` : '100%'
  const leftCss = `${left}px`
  const topCss = `${top}px`

  if (video.style && typeof video.style === 'object') {
    video.style.position = 'absolute'
    video.style.left = leftCss
    video.style.top = topCss
    video.style.width = widthCss
    video.style.height = heightCss
    video.style.pointerEvents = 'none'
    video.style.objectFit = 'fill'
    video.style.zIndex = '1'
  } else {
    video.setAttribute(
      'style',
      `position: absolute; left: ${leftCss}; top: ${topCss}; width: ${widthCss}; height: ${heightCss}; pointer-events: none; object-fit: fill; z-index: 1;`,
    )
  }
}

/**
 * Docks or updates a muted autoplay <video data-cb-canvas-video="..."> overlay positioned over
 * <canvas data-cb-canvas-id="..."> and binds its srcObject to a WebRTC MediaStream.
 * Returns false gracefully when the canvas is missing or DOM video creation is unavailable.
 */
export function bindCanvasVideoOverlay(root: MorphRoot, canvasId: string, stream: unknown): boolean {
  const cleanId = typeof canvasId === 'string' ? canvasId.trim() : ''
  if (!cleanId) return false

  const canvases = collectCanvasElements(root)
  const canvas = canvases.get(cleanId)
  if (!canvas) return false

  const parent = canvas.parentNode
  let video = findExistingCanvasVideo(root, parent, cleanId)

  if (!video) {
    if (!parent || (typeof parent.insertBefore !== 'function' && typeof parent.appendChild !== 'function')) {
      return false
    }
    const doc = resolveDocumentForElement(canvas, root)
    if (!doc || typeof doc.createElement !== 'function') {
      return false
    }

    const created = doc.createElement('video') as MorphVideoElement | null | undefined
    if (!created || !isElement(created) || created.tagName.toUpperCase() !== 'VIDEO') {
      return false
    }
    video = created

    // Ensure parent provides a positioning context when it has a style object.
    if (isElement(parent as MorphNode)) {
      const parentEl = parent as MorphElement
      if (parentEl.style && (!parentEl.style.position || parentEl.style.position === 'static')) {
        parentEl.style.position = 'relative'
      }
    }

    let nextSibling: MorphNode | null = null
    if (parent.childNodes) {
      for (let i = 0; i < parent.childNodes.length; i++) {
        if (parent.childNodes[i] === canvas) {
          nextSibling = parent.childNodes[i + 1] ?? null
          break
        }
      }
    }

    if (nextSibling && typeof parent.insertBefore === 'function') {
      parent.insertBefore(video, nextSibling)
    } else if (typeof parent.appendChild === 'function') {
      parent.appendChild(video)
    } else {
      return false
    }
  }

  video.setAttribute('data-cb-canvas-video', cleanId)
  video.setAttribute('muted', '')
  video.setAttribute('autoplay', '')
  video.setAttribute('playsinline', '')
  video.muted = true
  video.autoplay = true
  video.playsInline = true
  video.srcObject = stream
  applyOverlayGeometry(video, canvas)

  if (typeof video.play === 'function') {
    try {
      const result = video.play()
      if (result && typeof (result as { catch?: unknown }).catch === 'function') {
        ;(result as { catch: (fn: () => void) => void }).catch(() => {})
      }
    } catch {
      // Ignore autoplay policy rejections in headless/restricted environments.
    }
  }

  return true
}
