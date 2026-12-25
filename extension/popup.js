// SPDX-License-Identifier: MIT
const COMPANION_PORT = 4174
const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:47891'
const STORAGE_BRIDGE_URL = 'cb.extHost.bridgeUrl'

const $ = (id) => document.getElementById(id)

// Shared header & mode tabs
const urlEl = $('url')
const globalBadge = $('global-badge')
const modeTabs = {
  'room-tab': { btn: $('tab-room'), panel: $('panel-room'), dot: $('dot-room') },
  bridge: { btn: $('tab-bridge'), panel: $('panel-bridge'), dot: $('dot-bridge') },
  companion: { btn: $('tab-companion'), panel: $('panel-companion'), dot: $('dot-companion') },
}

// Mode 1: Direct Room-Tab Hosting controls
const roomStatusEl = $('room-status')
const roomDetectedSingle = $('room-detected-single')
const roomSingleTitle = $('room-single-title')
const roomSingleUrl = $('room-single-url')
const roomSelectWrap = $('room-select-wrap')
const roomSelect = $('room-select')
const roomHostToggleBtn = $('room-host-toggle')
const roomRefreshBtn = $('room-refresh')
const roomStatsEl = $('room-stats')
const roomSnapCountEl = $('room-snap-count')
const roomCdnCountEl = $('room-cdn-count')
const roomConnStateEl = $('room-conn-state')
const roomMsgEl = $('room-msg')

// Mode 2: Authenticated Local Bridge Hosting controls
const bridgeStatusEl = $('bridge-status')
const bridgeUrlInput = $('bridge-url')
const bridgeTokenInput = $('bridge-token')
const bridgeHostToggleBtn = $('bridge-host-toggle')
const bridgeStatsEl = $('bridge-stats')
const bridgeSnapCountEl = $('bridge-snap-count')
const bridgeCdnCountEl = $('bridge-cdn-count')
const bridgeConnStateEl = $('bridge-conn-state')
const inviteBox = $('invite-box')
const inviteUrlEl = $('invite-url')
const copyInviteBtn = $('copy-invite')
const bridgeMsgEl = $('bridge-msg')

// Mode 3: Tendril Companion controls
const statusEl = $('status')
const shareBtn = $('share')
const launchBtn = $('launch')
const mirrorBox = $('mirror')
const cmdEl = $('cmd')
const msgEl = $('msg')

let activeTab = null
let activeTabHostable = false
let companionUp = false
let bridgeUp = false
let detectedRoomTabs = []
let hostingSession = null
let currentMode = 'room-tab'
let statusPollTimer = null

function readSavedBridgeUrl() {
  try {
    return localStorage.getItem(STORAGE_BRIDGE_URL) || DEFAULT_BRIDGE_URL
  } catch {
    return DEFAULT_BRIDGE_URL
  }
}

function saveBridgeUrl(val) {
  try {
    localStorage.setItem(STORAGE_BRIDGE_URL, val)
  } catch {
    // Ignore storage quota / privacy errors.
  }
}

function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
      } else {
        resolve(response)
      }
    })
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

function selectMode(mode) {
  if (!modeTabs[mode]) return
  currentMode = mode
  for (const [key, entry] of Object.entries(modeTabs)) {
    const selected = key === mode
    entry.btn.classList.toggle('active', selected)
    entry.btn.setAttribute('aria-selected', selected ? 'true' : 'false')
    entry.panel.classList.toggle('hidden', !selected)
  }
}

function getSelectedRoomTabId() {
  if (detectedRoomTabs.length === 1) return detectedRoomTabs[0].tabId
  if (detectedRoomTabs.length > 1) {
    const parsed = Number(roomSelect.value)
    return Number.isFinite(parsed) ? parsed : detectedRoomTabs[0].tabId
  }
  return null
}

