// Zero-dependency static server for DoomSlate (v1). Serves ONLY files under ROOT, adds security headers,
// and uses a CSP tuned for a single self-contained page: everything (script, style, SVG, favicon) is inline,
// and the app makes NO network requests at all, so the policy allows inline script/style + data: images and
// blocks literally everything else — no external script, no connections, no framing.
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { join, normalize, resolve, extname, sep } from 'node:path';

const HOST = process.env.DS_HOST ?? '127.0.0.1';
const PORT = Number(process.env.DS_PORT ?? 8090);
const ROOT = resolve(process.env.DS_ROOT ?? '.');
const BEHIND_TLS = process.env.DS_TLS === '1';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};

// Inline-everything, zero-network page. 'unsafe-inline' is required for the inline <script>/<style>; it is
// low-risk here because there is no server-side data, no external input, and user note text is HTML-escaped
// before it ever reaches the DOM. connect-src 'none' guarantees the page cannot phone home.
const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function headers(res, type, immutable) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), payment=(), serial=(), bluetooth=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (BEHIND_TLS) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (type) res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
}

function deny(res, code) {
  headers(res, 'text/plain; charset=utf-8', false);
  res.statusCode = code;
  res.end(code === 404 ? 'not found\n' : 'bad request\n');
}

async function resolveInRoot(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const rel = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, '');
  const candidate = resolve(join(ROOT, rel));
  if (candidate !== ROOT && !candidate.startsWith(ROOT + sep)) return null;
  try {
    const real = await realpath(candidate);
    if (real !== ROOT && !real.startsWith(ROOT + sep)) return null;
    const st = await stat(real);
    if (st.isDirectory()) return null;
    return { path: real, size: st.size };
  } catch { return null; }
}

const server = createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 400);
  const urlPath = (req.url ?? '/').split('?')[0].split('#')[0];
  const target = urlPath === '/' ? '/index.html' : urlPath;
  let found = await resolveInRoot(target);
  if (!found && extname(target) === '') found = await resolveInRoot('/index.html');
  if (!found) return deny(res, 404);
  const ext = extname(found.path).toLowerCase();
  const isEntry = found.path.endsWith('index.html');
  headers(res, TYPES[ext] ?? 'application/octet-stream', !isEntry && /\-[A-Za-z0-9_]{8,}\./.test(found.path));
  res.setHeader('Content-Length', String(found.size));
  if (req.method === 'HEAD') return res.end();
  createReadStream(found.path).on('error', () => res.destroy()).pipe(res);
});

server.on('clientError', (_e, socket) => socket.destroy());
server.listen(PORT, HOST, () => console.log(`[doomslate] serving ${ROOT} on http://${HOST}:${PORT} (tls-front=${BEHIND_TLS ? 'yes' : 'no'})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
