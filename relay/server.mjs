// DoomSlate sync relay — RAM-only Yjs WebSocket server.
//
// It speaks the y-websocket protocol (sync + awareness) so the browser's WebsocketProvider talks to it
// directly. It holds each sheet's CRDT state in memory ONLY while people are connected and DELETES it the
// moment the last person for that sheet disconnects — nothing is ever written to disk. The authoritative
// copy lives in each person's browser (IndexedDB); this process is just a live forwarder.
//
// Implements the canonical y-websocket server message handling (writeSyncStep1 on connect, broadcast
// updates, awareness relay, ping/pong liveness) on the maintained primitives (yjs, y-protocols, lib0, ws).
import http from 'node:http';
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

const HOST = process.env.DS_RELAY_HOST ?? '127.0.0.1';
const PORT = Number(process.env.DS_RELAY_PORT ?? 1234);
const PING_TIMEOUT = 30000;
const MAX_ROOM = 256;        // max distinct sheets held at once (DoS bound)
const MAX_MSG_BYTES = 1 << 20; // 1 MiB per message

const messageSync = 0;
const messageAwareness = 1;

/** @type {Map<string, WSSharedDoc>} */
const docs = new Map();

class WSSharedDoc extends Y.Doc {
  constructor(name) {
    super({ gc: true });
    this.name = name;
    /** @type {Map<object, Set<number>>} conn -> controlled awareness clientIds */
    this.conns = new Map();
    this.awareness = new awarenessProtocol.Awareness(this);
    this.awareness.setLocalState(null);

    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated, removed);
      if (origin && this.conns.has(origin)) {
        const ids = this.conns.get(origin);
        added.forEach((id) => ids.add(id));
        removed.forEach((id) => ids.delete(id));
      }
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, messageAwareness);
      encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
      const buf = encoding.toUint8Array(enc);
      this.conns.forEach((_, c) => send(this, c, buf));
    });

    this.on('update', (update, _origin, doc) => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, messageSync);
      syncProtocol.writeUpdate(enc, update);
      const buf = encoding.toUint8Array(enc);
      doc.conns.forEach((_, c) => send(doc, c, buf));
    });
  }
}

function getDoc(name) {
  let doc = docs.get(name);
  if (!doc) {
    if (docs.size >= MAX_ROOM) {
      // Evict an empty-ish room if we are at the cap. All our docs with 0 conns are already deleted,
      // so at the cap every doc has >=1 conn; refuse rather than thrash.
      throw new Error('room cap reached');
    }
    doc = new WSSharedDoc(name);
    docs.set(name, doc);
  }
  return doc;
}

function send(doc, conn, m) {
  if (conn.readyState !== 0 && conn.readyState !== 1) return closeConn(doc, conn);
  try {
    conn.send(m, (err) => { if (err) closeConn(doc, conn); });
  } catch { closeConn(doc, conn); }
}

function closeConn(doc, conn) {
  if (doc.conns.has(conn)) {
    const controlled = doc.conns.get(conn);
    doc.conns.delete(conn);
    awarenessProtocol.removeAwarenessStates(doc.awareness, Array.from(controlled), null);
    if (doc.conns.size === 0) {
      // Last person left: forget the sheet entirely. Nothing persisted, ever.
      doc.destroy();
      docs.delete(doc.name);
    }
  }
  try { conn.close(); } catch {}
}

function onMessage(conn, doc, message) {
  try {
    const enc = encoding.createEncoder();
    const dec = decoding.createDecoder(message);
    const type = decoding.readVarUint(dec);
    switch (type) {
      case messageSync:
        encoding.writeVarUint(enc, messageSync);
        syncProtocol.readSyncMessage(dec, enc, doc, conn);
        if (encoding.length(enc) > 1) send(doc, conn, encoding.toUint8Array(enc));
        break;
      case messageAwareness:
        awarenessProtocol.applyAwarenessUpdate(doc.awareness, decoding.readVarUint8Array(dec), conn);
        break;
      default:
        break; // ignore unknown types
    }
  } catch (e) {
    console.error('[relay] message error:', e.message);
    closeConn(doc, conn);
  }
}

function setupConn(conn, roomName) {
  conn.binaryType = 'arraybuffer';
  let doc;
  try {
    doc = getDoc(roomName);
  } catch {
    try { conn.close(1013, 'busy'); } catch {}
    return;
  }
  doc.conns.set(conn, new Set());

  conn.on('message', (m) => {
    const bytes = m instanceof ArrayBuffer ? new Uint8Array(m) : new Uint8Array(m.buffer, m.byteOffset, m.byteLength);
    if (bytes.byteLength > MAX_MSG_BYTES) return closeConn(doc, conn);
    onMessage(conn, doc, bytes);
  });

  // Liveness: ping/pong, close a connection that stops answering (matters behind a tunnel/proxy).
  let alive = true;
  conn.on('pong', () => { alive = true; });
  const pinger = setInterval(() => {
    if (!alive) { clearInterval(pinger); return closeConn(doc, conn); }
    if (doc.conns.has(conn)) { alive = false; try { conn.ping(); } catch { closeConn(doc, conn); } }
    else clearInterval(pinger);
  }, PING_TIMEOUT);
  conn.on('close', () => { clearInterval(pinger); closeConn(doc, conn); });

  // 1) send our sync step 1 (state vector) so the client can send us what we're missing
  {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, messageSync);
    syncProtocol.writeSyncStep1(enc, doc);
    send(doc, conn, encoding.toUint8Array(enc));
  }
  // 2) send current awareness (who else is here)
  const states = doc.awareness.getStates();
  if (states.size > 0) {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, messageAwareness);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(doc.awareness, Array.from(states.keys())));
    send(doc, conn, encoding.toUint8Array(enc));
  }
}

const server = http.createServer((req, res) => {
  // A tiny health endpoint; everything real happens over WS. No sheet contents are ever exposed here.
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`doomslate relay ok — ${docs.size} live sheet(s)\n`);
    return;
  }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG_BYTES });
wss.on('connection', setupConn);

server.on('upgrade', (req, socket, head) => {
  const room = decodeURIComponent((req.url ?? '/').slice(1).split('?')[0]) || 'default';
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, room));
});

server.listen(PORT, HOST, () => {
  console.log(`[relay] DoomSlate sync on ws://${HOST}:${PORT}  (RAM-only, forgets each sheet when empty)`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); });