function renderRoomTabs() {
  const isLiveRoom = hostingSession?.transport === 'room-tab'
  modeTabs['room-tab'].dot.classList.toggle('ready', detectedRoomTabs.length > 0 || isLiveRoom)

  if (isLiveRoom) {
    roomDetectedSingle.classList.remove('hidden')
    roomSelectWrap.classList.add('hidden')
    roomSingleTitle.textContent = hostingSession.roomTabTitle || 'Open Chronolog Room Tab'
    roomSingleUrl.textContent = hostingSession.roomTabUrl || `Tab #${hostingSession.roomTabId}`
    roomHostToggleBtn.disabled = false
    return
  }

  if (!activeTabHostable) {
    roomDetectedSingle.classList.add('hidden')
    roomSelectWrap.classList.add('hidden')
    roomStatusEl.className = 'status wait'
    roomStatusEl.textContent = 'Switch to a regular website tab (http/https) to host.'
    roomHostToggleBtn.disabled = true
    return
  }

  if (detectedRoomTabs.length === 0) {
    roomDetectedSingle.classList.add('hidden')
    roomSelectWrap.classList.add('hidden')
    roomStatusEl.className = 'status wait'
    roomStatusEl.textContent =
      'No open Chronolog room tab detected. Open a Chronolog / Tendril room in another tab, then click Refresh.'
    roomHostToggleBtn.disabled = true
  } else if (detectedRoomTabs.length === 1) {
    const room = detectedRoomTabs[0]
    roomStatusEl.className = 'status ok'
    roomStatusEl.textContent = 'Open Chronolog room tab detected — ready for 1-click hosting.'
    roomSingleTitle.textContent = room.title || 'Chronolog Room'
    roomSingleUrl.textContent = room.roomUrl || `Tab #${room.tabId}`
    roomDetectedSingle.classList.remove('hidden')
    roomSelectWrap.classList.add('hidden')
    roomHostToggleBtn.disabled = false
  } else {
    roomStatusEl.className = 'status ok'
    roomStatusEl.textContent = `${detectedRoomTabs.length} open Chronolog room tabs detected.`
    roomDetectedSingle.classList.add('hidden')
    roomSelectWrap.classList.remove('hidden')
    const prevVal = roomSelect.value
    roomSelect.innerHTML = ''
    for (const room of detectedRoomTabs) {
      const opt = document.createElement('option')
      opt.value = String(room.tabId)
      opt.textContent = `${room.title || 'Chronolog Room'} (${room.roomUrl || `Tab #${room.tabId}`})`
      roomSelect.appendChild(opt)
    }
    if (prevVal && detectedRoomTabs.some((r) => String(r.tabId) === prevVal)) {
      roomSelect.value = prevVal
    }
    roomHostToggleBtn.disabled = false
  }
}

