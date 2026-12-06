import fs from 'node:fs';
import { defineConfig } from 'vite';

const havok = JSON.parse(fs.readFileSync('node_modules/@babylonjs/havok/package.json', 'utf8')) as { version: string };

// Cross-origin isolation gives the page SharedArrayBuffer, which the multithreaded Jolt build needs.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { port: 5199, headers: isolation },
  preview: { headers: isolation },
  build: { target: 'es2022' },
  // The multithreaded Jolt build starts its workers from an ES module with top-level await.
  worker: { format: 'es' },
  define: { __HAVOK_VERSION__: JSON.stringify(havok.version) },
  optimizeDeps: { exclude: ['@babylonjs/havok', 'box3d.js', 'jolt-physics'] },
});
