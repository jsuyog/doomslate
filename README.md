# DoomSlate

A quiet place for notes — **share a link and write together, live.**

→ **Live:** https://jsuyog.github.io/doomslate/

## What it does
- Each **sheet** has its own link (`…/doomslate/#<id>`). Press **Share**, send the link, and anyone who opens it can edit the sheet **with you in real time**.
- Edits merge with no clobbering (a **Yjs CRDT**), even when people type at once.
- Each browser keeps its own copy in **IndexedDB**, so a sheet works offline and syncs when it reconnects.
- Live **presence** (who else is here), connection **status**, search, copy, download-to-`.txt`, light/dark.

## How sync works
- The front-end is static (GitHub Pages). It connects to a tiny **RAM-only relay** that forwards live edits between everyone on a sheet and **stores nothing on disk** — when the last person leaves a sheet, the relay forgets it. The real copy always lives in each person's browser.
- Relay endpoint is set in [`config.js`](config.js); the reference deployment runs it on a phone behind an ngrok static domain (`relay/`).

## Privacy, honestly
A shared sheet is **not** private: its text passes through the relay so collaborators can sync, and **anyone with the link can read and edit it** (the link is the only key — treat it like a password). There are no accounts and no access control. For end-to-end-encrypted, membership-controlled rooms, that's a different, heavier app.

## Develop
```
npm install
npm run build          # bundles src/app.js -> doomslate.bundle.js, emits index.html
# serve the folder statically; run a relay locally:
cd relay && npm install && DS_RELAY_PORT=1234 node server.mjs
```
Point `config.js` at your relay (`ws://127.0.0.1:1234` for local).

## Self-host the relay (phone / any box)
`relay/` is a zero-config Node server. `relay/run.sh` starts it on loopback and fronts it with an ngrok static domain (the authtoken lives only in ngrok's own config, never here).
