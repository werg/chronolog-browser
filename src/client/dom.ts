// SPDX-License-Identifier: MIT
/** Element builder. Everything untrusted goes through text nodes and attributes, never through HTML. */
export function h(tag: string, props: Record<string, unknown> = {}, ...children: Array<Node | string | null>): HTMLElement {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v as EventListener)
    else if (k === 'class') el.className = String(v)
    else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : String(v))
  }
  el.append(...children.filter((c): c is Node | string => c !== null))
  return el
}

const ICONS = {
  back: 'M10 3 5 8l5 5', forward: 'm6 3 5 5-5 5', reload: 'M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3', people: 'M6 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm-4.5 5a4.5 4.5 0 0 1 9 0M10.5 3.2a2.5 2.5 0 0 1 0 4.6m1.5 1.9a4.5 4.5 0 0 1 2.5 3.3',
  solo: 'M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm-4.5 5a4.5 4.5 0 0 1 9 0', recordings: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Zm-1.500-8.500v5l4-2.500-4-2.500Z', stop: 'm4 4 8 8m0-8-8 8',
  gather: 'M8 5.500v5M5.500 8h5M2 5V2h3m6 0h3v3m0 6v3h-3m-6 0H2v-3', follow: 'M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8ZM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  hand: 'M5 8V4a1 1 0 0 1 2 0v3-4.500a1 1 0 0 1 2 0V7 3.500a1 1 0 0 1 2 0V9c0 3-1.500 5-4 5-2 0-3-1-4-3L2 9.500a1 1 0 0 1 1.700-1L5 10', pointer: 'm3 2 4 11 1.700-4.300L13 7 3 2Z', share: 'M2 3h12v8H2V3Zm4 11h4M8 5.500v3M6.500 7 8 5.500 9.500 7',
}
export type IconName = keyof typeof ICONS

export function icon(name: IconName): SVGElement {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  svg.append(document.createElementNS(NS, 'path'))
  svg.firstElementChild!.setAttribute('d', ICONS[name])
  return svg
}
