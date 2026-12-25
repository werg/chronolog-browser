// SPDX-License-Identifier: MIT
import { createRequire } from 'node:module'
import { parentPort } from 'node:worker_threads'
import { changesOf } from '../shared/changes.js'
import { rewriteJsDetailed, type RewriteJsOptions } from './js-rewriter.js'

export interface RewriteJob {
  id: number
  code: string
  options: RewriteJsOptions
  unminify?: boolean
  changes?: boolean
}

let unminifyJs: ((code: string) => string) | null = null

/** Loaded only for the readable path, so the fast path never pulls Babel into the worker. */
function readable(code: string): string {
  if (!unminifyJs) {
    const req = typeof require === 'function' ? require : createRequire(import.meta.url)
    unminifyJs = (req('./unminify.js') as { unminifyJs(code: string): string }).unminifyJs
  }
  return unminifyJs(code)
}

parentPort?.on('message', ({ id, code, options, unminify, changes }: RewriteJob) => {
  let prepared = code
  if (unminify) {
    try { prepared = readable(code) } catch { prepared = code }
  }
  const result = rewriteJsDetailed(prepared, options)
  parentPort!.postMessage({ id, result: changes ? { ...result, changes: changesOf(code, result.code) } : result })
})