function renderHostSession(session) {
  hostingSession = session || null
  const isLive = Boolean(session)
  const isRoomLive = isLive && session.transport === 'room-tab'
  const isBridgeLive = isLive && session.transport === 'bridge'

  globalBadge.classList.toggle('hidden', !isLive)
  globalBadge.classList.toggle('live', isLive)

  modeTabs['room-tab'].panel.classList.toggle('live-card', isRoomLive)
  modeTabs.bridge.panel.classList.toggle('live-card', isBridgeLive)

  // Mode 1: Room Tab state
  roomStatsEl.classList.toggle('hidden', !isRoomLive)
  if (isRoomLive) {
    roomHostToggleBtn.textContent = 'Stop Hosting'
    roomHostToggleBtn.className = 'danger'
    roomHostToggleBtn.disabled = false
    roomRefreshBtn.disabled = true
    roomSnapCountEl.textContent = String(session.snapshotsSent || 0)
    roomCdnCountEl.textContent = String(session.cdnCssInlined || 0)
    if (session.roomConnected) {
      roomStatusEl.className = 'status ok'
      roomStatusEl.textContent = 'Streaming live directly into your open Chronolog room tab.'
      roomConnStateEl.textContent = 'Room connected'
    } else {
      roomStatusEl.className = 'status warn'
      roomStatusEl.textContent = 'Room tab relay paused — check that the room tab is still open.'
      roomConnStateEl.textContent = 'Reconnecting'
    }
    if (session.lastError) roomMsgEl.textContent = session.lastError
  } else {
    roomHostToggleBtn.textContent = 'Host in Open Room Tab'
    roomHostToggleBtn.className = 'primary'
    roomRefreshBtn.disabled = false
  }
  renderRoomTabs()

  // Mode 2: Local Bridge state
  bridgeStatsEl.classList.toggle('hidden', !isBridgeLive)
  if (isBridgeLive) {
    bridgeHostToggleBtn.textContent = 'Stop Hosting'
    bridgeHostToggleBtn.className = 'danger'
    bridgeHostToggleBtn.disabled = false
    bridgeUrlInput.disabled = true
    bridgeTokenInput.disabled = true
    bridgeSnapCountEl.textContent = String(session.snapshotsSent || 0)
    bridgeCdnCountEl.textContent = String(session.cdnCssInlined || 0)
    if (session.bridgeConnected) {
      bridgeStatusEl.className = 'status ok'
      bridgeStatusEl.textContent = 'Hosting this tab live via authenticated bridge.'
      bridgeConnStateEl.textContent = 'Bridge connected'
    } else {
      bridgeStatusEl.className = 'status warn'
      bridgeStatusEl.textContent = 'Capture running — waiting for authenticated bridge.'
      bridgeConnStateEl.textContent = 'Bridge offline'
    }
    if (session.roomUrl) {
      inviteUrlEl.textContent = session.roomUrl
      inviteBox.classList.remove('hidden')
    } else {
      inviteBox.classList.add('hidden')
    }
    if (session.lastError) bridgeMsgEl.textContent = session.lastError
  } else {
    bridgeHostToggleBtn.textContent = 'Start Bridge Hosting'
    bridgeHostToggleBtn.className = 'primary'
    bridgeHostToggleBtn.disabled = !activeTabHostable
    bridgeUrlInput.disabled = false
    bridgeTokenInput.disabled = false
    inviteBox.classList.add('hidden')
  }
}

async function refreshRoomTabs() {
  try {
    const res = await sendRuntimeMessage({
      type: 'cb-list-room-tabs',
      excludeTabId: activeTab?.id ?? null,
    })
    detectedRoomTabs = Array.isArray(res?.roomTabs) ? res.roomTabs : []
  } catch {
    detectedRoomTabs = []
  }
  renderRoomTabs()
}

async function refreshHostStatus({ autoSelectActiveMode = false } = {}) {
  if (!activeTab || typeof activeTab.id !== 'number') return
  try {
    const res = await sendRuntimeMessage({ type: 'cb-ext-host-status', tabId: activeTab.id })
    if (res?.ok) {
      if (res.sessionBridgeToken && !bridgeTokenInput.value) {
        bridgeTokenInput.value = res.sessionBridgeToken
      }
      const sess = res.active ? res.session : null
      renderHostSession(sess)
      if (autoSelectActiveMode && sess && (sess.transport === 'room-tab' || sess.transport === 'bridge')) {
        selectMode(sess.transport)
      }
    }
  } catch {
    // Ignore transient service worker wakeup errors.
  }
}

async function probeLocalBridge(baseUrl) {
  const clean = String(baseUrl || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, '')
  try {
    const res = await fetch(`${clean}/status`, { signal: AbortSignal.timeout(800) })
    const info = await res.json().catch(() => null)
    if (res.ok && info?.ok !== false) {
      bridgeUp = true
      modeTabs.bridge.dot.classList.add('ready')
      if (hostingSession?.transport !== 'bridge') {
        bridgeStatusEl.className = 'status ok'
        bridgeStatusEl.textContent = `Local bridge ready at ${clean}. Enter pairing code to start.`
      }
      return true
    }
  } catch {
    // Bridge not listening on that URL.
  }
  bridgeUp = false
  modeTabs.bridge.dot.classList.toggle('ready', hostingSession?.transport === 'bridge')
  if (hostingSession?.transport !== 'bridge') {
    bridgeStatusEl.className = 'status wait'
    bridgeStatusEl.textContent = `No bridge detected at ${clean}. Start local bridge or enter a custom URL.`
  }
  return false
}

