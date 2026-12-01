// Bundles the collaborative app (Yjs + providers) into one module and emits the Pages files at repo root.
import { build } from 'esbuild';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

await build({
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'esm',
  minify: true,
  target: ['es2020'],
  outfile: 'doomslate.bundle.js',
  legalComments: 'none',
});

writeFileSync('index.html', readFileSync('src/index.template.html', 'utf8'));
if (!existsSync('config.js')) {
  writeFileSync('config.js', '// Relay endpoint. Overwritten at deploy with the phone\'s permanent ngrok wss URL.\nwindow.DOOMSLATE_RELAY = "ws://127.0.0.1:1234";\n');
}
console.log('built: index.html + doomslate.bundle.js (config.js kept)');
