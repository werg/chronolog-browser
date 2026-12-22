// SPDX-License-Identifier: MIT
import { createRequire } from 'node:module'
import { parentPort } from 'node:worker_threads'
import { rewriteJsDetailed, type RewriteJsOptions } from './js-rewriter.js'

export interface RewriteJob {
  id: number
  code: string
  options: RewriteJsOptions
  unminify?: boolean
}

let unminifyJs: ((code: string) => string) | null = null

/** Loaded only for the readable path, so the fast path never pulls Babel into the worker. */
function readable(code: string): string {
  if (!unminifyJs) unminifyJs = (createRequire(import.meta.url)('./unminify.js') as { unminifyJs(code: string): string }).unminifyJs
  return unminifyJs(code)
}

parentPort?.on('message', ({ id, code, options, unminify }: RewriteJob) => {
  let prepared = code
  if (unminify) {
    try { prepared = readable(code) } catch { prepared = code }
  }
  parentPort!.postMessage({ id, result: rewriteJsDetailed(prepared, options) })
})
