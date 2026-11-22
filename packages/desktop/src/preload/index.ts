import { contextBridge, ipcRenderer } from 'electron';
import type { ApiCall, AppState } from '../shared/app-state';

const api = {
  getState: (): Promise<AppState> => ipcRenderer.invoke('state:get'),
  onState: (cb: (s: AppState) => void): (() => void) => {
    const handler = (_e: unknown, s: AppState) => cb(s);
    ipcRenderer.on('state', handler);
    return () => ipcRenderer.removeListener('state', handler);
  },
  call: (name: ApiCall, arg?: unknown): Promise<void> => ipcRenderer.invoke('api', name, arg),
};

contextBridge.exposeInMainWorld('qz', api);

export type QzApi = typeof api;
