// SPDX-License-Identifier: MIT
// MV3 Service Worker managing Extension-Native Tab Hosting sessions:
// 1. Direct Room-Tab Relay (zero CLI, zero Playwright)
// 2. Authenticated Local Bridge Mode (Bearer token / pairing code)
// 3. Extension-origin CDN stylesheet fetcher with SHA-256 memory cache
// 4. Pre-page MAIN-world WebGL preserveDrawingBuffer shim injection

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:47891'
const DEFAULT_POLL_MS = 300
const ERROR_BACKOFF_MS = 1500
const BADGE_COLOR_LIVE = '#1e9e5a'

// Extension-origin CDN stylesheet fetch limits & cache settings
const MAX_CDN_STYLESHEETS_PER_PAGE = 12
const MAX_CDN_CSS_BYTES = 512 * 1024
const CDN_FETCH_TIMEOUT_MS = 4000
const CDN_CACHE_TTL_MS = 10 * 60 * 1000
const MAX_CDN_CACHE_ENTRIES = 120

/**
 * Active extension-hosted sessions keyed by hosted tabId.
 * {
 *   tabId, sessionId, transport ('room-tab' | 'bridge'),
 *   roomTabId, roomTabTitle, roomTabUrl,
 *   bridgeUrl, token, roomUrl,
 *   startedAt, snapshotsSent, lastSnapshotAt, lastHash,
 *   lastQueuedSeq, lastForwardedSeq, cdnCssInlined,
 *   lastInputSeq, pollIntervalMs, pollTimer,
 *   bridgeConnected, roomConnected, allowRemoteSecretTyping, lastError,
 *   stopped
 * }
 */
const sessions = new Map()

/**
 * Registered open Chronolog / Tendril room tabs keyed by tabId.
 * { tabId, roomId, roomUrl, title, registeredAt, lastSeenAt }
 */
const roomTabs = new Map()

/**
 * In-memory session-scoped bridge auth token (never persisted to disk).
 */
let sessionBridgeToken = ''

/**
 * In-memory CDN CSS caches:
 * - cdnCssByUrl: Map<string, { url, sha256, cssText, bytes, fetchedAt }>
 * - cdnCssByHash: Map<string, { cssText, bytes }>
 * - cdnInFlight: Map<string, Promise<object | null>>
 */
const cdnCssByUrl = new Map()
const cdnCssByHash = new Map()
const cdnInFlight = new Map()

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

function escapeAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function publicSessionView(session) {
  if (!session) return null
  return {
    tabId: session.tabId,
    sessionId: session.sessionId,
    transport: session.transport,
    roomTabId: session.roomTabId ?? null,
    roomTabTitle: session.roomTabTitle || '',
    roomTabUrl: session.roomTabUrl || '',
    bridgeUrl: session.bridgeUrl || '',
    roomUrl: session.roomUrl || '',
    startedAt: session.startedAt,
    snapshotsSent: session.snapshotsSent,
    lastSnapshotAt: session.lastSnapshotAt || null,
    cdnCssInlined: session.cdnCssInlined || 0,
    bridgeConnected: Boolean(session.bridgeConnected),
    roomConnected: Boolean(session.roomConnected),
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

async function ensureWebglPreserveInjected(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['webgl-preserve.js'],
    })
  } catch {
    // Best-effort: restricted URLs or transient navigation states may reject.
  }
}

async function ensureHostCaptureInjected(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['host-capture.js'],
  })
}

async function ensureContentRelayInjected(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    })
  } catch {
    // Best-effort if already injected or restricted.
  }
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

function getTab(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) resolve(null)
      else resolve(tab)
    })
  })
}

function queryTabs(queryInfo = {}) {
  return new Promise((resolve) => {
    chrome.tabs.query(queryInfo, (tabs) => {
      if (chrome.runtime.lastError || !Array.isArray(tabs)) resolve([])
      else resolve(tabs)
    })
  })
}

// ---- Extension-Origin CDN Stylesheet Fetch & SHA-256 Cache ----

function isSafeHttpsCdnUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || ''))
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  const host = parsed.hostname.toLowerCase()
  if (
    !host ||
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host)
  ) {
    return null
  }
  return parsed.href
}

function rewriteFetchedCssUrls(cssText, baseUrl) {
  if (!cssText || !cssText.includes('url(')) return cssText
  return cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (match, quote, rawUrl) => {
    const cleaned = rawUrl.trim()
    if (!cleaned || /^(?:data:|blob:|https?:|#)/i.test(cleaned)) return match
    try {
      const abs = new URL(cleaned, baseUrl).href
      const q = quote || '"'
      return `url(${q}${abs}${q})`
    } catch {
      return match
    }
  })
}

async function sha256Hex(arrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', arrayBuffer)
  const bytes = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

function pruneCdnCacheIfNeeded() {
  while (cdnCssByUrl.size > MAX_CDN_CACHE_ENTRIES) {
    const oldestKey = cdnCssByUrl.keys().next().value
    if (oldestKey === undefined) break
    cdnCssByUrl.delete(oldestKey)
  }
  if (cdnCssByHash.size > MAX_CDN_CACHE_ENTRIES * 2) {
    const referenced = new Set()
    for (const entry of cdnCssByUrl.values()) referenced.add(entry.sha256)
    for (const hash of cdnCssByHash.keys()) {
      if (!referenced.has(hash)) cdnCssByHash.delete(hash)
    }
  }
}

async function fetchCdnStylesheet(rawUrl) {
  const safeUrl = isSafeHttpsCdnUrl(rawUrl)
  if (!safeUrl) return null

  const now = Date.now()
  const cached = cdnCssByUrl.get(safeUrl)
  if (cached && now - cached.fetchedAt < CDN_CACHE_TTL_MS) {
    const byHash = cdnCssByHash.get(cached.sha256)
    return {
      url: safeUrl,
      sha256: cached.sha256,
      cssText: byHash ? byHash.cssText : cached.cssText,
      bytes: cached.bytes,
    }
  }

  if (cdnInFlight.has(safeUrl)) {
    return cdnInFlight.get(safeUrl)
  }

  const work = (async () => {
    try {
      const res = await fetch(safeUrl, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'follow',
        signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
      })
      if (!res.ok) return null

      // Ensure final URL after redirects is also a safe HTTPS URL.
      const finalUrl = res.url ? isSafeHttpsCdnUrl(res.url) : safeUrl
      if (!finalUrl) return null

      const cl = Number(res.headers.get('content-length') || 0)
      if (cl > MAX_CDN_CSS_BYTES) return null

      const buf = await res.arrayBuffer()
      if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_CDN_CSS_BYTES) return null

      const sha256 = await sha256Hex(buf)
      let hashEntry = cdnCssByHash.get(sha256)
      if (!hashEntry) {
        const rawText = new TextDecoder('utf-8', { fatal: false }).decode(buf)
        const rewritten = rewriteFetchedCssUrls(rawText, finalUrl).replace(/<\/style/gi, '<\\/style')
        hashEntry = { cssText: rewritten, bytes: buf.byteLength }
        cdnCssByHash.set(sha256, hashEntry)
      }

      const record = {
        url: safeUrl,
        sha256,
        cssText: hashEntry.cssText,
        bytes: buf.byteLength,
        fetchedAt: Date.now(),
      }
      cdnCssByUrl.set(safeUrl, record)
      pruneCdnCacheIfNeeded()
      return {
        url: safeUrl,
        sha256,
        cssText: hashEntry.cssText,
        bytes: buf.byteLength,
      }
    } catch {
      return null
    } finally {
      cdnInFlight.delete(safeUrl)
    }
  })()

  cdnInFlight.set(safeUrl, work)
  return work
}

