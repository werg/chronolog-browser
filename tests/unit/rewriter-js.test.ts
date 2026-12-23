// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import * as acorn from 'acorn'
import { rewriteJs, rewriteJsDetailed } from '../../src/rewriter/js-rewriter.js'

const BASE = 'https://social.example/app/main.js'

// Trivial stand-ins for the preload runtime: identity semantics on a plain global
const STUBS = `
  globalThis.self = globalThis; globalThis.window = globalThis;
  if (!('location' in globalThis)) globalThis.location = { href: 'h', hash: '', toString() { return this.href }, assign(v) { this.href = v } };
  if (!('top' in globalThis)) globalThis.top = globalThis;
  if (!('parent' in globalThis)) globalThis.parent = globalThis;
  Object.defineProperty(globalThis, '__cb_loc', { configurable: true, get() { return globalThis.location }, set(v) { globalThis.location = v } });
  globalThis.__cb_setLoc = v => { globalThis.location = v; return v };
  globalThis.__cb_get = (o, k) => o[k];
  globalThis.__cb_set = (o, k, v) => { o[k] = v; return v };
  globalThis.__cb_ref = (o, k) => ({ get v() { return o[k] }, set v(x) { o[k] = x } });
  globalThis.__cb_key = k => k === 'location' || k === 'top' || k === 'parent' ? '__cb_' + k : k;
  for (const n of ['location', 'top', 'parent']) {
    Object.defineProperty(Object.prototype, '__cb_' + n, { configurable: true, get() { return this[n] }, set(v) { this[n] = v } });
  }
  globalThis.__cb_self = globalThis;
  globalThis.__cb_wrap = o => o;
  globalThis.__cb_rw = c => c;
  globalThis.__cb_Function = function (...a) { return Function(...a) };
  globalThis.__cb_url = u => u;
  globalThis.__cb_frame = v => v;
  globalThis.__cb_origin = v => v;
  globalThis.__cb_importScripts = () => {};
`

function evaluate(code: string): string {
  const context = vm.createContext({})
  vm.runInContext(STUBS, context)
  try {
    const value: unknown = vm.runInContext(code, context)
    const location: unknown = vm.runInContext('String(globalThis.location)', context)
    return JSON.stringify({ value, location })
  } catch (error) {
    return `throw ${(error as Error).constructor.name}`
  }
}

function assertParses(code: string): void {
  try {
    acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' })
  } catch {
    acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
  }
}

