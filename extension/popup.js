// SPDX-License-Identifier: MIT
const COMPANION_PORT = 4174
const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:47891'
const STORAGE_BRIDGE_URL = 'cb.extHost.bridgeUrl'

const $ = id => document.getElementById(id)

// Shared tab header
const urlEl = $('url')

// Instant Extension-Native Hosting controls
const hostCard = $('host-card')
const hostBadge = $('host-badge')
const hostStatusEl = $('host-status')
const bridgeUrlInput = $('bridge-url')
const bridgeTokenInput = $('bridge-token')
const hostToggleBtn = $('host-toggle')
const hostStatsEl = $('host-stats')
const snapCountEl = $('snap-count')
const bridgeStateEl = $('bridge-state')
const inviteBox = $('invite-box')
const inviteUrlEl = $('invite-url')
const copyInviteBtn = $('copy-invite')
const hostMsgEl = $('host-msg')

// Existing Tendril Companion controls
const statusEl = $('status')
const shareBtn = $('share')
const launchBtn = $('launch')
const mirrorBox = $('mirror')
const cmdEl = $('cmd')
const msgEl = $('msg')

let activeTab = null
let companionUp = false
let hostingSession = null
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

function renderHostSession(session) {
  hostingSession = session || null
  const isLive = Boolean(session)

  hostCard.classList.toggle('live-card', isLive)
  hostBadge.classList.toggle('hidden', !isLive)
  hostBadge.classList.toggle('live', isLive)
  hostStatsEl.classList.toggle('hidden', !isLive)

  if (isLive) {
    hostToggleBtn.textContent = 'Stop Hosting'
    hostToggleBtn.className = 'danger'
    bridgeUrlInput.disabled = true
    bridgeTokenInput.disabled = true
    snapCountEl.textContent = String(session.snapshotsSent || 0)

    if (session.bridgeConnected) {
      hostStatusEl.className = 'status ok'
      hostStatusEl.textContent = 'Hosting this tab live (no Playwright).'
      bridgeStateEl.textContent = 'Bridge connected'
    } else {
      hostStatusEl.className = 'status warn'
      hostStatusEl.textContent = 'Live capture running in local mirror mode.'
      bridgeStateEl.textContent = 'Bridge offline'
    }

    if (session.roomUrl) {
      inviteUrlEl.textContent = session.roomUrl
      inviteBox.classList.remove('hidden')
    } else {
      inviteBox.classList.add('hidden')
    }

    if (session.lastError) {
      hostMsgEl.textContent = session.lastError
    }
  } else {
    hostToggleBtn.textContent = 'Start Hosting'
    hostToggleBtn.className = 'primary'
    bridgeUrlInput.disabled = false
    bridgeTokenInput.disabled = false
    inviteBox.classList.add('hidden')
  }
}

async function refreshHostStatus() {
  if (!activeTab || typeof activeTab.id !== 'number') return
  try {
    const res = await sendRuntimeMessage({ type: 'cb-ext-host-status', tabId: activeTab.id })
    if (res?.ok) {
      renderHostSession(res.active ? res.session : null)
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
      if (!hostingSession) {
        hostStatusEl.className = 'status ok'
        hostStatusEl.textContent = `Local bridge ready at ${clean}.`
      }
      return true
    }
  } catch {
    // Bridge not listening on that URL.
  }
  if (!hostingSession) {
    hostStatusEl.className = 'status wait'
    hostStatusEl.textContent = `No bridge detected at ${clean}. Start bridge or enter a custom URL.`
  }
  return false
}

async function probeCompanion() {
  try {
    const res = await fetch(`http://127.0.0.1:${COMPANION_PORT}/status`, { signal: AbortSignal.timeout(800) })
    const info = await res.json()
    if (info.ok) {
      companionUp = true
      statusEl.className = 'status ok'
      statusEl.textContent = info.paired
        ? 'Companion connected to your room.'
        : 'Companion running — ready to open this tab.'
      shareBtn.disabled = false
      return
    }
  } catch {
    // Companion not running.
  }
  statusEl.className = 'status wait'
  statusEl.textContent = 'Companion not running yet. Click “Launch app” or run the command below.'
}

