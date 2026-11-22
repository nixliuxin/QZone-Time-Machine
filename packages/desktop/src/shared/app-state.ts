/** State the main process pushes to the renderer (the renderer only displays it). */
import type { RunState } from './run-state';

export interface AccountInfo {
  status: 'none' | 'valid' | 'expired';
  uin?: number;
  nickname?: string;
}

export interface Settings {
  saveDir: string;
  downloadMedia: boolean;
}

/** One archive on the home screen. */
export interface ArchiveEntry {
  /** Library: folder name or zip name without extension. External: "ext:" + its path. */
  id: string;
  kind: 'dir' | 'zip';
  /** In the save location, or added with "open other archive" (remembered by path). */
  location: 'library' | 'external';
  /** Remembered path of an external archive (shown when it is missing). */
  path?: string;
  uin?: number;
  nickname: string;
  counts: Record<string, number>;
  updatedAt: string;
  /** Bytes on disk; -1 while unknown. */
  sizeBytes: number;
  status: 'complete' | 'incomplete' | 'running' | 'missing';
  /** Can be opened in the viewer (has index.html, or is a zip). */
  viewable: boolean;
  avatarUrl: string;
  /** Why Update is unavailable (null = allowed). */
  updateBlocked: null | 'zip' | 'busy' | 'not_logged_in' | 'other_account';
}

export type PreviousRun = 'none' | 'incomplete' | 'complete';

export interface BrowseState {
  active: boolean;
  atHome: boolean;
  hasHome: boolean;
  /** Last "open other archive" attempt found nothing. */
  notFound: boolean;
}

export interface AppState {
  account: AccountInfo;
  loggingIn: boolean;
  loginError: string;
  settings: Settings;
  run: RunState;
  /** Archive id the current / last job writes to. */
  runArchiveId: string;
  archives: ArchiveEntry[];
  browse: BrowseState;
  previous: PreviousRun;
  version: string;
}

export type ApiCall =
  | 'login' | 'cancelLogin' | 'logout' | 'chooseDir' | 'setDownload'
  | 'start' | 'update' | 'stop' | 'dismiss'
  | 'view' | 'viewRun' | 'reveal' | 'remove' | 'openOther' | 'relocate' | 'forget'
  | 'browseHome' | 'browseClose' | 'browseExternal'
  | 'openLog' | 'refresh' | 'openRepo';