const SNIPPETS: string[] = [
  // compound, logical and update targets
  `var a = {x: 1}, k = 'x'; a[k] += 1; a[k] -= 0; a[k] **= 3; a[k] >>>= 0; a[k]`,
  `var a = {}, k = 'x'; a[k] ??= 5; a[k] ||= 6; a[k] &&= 7; a[k]`,
  `var a = {x: 1}, k = 'x'; [a[k]++, ++a[k], a[k]--, --a[k], a[k]]`,
  `var n = 0, a = [1, 2]; a[n++] += 10; [n, a]`,
  `var x; var log = []; try { x[log.push('key')] += log.push('rhs') } catch (e) { log.push(e.constructor.name) } log`,
  `var x = null; x[0 + 'a']`,
  `var x; x.location`,
  `var x = null; x.parent = 1`,
  `var o = {location: 'a'}; o.location += 'b'; o.location ||= 'c'; o.location`,
  // destructuring and loop targets
  `var a = [1, 2], i = 0, j = 1; [a[i], a[j]] = [a[j], a[i]]; a`,
  `var a = {}, k = 'p'; ({x: a[k]} = {x: 4}); [a[k]] = [a[k] + 1]; a`,
  `var a = {}, k = 'p'; ({x: a[k] = 9, ...a[k + 'r']} = {y: 1}); a`,
  `var a = {}, k = 'p', s = []; for (a[k] of [1, 2]) s.push(a.p); s`,
  `var o = {}, s = []; for (o.location in {q: 1, r: 2}) s.push(o.location); s`,
  `var a = {}, k = 'p'; for(a[k]of[3]);a.p`,
  // bare location targets
  `location += '#x'; String(location)`,
  `window.location += 'x'; String(window.location)`,
  `[location] = ['z']; location`,
  `({a: location} = {a: 'q'}); location`,
  `({location} = {location: 'r'}); location`,
  `({location = 'd'} = {}); location`,
  `for (location of ['m', 'n']) {} location`,
  `(location) = 'p'; location`,
  `location ||= 'no'; String(location)`,
  `(window.location) = 'w'; location`,
  `typeof location + typeof parent + typeof nothingHere`,
  // super and private names
  `class A { get location() { return 'A' } m(k) { return k } } class B extends A { f(k) { return [super.location, super['loc' + 'ation'], super[k]('z')] } } new B().f('m')`,
  `var o = { __proto__: { p: 1 }, f(k) { super[k] += 1; return this.p } }; o.f('p')`,
  `class C { #location = 3; static g(c, k) { return [c.#location, c?.#location, #location in c, c[k]] } } C.g(new C(), 'q')`,
  // optional chaining
  `var a = null, n = 0; [a?.[n++], a?.location, a?.location.href, a?.b[n++], a?.[n++].c.d, a?.b.location, a?.location.assign(n++), n]`,
  `var a = {b: {location: 'L', top: 'T'}}, k = 'b'; [a?.[k].location, a?.b?.top, a?.[k]?.['loc' + 'ation'], a.b?.location, (a?.b).location]`,
  `var o = {v: 1, f() { return this.v }}, k = 'f'; [o?.[k](), o?.[k]?.(), o[k]?.(), o?.f()]`,
  `var w; [window?.location.href, w?.location]`,
  `var a; (a?.b).location`,
  // defaults, classes and bindings
  `function f(a = location.href) { return a } f()`,
  `((a = window.location.href, {b = location} = {}) => [a, String(b)])()`,
  `class K { u = location.href; static s = window.location.href; [location.href + 1]() { return 1 } } [new K().u, K.s, new K().h1()]`,
  `class P { constructor() { this.p = 1 } } class Q extends (location && P) {} new Q().p`,
  `function f(location) { return location } f('mine')`,
  `function f() { if (1) { for (;;) { try { var location = 'v' } catch {} break } } return location } f()`,
  `function f() { switch (1) { case 1: var location = 's' } return location } f()`,
  `function f(x) { switch (x) { case 0: let location = 'c'; return location; case 1: location = 'd'; return location } } f(1)`,
  `var r = []; for (let location = 0; location < 2; location++) r.push(location); for (const location of [7]) r.push(location); [r, location.href]`,
  `var C = class location { static n() { return location.name } }; [C.n(), location.href]`,
  `try { throw 1 } catch (location) { location += 1; var z = location } [z, location.href]`,
  `var f = function location(n) { return n ? typeof location : 0 }; [f(1), location.href]`,
  `{ let location = 'inner'; location += '!'; } location.href`,
  `location: for (;;) { break location } var o = {location: 1, 'top': 2}; [o.location, o['top']]`,
  `var o = {location}; String(o.location)`,
  // calls keep this
  `var o = {v: 3, location() { return this.v }, f() { return this.v }}, k = 'f'; [o[k](), o.location(), o[k]\`\`, o.location\`\`]`,
  `var a = {b: 1}, k = 'b'; [delete a[k], delete a.location, delete a?.[k], a]`,
  `function F() { this.v = 1 } var a = {F, location: {F}}, k = 'F'; [new a[k]().v, new a[k].prototype.constructor().v, new a.location.F().v, new(a[k])().v, new a[k]]`,
  `[new Function('return 1')(), Function('a', 'return a')(2), eval('1+1'), eval(('3', '4'))]`,
  `var a = {'1,2': 'no', 2: 'yes'}; a[1, 2]`,
  `var k = 'x', a = {x: 0}; a[(k)] = (1, 2); (a[k]) = a[k] + 1; (a)[k] += 1; a`,
  `var a = {b: {}}, k = 'b', j = 'c'; a[k][j] = a[k].location = 5; a`,
  // ASI and tight tokens
  `var k = 0\nfunction f(){return[1,2][k]}\nvar g = () => {return(location).href}\n;[f(), g()]`,
  `var a = {p: 'q'}, k = 'p'\nvar s = a[k]in{q: 1}\nif(s)a[k]+=1\nelse a[k] = 0\nvoid[a][0][k]\n;[s, a]`,
  `var a = 1\nlocation.href\nvar b = a\n;[b]\nlocation = 'asi'\n;(location) = 'asi2'\nwindow.location = 'asi3'; location`,
  `var x = {y:1}, k='y'; do x[k]++; while (x[k] < 3) x[k] = x[k]/**/ /* ( */; x`,
  `var t = (s, v) => v; var k = 'a', o = {a: 1}; t\`\${o[k]}\``,
  `Reflect.get(window, 'loc' + 'ation').href + Reflect.get((window), ('location')).href`,
]

