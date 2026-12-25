// SPDX-License-Identifier: MIT
const PORT = 4174
const $ = id => document.getElementById(id)
const urlEl = $('url')
const statusEl = $('status')
const shareBtn = $('share')
const launchBtn = $('launch')
const mirrorBox = $('mirror')
const cmdEl = $('cmd')
const msgEl = $('msg')

let activeTab = null
let companionUp = false

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  activeTab = tab
  const url = tab?.url || ''
  if (!/^https?:/i.test(url)) {
    urlEl.textContent = 'Open a website tab to share it.'
    launchBtn.disabled = true
    return
  }
  urlEl.textContent = `${tab.title ? `${tab.title} — ` : ''}${url}`
  cmdEl.textContent = `tendril share "${url}"`
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/status`, { signal: AbortSignal.timeout(800) })
    const info = await res.json()
    if (info.ok) {
      companionUp = true
      statusEl.className = 'status ok'
      statusEl.textContent = info.paired ? 'Companion connected to your room.' : 'Companion running — ready to open this tab.'
      shareBtn.disabled = false
    }
  } catch {
    statusEl.className = 'status wait'
    statusEl.textContent = 'Companion not running yet. Click “Launch app” or run the command below.'
  }
}

shareBtn.addEventListener('click', async () => {
  if (!activeTab?.url || !companionUp) return
  shareBtn.disabled = true
  msgEl.textContent = 'Sending to your shared room…'
  try {
    let snapshot = null
    if (mirrorBox.checked && activeTab.id != null) {
      const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ['content.js'] })
      snapshot = result
    }
    const res = await fetch(`http://127.0.0.1:${PORT}/share-tab`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(snapshot ? { ...snapshot, mirror: true } : { url: activeTab.url, title: activeTab.title }),
    })
    if (!res.ok) throw new Error(`Companion returned ${res.status}`)
    msgEl.textContent = mirrorBox.checked ? 'Mirrored this tab into your shared room.' : 'Opened this tab in your shared room.'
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

void init()
