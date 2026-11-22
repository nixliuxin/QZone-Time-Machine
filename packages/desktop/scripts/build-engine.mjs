/**
 * Build the backup worker into ONE self-contained file (out/worker/backup-worker.cjs):
 * the CLI's compiled backup code, the CommonJS engine, and its npm dependencies
 * (axios, iconv-lite, ...) are all inlined, so the packaged app needs no
 * node_modules at runtime (avoids pnpm-symlink packaging problems).
 *
 * Steps: compile the CLI (tsc) -> esbuild bundle the worker.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliRoot = resolve(root, '..', 'cli');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

// 1) Compile the CLI so cli/dist/backup.js is current.
const tsc = require.resolve('typescript/bin/tsc', { paths: [cliRoot] });
execFileSync(process.execPath, [tsc, '-p', cliRoot], { stdio: 'inherit' });

// 2) The CLI loads its CommonJS engine through `createRequire(import.meta.url)`,
//    which a bundler cannot follow. Drop that line in CLI files so the plain
//    `require('../engine/...')` calls become static and get bundled.
const CREATE_REQUIRE_LINE = /^const require = createRequire\(import\.meta\.url\);\s*$/m;
const cliDist = join(cliRoot, 'dist') + sep;
const inlineEngineRequires = {
  name: 'inline-engine-requires',
  setup(build) {
    build.onLoad({ filter: /\.js$/ }, (args) => {
      if (!args.path.startsWith(cliDist)) return undefined;
      let src = readFileSync(args.path, 'utf8');
      if (src.includes('createRequire(import.meta.url)')) {
        if (!CREATE_REQUIRE_LINE.test(src)) {
          throw new Error(`Unexpected createRequire form in ${args.path}; update build-engine.mjs`);
        }
        src = src.replace(CREATE_REQUIRE_LINE, '');
      }
      return { contents: src, loader: 'js' };
    });
  },
};

await esbuild.build({
  entryPoints: [join(root, 'src', 'worker', 'backup-worker.ts')],
  outfile: join(root, 'out', 'worker', 'backup-worker.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  // import.meta.url is only used for path lookups that the worker overrides.
  define: { 'import.meta.url': '__worker_import_meta_url' },
  banner: { js: 'const __worker_import_meta_url = require("url").pathToFileURL(__filename).href;' },
  plugins: [inlineEngineRequires],
});

console.log('worker bundle: out/worker/backup-worker.cjs');