function compiles(code: string): boolean {
  try {
    new vm.Script(code)
    return true
  } catch {
    return false
  }
}

test('rewritten snippets re-parse and behave like the originals', () => {
  for (const source of SNIPPETS) {
    const out = rewriteJs(source, { baseUrl: BASE })
    assert.doesNotThrow(() => assertParses(out), `unparseable output for ${source}\n${out}`)
    assert.equal(evaluate(out), evaluate(source), `behaviour differs for ${source}\n${out}`)
  }
})

test('member assignment targets stay assignable and virtualized', () => {
  assert.equal(rewriteJs('window.location += "x"'), '__cb_ref(window,"location").v += "x"')
  assert.equal(rewriteJs('location += "#x"'), '__cb_ref(__cb_self,"location").v += "#x"')
  assert.match(rewriteJs('a[k] ??= 1'), /^__cb_ref\(a,k\)\.v \?\?= 1$/)
  assert.equal(rewriteJs('super.x; class A extends B { f(k) { return super[k] + super.location } }').includes('__cb_'), false)
  assert.equal(rewriteJs('window?.location'), 'window?.__cb_location')
  assert.equal(rewriteJs('a?.[k]'), 'a?.[__cb_key(k)]')
})

test('bindings, labels, keys and exports are left alone', () => {
  for (const source of [
    'import { location } from "react"; location.href',
    'import location from "react"; export { location }',
    'export function location() {} location()',
    'location: while (1) continue location',
    'var o = { location: 1, location() {} }; class A { location() {} static location = 1 }',
    'for (let location of x) location.href',
    'switch (x) { case 1: const location = 1; break; default: location.href }',
  ]) {
    assert.equal(rewriteJs(source, { baseUrl: BASE, isModule: true }), source)
  }
})

test('module specifiers become absolute, and imports are listed', () => {
  const { code, imports } = rewriteJsDetailed(
    `import a from './a.js' with { type: 'json' }
export * as ns from "../b.js"
import React from 'react'
const d = await import('./d.js')
const u = import.meta.url`,
    { baseUrl: BASE, isModule: true }
  )
  assert.ok(code.includes(`from "https://social.example/app/a.js" with { type: 'json' }`), code)
  assert.ok(code.includes(`from "https://social.example/b.js"`), code)
  assert.ok(code.includes(`from 'react'`), code)
  assert.ok(code.includes(`__cb_import(__cb_url('./d.js',"${BASE}"))`), code)
  assert.ok(code.includes(`__cb_meta("${BASE}").url`), code)
  assert.deepEqual(imports, ['https://social.example/app/a.js', 'https://social.example/b.js', 'react'])
  assertParses(code)
})

