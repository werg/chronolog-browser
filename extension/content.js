// SPDX-License-Identifier: MIT
// Captures a clean, privacy-redacted DOM snapshot of the user's real authenticated browser tab,
// bypassing automation detection and using the user's existing logins.
(() => {
  const SECRET = 'input[type="password" i],[autocomplete*="cc-" i],[autocomplete*="-password" i],[autocomplete="one-time-code" i],[data-chronolog-redact],[data-sensitive]'
  const clone = document.documentElement.cloneNode(true)
  clone.querySelectorAll('script, noscript, iframe[src*="doubleclick"], iframe[src*="googlesyndication"]').forEach(n => n.remove())
  const origInputs = document.querySelectorAll('input, textarea, select')
  const cloneInputs = clone.querySelectorAll('input, textarea, select')
  origInputs.forEach((orig, i) => {
    const copy = cloneInputs[i]
    if (!copy || orig.closest(SECRET)) {
      if (copy && copy.hasAttribute('value')) copy.setAttribute('value', '')
      return
    }
    if (orig instanceof HTMLInputElement) {
      if (orig.type === 'checkbox' || orig.type === 'radio') {
        if (orig.checked) copy.setAttribute('checked', '')
        else copy.removeAttribute('checked')
      } else copy.setAttribute('value', orig.value)
    } else if (orig instanceof HTMLTextAreaElement) {
      copy.textContent = orig.value
    } else if (orig instanceof HTMLSelectElement) {
      Array.from(orig.options).forEach((opt, j) => {
        const cOpt = copy.options?.[j]
        if (!cOpt) return
        if (opt.selected) cOpt.setAttribute('selected', '')
        else cOpt.removeAttribute('selected')
      })
    }
  })
  return {
    url: location.href,
    title: document.title,
    html: '<!doctype html>' + clone.outerHTML,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  }
})()
