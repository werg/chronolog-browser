# Chronolog Browser Extension

Share any tab from your regular Chrome, Edge, Brave, or Firefox browser into a Chronolog room without opening a terminal.

## Install (unpacked)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `extension/` folder.

## Features

- **1-click "Send to shared room"**: Opens the active tab in your running Chronolog companion.
- **Mirror my exact view**: Captures a clean, password-redacted DOM snapshot straight from your signed-in browser tab—useful for strict anti-bot sites (Expedia, Vrbo, TripAdvisor, airlines) and personalized feeds.
- **1-click "Launch app"**: Triggers the `tendril://share?...` protocol handler (set up with `tendril share install-handler`).
