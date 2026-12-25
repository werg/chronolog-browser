// SPDX-License-Identifier: MIT
// Bidirectional postMessage relay between Chronolog / Tendril room tabs and the
// extension background service worker, plus on-demand one-shot snapshot support
// for Tendril Companion mirror mode.
(() => {
  if (window.__cbRoomRelayInstalled) return
  window.__cbRoomRelayInstalled = true

  const SECRET_SELECTOR =
    'input[type="password" i],[autocomplete*="cc-" i],[autocomplete*="-password" i],[autocomplete="one-time-code" i],[data-chronolog-redact],[data-sensitive]'

  let roomState = {
    ready: false,
    roomId: '',
    roomUrl: '',
    title: '',
  }

  function safeSendRuntimeMessage(payload, cb) {
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          if (cb) cb(null, chrome.runtime.lastError.message)
          return
        }
        if (cb) cb(response, null)
      })
    } catch (err) {
      if (cb) cb(null, err?.message || 'runtime-unavailable')
    }
  }

  function announceExtensionProbe() {
    try {
      window.postMessage({ __cb_ext_host: true, type: 'probe' }, '*')
    } catch {
      // Ignore cross-realm errors.
    }
  }

  function captureOneShotSnapshot() {
    const clone = document.documentElement.cloneNode(true)
    clone
      .querySelectorAll('script, noscript, iframe[src*="doubleclick"], iframe[src*="googlesyndication"]')
      .forEach((n) => n.remove())
    const origInputs = document.querySelectorAll('input, textarea, select')
    const cloneInputs = clone.querySelectorAll('input, textarea, select')
    origInputs.forEach((orig, i) => {
      const copy = cloneInputs[i]
      if (!copy || orig.closest(SECRET_SELECTOR)) {
        if (copy && copy.hasAttribute('value')) copy.setAttribute('value', '')
        return
      }
      if (orig instanceof HTMLInputElement) {
        if (orig.type === 'checkbox' || orig.type === 'radio') {
          if (orig.checked) copy.setAttribute('checked', '')
          else copy.removeAttribute('checked')
        } else if (orig.type !== 'file') {
          copy.setAttribute('value', orig.value)
        }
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
  }

  // Listen for messages posted by a Chronolog shared browser room tab.
  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (!data || typeof data !== 'object') return

    // 1. Chronolog room tab signals readiness to receive direct extension-hosted snapshots.
    if (data.__cb_room_ready === true) {
      roomState = {
        ready: true,
        roomId: typeof data.roomId === 'string' ? data.roomId : '',
        roomUrl: typeof data.roomUrl === 'string' && data.roomUrl ? data.roomUrl : location.href,
        title: typeof data.title === 'string' && data.title ? data.title : document.title || location.href,
      }
      safeSendRuntimeMessage({
        type: 'cb-room-tab-ready',
        roomId: roomState.roomId,
        roomUrl: roomState.roomUrl,
        title: roomState.title,
      })
      try {
        window.postMessage(
          {
            __cb_ext_host: true,
            type: 'ack',
            connected: true,
          },
          '*',
        )
      } catch {
        // Ignore postMessage failure.
      }
      return
    }

    // 2. Chronolog room tab forwards a remote guest input to the hosted tab.
    if (data.__cb_ext_host_input === true && data.input && typeof data.input === 'object') {
      safeSendRuntimeMessage({
        type: 'cb-room-to-ext-input',
        sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
        input: data.input,
      })
      return
    }

    // 3. Optional room tab control commands (stop hosting / request fresh snapshot).
    if (data.__cb_ext_host_control === true && typeof data.action === 'string') {
      safeSendRuntimeMessage({
        type: 'cb-room-to-ext-control',
        sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
        action: data.action,
      })
    }
  })

  // Listen for relay messages from background.js and popup.js.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false

    if (msg.type === 'cb-ext-host-to-room') {
      const eventType = msg.eventType || 'snapshot'
      const payload =
        eventType === 'snapshot'
          ? {
              __cb_ext_host: true,
              type: 'snapshot',
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              snapshot: msg.snapshot,
            }
          : {
              __cb_ext_host: true,
              type: eventType,
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              ...(msg.hostUrl ? { hostUrl: msg.hostUrl } : {}),
              ...(msg.hostTitle ? { hostTitle: msg.hostTitle } : {}),
              ...(msg.reason ? { reason: msg.reason } : {}),
            }
      try {
        window.postMessage(payload, '*')
        sendResponse({ ok: true })
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'postMessage-failed' })
      }
      return false
    }

    if (msg.type === 'cb-room-probe') {
      announceExtensionProbe()
      sendResponse({
        ok: true,
        isRoom: roomState.ready,
        roomId: roomState.roomId,
        roomUrl: roomState.roomUrl || location.href,
        title: roomState.title || document.title || location.href,
      })
      return false
    }

    if (msg.type === 'cb-oneshot-snapshot') {
      try {
        sendResponse({ ok: true, snapshot: captureOneShotSnapshot() })
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'snapshot-failed' })
      }
      return false
    }

    return false
  })

  // Probe once DOM is ready in case the room viewer initialized before content.js attached.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announceExtensionProbe, { once: true })
  } else {
    announceExtensionProbe()
  }
})()
