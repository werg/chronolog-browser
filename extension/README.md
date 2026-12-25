# Chronolog Browser Extension

Host or share any tab from your regular Chrome, Edge, Brave, or Chromium browser into a Chronolog room — with **zero Playwright install** or via the **Tendril Companion** desktop bridge.

## Install (unpacked)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `extension/` folder.

## Two Hosting Modes

### 1. Instant Host This Tab (No Playwright)

Host your real, authenticated browser tab directly from the extension without launching a headless Playwright browser:

- **Privacy-redacted live DOM capture**: Strips `<script>`/`<noscript>`, redacts password, credit-card, OTP, `[data-chronolog-redact]`, and `[data-sensitive]` fields, and syncs non-secret live form state.
- **Self-contained styling**: Resolves relative `href`/`src`/`srcset` URLs and inlines same-origin CSS rules (`document.styleSheets`) so guests render the page accurately without Playwright fetching stylesheets.
- **Hybrid WebGL / 2D Canvas capture**: Detects visible non-blank `<canvas>` elements (up to 4 canvases, capped at 256 KB each) and streams throttled WebP/PNG frames alongside the DOM.
- **Remote guest interaction**: Dispatches guest clicks, double-clicks, right-clicks, typing (using native property setters for React/Vue compatibility), keys, wheel/scroll, and navigation onto the hosted tab — while blocking remote typing into password/credit-card fields by default.
- **Clear live indicator**: Shows a green `LIVE` toolbar badge and a subtle in-page *"Sharing tab live · Stop"* pill (excluded from captured snapshots) so you can stop with one click at any time.

#### Local Bridge Contract

By default, Instant Hosting connects to a local bridge at `http://127.0.0.1:47891` (configurable in the popup, with optional `Authorization: Bearer <token>`):

- `POST /v1/ext-host/session` — register a hosted tab session and receive `{ sessionId, roomUrl }`
- `POST /v1/ext-host/snapshot` — push deduplicated DOM + canvas snapshots
- `GET /v1/ext-host/inputs?sessionId=...&since=...` — poll queued guest inputs
- `POST /v1/ext-host/stop` — close the session cleanly

### 2. Tendril Companion (Playwright / Desktop App)

Works seamlessly with the existing local Tendril companion on `http://127.0.0.1:4174`:

- **1-click "Send to shared room"**: Opens the active tab in your running Chronolog companion.
- **Mirror my exact view**: Captures a one-shot, password-redacted DOM snapshot straight from your signed-in browser tab (`content.js`).
- **1-click "Launch app"**: Triggers the `tendril://share?...` protocol handler (set up with `tendril share install-handler`).

## Permissions

Only minimal, transparent permissions are requested:

- `activeTab` & `scripting` — inject capture scripts on demand only into the tab you explicitly choose to share or host.
- `http://127.0.0.1/*` & `http://localhost/*` — talk to your local Chronolog bridge or Tendril companion.