test('eval and Function stay virtual when they are reached through the global object', () => {
  assert.equal(rewriteJs('window.eval("location.href")'), 'window.eval(__cb_rw("location.href"))')
  assert.equal(rewriteJs('window["eval"]("location.href")'), 'window["eval"](__cb_rw("location.href"))')
  assert.equal(rewriteJs('(0, eval)("location.href")'), '(0, eval)(__cb_rw("location.href"))')
  assert.equal(rewriteJs('new window.Function("return location.href")'), 'new __cb_Function("return location.href")')
  assert.equal(rewriteJs('globalThis.Function("return 1")'), '__cb_Function("return 1")')
  assert.equal(rewriteJs('Reflect.get(window, "location", window)'), '__cb_get(window, "location", window)')
  const worker = rewriteJsDetailed('importScripts("/lib.js")', { baseUrl: BASE })
  assert.equal(worker.code, '__cb_importScripts("https://social.example/lib.js")')
  assert.deepEqual(worker.workerScripts, ['https://social.example/lib.js'])
})

test('postMessage target origins and bare top/parent are routed through the runtime', () => {
  assert.equal(
    rewriteJs('w.postMessage(m, location.origin); w.postMessage(m, "*"); w.postMessage(m, [buf])'),
    'w.postMessage(m, __cb_origin(__cb_loc.origin)); w.postMessage(m, "*"); w.postMessage(m, [buf])'
  )
  assert.equal(rewriteJs('postMessage(m, o)'), 'postMessage(m, __cb_origin(o))')
  assert.equal(rewriteJs('if (top !== self) parent.postMessage(1)'), 'if (__cb_frame(top) !== self) __cb_frame(parent).postMessage(1)')
  assert.equal(rewriteJs('function f(parent) { return parent.id }'), 'function f(parent) { return parent.id }')
})

test('very long chains do not overflow the stack', () => {
  const terms = Array.from({ length: 20000 }, (_, i) => `v${i}`)
  for (const source of [
    `x = ${terms.join(' + ')} + location.href`,
    `x = ${terms.join(' && ')} && window.location`,
    `x = a${'.b'.repeat(20000)}[k]`,
    `x = a${'?.b'.repeat(20000)}[k]`,
    `x = a${'[k]'.repeat(20000)}`,
    `x = a${'.then(location)'.repeat(20000)}`,
    `x = [${terms.join(',')}], location`,
  ]) {
    const result = rewriteJsDetailed(source)
    assert.equal(result.parseFailed, false, source.slice(0, 40))
    assert.equal(result.changed, true)
    // V8 itself cannot compile some of these shapes at this length
    if (compiles(source)) assert.equal(compiles(result.code), true, source.slice(0, 40))
  }
  const sum = `var v = 1, location = 2; ${Array(20000).fill('v').join('+')} + location`
  assert.equal(rewriteJsDetailed(sum).changed, false)
})

test('comments leave the rewritten script, and strings that look like comments stay', () => {
  assert.equal(rewriteJs('const a = 1 /* keep apart */ + 2 // tail\n'), 'const a = 1   + 2 \n')
  assert.equal(rewriteJs('const a = "/* not a comment */"'), 'const a = "/* not a comment */"')
  assert.equal(rewriteJs('const a = /\\/\\/x/'), 'const a = /\\/\\/x/')
  assert.equal(rewriteJs('return/*x*/1'), 'return 1')
  const mapped = rewriteJs('const a = 1\n//# sourceMappingURL=a.js.map\n')
  assert.equal(mapped.includes('sourceMappingURL'), false, mapped)
})

test('unchanged input stays as it is; unparseable input is still reported', () => {
  const clean = 'const a = 1 + 2'
  assert.deepEqual(rewriteJsDetailed(clean), { code: clean, changed: false, parseFailed: false, imports: [] })
  const broken = 'location.href = ('
  const result = rewriteJsDetailed(broken)
  assert.equal(result.code, '__cb_loc.href = (')
  assert.equal(result.parseFailed, true)
  assert.equal(result.changed, true)
  assert.equal(rewriteJs(broken), result.code)
  const nonsense = '@@@'
  assert.equal(rewriteJsDetailed(nonsense).parseFailed, true)
})

test('a site may replace globalThis, window or self, and the rewritten script still finds its way', () => {
  for (const code of ['window.location.href', 'location.reload()', 'a[k] = 1', 'x?.[k]', 'new Function("return 1")', 'const { location: l } = window']) assert.doesNotMatch(rewriteJs(code), /globalThis/, code)
})
