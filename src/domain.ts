// SPDX-License-Identifier: MIT
// `@chronolog/browser/domain`: what an application spreads into its topic bindings to have a shared
// browser in its rooms.
import { BROWSER_REDUCER_SOURCE } from './reducer.js'

export const BROWSER_TOPIC = 'browser'
export const browserImports: Readonly<Record<string, string>> = Object.freeze({ 'app/browser': BROWSER_REDUCER_SOURCE })
export const browserTopics: Readonly<Record<string, { readonly module: string }>> = Object.freeze({ [BROWSER_TOPIC]: Object.freeze({ module: 'app/browser' }) })
