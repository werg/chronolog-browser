// SPDX-License-Identifier: MIT
/** The absolute address of `raw` on the page at `base`; anything but http(s) stays as it is. */
export function absoluteUrl(raw: string, base: string | URL): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('#') || /^(?!https?:)[a-z][a-z0-9+.-]*:/i.test(trimmed)) return raw
  try {
    return new URL(trimmed, base).href
  } catch {
    return raw
  }
}
