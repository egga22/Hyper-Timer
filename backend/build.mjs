import { build } from 'esbuild';

if (process.argv.includes('--postgres')) throw new Error('The live API requires its D1 binding.');
await build({
  entryPoints: ['backend/index.mjs'],
  outfile: 'dist-worker/index.mjs',
  minify: true,
  bundle: true,
  platform: 'node',
  target: 'es2022',
  conditions: ['workerd', 'worker', 'browser'],
  external: ['cloudflare:*'],
  format: 'esm',
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }
});
