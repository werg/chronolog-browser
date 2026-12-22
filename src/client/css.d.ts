declare module '*.css' {
  const css: string
  export default css
}
/** `src/page/runtime.ts`, compiled to one script (scripts/build-client.mjs). */
declare module 'cb:runtime' {
  const script: string
  export default script
}
declare module 'cb:reducer' {
  const reducer: {
    reduce(state: unknown, tx: { author: string; authorTimestampMs: number; payload: Record<string, unknown> }): { ok: boolean; code?: string; state?: unknown }
    query(state: unknown, request: unknown): unknown
  }
  export default reducer
}
