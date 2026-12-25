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
  plus: 'M8 3v10M3 8h10', close: 'm4.5 4.5 7 7m0-7-7 7',
  sound: 'M3 6.5h2.5L9 3.5v9L5.5 9.5H3v-3Zm8.5-.5a3 3 0 0 1 0 4m1.8-6a5.5 5.5 0 0 1 0 8',
  mute: 'M3 6.5h2.5L9 3.5v9L5.5 9.5H3v-3Zm8.5 0 3.5 3.5m0-3.5-3.5 3.5',
  spotlight: 'M8 2v2m0 8v2M2 8h2m8 0h2M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  unlock: 'M5 7V5a3 3 0 0 1 5.8-1M4 7h8v6H4V7Z',
  draw: 'M11.5 2.5 13.5 4.5 5.5 12.5 2.5 13.5 3.5 10.5 11.5 2.5Z',
  pin: 'M9.5 2.5 13.5 6.5 11.5 8.5 9.5 7.5 6.5 10.5 7 12.5 5.5 11 2.5 13.5 5 10.5 3.5 9 5.5 9.5 8.5 6.5 7.5 4.5 9.5 2.5Z',
  blur: 'M3 5h10M3 8h10M3 11h10',
  mirror: 'M2 3h12v9H2V3Zm3 11h6',
  fit: 'M2 5V2h3m6 0h3v3m0 6v3h-3m-6 0H2v-3',
  bookmark: 'M4 2.5h8v11L8 10.8 4 13.5v-11Z',
  lens: 'M2.5 8s2.2-4 5.5-4 5.5 4 5.5 4-2.2 4-5.5 4-5.5-4-5.5-4Zm5.5 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  board: 'M2.5 3h4.5v4.5H2.5V3Zm6.5 0h4.5v4.5H9V3Zm-6.5 6.5h4.5V14H2.5V9.5Zm6.5 0h4.5V14H9V9.5Z',
  export: 'M8 2.5v7m0 0-2.8-2.8M8 9.5l2.8-2.8M3 12.5h10',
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