async function probeCompanion() {
  try {
    const res = await fetch(`http://127.0.0.1:${COMPANION_PORT}/status`, { signal: AbortSignal.timeout(800) })
    const info = await res.json()
    if (info.ok) {
      companionUp = true
      modeTabs.companion.dot.classList.add('ready')
      statusEl.className = 'status ok'
      statusEl.textContent = info.paired
        ? 'Companion connected to your room.'
        : 'Companion running — ready to open this tab.'
      shareBtn.disabled = !activeTabHostable
      return
    }
  } catch {
    // Companion not running.
  }
  companionUp = false
  modeTabs.companion.dot.classList.remove('ready')
  statusEl.className = 'status wait'
  statusEl.textContent = 'Companion not running yet. Click “Launch app” or run the command below.'
}

async function init() {
  bridgeUrlInput.value = readSavedBridgeUrl()
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  activeTab = tab
  const url = tab?.url || ''
  activeTabHostable = /^https?:/i.test(url)

  if (!activeTabHostable) {
    urlEl.textContent = 'Open a website tab (http/https) to host or share it.'
    roomHostToggleBtn.disabled = true
    bridgeHostToggleBtn.disabled = true
    launchBtn.disabled = true
    shareBtn.disabled = true
  } else {
    urlEl.textContent = `${tab.title ? `${tab.title} — ` : ''}${url}`
    cmdEl.textContent = `tendril share "${url}"`
    bridgeHostToggleBtn.disabled = false
  }

  await refreshHostStatus({ autoSelectActiveMode: true })
  await Promise.all([refreshRoomTabs(), probeLocalBridge(bridgeUrlInput.value), probeCompanion()])

  statusPollTimer = setInterval(() => {
    if (hostingSession) void refreshHostStatus()
  }, 1000)
}

// Mode tab switching
modeTabs['room-tab'].btn.addEventListener('click', () => selectMode('room-tab'))
modeTabs.bridge.btn.addEventListener('click', () => selectMode('bridge'))
modeTabs.companion.btn.addEventListener('click', () => selectMode('companion'))

// Mode 1: Room-Tab handlers
roomRefreshBtn.addEventListener('click', async () => {
  roomRefreshBtn.disabled = true
  roomMsgEl.textContent = ''
  await refreshRoomTabs()
  roomRefreshBtn.disabled = false
})

roomHostToggleBtn.addEventListener('click', async () => {
  if (!activeTab || typeof activeTab.id !== 'number') return
  roomHostToggleBtn.disabled = true
  roomMsgEl.textContent = ''

  try {
    if (hostingSession?.transport === 'room-tab') {
      roomMsgEl.textContent = 'Stopping direct room hosting…'
      const res = await sendRuntimeMessage({ type: 'cb-ext-host-stop', tabId: activeTab.id })
      if (!res?.ok) throw new Error(res?.error || 'Could not stop hosting')
      renderHostSession(null)
      roomMsgEl.textContent = 'Stopped sharing this tab.'
      await refreshRoomTabs()
    } else {
      const targetRoomTabId = getSelectedRoomTabId()
      roomMsgEl.textContent = 'Connecting to open Chronolog room tab…'
      const res = await sendRuntimeMessage({
        type: 'cb-ext-host-start',
        tabId: activeTab.id,
        transport: 'room-tab',
        roomTabId: targetRoomTabId,
        url: activeTab.url,
        title: activeTab.title,
      })
      if (!res?.ok) throw new Error(res?.error || 'Could not start hosting')
      renderHostSession(res.session)
      roomMsgEl.textContent = 'Live! Snapshots & guest inputs are streaming directly to the room tab.'
    }
  } catch (err) {
    roomMsgEl.textContent = `Error: ${err.message}`
  } finally {
    roomHostToggleBtn.disabled = false
    renderRoomTabs()
  }
})

// Mode 2: Authenticated Bridge handlers
bridgeUrlInput.addEventListener('change', () => {
  const val = bridgeUrlInput.value.trim() || DEFAULT_BRIDGE_URL
  bridgeUrlInput.value = val
  saveBridgeUrl(val)
  void probeLocalBridge(val)
})

