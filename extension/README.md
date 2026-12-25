# Chronolog Browser Extension

Host or share any tab from your regular Chrome, Edge, Brave, or Chromium browser into a Chronolog room — with **zero CLI and zero Playwright required**, via an **authenticated local bridge**, or via the **Tendril Companion** desktop sandbox.

## Install (unpacked)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `extension/` folder.

## Three Hosting Modes

### 1. Instant Host in Open Room Tab (Zero CLI, Zero Playwright)

Stream your real, authenticated browser tab directly into an open Chronolog / Tendril room tab with 1 click — no terminal, no Node CLI, no Playwright:

- **Automatic room-tab detection**: `content.js` listens for Chronolog room tabs announcing readiness and relays snapshots & remote guest inputs bidirectionally via `window.postMessage`.
- **Declarative Shadow DOM serialization**: Recursively clones open Shadow DOM trees into `<template shadowrootmode="open">` elements, including `shadowRoot.adoptedStyleSheets` CSS rules, form states, and canvases inside Web Components.
- **Extension-origin CDN stylesheet inlining**: Cross-origin `<link rel="stylesheet">` stylesheets blocked by page CORS (`SecurityError`) are fetched from the extension service worker (HTTPS only, capped at 12 per page / 512 KB each, cached in memory by URL + SHA-256) and injected as `<style data-cb-cdn-css="...">` before delivery.
- **Pre-page WebGL `preserveDrawingBuffer` shim (`webgl-preserve.js`)**: Injected in the `MAIN` world on host start and page navigation so WebGL / WebGL2 apps (Google Maps, Mapbox GL, Three.js, editors) never emit blank transparent frames on `toDataURL()`.
- **Adaptive backpressure & incremental patch metadata**: Dynamically adjusts capture debounce (`300ms` calm, `650ms` moderate, `1200ms` heavy churn / `>250 KB` DOM) and attaches `changedCount` + compact `patches` when `< 20` keyed elements change on large (`>32 KB`) pages while guaranteeing full sync on structural changes or forced captures.
- **Privacy redaction & remote safety**: Strips `<script>`/`<noscript>`, redacts passwords, credit-card, OTP, `[data-chronolog-redact]`, and `[data-sensitive]` fields, and blocks remote typing into secret fields by default.

#### Room-Tab `window.postMessage` Contract

- **Room tab → Extension (`content.js`)**:
  - `{ __cb_room_ready: true, roomId?, roomUrl?, title? }` — registers the tab with `background.js` (`cb-room-tab-ready`).
  - `{ __cb_ext_host_input: true, sessionId?, input }` — forwards a guest input (`click`, `dblclick`, `contextmenu`, `type`, `key`, `wheel`, `scroll`, `navigate`, `back`, `forward`) to `host-capture.js`.
  - `{ __cb_ext_host_control: true, sessionId?, action: 'stop' | 'capture-now' }` — optional control action from the room UI.
- **Extension (`content.js`) → Room tab**:
  - `{ __cb_ext_host: true, type: 'snapshot', sessionId, snapshot }` — delivers each enriched DOM + canvas snapshot.
  - `{ __cb_ext_host: true, type: 'probe' | 'ack' | 'session-started' | 'session-stopped', ... }` — discovery and session lifecycle events.

### 2. Instant Host via Local Bridge (Authenticated)

Relay snapshots and guest inputs through a local bridge (`http://127.0.0.1:47891` by default) authenticated with a required pairing code / `Authorization: Bearer <token>` (kept in memory for the browser session, never persisted to disk):

- `POST /v1/ext-host/session` — register a hosted tab session and receive `{ sessionId, roomUrl }`
- `POST /v1/ext-host/snapshot` — push enriched, deduplicated DOM + canvas snapshots
- `GET /v1/ext-host/inputs?sessionId=...&since=...` — poll queued guest inputs
- `POST /v1/ext-host/stop` — close the session cleanly

### 3. Tendril Companion (Full Sandbox Mode)

Works with the local Tendril desktop companion on `http://127.0.0.1:4174`:

- **1-click "Send to shared room"**: Opens the active tab in your running Chronolog companion.
- **Mirror my exact view**: Captures a one-shot, password-redacted DOM snapshot straight from your signed-in browser tab.
- **1-click "Launch app"**: Triggers the `tendril://share?...` protocol handler.

## Permissions

- `activeTab` & `scripting` — inject capture and WebGL preserve shims only into the tab you explicitly host or mirror.
- `https://*/*` — run the lightweight room-tab relay (`content.js`) and fetch cross-origin HTTPS CDN stylesheets from the service worker for accurate styling.
- `http://127.0.0.1/*` & `http://localhost/*` — communicate with local room tabs, authenticated local bridges, or the Tendril companion.
