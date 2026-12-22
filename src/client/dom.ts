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