function injectStylesIntoHtml(html, styleBlocks) {
  if (!html || !styleBlocks) return html
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${styleBlocks}</head>`)
  }
  if (/<body[\s>]/i.test(html)) {
    return html.replace(/<body([\s>])/i, `${styleBlocks}<body$1`)
  }
  return html + styleBlocks
}

async function enrichSnapshotWithCdnCss(snapshot) {
  const list = Array.isArray(snapshot.externalStylesheets) ? snapshot.externalStylesheets : []
  if (!list.length || typeof snapshot.html !== 'string') {
    return { snapshot, inlinedCount: 0 }
  }

  const uniqueUrls = []
  const seen = new Set()
  for (const raw of list) {
    const safe = isSafeHttpsCdnUrl(raw)
    if (!safe || seen.has(safe)) continue
    seen.add(safe)
    uniqueUrls.push(safe)
    if (uniqueUrls.length >= MAX_CDN_STYLESHEETS_PER_PAGE) break
  }

  if (!uniqueUrls.length) {
    return { snapshot, inlinedCount: 0 }
  }

  const settled = await Promise.allSettled(uniqueUrls.map((u) => fetchCdnStylesheet(u)))
  const blocks = []
  const seenHashes = new Set()
  for (const result of settled) {
    if (result.status !== 'fulfilled' || !result.value) continue
    const item = result.value
    if (seenHashes.has(item.sha256)) continue
    seenHashes.add(item.sha256)
    blocks.push(
      `<style data-cb-cdn-css="${escapeAttr(item.url)}" data-cb-sha256="${item.sha256}">${item.cssText}</style>`,
    )
  }

  if (!blocks.length) {
    return { snapshot, inlinedCount: 0 }
  }

  return {
    snapshot: {
      ...snapshot,
      html: injectStylesIntoHtml(snapshot.html, blocks.join('\n')),
      externalStylesheetsInlined: blocks.length,
    },
    inlinedCount: blocks.length,
  }
}

// ---- Room-Tab Discovery & Registry ----

function upsertRoomTab(tabId, meta = {}) {
  if (typeof tabId !== 'number') return null
  const now = Date.now()
  const prev = roomTabs.get(tabId)
  const entry = {
    tabId,
    roomId: typeof meta.roomId === 'string' ? meta.roomId : prev?.roomId || '',
    roomUrl: typeof meta.roomUrl === 'string' && meta.roomUrl ? meta.roomUrl : prev?.roomUrl || '',
    title: typeof meta.title === 'string' && meta.title ? meta.title : prev?.title || '',
    registeredAt: prev?.registeredAt || now,
    lastSeenAt: now,
  }
  roomTabs.set(tabId, entry)
  return entry
}

async function discoverRoomTabs(excludeTabId = null) {
  // 1. Prune closed tabs from existing registry.
  for (const tabId of Array.from(roomTabs.keys())) {
    const tab = await getTab(tabId)
    if (!tab) {
      roomTabs.delete(tabId)
    } else {
      const entry = roomTabs.get(tabId)
      if (tab.title) entry.title = tab.title
      if (tab.url) entry.roomUrl = tab.url
    }
  }

  // 2. Probe open http/https tabs so room tabs are discovered even after a service worker restart.
  const allTabs = await queryTabs({})
  await Promise.allSettled(
    allTabs.map(async (tab) => {
      if (typeof tab.id !== 'number' || tab.id === excludeTabId) return
      if (tab.url && !/^https?:\/\//i.test(tab.url)) return
      try {
        const res = await sendTabMessage(tab.id, { type: 'cb-room-probe' })
        if (res?.ok && res.isRoom) {
          upsertRoomTab(tab.id, {
            roomId: res.roomId || '',
            roomUrl: res.roomUrl || tab.url || '',
            title: res.title || tab.title || '',
          })
        }
      } catch {
        // Tab does not have content.js or is not a room tab.
      }
    }),
  )

  return Array.from(roomTabs.values())
    .filter((entry) => entry.tabId !== excludeTabId)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
}

// ---- Authenticated Bridge Transport ----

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
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Bridge rejected auth token (${res.status})`)
  }
  if (!res.ok) {
    throw new Error(`Bridge session failed (${res.status})`)
  }
  const data = await res.json().catch(() => ({}))
  session.sessionId = data.sessionId || session.sessionId || makeLocalSessionId(session.tabId)
  if (data.roomUrl) session.roomUrl = String(data.roomUrl)
  if (data.token) {
    session.token = String(data.token)
    sessionBridgeToken = session.token
  }
  if (typeof data.pollIntervalMs === 'number' && data.pollIntervalMs >= 100) {
    session.pollIntervalMs = Math.min(data.pollIntervalMs, 5000)
  }
  session.bridgeConnected = true
  session.lastError = ''
  return data
}

