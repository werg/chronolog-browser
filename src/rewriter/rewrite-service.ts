// SPDX-License-Identifier: MIT
// Rewrites scripts off the main thread, so that a large bundle does not hold up everyone's input.
import { Worker } from 'node:worker_threads'
import { fallbackRewrite, type RewriteJsOptions, type RewriteJsResult } from './js-rewriter.js'
import { relaxWallFlags } from './ux.js'

/** Replaced with bundled worker source in single-file companion bundles (such as `tendril`). */
declare const __CB_WORKER_CODE__: string | undefined

/** Parsing takes about 75 times a script's size in memory. Larger ones are only searched for the page's address. Apps of 10 MB exist. */
export const MAX_REWRITE_CHARS = 30_000_000

interface Waiting { resolve(result: RewriteJsResult): void; fallback: RewriteJsResult }

export class RewriteService {
  private readonly workers: Array<{ worker: Worker; jobs: Map<number, Waiting> }> = []
  private nextId = 1
  private closed = false

  constructor(private readonly size = 2, private readonly unminify = false) {}

  /** `changes`: also what was done to it. */
  rewrite(code: string, options: RewriteJsOptions, changes = false): Promise<RewriteJsResult> {
    const relaxed = relaxWallFlags(code)
    const fallback: RewriteJsResult = { code: relaxed, changed: relaxed !== code, parseFailed: true, imports: [] }
    if (this.closed) return Promise.resolve(fallback)
    if (code.length > MAX_REWRITE_CHARS) return Promise.resolve({ ...fallback, code: fallbackRewrite(relaxed), changed: true })
    if (this.workers.length < this.size) this.start()
    const lane = this.workers.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a))
    return new Promise(resolve => {
      const id = this.nextId++
      lane.jobs.set(id, { resolve, fallback })
      // Referenced only while a job is out, so an idle worker never keeps the process alive.
      lane.worker.ref()
      lane.worker.postMessage({ id, code, options, unminify: this.unminify, changes: changes && !this.unminify })
    })
  }

  private start(): void {
    const inline = typeof __CB_WORKER_CODE__ === 'string' && __CB_WORKER_CODE__.length > 0
    const worker = inline
      ? new Worker(__CB_WORKER_CODE__, { eval: true, resourceLimits: { stackSizeMb: 32, maxOldGenerationSizeMb: 4096 } })
      : new Worker(new URL('./rewrite-worker.js', import.meta.url), { resourceLimits: { stackSizeMb: 32, maxOldGenerationSizeMb: 4096 } })
    const lane = { worker, jobs: new Map<number, Waiting>() }
    this.workers.push(lane)
    worker.unref()
    worker.on('message', ({ id, result }: { id: number; result: RewriteJsResult }) => {
      lane.jobs.get(id)?.resolve(result)
      lane.jobs.delete(id)
      if (!lane.jobs.size) worker.unref()
    })
    const failed = (): void => {
      const at = this.workers.indexOf(lane)
      if (at !== -1) this.workers.splice(at, 1)
      for (const { resolve, fallback } of lane.jobs.values()) resolve(fallback)
      lane.jobs.clear()
    }
    worker.on('error', failed)
    worker.on('exit', failed)
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.all(this.workers.map(({ worker }) => worker.terminate()))
  }
}
