# DoomSlate

A quiet place for notes. **Everything you write is saved in your own browser** — no account, no server, nothing leaves your device.

→ **Live:** https://jsuyog.github.io/doomslate/

## What it does
- Create "sections" (notes), write in them, delete them — with a 5-second **undo**.
- Autosaves to `localStorage` as you type.
- Search, copy, download-to-`.txt`.
- Light / dark theme.
- Works **offline** and makes **zero network requests** — a single self-contained HTML file (no build, no framework, no backend, no tracking).

## Run it
It's one file. Any of these work:
- Open `index.html` directly in a browser.
- Serve the folder with any static server (e.g. `python3 -m http.server`).
- Host the folder on any static host (GitHub Pages, Vercel, Netlify, …).

## Self-host on a phone (optional)
`deploy/` has a tiny zero-dependency Node static server (`serve.mjs`, with security headers tuned for a single inline-everything page) and a `run.sh` that serves it on loopback and fronts it with a cloudflared quick tunnel — handy for serving from a Termux/Android device.

## Privacy
Your notes never leave the browser. There is no analytics, no cookies, and the page cannot phone home (`connect-src 'none'`). Clearing the browser's site data for this origin erases the notes.
