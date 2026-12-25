// SPDX-License-Identifier: MIT
// MV3 Service Worker managing Extension-Native Tab Hosting sessions (zero Playwright).

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:47891'
const DEFAULT_POLL_MS = 300
const ERROR_BACKOFF_MS = 1500
const BADGE_COLOR_LIVE = '#1e9e5a'

/**
 * Active extension-hosted sessions keyed by tabId.
 * Each entry:
 * {
 *   tabId, sessionId, bridgeUrl, token, roomUrl,
 *   startedAt, snapshotsSent, lastSnapshotAt, lastHash,
 *   lastInputSeq, pollIntervalMs, pollTimer,
 *   bridgeConnected, allowRemoteSecretTyping, lastError,
 *   stopped
 * }
 */
const sessions = new Map()

function normalizeBridgeUrl(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return DEFAULT_BRIDGE_URL
  return trimmed.replace(/\/+$/, '')
}

function buildHeaders(token, withJson = false) {
  const headers = {}
  if (withJson) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

function makeLocalSessionId(tabId) {
  const rand = Math.random().toString(36).slice(2, 10)
  return `ext-local-${tabId}-${rand}`
}

function publicSessionView(session) {
  if (!session) return null
  return {
    tabId: session.tabId,
    sessionId: session.sessionId,
    bridgeUrl: session.bridgeUrl,
    roomUrl: session.roomUrl || '',
    startedAt: session.startedAt,
    snapshotsSent: session.snapshotsSent,
    lastSnapshotAt: session.lastSnapshotAt || null,
    bridgeConnected: Boolean(session.bridgeConnected),
    lastError: session.lastError || '',
  }
}

async function setLiveBadge(tabId, active) {
  try {
    await chrome.action.setBadgeText({ tabId, text: active ? 'LIVE' : '' })
    if (active) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR_LIVE })
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' })
      }
    }
  } catch {
    // Tab may already be closed.
  }
}

async function ensureHostCaptureInjected(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['host-capture.js'],
  })
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
      } else {
        resolve(response)
      }
    })
  })
}

async function registerWithBridge(session, tabMeta) {
  const url = `${session.bridgeUrl}/v1/ext-host/session`
  const res = await fetch(url, {
    method: 'POST',
    headers: buildHeaders(session.token, true),
    body: JSON.stringify({
      tabId: session.tabId,
      url: tabMeta.url || '',
      title: tabMeta.title || '',
      viewport: tabMeta.viewport || null,
      mode: 'extension-native',
    }),
    signal: AbortSignal.timeout(4000),
  })
  if (!res.ok) {
    throw new Error(`Bridge session failed (${res.status})`)
  }
  const data = await res.json().catch(() => ({}))
  session.sessionId = data.sessionId || session.sessionId || makeLocalSessionId(session.tabId)
  if (data.roomUrl) session.roomUrl = String(data.roomUrl)
  if (data.token) session.token = String(data.token)
  if (typeof data.pollIntervalMs === 'number' && data.pollIntervalMs >= 100) {
    session.pollIntervalMs = Math.min(data.pollIntervalMs, 5000)
  }
  session.bridgeConnected = true
  session.lastError = ''
  return data
}

async function forwardSnapshot(session, snapshot) {
  if (session.stopped) return
  session.snapshotsSent += 1
  session.lastSnapshotAt = Date.now()
  session.lastHash = snapshot.hash || null

  if (!session.bridgeConnected) {
    // Try registering with the bridge if it became available since session start.
    try {
      await registerWithBridge(session, {
        url: snapshot.url,
        title: snapshot.title,
        viewport: snapshot.viewport,
      })
      scheduleInputPoll(session, 50)
    } catch (err) {
      session.lastError = `Local mirror only (${err.message})`
      return
    }
  }

  try {
    const res = await fetch(`${session.bridgeUrl}/v1/ext-host/snapshot`, {
      method: 'POST',
      headers: buildHeaders(session.token, true),
      body: JSON.stringify({
        sessionId: session.sessionId,
        seq: session.snapshotsSent,
        hash: snapshot.hash,
        ts: snapshot.ts || Date.now(),
        url: snapshot.url,
        title: snapshot.title,
        html: snapshot.html,
        viewport: snapshot.viewport,
        scroll: snapshot.scroll || { x: 0, y: 0 },
        canvasFrames: Array.isArray(snapshot.canvasFrames) ? snapshot.canvasFrames : [],
      }),
      signal: AbortSignal.timeout(6000),
    })
    if (res.status === 404 || res.status === 410) {
      session.bridgeConnected = false
      session.lastError = `Bridge session expired (${res.status})`
      return
    }
    if (!res.ok) {
      throw new Error(`Snapshot upload failed (${res.status})`)
    }
    const data = await res.json().catch(() => ({}))
    if (data && data.roomUrl) session.roomUrl = String(data.roomUrl)
    session.lastError = ''
  } catch (err) {
    session.lastError = err.message || 'Snapshot upload error'
  }
}

