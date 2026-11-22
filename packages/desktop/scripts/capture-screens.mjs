/**
 * Render every app screen with mocked state (fake account, no network, no login)
 * into PNGs. Windows stay hidden (offscreen rendering); each run exits on its own.
 * Requires a prior `pnpm run build`.
 *   node scripts/capture-screens.mjs <output-dir>
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.argv[2] || join(root, 'screens'));
const electron = createRequire(import.meta.url)('electron');

// [file name, mock scenario, start view, theme]
const shots = [
  ['1-home-empty', 'home-empty', 'home', 'light'],
  ['2-home', 'home', 'home', 'light'],
  ['3-home-running', 'home-running', 'home', 'light'],
  ['4-new-login', 'new-login', 'new', 'light'],
  ['5-new-ready', 'new-ready', 'new', 'light'],
  ['6-task-running', 'task-running', 'task', 'light'],
  ['6-task-running-dark', 'task-running', 'task', 'dark'],
  ['7-task-error-auth', 'task-error-auth', 'task', 'light'],
  ['8-task-error-rate', 'task-error-rate', 'task', 'light'],
  ['9-task-done', 'task-done', 'task', 'light'],
  ['10-settings', 'settings', 'settings', 'light'],
];

mkdirSync(outDir, { recursive: true });
for (const [name, scenario, view, theme] of shots) {
  const file = join(outDir, `${name}.png`);
  const r = spawnSync(electron, ['.'], {
    cwd: root,
    env: { ...process.env, QZTM_MOCK: scenario, QZTM_VIEW: view, QZTM_SHOT: file, QZTM_THEME: theme },
    stdio: 'ignore',
    timeout: 60000,
  });
  console.log(`${r.status === 0 ? 'ok  ' : `FAIL(${r.status ?? r.signal})`} ${file}`);
}
