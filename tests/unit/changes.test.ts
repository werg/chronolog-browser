// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { applyChanges, changesOf } from '../../src/shared/changes.js'
import { rewriteCss } from '../../src/rewriter/css-rewriter.js'
import { rewriteJs } from '../../src/rewriter/js-rewriter.js'

test('the original and the changes make the rewritten file, and the changes are small', () => {
  const script = Array.from({ length: 800 }, (_, i) => `/* part ${i} */function f${i}(a){if(window.location.href==="x${i}")return top.location;return document.location.pathname+a.b[${i}]}`).join(';')
  const style = `/*${'a licence '.repeat(3_000)}*/` + Array.from({ length: 500 }, (_, i) => `.a${i}{color:red;margin:0 ${i}px;padding:4px 8px;font-weight:600;line-height:1.${i};display:flex}.b${i}{background:url(img/${i}.png)}`).join('')
  for (const [before, after] of [[script, rewriteJs(script)], [style, rewriteCss(style, { baseUrl: 'https://a.test/b/' })]]) {
    assert.notEqual(after, before)
    const changes = changesOf(before, after)!
    assert.equal(applyChanges(before, changes), after)
    const [small, whole] = [JSON.stringify(changes), after].map(text => gzipSync(text).length)
    assert.ok(small < whole * 0.8, `${small} of ${whole}`)
  }
  for (const [before, after] of [['', 'a'], ['a', ''], ['abc', 'abc'], ['\u{1F600}x', 'y\u{1F600}x'], ['abc', 'abcd']]) assert.equal(applyChanges(before, changesOf(before, after)!), after)
  assert.equal(changesOf('a'.repeat(9_000), 'b'.repeat(9_000)), null, 'nothing in common')
})
