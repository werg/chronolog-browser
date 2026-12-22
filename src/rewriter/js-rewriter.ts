// SPDX-License-Identifier: MIT
// AST-based JavaScript rewriter (Acorn). The source is never re-printed: the walk collects
// insertions and overwrites on source offsets which are applied once at the end.
//
// Runtime hooks the output depends on (provided by the preload and its worker bootstrap):
//   __cb_loc                     virtual location
//   __cb_get / __cb_set          member read / write on `.location`, `.top`, `.parent`, dynamic keys
//   __cb_ref(obj, key).v         the same, for compound, update and destructuring targets
//   __cb_key(key)                renames a key inside optional chains, where a call would break
//   __cb_location/_top/_parent   accessors backing __cb_key
//   __cb_setLoc, __cb_wrap, __cb_rw, __cb_Function, __cb_frame, __cb_origin
//   __cb_url, __cb_import, __cb_meta    module addresses, import(), import.meta
//   __cb_importScripts                  worker importScripts, after the page has the rewritten files
import * as acorn from 'acorn'
import { absoluteUrl } from './url.js'
import { relaxWallFlags } from './ux.js'

export interface RewriteJsOptions {
  baseUrl?: string
  isModule?: boolean
}

export interface RewriteJsResult {
  code: string
  changed: boolean
  parseFailed: boolean
  /** Static imports: absolute addresses, or bare names for the page's import map. */
  imports: string[]
  /** Set with parseFailed when a parser with a larger stack might succeed. */
  stackExceeded?: boolean
  /** importScripts addresses found in this file, already absolute when they were literals. */
  workerScripts?: string[]
}

// acorn's parseExprOp is tail recursive, one frame per operand: `a+b+c+...` overflows at
// a few thousand terms. This is the same function with the tail call turned into a loop.
const flatBinaryChains = (Base: typeof acorn.Parser): typeof acorn.Parser => {
  const types = acorn.tokTypes
  return class extends (Base as unknown as new (...args: unknown[]) => any) {
    parseExprOp(left: unknown, startPos: number, startLoc: unknown, minPrec: number, forInit: unknown): unknown {
      for (;;) {
        let prec: number | null | undefined = this.type.binop
        if (prec == null || (forInit && this.type === types._in) || prec <= minPrec) return left
        const logical = this.type === types.logicalOR || this.type === types.logicalAND
        const coalesce = this.type === types.coalesce
        if (coalesce) prec = (types.logicalAND as unknown as { binop: number }).binop
        const op = this.value
        this.next()
        const rightPos = this.start
        const rightLoc = this.startLoc
        const right = this.parseExprOp(this.parseMaybeUnary(null, false, false, forInit), rightPos, rightLoc, prec, forInit)
        left = this.buildBinary(startPos, startLoc, left, right, op, logical || coalesce)
        if (
          (logical && this.type === types.coalesce) ||
          (coalesce && (this.type === types.logicalOR || this.type === types.logicalAND))
        ) {
          this.raiseRecoverable(this.start, 'Logical expressions and coalesce expressions cannot be mixed')
        }
      }
    }
  } as unknown as typeof acorn.Parser
}

const Parser = acorn.Parser.extend(flatBinaryChains)

function parseJs(code: string, preferModule: boolean, comments?: Array<{ start: number; end: number; block: boolean; text: string }>): { ast: acorn.Program | null; stackExceeded: boolean } {
  const attempts: ReadonlyArray<'module' | 'script'> = preferModule ? ['module', 'script'] : ['script', 'module']
  let stackExceeded = false
  for (const sourceType of attempts) {
    try {
      comments?.splice(0)
      const ast = Parser.parse(code, {
        ecmaVersion: 'latest',
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: sourceType === 'script',
        onComment: comments
          ? (block, text, start, end) => { comments.push({ start, end, block, text }) }
          : undefined,
      })
      return { ast, stackExceeded: false }
    } catch (error) {
      if (error instanceof RangeError || /stack/i.test(String((error as Error)?.message))) stackExceeded = true
    }
  }
  return { ast: null, stackExceeded }
}