function scheduleInputPoll(session, delayMs) {
  if (session.stopped) return
  if (session.pollTimer) {
    clearTimeout(session.pollTimer)
    session.pollTimer = null
  }
  const wait = typeof delayMs === 'number' ? delayMs : session.pollIntervalMs || DEFAULT_POLL_MS
  session.pollTimer = setTimeout(() => {
    session.pollTimer = null
    void pollInputs(session)
  }, wait)
}

async function pollInputs(session) {
  if (session.stopped || !sessions.has(session.tabId) || !session.bridgeConnected) return

  let nextDelay = session.pollIntervalMs || DEFAULT_POLL_MS
  try {
    const qs = new URLSearchParams({
      sessionId: session.sessionId,
      since: String(session.lastInputSeq || 0),
    })
    const res = await fetch(`${session.bridgeUrl}/v1/ext-host/inputs?${qs.toString()}`, {
      method: 'GET',
      headers: buildHeaders(session.token, false),
      signal: AbortSignal.timeout(5000),
    })

    if (res.status === 404 || res.status === 410) {
      await stopSession(session.tabId, 'bridge-closed', { notifyBridge: false })
      return
    }
    if (!res.ok) {
      throw new Error(`Input poll failed (${res.status})`)
    }

    const data = await res.json().catch(() => ({}))
    if (data.stopped) {
      await stopSession(session.tabId, 'bridge-stopped', { notifyBridge: false })
      return
    }
    if (data.roomUrl) session.roomUrl = String(data.roomUrl)

    const inputs = Array.isArray(data.inputs) ? data.inputs : []
    if (typeof data.nextSeq === 'number' && data.nextSeq > session.lastInputSeq) {
      session.lastInputSeq = data.nextSeq
    }
    for (const input of inputs) {
      if (typeof input?.seq === 'number' && input.seq > session.lastInputSeq) {
        session.lastInputSeq = input.seq
      }
      if (session.stopped) break
      try {
        await sendTabMessage(session.tabId, { type: 'cb-host-input', input })
      } catch {
        // Tab may be mid-navigation; ignore transient delivery failure.
      }
    }
    session.lastError = ''
  } catch (err) {
    session.lastError = err.message || 'Input poll error'
    nextDelay = ERROR_BACKOFF_MS
  }

  if (!session.stopped && sessions.has(session.tabId)) {
    scheduleInputPoll(session, nextDelay)
  }
}

async function startSession({ tabId, bridgeUrl, token = '', url = '', title = '', allowRemoteSecretTyping = false }) {
  if (typeof tabId !== 'number') {
    throw new Error('Missing tabId')
  }

  // Cleanly stop any existing session on this tab before starting fresh.
  if (sessions.has(tabId)) {
    await stopSession(tabId, 'restarted')
  }

  const normalizedBridge = normalizeBridgeUrl(bridgeUrl)
  const session = {
    tabId,
    sessionId: makeLocalSessionId(tabId),
    bridgeUrl: normalizedBridge,
    token: String(token || '').trim(),
    roomUrl: '',
    startedAt: Date.now(),
    snapshotsSent: 0,
    lastSnapshotAt: null,
    lastHash: null,
    lastInputSeq: 0,
    pollIntervalMs: DEFAULT_POLL_MS,
    pollTimer: null,
    bridgeConnected: false,
    allowRemoteSecretTyping: Boolean(allowRemoteSecretTyping),
    lastError: '',
    stopped: false,
  }

  sessions.set(tabId, session)

  // Register with local bridge first; fall back to local mirror session if unreachable.
  try {
    await registerWithBridge(session, { url, title })
  } catch (err) {
    session.bridgeConnected = false
    session.lastError = `Local mirror active — bridge unreachable (${err.message})`
  }

  // Inject and start host-capture.js on the chosen tab.
  try {
    await ensureHostCaptureInjected(tabId)
    await sendTabMessage(tabId, {
      type: 'cb-host-start',
      options: {
        sessionId: session.sessionId,
        allowRemoteSecretTyping: session.allowRemoteSecretTyping,
      },
    })
  } catch (err) {
    sessions.delete(tabId)
    session.stopped = true
    await setLiveBadge(tabId, false)
    throw new Error(`Could not attach to tab: ${err.message}`)
  }

  await setLiveBadge(tabId, true)
  if (session.bridgeConnected) {
    scheduleInputPoll(session, session.pollIntervalMs)
  }

  return publicSessionView(session)
}