async function init() {
  bridgeUrlInput.value = readSavedBridgeUrl()
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  activeTab = tab
  const url = tab?.url || ''

  if (!/^https?:/i.test(url)) {
    urlEl.textContent = 'Open a website tab (http/https) to host or share it.'
    hostToggleBtn.disabled = true
    launchBtn.disabled = true
    hostStatusEl.className = 'status wait'
    hostStatusEl.textContent = 'Switch to a regular website tab to host.'
    return
  }

  urlEl.textContent = `${tab.title ? `${tab.title} — ` : ''}${url}`
  cmdEl.textContent = `tendril share "${url}"`
  hostToggleBtn.disabled = false

  await refreshHostStatus()
  await Promise.all([probeLocalBridge(bridgeUrlInput.value), probeCompanion()])

  statusPollTimer = setInterval(() => {
    if (hostingSession) void refreshHostStatus()
  }, 1000)
}

bridgeUrlInput.addEventListener('change', () => {
  const val = bridgeUrlInput.value.trim() || DEFAULT_BRIDGE_URL
  bridgeUrlInput.value = val
  saveBridgeUrl(val)
  void probeLocalBridge(val)
})

hostToggleBtn.addEventListener('click', async () => {
  if (!activeTab || typeof activeTab.id !== 'number') return
  hostToggleBtn.disabled = true
  hostMsgEl.textContent = ''

  try {
    if (hostingSession) {
      hostMsgEl.textContent = 'Stopping live hosting…'
      const res = await sendRuntimeMessage({ type: 'cb-ext-host-stop', tabId: activeTab.id })
      if (!res?.ok) throw new Error(res?.error || 'Could not stop hosting')
      renderHostSession(null)
      hostMsgEl.textContent = 'Stopped sharing this tab.'
      void probeLocalBridge(bridgeUrlInput.value)
    } else {
      const bridgeUrl = bridgeUrlInput.value.trim() || DEFAULT_BRIDGE_URL
      saveBridgeUrl(bridgeUrl)
      hostMsgEl.textContent = 'Starting live tab capture…'
      const res = await sendRuntimeMessage({
        type: 'cb-ext-host-start',
        tabId: activeTab.id,
        bridgeUrl,
        token: bridgeTokenInput.value.trim(),
        url: activeTab.url,
        title: activeTab.title,
      })
      if (!res?.ok) throw new Error(res?.error || 'Could not start hosting')
      renderHostSession(res.session)
      hostMsgEl.textContent = res.session?.bridgeConnected
        ? 'Tab is live! Share the invite link below.'
        : res.session?.lastError || 'Live capture started.'
    }
  } catch (err) {
    hostMsgEl.textContent = `Error: ${err.message}`
  } finally {
    hostToggleBtn.disabled = false
  }
})

copyInviteBtn.addEventListener('click', async () => {
  const link = hostingSession?.roomUrl || inviteUrlEl.textContent.trim()
  if (!link) return
  try {
    await navigator.clipboard.writeText(link)
    const prev = copyInviteBtn.textContent
    copyInviteBtn.textContent = 'Copied!'
    setTimeout(() => { copyInviteBtn.textContent = prev }, 1500)
  } catch {
    hostMsgEl.textContent = 'Could not copy automatically — select the URL above.'
  }
})

// Existing Tendril Companion actions
shareBtn.addEventListener('click', async () => {
  if (!activeTab?.url || !companionUp) return
  shareBtn.disabled = true
  msgEl.textContent = 'Sending to your shared room…'
  try {
    let snapshot = null
    if (mirrorBox.checked && activeTab.id != null) {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        files: ['content.js'],
      })
      snapshot = result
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