bridgeHostToggleBtn.addEventListener('click', async () => {
  if (!activeTab || typeof activeTab.id !== 'number') return
  bridgeHostToggleBtn.disabled = true
  bridgeMsgEl.textContent = ''

  try {
    if (hostingSession?.transport === 'bridge') {
      bridgeMsgEl.textContent = 'Stopping bridge hosting…'
      const res = await sendRuntimeMessage({ type: 'cb-ext-host-stop', tabId: activeTab.id })
      if (!res?.ok) throw new Error(res?.error || 'Could not stop hosting')
      renderHostSession(null)
      bridgeMsgEl.textContent = 'Stopped sharing this tab.'
      void probeLocalBridge(bridgeUrlInput.value)
    } else {
      const bridgeUrl = bridgeUrlInput.value.trim() || DEFAULT_BRIDGE_URL
      const token = bridgeTokenInput.value.trim()
      if (!token) {
        bridgeTokenInput.focus()
        throw new Error('Enter the pairing code / Bearer token printed by your local bridge.')
      }
      saveBridgeUrl(bridgeUrl)
      bridgeMsgEl.textContent = 'Starting authenticated bridge hosting…'
      const res = await sendRuntimeMessage({
        type: 'cb-ext-host-start',
        tabId: activeTab.id,
        transport: 'bridge',
        bridgeUrl,
        token,
        url: activeTab.url,
        title: activeTab.title,
      })
      if (!res?.ok) throw new Error(res?.error || 'Could not start hosting')
      renderHostSession(res.session)
      bridgeMsgEl.textContent = res.session?.bridgeConnected
        ? 'Tab is live via authenticated bridge!'
        : res.session?.lastError || 'Live capture started.'
    }
  } catch (err) {
    bridgeMsgEl.textContent = `Error: ${err.message}`
  } finally {
    bridgeHostToggleBtn.disabled = !activeTabHostable && hostingSession?.transport !== 'bridge'
  }
})

copyInviteBtn.addEventListener('click', async () => {
  const link = hostingSession?.roomUrl || inviteUrlEl.textContent.trim()
  if (!link) return
  try {
    await navigator.clipboard.writeText(link)
    const prev = copyInviteBtn.textContent
    copyInviteBtn.textContent = 'Copied!'
    setTimeout(() => {
      copyInviteBtn.textContent = prev
    }, 1500)
  } catch {
    bridgeMsgEl.textContent = 'Could not copy automatically — select the URL above.'
  }
})

// Mode 3: Tendril Companion handlers
async function captureOneShotForCompanion(tabId) {
  try {
    const res = await sendTabMessage(tabId, { type: 'cb-oneshot-snapshot' })
    if (res?.ok && res.snapshot) return res.snapshot
  } catch {
    // content.js not yet attached to this tab; inject on demand and retry.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  })
  const res = await sendTabMessage(tabId, { type: 'cb-oneshot-snapshot' })
  if (!res?.ok || !res.snapshot) {
    throw new Error(res?.error || 'Could not capture tab snapshot')
  }
  return res.snapshot
}

shareBtn.addEventListener('click', async () => {
  if (!activeTab?.url || !companionUp) return
  shareBtn.disabled = true
  msgEl.textContent = 'Sending to your shared room…'
  try {
    let snapshot = null
    if (mirrorBox.checked && activeTab.id != null) {
      snapshot = await captureOneShotForCompanion(activeTab.id)
    }
    const res = await fetch(`http://127.0.0.1:${COMPANION_PORT}/share-tab`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(snapshot ? { ...snapshot, mirror: true } : { url: activeTab.url, title: activeTab.title }),
    })
    if (!res.ok) throw new Error(`Companion returned ${res.status}`)
    msgEl.textContent = mirrorBox.checked
      ? 'Mirrored this tab into your shared room.'
      : 'Opened this tab in your shared room.'
  } catch (err) {
    msgEl.textContent = `Could not send tab: ${err.message}`
  } finally {
    shareBtn.disabled = false
  }
})

launchBtn.addEventListener('click', () => {
  if (!activeTab?.url) return
  const uri = `tendril://share?url=${encodeURIComponent(activeTab.url)}`
  chrome.tabs.create({ url: uri })
  msgEl.textContent = 'Launching tendril share…'
})

window.addEventListener('unload', () => {
  if (statusPollTimer) clearInterval(statusPollTimer)
})

void init()