async function stopSession(tabId, reason = 'user-stopped', { notifyBridge = true } = {}) {
  const session = sessions.get(tabId)
  if (!session) {
    await setLiveBadge(tabId, false)
    return false
  }

  session.stopped = true
  if (session.pollTimer) {
    clearTimeout(session.pollTimer)
    session.pollTimer = null
  }
  sessions.delete(tabId)
  await setLiveBadge(tabId, false)

  // Tell host-capture.js to stop & remove its floating banner (best-effort).
  try {
    await sendTabMessage(tabId, { type: 'cb-host-stop' })
  } catch {
    // Tab may already be closed or navigated away.
  }

  // Notify bridge (best-effort).
  if (notifyBridge && session.bridgeConnected) {
    try {
      await fetch(`${session.bridgeUrl}/v1/ext-host/stop`, {
        method: 'POST',
        headers: buildHeaders(session.token, true),
        body: JSON.stringify({ sessionId: session.sessionId, reason }),
        signal: AbortSignal.timeout(3000),
      })
    } catch {
      // Ignore bridge shutdown network errors.
    }
  }

  return true
}

// Re-attach host-capture.js when a hosted tab finishes navigating to a new page.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') return
  const session = sessions.get(tabId)
  if (!session || session.stopped) return

  void (async () => {
    try {
      await ensureHostCaptureInjected(tabId)
      await sendTabMessage(tabId, {
        type: 'cb-host-start',
        options: {
          sessionId: session.sessionId,
          allowRemoteSecretTyping: session.allowRemoteSecretTyping,
        },
      })
      await setLiveBadge(tabId, true)
    } catch (err) {
      session.lastError = `Re-attach paused after navigation: ${err.message}`
    }
  })()
})

// Clean up automatically when a hosted tab is closed.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (sessions.has(tabId)) {
    void stopSession(tabId, 'tab-closed')
  }
})

// Message router for popup.js and host-capture.js.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false

  if (msg.type === 'cb-ext-host-start') {
    void startSession({
      tabId: msg.tabId,
      bridgeUrl: msg.bridgeUrl,
      token: msg.token,
      url: msg.url,
      title: msg.title,
      allowRemoteSecretTyping: msg.allowRemoteSecretTyping,
    })
      .then((session) => sendResponse({ ok: true, session }))
      .catch((err) => sendResponse({ ok: false, error: err.message }))
    return true
  }

  if (msg.type === 'cb-ext-host-stop') {
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
    void stopSession(tabId, msg.reason || 'user-stopped')
      .then((stopped) => sendResponse({ ok: true, stopped }))
      .catch((err) => sendResponse({ ok: false, error: err.message }))
    return true
  }

  if (msg.type === 'cb-ext-host-stop-self') {
    const tabId = sender.tab?.id
    if (typeof tabId === 'number') {
      void stopSession(tabId, 'banner-stop').then(() => sendResponse({ ok: true }))
      return true
    }
    sendResponse({ ok: false })
    return false
  }

  if (msg.type === 'cb-ext-host-status') {
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
    const session = typeof tabId === 'number' ? sessions.get(tabId) : null
    sendResponse({
      ok: true,
      active: Boolean(session),
      session: publicSessionView(session),
      allSessions: Array.from(sessions.values()).map(publicSessionView),
    })
    return false
  }

  if (msg.type === 'cb-host-snapshot') {
    const tabId = sender.tab?.id
    const session = typeof tabId === 'number' ? sessions.get(tabId) : null
    if (!session || !msg.snapshot) {
      sendResponse({ ok: false })
      return false
    }
    void forwardSnapshot(session, msg.snapshot).then(() => sendResponse({ ok: true }))
    return true
  }

  return false
})
