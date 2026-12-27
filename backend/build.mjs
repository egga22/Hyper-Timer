import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

const postgres = process.argv.includes('--postgres');
await mkdir('dist-backend', { recursive: true });
await build({
  entryPoints: [postgres ? 'backend/index.mjs' : 'backend/d1/entry.mjs'],
  outfile: 'dist-backend/index.mjs',
  minify: true,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }
});
await writeFile('dist-backend/package.json', '{"type":"module"}');