/** Comments are not UX. A space or newline stays so tokens and ASI keep their meaning. */
function stripJsComments(code: string, comments: Array<{ start: number; end: number; block: boolean; text: string }>): string {
  if (!comments.length) return code.replace(/^[ \t]*\/\/[#@][ \t]*sourceMappingURL=.*$/gm, '')
  const out: string[] = []
  let copied = 0
  for (const comment of comments) {
    if (comment.start < copied) continue
    out.push(code.slice(copied, comment.start))
    out.push(comment.block ? (/\n|\r|\u2028|\u2029/.test(comment.text) ? '\n' : ' ') : '')
    copied = comment.end
  }
  out.push(code.slice(copied))
  return out.join('').replace(/^[ \t]*\/\/[#@][ \t]*sourceMappingURL=.*$/gm, '')
}

// ---- Edit list ----
const SUFFIX = 0
const PREFIX = 1
const REPLACE = 2

interface Edit {
  pos: number
  end: number
  kind: number
  seq: number
  text: string
}

const ID_CHAR = /[$_\u200c\u200d\p{ID_Continue}\\]/u

class Edits {
  private readonly list: Edit[] = []
  constructor(private readonly code: string) {}

  private add(pos: number, end: number, kind: number, text: string): void {
    this.list.push({ pos, end, kind, text, seq: this.list.length })
  }

  // Keeps `return[a][k]` from becoming `returnglobalThis...`
  private padStart(pos: number, text: string): string {
    return pos > 0 && ID_CHAR.test(text[0] ?? '') && ID_CHAR.test(this.code[pos - 1]) ? ' ' + text : text
  }

  private padEnd(end: number, text: string): string {
    return end < this.code.length && ID_CHAR.test(text[text.length - 1] ?? '') && ID_CHAR.test(this.code[end])
      ? text + ' '
      : text
  }

  prefix(pos: number, text: string): void {
    this.add(pos, pos, PREFIX, this.padStart(pos, text))
  }

  suffix(pos: number, text: string): void {
    this.add(pos, pos, SUFFIX, this.padEnd(pos, text))
  }

  replace(pos: number, end: number, text: string): void {
    this.add(pos, end, REPLACE, this.padEnd(end, this.padStart(pos, text)))
  }

  /** `fn(node)`; a sequence expression keeps its own parentheses so it stays one argument. */
  wrap(node: acorn.Node & { type: string }, fn: string, tail = ''): void {
    const seq = node.type === 'SequenceExpression'
    this.prefix(node.start, seq ? `${fn}((` : `${fn}(`)
    this.suffix(node.end, seq ? `)${tail})` : `${tail})`)
  }

  get size(): number {
    return this.list.length
  }

  apply(): string {
    // Same position: closers (inner first), then openers (outer first), then overwrites.
    this.list.sort((a, b) => a.pos - b.pos || a.kind - b.kind || (a.kind === SUFFIX ? b.seq - a.seq : a.seq - b.seq))
    const out: string[] = []
    let cursor = 0
    for (const edit of this.list) {
      if (edit.pos > cursor) {
        out.push(this.code.slice(cursor, edit.pos))
        cursor = edit.pos
      }
      out.push(edit.text)
      if (edit.end > cursor) cursor = edit.end
    }
    out.push(this.code.slice(cursor))
    return out.join('')
  }
}

// ---- Scopes: only the names the rewriter cares about are tracked, one bit each ----
const NAME_BITS: ReadonlyMap<string, number> = new Map([
  ['location', 1],
  ['Function', 2],
  ['eval', 4],
  ['Reflect', 8],
  ['top', 16],
  ['parent', 32],
])
const LOCATION = 1
const FUNCTION = 2
const EVAL = 4
const REFLECT = 8

type AnyNode = any

function patternBits(pattern: AnyNode): number {
  let bits = 0
  const stack: AnyNode[] = [pattern]
  while (stack.length) {
    const p = stack.pop()
    if (!p) continue
    if (p.type === 'Identifier') bits |= NAME_BITS.get(p.name) ?? 0
    else if (p.type === 'AssignmentPattern') stack.push(p.left)
    else if (p.type === 'RestElement') stack.push(p.argument)
    else if (p.type === 'ArrayPattern') for (const el of p.elements) stack.push(el)
    else if (p.type === 'ObjectPattern') {
      for (const prop of p.properties) stack.push(prop.type === 'RestElement' ? prop.argument : prop.value)
    }
  }
  return bits
}

/** let / const / class / function / import names declared directly in a statement list. */
function lexicalBits(statements: AnyNode[]): number {
  let bits = 0
  for (let st of statements) {
    if (st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration') st = st.declaration
    while (st?.type === 'LabeledStatement') st = st.body
    if (!st) continue
    if (st.type === 'VariableDeclaration') {
      if (st.kind !== 'var') for (const d of st.declarations) bits |= patternBits(d.id)
    } else if (st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') {
      bits |= NAME_BITS.get(st.id?.name) ?? 0
    } else if (st.type === 'ImportDeclaration') {
      for (const spec of st.specifiers) bits |= NAME_BITS.get(spec.local.name) ?? 0
    }
  }
  return bits
}

/** `var` (and sloppy block-level function) names hoisted to the enclosing function. */
function hoistedBits(statements: AnyNode[]): number {
  let bits = 0
  const stack: AnyNode[] = [...statements]
  while (stack.length) {
    const st = stack.pop()
    if (!st) continue
    switch (st.type) {
      case 'VariableDeclaration':
        if (st.kind === 'var') for (const d of st.declarations) bits |= patternBits(d.id)
        break
      case 'FunctionDeclaration':
        bits |= NAME_BITS.get(st.id?.name) ?? 0
        break
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        stack.push(st.declaration)
        break
      case 'BlockStatement':
        for (const s of st.body) stack.push(s)
        break
      case 'IfStatement':
        stack.push(st.consequent, st.alternate)
        break
      case 'ForStatement':
        stack.push(st.init, st.body)
        break
      case 'ForInStatement':
      case 'ForOfStatement':
        stack.push(st.left, st.body)
        break
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'LabeledStatement':
      case 'WithStatement':
        stack.push(st.body)
        break
      case 'SwitchStatement':
        for (const c of st.cases) for (const s of c.consequent) stack.push(s)
        break
      case 'TryStatement':
        stack.push(st.block, st.handler?.body, st.finalizer)
        break
    }
  }
  return bits
}

// ---- Walk ----
const READ = 0
const CALLEE = 1
const TARGET = 2
const DELETE = 3
const DECLARE = 4

interface Frame {
  node: AnyNode
  bound: number
  ctx: number
  inNew: boolean
}

const UNFORGEABLE = new Set(['location', 'top', 'parent'])
const NUMERIC_BINARY = new Set(['-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>'])
const GLOBAL_OBJECT = new Set(['window', 'self', 'globalThis'])

/** When the parser cannot read the file, still hide the addresses a sandbox would leak. */
function fallbackRewrite(code: string): string {
  return code
    .replace(/\b(?:window|document|self|globalThis)\s*\.\s*location\b/g, match => {
      const object = match.slice(0, match.indexOf('.')).trim()
      return `globalThis.__cb_get(${object},"location")`
    })
    .replace(/\blocation\.(href|origin|protocol|host|hostname|port|pathname|search|hash|assign|replace|reload|toString)\b/g, 'globalThis.__cb_loc.$1')
}

function isGlobalObject(node: AnyNode): boolean {
  return node?.type === 'Identifier' && GLOBAL_OBJECT.has(node.name)
}

function memberName(node: AnyNode): string | null {
  if (node?.type !== 'MemberExpression' || node.object?.type === 'Super') return null
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name
  if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') return node.property.value
  return null
}

function isEvalCallee(node: AnyNode, bound: number): boolean {
  if (!node) return false
  if (node.type === 'SequenceExpression') return isEvalCallee(node.expressions[node.expressions.length - 1], bound)
  if (node.type === 'Identifier') return node.name === 'eval' && !(bound & EVAL)
  return memberName(node) === 'eval' && isGlobalObject(node.object)
}

function isFunctionCallee(node: AnyNode, bound: number): boolean {
  if (!node) return false
  if (node.type === 'Identifier') return node.name === 'Function' && !(bound & FUNCTION)
  return memberName(node) === 'Function' && isGlobalObject(node.object)
}

function isImportScriptsCallee(node: AnyNode): boolean {
  if (!node) return false
  if (node.type === 'Identifier') return node.name === 'importScripts'
  return memberName(node) === 'importScripts' && isGlobalObject(node.object)
}

/** The unforgeable name a member expression statically refers to, '' for a dynamic key, else null. */
function guardedKey(node: AnyNode): string | null {
  const p = node.property
  if (node.object.type === 'Super' || p.type === 'PrivateIdentifier') return null
  if (!node.computed) return UNFORGEABLE.has(p.name) ? p.name : null
  if (p.type === 'Literal') return typeof p.value === 'string' && UNFORGEABLE.has(p.value) ? '' : null
  if (p.type === 'UpdateExpression') return null
  if (p.type === 'UnaryExpression' && (p.operator === '-' || p.operator === '+' || p.operator === '~')) return null
  if (p.type === 'BinaryExpression' && NUMERIC_BINARY.has(p.operator)) return null
  return ''
}

function needsWrap(pattern: AnyNode): boolean {
  return pattern.properties.some((p: AnyNode) => {
    if (p.type !== 'Property') return false
    if (p.key.type === 'Literal') return UNFORGEABLE.has(String(p.key.value))
    if (p.computed) return true
    return UNFORGEABLE.has(p.key.name)
  })
}

function transform(code: string, ast: acorn.Program, moduleBase: string, imports: string[], workerScripts: string[]): string | null {
  const edits = new Edits(code)
  const stack: Frame[] = []
  const chainMemo = new Map<AnyNode, boolean>()

  const push = (node: AnyNode, bound: number, ctx = READ, inNew = false): void => {
    if (node) stack.push({ node, bound, ctx, inNew })
  }
  // Frames are popped in LIFO order; edit ordering only requires parents before children.
  const pushAll = (nodes: AnyNode[], bound: number, ctx = READ): void => {
    for (let i = nodes.length - 1; i >= 0; i--) push(nodes[i], bound, ctx)
  }

  /** True when an optional link below this node can short-circuit past it. */
  const inOptionalChain = (node: AnyNode): boolean => {
    const path: AnyNode[] = []
    let cur = node
    let result = false
    while (cur && (cur.type === 'MemberExpression' || cur.type === 'CallExpression')) {
      const memo = chainMemo.get(cur)
      if (memo !== undefined) {
        result = memo
        break
      }
      path.push(cur)
      if (cur.optional) {
        result = true
        break
      }
      cur = cur.type === 'MemberExpression' ? cur.object : cur.callee
    }
    for (const n of path) chainMemo.set(n, result)
    return result
  }

  /** Index of the next token at or after `pos`, skipping space, comments and `)`. */
  const skipTo = (pos: number): number => {
    for (;;) {
      const c = code[pos]
      if (c === '/' && code[pos + 1] === '*') pos = code.indexOf('*/', pos + 2) + 2
      else if (c === '/' && code[pos + 1] === '/') {
        while (pos < code.length && !'\n\r\u2028\u2029'.includes(code[pos])) pos++
      } else if (c === ')' || /\s/.test(c)) pos++
      else return pos
    }
  }
  const afterSpace = (pos: number): number => {
    while (/\s/.test(code[pos])) pos++
    return pos
  }

  /** Turns `obj.prop` / `obj[key]` into the argument list `obj,"prop"` / `obj,key`, leaving it open. */
  const splitMember = (node: AnyNode, bound: number, assignFrom: number | null): void => {
    const { object, property } = node
    const tail = assignFrom === null ? '' : ','
    if (!node.computed) {
      const dot = skipTo(object.end)
      edits.replace(dot, assignFrom ?? node.end, `,${JSON.stringify(property.name)}${tail}`)
      push(object, bound)
      return
    }
    const open = skipTo(object.end)
    edits.replace(open, open + 1, ',')
    if (property.type === 'SequenceExpression') {
      edits.prefix(property.start, '(')
      edits.suffix(property.end, ')')
    }
    edits.replace(node.end - 1, assignFrom ?? node.end, tail)
    push(property, bound)
    push(object, bound)
  }

  const member = (node: AnyNode, bound: number, ctx: number, inNew: boolean): void => {
    const key = guardedKey(node)
    const passthrough = (): void => {
      if (node.computed) push(node.property, bound)
      push(node.object, bound, READ, inNew)
    }
    if (key === null) return passthrough()
    if (node.optional || (ctx !== TARGET && inOptionalChain(node))) {
      if (ctx === DELETE) return passthrough()
      if (node.computed) {
        edits.wrap(node.property, 'globalThis.__cb_key')
        push(node.property, bound)
      } else {
        edits.replace(node.property.start, node.property.end, `__cb_${key}`)
      }
      push(node.object, bound, READ, inNew)
      return
    }
    if (ctx === CALLEE || ctx === DELETE) return passthrough()
    const fn = ctx === TARGET ? 'globalThis.__cb_ref(' : 'globalThis.__cb_get('
    edits.prefix(node.start, inNew ? '(' + fn : fn)
    splitMember(node, bound, null)
    // splitMember replaced the closing token; close the call after it
    edits.suffix(node.end, (ctx === TARGET ? ').v' : ')') + (inNew ? ')' : ''))
  }

  const identifier = (node: AnyNode, bound: number, ctx: number, inNew: boolean): void => {
    const bit = NAME_BITS.get(node.name)
    if (bit === undefined || bound & bit || ctx === DECLARE || ctx === DELETE) return
    if (node.name === 'location') {
      edits.replace(
        node.start,
        node.end,
        ctx === TARGET ? 'globalThis.__cb_ref(globalThis,"location").v' : 'globalThis.__cb_loc'
      )
    } else if ((node.name === 'top' || node.name === 'parent') && ctx !== TARGET && !inNew) {
      edits.wrap(node, 'globalThis.__cb_frame')
    }
  }

  const assignment = (node: AnyNode, bound: number): void => {
    const { left, right, operator } = node
    if (operator === '=') {
      if (left.type === 'Identifier' && left.name === 'location' && !(bound & LOCATION)) {
        const eq = skipTo(left.end)
        edits.replace(node.start, afterSpace(eq + 1), 'globalThis.__cb_setLoc(')
        edits.suffix(node.end, ')')
        push(right, bound)
        return
      }
      if (left.type === 'MemberExpression' && guardedKey(left) !== null) {
        if (left.start > node.start) edits.replace(node.start, left.start, 'globalThis.__cb_set(')
        else edits.prefix(node.start, 'globalThis.__cb_set(')
        const eq = skipTo(left.end)
        splitMember(left, bound, afterSpace(eq + 1))
        edits.suffix(node.end, ')')
        push(right, bound)
        return
      }
      if (left.type === 'ObjectPattern' && needsWrap(left)) edits.wrap(right, 'globalThis.__cb_wrap')
    }
    push(right, bound)
    push(left, bound, TARGET)
  }

  const call = (node: AnyNode, bound: number, inNew: boolean): void => {
    const { callee } = node
    const args: AnyNode[] = node.arguments
    // postMessage target origins name the virtual site; mapped at the call site so event.source stays the caller
    const name = callee.type === 'Identifier' ? callee.name : !callee.computed ? callee.property?.name : null
    const origin = args[1]
    if (
      name === 'postMessage' &&
      origin &&
      origin.type !== 'SpreadElement' &&
      origin.type !== 'ArrayExpression' &&
      !(origin.type === 'Literal' && (origin.value === '*' || origin.value === '/'))
    ) {
      edits.wrap(origin, 'globalThis.__cb_origin')
    }
    if (isEvalCallee(callee, bound) && args[0] && args[0].type !== 'SpreadElement') {
      edits.wrap(args[0], 'globalThis.__cb_rw')
    }
    if (isFunctionCallee(callee, bound)) {
      edits.replace(callee.start, callee.end, 'globalThis.__cb_Function')
      pushAll(args, bound)
      return
    }
    if (isImportScriptsCallee(callee)) {
      edits.replace(callee.start, callee.end, 'globalThis.__cb_importScripts')
      for (const arg of args) {
        if (arg.type === 'Literal' && typeof arg.value === 'string') {
          const next = absoluteUrl(arg.value, moduleBase)
          if (/^https?:/i.test(next)) workerScripts.push(next)
          if (next !== arg.value) edits.replace(arg.start, arg.end, JSON.stringify(next))
        } else if (arg.type !== 'SpreadElement') {
          edits.wrap(arg, 'globalThis.__cb_url', `,${JSON.stringify(moduleBase)}`)
        }
      }
      pushAll(args, bound)
      return
    }
    if (callee.type === 'MemberExpression' && !callee.computed) {
      if (
        args.length >= 2 &&
        args.length <= 3 &&
        !node.optional &&
        !(bound & REFLECT) &&
        callee.object.name === 'Reflect' &&
        callee.property.name === 'get' &&
        args.every(a => a.type !== 'SpreadElement')
      ) {
        edits.replace(callee.start, callee.end, 'globalThis.__cb_get')
        pushAll(args, bound)
        return
      }
    }
    pushAll(args, bound)
    push(callee, bound, CALLEE, inNew)
  }

  const moduleSource = (source: AnyNode): void => {
    if (typeof source?.value !== 'string') return
    const next = /^(?:\.{0,2}\/|https?:)/i.test(source.value) ? absoluteUrl(source.value, moduleBase) : source.value
    imports.push(next)
    if (next !== source.value) edits.replace(source.start, source.end, JSON.stringify(next))
  }

  const func = (node: AnyNode, bound: number): void => {
    let inner = bound
    if (node.type === 'FunctionExpression' && node.id) inner |= NAME_BITS.get(node.id.name) ?? 0
    for (const p of node.params) inner |= patternBits(p)
    const body = node.body
    if (body.type === 'BlockStatement') {
      const bodyBound = inner | hoistedBits(body.body) | lexicalBits(body.body)
      pushAll(body.body, bodyBound)
    } else {
      push(body, inner)
    }
    pushAll(node.params, inner, DECLARE)
  }

  push(ast, 0)
  while (stack.length) {
    const { node, bound, ctx, inNew } = stack.pop()!
    switch (node.type) {
      case 'Identifier':
        identifier(node, bound, ctx, inNew)
        break
      case 'Literal':
      case 'ThisExpression':
      case 'Super':
      case 'PrivateIdentifier':
      case 'TemplateElement':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'EmptyStatement':
      case 'DebuggerStatement':
        break
      case 'MetaProperty':
        if (node.meta.name === 'import') edits.replace(node.start, node.end, `globalThis.__cb_meta(${JSON.stringify(moduleBase)})`)
        break
      case 'Program':
        pushAll(node.body, bound | hoistedBits(node.body) | lexicalBits(node.body))
        break
      case 'BlockStatement':
        pushAll(node.body, bound | lexicalBits(node.body))
        break
      case 'StaticBlock':
        pushAll(node.body, bound | hoistedBits(node.body) | lexicalBits(node.body))
        break
      case 'SwitchStatement': {
        const inner = bound | lexicalBits(node.cases.flatMap((c: AnyNode) => c.consequent))
        pushAll(node.cases, inner)
        push(node.discriminant, bound)
        break
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const head = node.type === 'ForStatement' ? node.init : node.left
        const inner = head?.type === 'VariableDeclaration' ? bound | lexicalBits([head]) : bound
        push(node.body, inner)
        if (node.type === 'ForStatement') {
          push(node.update, inner)
          push(node.test, inner)
          push(node.init, inner)
        } else {
          push(node.right, inner)
          push(node.left, inner, node.left.type === 'VariableDeclaration' ? READ : TARGET)
        }
        break
      }
      case 'CatchClause':
        push(node.body, bound | patternBits(node.param))
        push(node.param, bound | patternBits(node.param), DECLARE)
        break
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        func(node, bound)
        break
      case 'ClassDeclaration':
      case 'ClassExpression': {
        const inner = node.id ? bound | (NAME_BITS.get(node.id.name) ?? 0) : bound
        push(node.body, inner)
        push(node.superClass, inner)
        break
      }
      case 'ClassBody':
        pushAll(node.body, bound)
        break
      case 'MethodDefinition':
      case 'PropertyDefinition':
        push(node.value, bound)
        if (node.computed) push(node.key, bound)
        break
      case 'VariableDeclaration':
        pushAll(node.declarations, bound)
        break
      case 'VariableDeclarator':
        if (node.id.type === 'ObjectPattern' && node.init && needsWrap(node.id)) {
          edits.wrap(node.init, 'globalThis.__cb_wrap')
        }
        push(node.init, bound)
        push(node.id, bound, DECLARE)
        break
      case 'ObjectPattern':
      case 'ObjectExpression':
        pushAll(node.properties, bound, ctx)
        break
      case 'ArrayPattern':
        pushAll(node.elements, bound, ctx)
        break
      case 'RestElement':
        push(node.argument, bound, ctx)
        break
      case 'AssignmentPattern':
        push(node.right, bound)
        push(node.left, bound, ctx)
        break
      case 'Property': {
        if (node.shorthand) {
          const id = node.value.type === 'AssignmentPattern' ? node.value.left : node.value
          const bit = NAME_BITS.get(id.name)
          const rewritten =
            bit !== undefined &&
            !(bound & bit) &&
            (id.name === 'location'
              ? ctx !== DECLARE
              : (id.name === 'top' || id.name === 'parent') && ctx === READ)
          if (rewritten) edits.prefix(node.start, `${id.name}: `)
        } else if (node.computed) {
          push(node.key, bound)
        }
        push(node.value, bound, ctx)
        break
      }
      case 'MemberExpression':
        member(node, bound, ctx, inNew)
        break
      case 'AssignmentExpression':
        assignment(node, bound)
        break
      case 'UpdateExpression':
        push(node.argument, bound, TARGET)
        break
      case 'UnaryExpression':
        // `typeof parent` must stay legal where there is no such global (workers)
        if (node.operator === 'typeof' && (node.argument.name === 'top' || node.argument.name === 'parent')) break
        push(node.argument, bound, node.operator === 'delete' ? DELETE : READ)
        break
      case 'ChainExpression':
        push(node.expression, bound, ctx)
        break
      case 'CallExpression':
        call(node, bound, inNew)
        break
      case 'NewExpression':
        pushAll(node.arguments, bound)
        if (isFunctionCallee(node.callee, bound)) {
          // __cb_Function returns a function, so `new` still yields it
          edits.replace(node.callee.start, node.callee.end, 'globalThis.__cb_Function')
        } else {
          push(node.callee, bound, READ, true)
        }
        break
      case 'TaggedTemplateExpression':
        push(node.quasi, bound)
        push(node.tag, bound, CALLEE, inNew)
        break
      case 'ImportExpression':
        edits.replace(node.start, node.start + 6, 'globalThis.__cb_import')
        edits.wrap(node.source, 'globalThis.__cb_url', `,${JSON.stringify(moduleBase)}`)
        // Dynamic imports load when the page asks; listing them would send every later chunk now.
        push(node.options, bound)
        push(node.source, bound)
        break
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        moduleSource(node.source)
        break
      case 'ExportNamedDeclaration':
        if (node.source) moduleSource(node.source)
        else push(node.declaration, bound)
        break
      case 'ExportDefaultDeclaration':
        push(node.declaration, bound)
        break
      case 'LabeledStatement':
        push(node.body, bound)
        break
      default: {
        for (const key in node) {
          const value = (node as Record<string, unknown>)[key]
          if (value === null || typeof value !== 'object') continue
          if (Array.isArray(value)) {
            for (let i = value.length - 1; i >= 0; i--) {
              if (value[i] && typeof value[i].type === 'string') push(value[i], bound)
            }
          } else if (typeof (value as AnyNode).type === 'string') {
            push(value, bound)
          }
        }
      }
    }
  }

  return edits.size ? edits.apply() : null
}

export function rewriteJsDetailed(
  code: string,
  { baseUrl = 'https://example.invalid/', isModule = false }: RewriteJsOptions = {}
): RewriteJsResult {
  if (typeof code !== 'string' || !code.trim()) return { code, changed: false, parseFailed: false, imports: [] }
  const comments: Array<{ start: number; end: number; block: boolean; text: string }> = []
  const { ast, stackExceeded } = parseJs(code, isModule, comments)
  if (!ast) {
    const next = relaxWallFlags(fallbackRewrite(code).replace(/^[ \t]*\/\/[#@][ \t]*sourceMappingURL=.*$/gm, ''))
    return { code: next, changed: next !== code, parseFailed: true, imports: [], stackExceeded }
  }
  const imports: string[] = []
  const workerScripts: string[] = []
  const rewritten = transform(code, ast, baseUrl, imports, workerScripts) ?? code
  const next = relaxWallFlags(stripJsComments(rewritten, rewritten === code ? comments : parseComments(rewritten, isModule)))
  return { code: next, changed: next !== code, parseFailed: false, imports, ...(workerScripts.length ? { workerScripts } : {}) }
}

function parseComments(code: string, preferModule: boolean): Array<{ start: number; end: number; block: boolean; text: string }> {
  const comments: Array<{ start: number; end: number; block: boolean; text: string }> = []
  parseJs(code, preferModule, comments)
  return comments
}

/**
 * Rewrite JavaScript so unforgeable `location`, `top`, `parent`, `eval`, `Function`, and
 * `import()` route through the virtual runtime. Unparseable input still has obvious
 * `location` reads rewritten, and is reported as parseFailed.
 */
export function rewriteJs(code: string, options: RewriteJsOptions = {}): string {
  return rewriteJsDetailed(code, options).code
}