async function forwardSnapshot(session, rawSnapshot) {
  if (session.stopped) return
  const seq = ++session.lastQueuedSeq

  const { snapshot, inlinedCount } = await enrichSnapshotWithCdnCss(rawSnapshot)
  if (session.stopped) return
  if (seq < session.lastForwardedSeq) return
  session.lastForwardedSeq = seq

  session.snapshotsSent += 1
  session.lastSnapshotAt = Date.now()
  session.lastHash = snapshot.hash || null
  session.cdnCssInlined = inlinedCount

  // Transport 1: Direct Room-Tab Relay (zero CLI, zero Playwright)
  if (session.transport === 'room-tab') {
    if (typeof session.roomTabId !== 'number') {
      session.roomConnected = false
      session.lastError = 'No target Chronolog room tab attached.'
      return
    }
    try {
      await sendTabMessage(session.roomTabId, {
        type: 'cb-ext-host-to-room',
        eventType: 'snapshot',
        sessionId: session.sessionId,
        snapshot,
      })
      session.roomConnected = true
      session.lastError = ''
    } catch (err) {
      session.roomConnected = false
      const tab = await getTab(session.roomTabId)
      if (!tab) {
        await stopSession(session.tabId, 'room-tab-closed', { notifyBridge: false, notifyRoom: false })
        return
      }
      session.lastError = `Room tab relay paused (${err.message})`
    }
    return
  }

  // Transport 2: Authenticated Local Bridge
  if (!session.bridgeConnected) {
    try {
      await registerWithBridge(session, {
        url: snapshot.url,
        title: snapshot.title,
        viewport: snapshot.viewport,
      })
      scheduleInputPoll(session, 50)
    } catch (err) {
      session.lastError = `Bridge reconnect pending (${err.message})`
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
        externalStylesheetsInlined: snapshot.externalStylesheetsInlined || 0,
        ...(typeof snapshot.changedCount === 'number' ? { changedCount: snapshot.changedCount } : {}),
        ...(snapshot.incremental ? { incremental: true, patches: snapshot.patches } : {}),
      }),
      signal: AbortSignal.timeout(6000),
    })
    if (res.status === 401 || res.status === 403) {
      session.bridgeConnected = false
      session.lastError = `Bridge auth failed (${res.status}) — check pairing token`
      return
    }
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
  if (session.stopped || session.transport !== 'bridge') return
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
  if (session.stopped || session.transport !== 'bridge' || !sessions.has(session.tabId) || !session.bridgeConnected) {
    return
  }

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
    if (res.status === 401 || res.status === 403) {
      session.bridgeConnected = false
      session.lastError = `Bridge auth failed (${res.status})`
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

// ---- Session Lifecycle ----

async function startSession({
  tabId,
  transport,
  roomTabId = null,
  bridgeUrl,
  token = '',
  url = '',
  title = '',
  allowRemoteSecretTyping = false,
}) {
  if (typeof tabId !== 'number') {
    throw new Error('Missing tabId')
  }

  const mode =
    transport === 'room-tab' || transport === 'bridge'
      ? transport
      : typeof roomTabId === 'number'
        ? 'room-tab'
        : bridgeUrl
          ? 'bridge'
          : 'room-tab'

  if (sessions.has(tabId)) {
    await stopSession(tabId, 'restarted')
  }

  let resolvedRoomTabId = null
  let resolvedRoomTabTitle = ''
  let resolvedRoomTabUrl = ''
  const trimmedToken = String(token || '').trim()

  if (mode === 'room-tab') {
    if (typeof roomTabId === 'number') {
      if (roomTabId === tabId) {
        throw new Error('Cannot host a tab into itself — select a different open Chronolog room tab.')
      }
      const tab = await getTab(roomTabId)
      if (!tab) throw new Error('Selected Chronolog room tab is no longer open.')
      resolvedRoomTabId = roomTabId
      resolvedRoomTabTitle = roomTabs.get(roomTabId)?.title || tab.title || ''
      resolvedRoomTabUrl = roomTabs.get(roomTabId)?.roomUrl || tab.url || ''
    } else {
      const detected = await discoverRoomTabs(tabId)
      if (!detected.length) {
        throw new Error('No open Chronolog room tab detected. Open a Chronolog / Tendril room tab first.')
      }
      resolvedRoomTabId = detected[0].tabId
      resolvedRoomTabTitle = detected[0].title || ''
      resolvedRoomTabUrl = detected[0].roomUrl || ''
    }
    await ensureContentRelayInjected(resolvedRoomTabId)
  } else {
    if (!trimmedToken) {
      throw new Error('A bridge pairing code / bearer token is required in Local Bridge mode.')
    }
    sessionBridgeToken = trimmedToken
  }

  const session = {
    tabId,
    sessionId: makeLocalSessionId(tabId),
    transport: mode,
    roomTabId: resolvedRoomTabId,
    roomTabTitle: resolvedRoomTabTitle,
    roomTabUrl: resolvedRoomTabUrl,
    bridgeUrl: mode === 'bridge' ? normalizeBridgeUrl(bridgeUrl) : '',
    token: mode === 'bridge' ? trimmedToken : '',
    roomUrl: mode === 'room-tab' ? resolvedRoomTabUrl : '',
    startedAt: Date.now(),
    snapshotsSent: 0,
    lastSnapshotAt: null,
    lastHash: null,
    lastQueuedSeq: 0,
    lastForwardedSeq: 0,
    cdnCssInlined: 0,
    lastInputSeq: 0,
    pollIntervalMs: DEFAULT_POLL_MS,
    pollTimer: null,
    bridgeConnected: false,
    roomConnected: mode === 'room-tab',
    allowRemoteSecretTyping: Boolean(allowRemoteSecretTyping),
    lastError: '',
    stopped: false,
  }

  sessions.set(tabId, session)

  if (mode === 'bridge') {
    try {
      await registerWithBridge(session, { url, title })
    } catch (err) {
      session.bridgeConnected = false
      session.lastError = err.message
    }
  } else {
    try {
      await sendTabMessage(resolvedRoomTabId, {
        type: 'cb-ext-host-to-room',
        eventType: 'session-started',
        sessionId: session.sessionId,
        hostUrl: url,
        hostTitle: title,
      })
      session.roomConnected = true
    } catch (err) {
      sessions.delete(tabId)
      session.stopped = true
      throw new Error(`Could not connect to room tab: ${err.message}`)
    }
  }

  // Inject MAIN-world WebGL preserveDrawingBuffer shim + host-capture.js on the hosted tab.
  try {
    await ensureWebglPreserveInjected(tabId)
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
  if (mode === 'bridge' && session.bridgeConnected) {
    scheduleInputPoll(session, session.pollIntervalMs)
  }

  return publicSessionView(session)
}

async function stopSession(tabId, reason = 'user-stopped', { notifyBridge = true, notifyRoom = true } = {}) {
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

  // Notify room tab (best-effort).
  if (notifyRoom && session.transport === 'room-tab' && typeof session.roomTabId === 'number') {
    try {
      await sendTabMessage(session.roomTabId, {
        type: 'cb-ext-host-to-room',
        eventType: 'session-stopped',
        sessionId: session.sessionId,
        reason,
      })
    } catch {
      // Room tab may already be closed.
    }
  }

  // Notify authenticated bridge (best-effort).
  if (notifyBridge && session.transport === 'bridge' && session.bridgeConnected) {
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

function findSessionForRoomTab(roomTabId, sessionId = '') {
  if (typeof roomTabId !== 'number') return null
  if (sessionId) {
    for (const s of sessions.values()) {
      if (!s.stopped && s.transport === 'room-tab' && s.roomTabId === roomTabId && s.sessionId === sessionId) {
        return s
      }
    }
  }
  for (const s of sessions.values()) {
    if (!s.stopped && s.transport === 'room-tab' && s.roomTabId === roomTabId) {
      return s
    }
  }
  return null
}

// ---- Tab Lifecycle Listeners ----

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // If a registered room tab navigates to a new URL, clear stale registration until it re-announces.
  if (changeInfo.url && roomTabs.has(tabId)) {
    roomTabs.delete(tabId)
  }

  const session = sessions.get(tabId)
  if (!session || session.stopped) return

  // Inject MAIN-world WebGL preserveDrawingBuffer shim early during navigation.
  if (changeInfo.status === 'loading') {
    void ensureWebglPreserveInjected(tabId)
    return
  }

  if (changeInfo.status !== 'complete') return

  void (async () => {
    try {
      await ensureWebglPreserveInjected(tabId)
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

chrome.tabs.onRemoved.addListener((tabId) => {
  if (sessions.has(tabId)) {
    void stopSession(tabId, 'tab-closed')
  }
  if (roomTabs.has(tabId)) {
    roomTabs.delete(tabId)
  }
  // Stop any room-tab sessions targeting this closed room tab.
  for (const s of Array.from(sessions.values())) {
    if (s.transport === 'room-tab' && s.roomTabId === tabId) {
      void stopSession(s.tabId, 'room-tab-closed', { notifyRoom: false })
    }
  }
})

// ---- Runtime Message Router ----

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false

  if (msg.type === 'cb-room-tab-ready') {
    const tabId = sender.tab?.id
    if (typeof tabId === 'number') {
      const entry = upsertRoomTab(tabId, {
        roomId: msg.roomId || '',
        roomUrl: msg.roomUrl || sender.tab?.url || '',
        title: msg.title || sender.tab?.title || '',
      })
      sendResponse({ ok: true, roomTab: entry })
      return false
    }
    sendResponse({ ok: false })
    return false
  }

  if (msg.type === 'cb-list-room-tabs') {
    const excludeTabId = typeof msg.excludeTabId === 'number' ? msg.excludeTabId : null
    void discoverRoomTabs(excludeTabId)
      .then((tabs) => sendResponse({ ok: true, roomTabs: tabs }))
      .catch((err) => sendResponse({ ok: false, error: err.message, roomTabs: [] }))
    return true
  }

  if (msg.type === 'cb-room-to-ext-input') {
    const roomTabId = sender.tab?.id
    const session = findSessionForRoomTab(roomTabId, msg.sessionId)
    if (!session || !msg.input) {
      sendResponse({ ok: false, reason: 'no-active-session' })
      return false
    }
    void sendTabMessage(session.tabId, { type: 'cb-host-input', input: msg.input })
      .then((res) => sendResponse(res || { ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }))
    return true
  }

  if (msg.type === 'cb-room-to-ext-control') {
    const roomTabId = sender.tab?.id
    const session = findSessionForRoomTab(roomTabId, msg.sessionId)
    if (!session) {
      sendResponse({ ok: false, reason: 'no-active-session' })
      return false
    }
    if (msg.action === 'stop') {
      void stopSession(session.tabId, 'room-requested-stop', { notifyRoom: true })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }))
      return true
    }
    if (msg.action === 'capture-now') {
      void sendTabMessage(session.tabId, { type: 'cb-host-capture-now', force: true })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }))
      return true
    }
    sendResponse({ ok: false, reason: 'unknown-control' })
    return false
  }

  if (msg.type === 'cb-ext-host-start') {
    void startSession({
      tabId: msg.tabId,
      transport: msg.transport,
      roomTabId: msg.roomTabId,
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
      hasSessionBridgeToken: Boolean(sessionBridgeToken),
      sessionBridgeToken,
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
