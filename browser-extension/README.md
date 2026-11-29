# JARVIS Browser Assistant

An ASAA / JARVIS browsing assistant for Chrome, Edge, Brave, Opera, Arc (and other Chromium browsers) and Firefox.
It talks only to your local JARVIS (`http://127.0.0.1:<port>`), reads a page only when you ask, and learns nothing without your approval.

## Editions

One source tree builds two editions that install side by side (different names, ids, icons and shortcuts):

- **JARVIS Learn (Browser)** (amber icon with a badge): training edition. Each query you run sends a research trace
  (query, pages read in order, passages used, answer, your rating/correction) to JARVIS as a pending item.
  Approve or reject traces in Studio, Learning page; approved traces become reusable recipes.
- **JARVIS (Browser)** (teal icon): assistant edition. Never records pages, traces, history or ratings. Answers use
  approved knowledge and recipes only and list which ones were used.

## Build

```
npm run build:browser-extension
```

Outputs `browser-extension/dist/learn-chromium`, `dist/learn-firefox`, `dist/assist-chromium` and `dist/assist-firefox`.

## Create a browser key

Each key has an edition chosen at creation (default `assist`). Use a `learn` key with the Learn edition and an
`assist` key with the assistant edition; an assist key gets 403 on every trace or learning write.

```
npm run browser-key -- create chrome-learn --edition learn
npm run browser-key -- create chrome-assist --edition assist
```

(or Studio, Learning page, "From the browser": pick the edition, then "Create browser key"). The key is shown once;
JARVIS stores only its hash. Revoke with `npm run browser-key -- revoke <name>` or from Studio. JARVIS must be running.

## Load unpacked

Chrome / Edge / Brave / Opera / Arc: open `chrome://extensions` (Edge `edge://extensions`), enable Developer mode, choose
"Load unpacked" and select `browser-extension/dist/learn-chromium` and/or `browser-extension/dist/assist-chromium`.
Click the edition's toolbar icon to open its side panel.

Firefox: open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on" and select
`browser-extension/dist/learn-firefox/manifest.json` and/or `browser-extension/dist/assist-firefox/manifest.json`.
Open the sidebar from the toolbar icon (or View, Sidebar).

## Connect

Open "Settings and privacy" in the panel, keep the address `http://127.0.0.1:3000` (use your JARVIS port), paste the
browser key, press Save. "Forget key" removes it. By default the key is kept only for the browser session.

## Privacy

- No host access to the web: only `activeTab` (granted when you click the icon, use the context menu or the summarize shortcut: Alt+Shift+S assist, Alt+Shift+L learn).
- Banking, mail and health sites are blocked by default (editable); private windows are disabled.
- Password and payment fields are never read; text is redacted before it is sent; only loopback JARVIS URLs are used.
- Pages you read are saved in JARVIS as pending; approve or reject them in Studio, Learning page.
