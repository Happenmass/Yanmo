import { contextBridge, ipcRenderer } from 'electron';
import type {
  ActionName,
  DesktopAPI,
  LibrarySnapshot,
  MainWindowState,
  OverlayWindowState,
  TranslationWindowState,
} from './ipc-contract';

let overlaySnapshot: OverlayWindowState | null = null;

const api: DesktopAPI = {
  state: () => ipcRenderer.invoke('yanmo:state'),
  mainState: () => ipcRenderer.invoke('yanmo:mainState'),
  library: () => ipcRenderer.invoke('yanmo:library'),
  overlayState: () => ipcRenderer.invoke('yanmo:overlayState').then(value => {
    const next = value as OverlayWindowState | null;
    if (next && (!overlaySnapshot || next.seq >= overlaySnapshot.seq)) {
      overlaySnapshot = next;
    }
    return value;
  }),
  translationState: () => ipcRenderer.invoke('yanmo:translationState'),
  dailyUsage: day => ipcRenderer.invoke('yanmo:dailyUsage', day),
  manuscriptAttachments: id => ipcRenderer.invoke('yanmo:manuscriptAttachments', id),
  invoke: ((action: ActionName, args?: unknown) => ipcRenderer.invoke('yanmo:action', action, args)) as DesktopAPI['invoke'],
  subscribeMain(listener) {
    const handler = (_event: Electron.IpcRendererEvent, value: MainWindowState) => listener(value);
    ipcRenderer.on('yanmo:mainState', handler);
    return () => { ipcRenderer.removeListener('yanmo:mainState', handler); };
  },
  subscribeLibrary(listener) {
    const handler = (_event: Electron.IpcRendererEvent, value: LibrarySnapshot) => listener(value);
    ipcRenderer.on('yanmo:library', handler);
    return () => { ipcRenderer.removeListener('yanmo:library', handler); };
  },
  subscribeOverlay(listener) {
    const handler = (_event: Electron.IpcRendererEvent, value: OverlayWindowState) => {
      if (!overlaySnapshot || value.seq >= overlaySnapshot.seq) {
        overlaySnapshot = value;
      }
      listener(value);
    };
    const meter = (_event: Electron.IpcRendererEvent, value: { level: number; seconds: number }) => {
      if (overlaySnapshot) {
        overlaySnapshot = { ...overlaySnapshot, ...value };
        listener(overlaySnapshot);
      }
    };
    ipcRenderer.on('yanmo:overlayState', handler);
    ipcRenderer.on('yanmo:meter', meter);
    return () => {
      ipcRenderer.removeListener('yanmo:overlayState', handler);
      ipcRenderer.removeListener('yanmo:meter', meter);
    };
  },
  subscribeTranslation(listener) {
    const handler = (_event: Electron.IpcRendererEvent, value: TranslationWindowState) => listener(value);
    ipcRenderer.on('yanmo:translationState', handler);
    return () => { ipcRenderer.removeListener('yanmo:translationState', handler); };
  },
};

contextBridge.exposeInMainWorld('yanmo', api);
