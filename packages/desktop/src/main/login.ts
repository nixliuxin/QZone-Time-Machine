/**
 * QZone login inside a real Electron browser view (no automation flags, no
 * webdriver), so the session looks like a normal browser login. On success the
 * cookies are written in the CLI's format (cookies.json / auth.json /
 * session_meta.json) into the app's own data folder.
 */
import { BrowserWindow, session as electronSession, WebContentsView } from 'electron';
import { join } from 'node:path';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import type { Cookie } from 'electron';

export const LOGIN_TOPBAR = 48; // px reserved for the cancel bar above the login page

/** QZone web login widget (appid 549000912), same URL the CLI's qr-login uses. */
const XLOGIN_URL =
  'https://xui.ptlogin2.qq.com/cgi-bin/xlogin?proxy_url=https%3A//qzs.qq.com/qzone/v6/portal/proxy.html' +
  '&daid=5&hide_title_bar=1&low_login=0&qlogin_auto_login=1&no_verifyimg=1' +
  '&link_target=blank&appid=549000912&style=22&target=self' +
  '&s_url=https%3A//qzs.qq.com/qzone/v5/loginsucc.html%3Fpara%3Dizone' +
  '&pt_qr_app=%E6%89%8B%E6%9C%BAQQ%E7%A9%BA%E9%97%B4&pt_qr_link=https%3A//z.qzone.com/download.html' +
  '&self_regurl=https%3A//qzs.qq.com/qzone/v6/reg/index.html' +
  '&pt_qr_help_link=https%3A//z.qzone.com/download.html&pt_no_auth=0';
const QZONE_HOME = 'https://user.qzone.qq.com';
export const LOGIN_PARTITION = 'persist:qzone';

// ─── session helpers (byte-identical to packages/cli/engine/session.js) ───

function calcGtk(skey: string | undefined): number | undefined {
  if (!skey) return undefined;
  let hash = 5381;
  for (let i = 0, len = skey.length; i < len; ++i) {
    hash += (hash << 5) + skey.charCodeAt(i);
  }
  return hash & 0x7fffffff;
}

type SimpleCookie = { name: string; value: string; domain?: string; path?: string };

function pickCookie(cookies: SimpleCookie[], name: string, preferDomainContains?: string): string | undefined {
  const matches = cookies.filter((c) => c.name === name);
  if (matches.length === 0) return undefined;
  if (preferDomainContains) {
    const preferred = matches.find((c) => (c.domain || '').includes(preferDomainContains));
    if (preferred) return preferred.value;
  }
  return matches[0].value;
}

function extractUin(cookies: SimpleCookie[]): number | undefined {
  const pUin = pickCookie(cookies, 'p_uin') || pickCookie(cookies, 'uin') || '';
  const m = /\d+/.exec(pUin);
  return m ? Number(m[0]) : undefined;
}

function toSimple(cookies: Cookie[]): SimpleCookie[] {
  return cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path }));
}

export type LoginErrorCode = 'cancelled' | 'timeout' | 'parse' | 'busy' | 'unknown';
export type LoginResult = { ok: true; uin: number } | { ok: false; error: LoginErrorCode; detail?: string };

let loginView: WebContentsView | null = null;
let loginCancel: (() => void) | null = null;

export function layoutLoginView(win: BrowserWindow): void {
  if (!loginView) return;
  const [w, h] = win.getContentSize();
  loginView.setBounds({ x: 0, y: LOGIN_TOPBAR, width: w, height: Math.max(0, h - LOGIN_TOPBAR) });
}

function teardown(win: BrowserWindow): void {
  if (!loginView) return;
  try { win.contentView.removeChildView(loginView); } catch { /* window already gone */ }
  try { loginView.webContents.close(); } catch { /* already closed */ }
  loginView = null;
}

export function cancelLogin(): void {
  if (loginCancel) loginCancel();
}

class LoginError extends Error {
  constructor(public code: LoginErrorCode) { super(code); }
}

function waitForLogin(part: Electron.Session, timeoutMs = 5 * 60 * 1000): Promise<void> {
  return new Promise((resolveP, rejectP) => {
    const t0 = Date.now();
    let done = false;
    loginCancel = () => {
      if (done) return;
      done = true;
      rejectP(new LoginError('cancelled'));
    };
    const tick = async () => {
      if (done) return;
      if (Date.now() - t0 > timeoutMs) {
        done = true;
        rejectP(new LoginError('timeout'));
        return;
      }
      try {
        const all = toSimple(await part.cookies.get({}));
        const pskey = pickCookie(all, 'p_skey', '.qzone.qq.com') || pickCookie(all, 'p_skey');
        if (pskey && extractUin(all)) {
          done = true;
          resolveP();
          return;
        }
      } catch (e) {
        console.debug('cookie poll failed', e);
      }
      setTimeout(tick, 1200);
    };
    setTimeout(tick, 1200);
  });
}

/** Show the QZone login page in `win`, wait for the user, write the session into `sessionDir`. */
export async function runLogin(win: BrowserWindow, sessionDir: string): Promise<LoginResult> {
  if (loginView) return { ok: false, error: 'busy' };
  const part = electronSession.fromPartition(LOGIN_PARTITION);
  loginView = new WebContentsView({ webPreferences: { partition: LOGIN_PARTITION } });
  // Links inside the login widget (help, register) open in the default browser, not in the app.
  loginView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.contentView.addChildView(loginView);
  layoutLoginView(win);
  try {
    await loginView.webContents.loadURL(XLOGIN_URL, { httpReferrer: QZONE_HOME });
    await waitForLogin(part);

    // Visit the zone home once so all zone cookies (p_skey on .qzone.qq.com) are minted.
    try {
      await loginView.webContents.loadURL(QZONE_HOME);
      await new Promise((r) => setTimeout(r, 1500));
    } catch (e) {
      console.debug('zone home visit failed (non-fatal)', e);
    }

    const qq = toSimple(await part.cookies.get({})).filter((c) => (c.domain || '').includes('qq.com'));
    const uin = extractUin(qq);
    const pSkey = pickCookie(qq, 'p_skey', '.qzone.qq.com') || pickCookie(qq, 'p_skey');
    const gtk = calcGtk(pSkey || pickCookie(qq, 'skey') || pickCookie(qq, 'rv2'));
    if (!uin || !gtk) return { ok: false, error: 'parse' };

    if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'cookies.json'), JSON.stringify(qq, null, 2), 'utf8');
    writeFileSync(join(sessionDir, 'auth.json'), JSON.stringify({ gtk, uin, pSkey }, null, 2), 'utf8');
    writeFileSync(
      join(sessionDir, 'session_meta.json'),
      JSON.stringify({ createdAt: new Date().toISOString(), createdAtMs: Date.now() }, null, 2),
      'utf8',
    );
    return { ok: true, uin };
  } catch (e: any) {
    if (e instanceof LoginError) return { ok: false, error: e.code };
    return { ok: false, error: 'unknown', detail: String(e?.message || e) };
  } finally {
    loginCancel = null;
    teardown(win);
  }
}

/** Forget the QZone browser login so the next login starts from a fresh QR code. */
export async function clearLoginPartition(): Promise<void> {
  await electronSession.fromPartition(LOGIN_PARTITION).clearStorageData();
}
