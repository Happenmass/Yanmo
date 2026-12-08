import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, safeStorage, screen, shell, systemPreferences, Tray } from 'electron';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { Controller } from './controller';
import { NativeBridge } from './processes';
import { InferenceService } from './inference';
import { toMainWindowState, toOverlayWindowState, toTranslationWindowState } from './ipc-contract';
import { createIpcRouter } from './ipc-router';
import { McpHost } from './mcp-host';
import { LibraryStore } from './store';
import { SyncEngine } from './sync-engine';
import { FileKnownHubStore, SyncPairingService, type SyncSecretsRecord, type SyncSecretStore } from './sync-pairing';
import { findUpdate, installOnExit, stageUpdate, UpdateError } from './updates';
import { AcpmSettings, AppState, busy, Capability, CAPABILITIES, checkAcpmURL, defaultSettings, Settings } from './shared';

let mainWindow: BrowserWindow;
let overlay: BrowserWindow;
let translation: BrowserWindow;
let tray: Tray;
let trayMenu: Menu | undefined;
let controller: Controller;
let syncPairing: SyncPairingService;
let syncEngine: SyncEngine;
let mcpHost: McpHost;
let quitting = false;
let initialized = false;
let trayState = '';
const root = app.isPackaged ? process.resourcesPath : resolve(__dirname, '..');
const index = app.isPackaged ? join(app.getAppPath(), 'web/index.html') : join(root, 'web/index.html');
const indexURL = pathToFileURL(index).href;
const preload = join(__dirname, 'preload.cjs');
// Leave room for the upward entrance; the visible pill still rests 30px above the work area bottom.
const overlaySize = { width: 220, height: 80, bottom: 8 };
const dataDirectory = process.env.YANMO_DATA_DIR || join(app.getPath('appData'), 'Yanmo', 'electron');
app.setName('言墨');
app.setPath('userData', dataDirectory);
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => reveal());

function updateDock(visible: boolean) {
  app.setActivationPolicy(controller.state.settings.showDock && visible ? 'regular' : 'accessory');
}
function reveal() {
  if (!mainWindow || mainWindow.isDestroyed() || quitting) return;
  // Restore the normal activation policy before focusing a window from the tray.
  updateDock(true);
  mainWindow.show(); mainWindow.focus();
}
function external(url: string) {
  try { if (['https:', 'http:'].includes(new URL(url).protocol)) void shell.openExternal(url); } catch { /* Invalid links stay inert. */ }
}
function secureWindow(window: BrowserWindow) {
  window.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  window.webContents.on('will-navigate', (event, url) => { if (!url.startsWith(indexURL)) { event.preventDefault(); external(url); } });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
}
async function createWindows() {
  const common = { webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: false } };
  mainWindow = new BrowserWindow({ ...common, width: 1120, height: 800, minWidth: 980, minHeight: 720, title: '言墨', titleBarStyle: 'hidden', trafficLightPosition: { x: 17, y: 16 }, backgroundColor: '#f6f3ec', show: false });
  overlay = new BrowserWindow({ ...common, width: overlaySize.width, height: overlaySize.height, frame: false, transparent: true, backgroundColor: '#00000000', alwaysOnTop: true, focusable: false, skipTaskbar: true, resizable: false, hasShadow: false, show: false, type: 'panel' });
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  overlay.setAlwaysOnTop(true, 'floating');
  translation = new BrowserWindow({ ...common, width: 740, height: 650, minWidth: 520, minHeight: 400, title: '言墨 · 划词翻译', titleBarStyle: 'hidden', trafficLightPosition: { x: 17, y: 16 }, backgroundColor: '#f6f3ec', show: false });
  for (const window of [mainWindow, overlay, translation]) secureWindow(window);
  mainWindow.on('close', event => { if (!quitting) { event.preventDefault(); if (controller?.state.captureAction) void controller.endCapture(); mainWindow.hide(); } });
  mainWindow.on('hide', () => { if (!quitting) updateDock(false); });
  mainWindow.on('focus', () => {
    refreshScreenRecordingAccess();
    if (controller && !busy(controller.state.stage) && !controller.state.checking && !controller.state.acpm.connected) {
      void controller.checkModels();
    }
  });
  translation.on('close', event => { if (!quitting) { event.preventDefault(); translation.hide(); void controller?.closeTranslation(); } });
  mainWindow.webContents.on('did-finish-load', () => { pushedLibraryVersion = -1; lastMainJson = ''; });
  overlay.webContents.on('did-finish-load', () => { lastOverlayJson = ''; });
  translation.webContents.on('did-finish-load', () => { lastTranslationJson = ''; });
  await Promise.all([mainWindow.loadFile(index), overlay.loadFile(index, { query: { view: 'overlay' } }), translation.loadFile(index, { query: { view: 'translation' } })]);
  reveal();
}
let overlayHide: NodeJS.Timeout | undefined;
function showOverlay() {
  if (quitting || overlay.isDestroyed()) return;
  clearTimeout(overlayHide); overlayHide = undefined;
  const hasPreview = Boolean((controller.state.liveTranscript || controller.state.liveProvisional) && busy(controller.state.stage));
  const width = controller.state.learnedTerms?.length ? 440 : hasPreview ? 380 : overlaySize.width;
  const height = hasPreview && !controller.state.learnedTerms?.length ? 116 : overlaySize.height;
  const [curW, curH] = overlay.getSize();
  const resized = curW !== width || curH !== height;
  if (resized) overlay.setSize(width, height);
  if (!overlay.isVisible() || resized) {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    overlay.setPosition(Math.round(workArea.x + (workArea.width - width) / 2), workArea.y + workArea.height - height - overlaySize.bottom);
    overlay.showInactive();
  }
}
function refreshScreenRecordingAccess() {
  if (!controller || quitting) return;
  const granted = systemPreferences.getMediaAccessStatus('screen') === 'granted';
  if (controller.state.screenRecording !== granted) {
    controller.state.screenRecording = granted;
    controller.changed();
  }
}
async function captureRecordingScreenshot(): Promise<Buffer | undefined> {
  refreshScreenRecordingAccess();
  if (!controller.state.screenRecording) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { width, height } = display.size;
  const scale = Math.min(display.scaleFactor, 1920 / Math.max(width, height));
  const fit = (length: number) => Math.max(2, Math.round(length * scale / 2) * 2);
  const thumbnailSize = { width: fit(width), height: fit(height) };
  const timeout = new AbortController();
  try {
    const sources = await Promise.race([
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize }),
      wait(1200, undefined, { signal: timeout.signal }),
    ]);
    const source = sources?.find(item => item.display_id === String(display.id))
      ?? (sources?.length === 1 && !sources[0].display_id && screen.getAllDisplays().length === 1 ? sources[0] : undefined);
    if (!source || source.thumbnail.isEmpty()) return;
    const thumbnail = source.thumbnail;
    try {
      const result = await Promise.race([
        controller.native.call('screenshot.encode', { png: thumbnail.toPNG().toString('base64') }),
        wait(3000, undefined, { signal: timeout.signal }),
      ]);
      if (result?.avif) return Buffer.from(result.avif, 'base64');
    } catch { /* Older macOS versions may not offer an AVIF encoder. */ }
    return thumbnail.toJPEG(54);
  } finally { timeout.abort(); }
}
// Let the renderer's short fade finish before the panel disappears.
function hideOverlay() {
  if (overlayHide || !overlay.isVisible()) return;
  overlayHide = setTimeout(() => { overlayHide = undefined; if (!overlay.isDestroyed()) overlay.hide(); }, 170);
}
let stateSeq = 0;
let lastMainJson = '';
let pushedLibraryVersion = -1;
let lastOverlayJson = '';
let lastTranslationJson = '';
function broadcast(state: AppState) {
  if (quitting || !controller) return;
  stateSeq += 1;
  const seq = stateSeq;
  if (mainWindow && !mainWindow.isDestroyed()) {
    const libraryVersion = controller.store.libraryVersion;
    const mainBody = toMainWindowState(state, libraryVersion, 0);
    const mainJson = JSON.stringify(mainBody);
    if (mainJson !== lastMainJson) {
      lastMainJson = mainJson;
      mainWindow.webContents.send('yanmo:mainState', { ...mainBody, seq });
    }
    if (libraryVersion !== pushedLibraryVersion) {
      pushedLibraryVersion = libraryVersion;
      mainWindow.webContents.send('yanmo:library', { version: libraryVersion, library: state.library });
    }
  }
  if (overlay && !overlay.isDestroyed()) {
    const overlayBody = toOverlayWindowState(state, 0);
    const overlayJson = JSON.stringify(overlayBody);
    if (overlayJson !== lastOverlayJson) {
      lastOverlayJson = overlayJson;
      overlay.webContents.send('yanmo:overlayState', { ...overlayBody, seq });
    }
    if (state.learnedTerms?.length || (state.overlayVisible && state.stage !== 'idle')) showOverlay(); else hideOverlay();
  }
  if (translation && !translation.isDestroyed()) {
    const translationBody = toTranslationWindowState(state, 0);
    const translationJson = JSON.stringify(translationBody);
    if (translationJson !== lastTranslationJson) {
      lastTranslationJson = translationJson;
      translation.webContents.send('yanmo:translationState', { ...translationBody, seq });
    }
  }
  if (initialized) updateTray();
}
function updateTray() {
  if (quitting || !tray || tray.isDestroyed()) return;
  const state = controller.state;
  const { asr, text } = state.runtime.capabilities;
  const key = [state.stage, state.settings.voiceTarget, asr, text, state.acpm.connected].join(':');
  if (key === trayState) return;
  trayState = key;
  const statusLabel = asr === 'unavailable'
    ? 'AcpmRuntime 未就绪'
    : text === 'online'
      ? '文字处理使用在线 API'
      : text === 'acpm'
        ? 'AcpmRuntime 本地就绪'
        : '语音识别就绪（文字待配置）';
  trayMenu = Menu.buildFromTemplate([
    { label: state.stage === 'recording' ? '结束录音' : '开始录音', enabled: !busy(state.stage) || state.stage === 'recording', click: () => void controller.perform('dictation') },
    { label: '口述翻译', enabled: !busy(state.stage) || state.stage === 'recording', click: () => void controller.perform('voiceTranslation') },
    { label: '取消', enabled: busy(state.stage), click: () => void controller.cancel() },
    { type: 'separator' }, { label: '打开言墨', click: reveal },
    { label: '设置…', click: () => { controller.setPage('settings'); reveal(); } },
    ...(state.update ? [{ label: '检查更新…', click: showUpdates }] : []),
    { type: 'separator' }, { label: statusLabel, enabled: false }, { label: '退出言墨', click: () => app.quit() },
  ]);
}
async function importAudio() {
  if (busy(controller.state.stage)) return;
  const result = await dialog.showOpenDialog(mainWindow, { title: '导入音频', properties: ['openFile'], filters: [{ name: '音频', extensions: ['wav', 'mp3', 'm4a', 'aiff', 'aif', 'flac', 'ogg', 'aac', 'mp4'] }] });
  if (!result.canceled && result.filePaths[0]) await controller.importAudio(result.filePaths[0]);
}
const appBundle = () => resolve(process.execPath, '../../..');
function showUpdates() {
  controller.setPage('settings'); reveal();
  void checkUpdates();
}
async function checkUpdates() {
  const status = controller.state.update;
  if (!status || status.busy || quitting) return;
  const report = (message: string) => { status.message = message; controller.changed(); };
  status.busy = true;
  report('正在检查更新…');
  let staged: Awaited<ReturnType<typeof stageUpdate>> | undefined;
  let scheduled = false;
  try {
    const update = await findUpdate(status.version, fetch);
    if (!update) { report('当前已是最新版本。'); return; }
    const confirm = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: '言墨更新', message: '言墨 ' + update.version + ' 可用',
      detail: '下载约 ' + Math.ceil(update.size / 1024 ** 2) + ' MB。下载完成后可立即重启安装。macOS 可能要求重新授予辅助功能或钥匙串访问权限。',
      buttons: ['下载更新', '稍后'], defaultId: 0, cancelId: 1,
    });
    if (confirm.response !== 0) { report('可更新至 ' + update.version + '。'); return; }
    staged = await stageUpdate(appBundle(), join(root, 'install-mac-update.sh'), update, fetch, percent => {
      report(percent === 100 ? '正在验证安装包…' : '正在下载更新 · ' + percent + '%');
    });
    const install = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: '言墨更新', message: '已下载言墨 ' + update.version,
      buttons: ['安装并重启', '稍后'], defaultId: 0, cancelId: 1,
    });
    if (install.response !== 0) { report('已取消安装。'); return; }
    if (busy(controller.state.stage) || controller.state.checking) throw new UpdateError('请等当前任务完成，再安装更新。');
    await installOnExit(appBundle(), staged);
    scheduled = true;
    app.quit();
  } catch (error) {
    report(error instanceof UpdateError ? error.message : '更新未完成，请检查网络和应用目录后重试。');
  } finally {
    if (staged && !scheduled) await rm(staged.staging, { recursive: true, force: true }).catch(() => {});
    status.busy = false;
    controller.changed();
  }
}
// Secrets are encrypted with safeStorage, whose key lives in the macOS Keychain; the file alone cannot be read elsewhere.
type SecretKey = Capability | 'acpm';
const SECRET_KEYS = new Set<string>(['asr', 'text', 'acpm']);
const keysPath = () => join(dataDirectory, 'online-keys.json');
function readStoredKeys(): Partial<Record<SecretKey, string>> {
  if (!existsSync(keysPath())) return {};
  try {
    const stored = JSON.parse(readFileSync(keysPath(), 'utf8')) as Record<string, string>;
    return Object.fromEntries(Object.entries(stored).filter(([name, value]) => SECRET_KEYS.has(name) && typeof value === 'string')
      .map(([name, value]) => [name, safeStorage.decryptString(Buffer.from(value, 'base64'))])) as Partial<Record<SecretKey, string>>;
  } catch { return {}; }
}
function writeStoredKeys(keys: Partial<Record<SecretKey, string>>) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('无法使用钥匙串加密，密钥未保存。');
  const entries = Object.entries(keys).filter(([, value]) => value);
  if (!entries.length) { rmSync(keysPath(), { force: true }); return; }
  writeFileSync(keysPath(), JSON.stringify(Object.fromEntries(entries.map(([name, value]) => [name, safeStorage.encryptString(value!).toString('base64')]))), { mode: 0o600 });
}
function onlineKeysFrom(keys: Partial<Record<SecretKey, string>>): Partial<Record<Capability, string>> {
  return { ...(keys.asr ? { asr: keys.asr } : {}), ...(keys.text ? { text: keys.text } : {}) };
}
const resolveBridgePath = () => (app.isPackaged ? join(root, 'native/YanmoBridge') : join(root, '.build/release/YanmoBridge'));
const syncIdentityPath = () => join(dataDirectory, 'sync-identity.json');
const safeStorageSyncSecretStore: SyncSecretStore = {
  load(): SyncSecretsRecord | null {
    const filePath = syncIdentityPath();
    if (!existsSync(filePath)) return null;
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('无法使用钥匙串解密同步身份密钥。');
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { encrypted?: string };
    if (typeof raw?.encrypted !== 'string' || !raw.encrypted) {
      throw new Error('同步身份密钥文件已损坏（缺少密文）。');
    }
    const decoded = JSON.parse(safeStorage.decryptString(Buffer.from(raw.encrypted, 'base64'))) as SyncSecretsRecord;
    if (!decoded || typeof decoded.deviceId !== 'string' || !decoded.deviceId || typeof decoded.devicePrivateSeedB64 !== 'string' || !decoded.devicePrivateSeedB64) {
      throw new Error('同步身份密钥内容无效。');
    }
    return decoded;
  },
  save(record: SyncSecretsRecord) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('无法使用钥匙串加密，同步密钥未保存。');
    const encrypted = safeStorage.encryptString(JSON.stringify(record)).toString('base64');
    const filePath = syncIdentityPath();
    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify({ version: 1, encrypted }), { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  },
};
let lastDiscoveredHubIds: string[] = [];
let lastSpoofedHubIds: string[] = [];
let syncDebounceTimer: NodeJS.Timeout | undefined;
let syncPeriodicTimer: NodeJS.Timeout | undefined;
function scheduleBackgroundSync(delayMs = 3000) {
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = undefined;
  }
  if (quitting || !controller || controller.store.error || !syncPairing || !syncEngine) return;
  syncDebounceTimer = setTimeout(() => {
    syncDebounceTimer = undefined;
    if (quitting || !controller || controller.store.error || !syncPairing || !syncEngine) return;
    let enabled = false;
    try {
      enabled = syncPairing.getStatus().enabled;
    } catch {
      return;
    }
    if (!enabled) return;
    void syncEngine.syncAllKnownHubs(undefined, { uploadBlobs: controller.state.settings.syncAutoCacheBlobs })
      .then(() => { refreshSyncState(); })
      .catch(() => { /* Background sync stays quiet when hubs are offline. */ });
  }, Math.max(0, delayMs));
}
function refreshSyncState() {
  if (!controller || !syncPairing) return;
  try {
    const status = syncPairing.getStatus();
    if (!controller.store.error) {
      const cursors = new Map(controller.store.listHubCursors().map(c => [c.hubInstanceId, c]));
      status.knownHubs = status.knownHubs.map(hub => {
        const cursor = cursors.get(hub.hubInstanceId);
        return cursor
          ? { ...hub, lastPulledSeq: cursor.lastPulledSeq, lastSyncAtMs: cursor.lastSyncAtMs ?? hub.lastSeenAtMs }
          : hub;
      });
    }
    status.discoveredHubIds = [...lastDiscoveredHubIds];
    status.spoofedHubIds = [...lastSpoofedHubIds];
    controller.state.sync = status;
    controller.changed();
  } catch (error) {
    controller.state.sync = {
      enabled: false,
      deviceId: '',
      knownHubs: [],
      error: (error as Error).message,
    };
    controller.changed();
  }
}
async function saveOnline(value: any) {
  if (!value || !Object.hasOwn(CAPABILITIES, value.capability) || typeof value.enabled !== 'boolean' || typeof value.baseURL !== 'string' || typeof value.model !== 'string' || (value.key !== undefined && (typeof value.key !== 'string' || value.key.length > 1000))) throw new Error('在线模型配置无效。');
  const capability = value.capability as Capability;
  if (value.key?.trim()) {
    const keys = { ...readStoredKeys(), [capability]: value.key.trim() };
    writeStoredKeys(keys);
    controller.setOnlineKeys(onlineKeysFrom(keys));
  }
  await controller.updateSettings({ online: { ...controller.state.settings.online, [capability]: { enabled: value.enabled, baseURL: value.baseURL.trim(), model: value.model.trim() } } });
  controller.notice(value.enabled ? CAPABILITIES[capability] + '将使用 API 模型 ' + value.model.trim() + '。' : (capability === 'asr' ? '语音识别使用 AcpmRuntime。' : '已改回 AcpmRuntime 文字处理。'));
}
async function saveAcpm(value: any) {
  if (!value || typeof value !== 'object' || !['local', 'remote'].includes(value.mode) || typeof value.remoteBaseURL !== 'string' || typeof value.asrModel !== 'string' || typeof value.textModel !== 'string' || typeof value.vadEnabled !== 'boolean' || (value.token !== undefined && (typeof value.token !== 'string' || value.token.length > 1000))) {
    throw new Error('AcpmRuntime 连接配置无效。');
  }
  const nextAcpm: AcpmSettings = {
    mode: value.mode,
    remoteBaseURL: value.remoteBaseURL.trim(),
    asrModel: value.asrModel.trim(),
    textModel: value.textModel.trim(),
    vadEnabled: value.vadEnabled,
  };
  if (nextAcpm.remoteBaseURL) checkAcpmURL(nextAcpm.remoteBaseURL);
  const acpmSettingsUnchanged = JSON.stringify(nextAcpm) === JSON.stringify(controller.state.settings.acpm);
  const tokenUpdated = Boolean(value.token?.trim());
  if (tokenUpdated) {
    const keys = { ...readStoredKeys(), acpm: value.token.trim() };
    writeStoredKeys(keys);
    controller.setAcpmToken(value.token.trim());
  }
  await controller.updateSettings({ acpm: nextAcpm });
  controller.notice(nextAcpm.mode === 'remote' ? '已保存远程 AcpmRuntime 连接配置。' : '已切换为本机 AcpmRuntime 自动发现。');
  if (tokenUpdated && acpmSettingsUnchanged && nextAcpm.mode === 'remote') {
    await controller.checkModels();
  }
}
const routeAction = createIpcRouter({
  getController: () => controller,
  isQuitting: () => quitting,
  getMainWindow: () => mainWindow,
  getTranslationWindow: () => translation,
  getSyncPairing: () => syncPairing,
  getSyncEngine: () => syncEngine,
  appBundle,
  reveal,
  importAudio,
  checkUpdates,
  saveAcpm,
  saveOnline,
  clearAcpmToken: async () => {
    const keys = readStoredKeys();
    delete keys.acpm;
    writeStoredKeys(keys);
    controller.setAcpmToken('');
    if (controller.state.settings.acpm.mode === 'remote') await controller.checkModels();
    controller.notice('已删除 AcpmRuntime Token。');
  },
  clearOnlineKey: (capability: Capability) => {
    const keys = readStoredKeys();
    delete keys[capability];
    writeStoredKeys(keys);
    controller.setOnlineKeys(onlineKeysFrom(keys));
    controller.notice('已删除' + CAPABILITIES[capability] + '的 API Key。');
  },
  refreshScreenRecordingAccess,
  canRequestScreenRecording,
  refreshSyncState,
  setDiscoveredHubs: (matched, spoofed) => {
    lastDiscoveredHubIds = matched;
    lastSpoofedHubIds = spoofed;
  },
  mcpGetConfig: () => mcpHost.getConfig(),
  mcpRotateToken: () => mcpHost.rotateToken(),
  skillInspect: () => mcpHost.inspectSkills(),
  skillInstall: (targetId, force) => mcpHost.installSkill(targetId, force),
  skillUninstall: (targetId, force) => mcpHost.uninstallSkill(targetId, force),
});
ipcMain.handle('yanmo:state', event => { authorize(event.sender.id, event.senderFrame?.url); return controller?.state ?? null; });
ipcMain.handle('yanmo:mainState', event => {
  authorize(event.sender.id, event.senderFrame?.url);
  return controller ? toMainWindowState(controller.state, controller.store.libraryVersion, stateSeq) : null;
});
ipcMain.handle('yanmo:library', event => {
  authorize(event.sender.id, event.senderFrame?.url);
  if (!controller) return null;
  pushedLibraryVersion = controller.store.libraryVersion;
  return { version: pushedLibraryVersion, library: controller.state.library };
});
ipcMain.handle('yanmo:overlayState', event => {
  authorize(event.sender.id, event.senderFrame?.url);
  return controller ? toOverlayWindowState(controller.state, stateSeq) : null;
});
ipcMain.handle('yanmo:translationState', event => {
  authorize(event.sender.id, event.senderFrame?.url);
  return controller ? toTranslationWindowState(controller.state, stateSeq) : null;
});
ipcMain.handle('yanmo:manuscriptAttachments', async (event, id: unknown) => {
  if (event.sender !== mainWindow.webContents || event.senderFrame?.url !== indexURL || typeof id !== 'string') {
    throw new Error('无效的文稿附件请求。');
  }
  if (controller.state.selectedID !== id) return {};
  let attachments = controller.store.getAttachments(id);
  if ((!attachments.audio?.byteLength || !attachments.screenshot?.byteLength) && syncEngine) {
    try {
      attachments = await syncEngine.ensureManuscriptAttachments(id);
    } catch { /* On-demand sync remains best-effort; local attachments still return. */ }
  }
  if (attachments.screenshot) {
    const screenshot = Buffer.from(attachments.screenshot);
    if (screenshot.toString('ascii', 4, 12) === 'ftypavif') {
      try {
        // Decode old AVIFs with ImageIO and send a PNG to the renderer, leaving the stored bytes intact.
        const { png } = await controller.native.call('screenshot.preview', { avif: screenshot.toString('base64') });
        if (png) attachments.screenshot = Buffer.from(png, 'base64');
      } catch { /* A native preview failure leaves the original attachment available. */ }
    }
  }
  return attachments;
});
const appIcons = new Map<string, string | undefined>();
ipcMain.handle('yanmo:dailyUsage', async (event, day: unknown) => {
  authorize(event.sender.id, event.senderFrame?.url);
  if (event.sender !== mainWindow.webContents || typeof day !== 'string') throw new Error('无效的统计请求。');
  const usage = controller.store.dailyUsage(day);
  const missing = usage.apps.map(item => item.appKey).filter(key => !key.startsWith('name:') && !appIcons.has(key));
  if (missing.length) {
    const keys = missing.slice(0, 64);
    try {
      const icons = await controller.native.call('appIcons', { appKeys: keys });
      for (const key of keys) appIcons.set(key, Object.hasOwn(icons, key) ? 'data:image/png;base64,' + icons[key] : undefined);
    } catch { /* The report remains available with generic app icons. */ }
  }
  for (const item of usage.apps) item.icon = appIcons.get(item.appKey);
  return usage;
});
ipcMain.handle('yanmo:action', async (event, action, value) => {
  authorize(event.sender.id, event.senderFrame?.url);
  try {
    const data = await routeAction(action, value, event.sender);
    return data === undefined ? { ok: true } : { ok: true, data };
  }
  catch (error) { controller?.notice((error as Error).message); return { ok: false, error: (error as Error).message }; }
});
function authorize(senderID: number, url?: string) {
  if (!url?.startsWith(indexURL) || ![mainWindow, overlay, translation].some(window => window && !window.isDestroyed() && window.webContents.id === senderID)) throw new Error('无效的界面请求。');
}
function canRequestScreenRecording() {
  const { keepHistory, saveRecordingScreenshot } = controller.state.settings;
  return keepHistory && saveRecordingScreenshot;
}

app.whenReady().then(async () => {
  if (process.platform !== 'darwin') throw new Error('言墨桌面端目前仅支持 macOS。');
  const bridgePath = resolveBridgePath();
  if (!existsSync(bridgePath)) throw new Error('缺少系统桥接，请重新构建言墨。');
  const native = new NativeBridge(bridgePath);
  await native.start();
  const defaults: Settings = defaultSettings();
  const store = new LibraryStore(dataDirectory, defaults);
  const inference = new InferenceService({
    promptsDir: join(root, 'engine'),
    diagnosticsDir: join(dataDirectory, 'diagnostics'),
    usage: store.error ? undefined : store,
    archiveAudio: async (audio, taskId) => {
      if (typeof audio === 'string') {
        const res = await native.call('audio.archive', { path: audio });
        return res.audioBase64 ? Buffer.from(res.audioBase64, 'base64') : undefined;
      }
      if (!audio) {
        const res = await native.call('audio.archive', { taskId });
        return res.audioBase64 ? Buffer.from(res.audioBase64, 'base64') : undefined;
      }
      const res = await native.call('audio.archive', { taskId }).catch(async () =>
        native.call('audio.archive', { audioBase64: audio.toString('base64') }),
      );
      return res.audioBase64 ? Buffer.from(res.audioBase64, 'base64') : undefined;
    },
  });
  controller = new Controller(store, native, inference);
  controller.captureRecordingScreenshot = captureRecordingScreenshot;
  refreshScreenRecordingAccess();
  native.on('permissions', refreshScreenRecordingAccess);
  if (app.isPackaged && process.arch === 'arm64') controller.state.update = { version: app.getVersion(), busy: false, message: '' };
  controller.ownSelection = async () => mainWindow?.isFocused() ? String(await mainWindow.webContents.executeJavaScript(
    `(() => { const field = document.activeElement; return field && 'selectionStart' in field && field.selectionEnd > field.selectionStart ? field.value.slice(field.selectionStart, field.selectionEnd) : String(getSelection() || ''); })()`)) : '';
  controller.state.launchAtLogin = app.getLoginItemSettings().openAtLogin;
  const storedKeys = readStoredKeys();
  controller.setOnlineKeys(onlineKeysFrom(storedKeys));
  controller.setAcpmToken(storedKeys.acpm || '');
  const hubStore = new FileKnownHubStore(dataDirectory);
  const acpmDataDir = process.env.YANMO_ACPM_DATA_DIR || undefined;
  syncPairing = new SyncPairingService({
    secretStore: safeStorageSyncSecretStore,
    hubStore,
    dataDir: acpmDataDir,
  });
  syncEngine = new SyncEngine({
    store,
    secretStore: safeStorageSyncSecretStore,
    hubStore,
    dataDir: acpmDataDir,
    onLibraryUpdated: () => controller.reloadLibraryFromStore(),
  });
  try {
    if (!store.error) syncEngine.ensureConfigured();
  } catch { /* Sync remains unconfigured if keychain is unavailable. */ }
  store.onLocalPersisted = () => scheduleBackgroundSync(3000);
  refreshSyncState();
  mcpHost = new McpHost({
    dataDirectory,
    appVersion: app.getVersion(),
    resolveBridgePath,
    resolveBundledSkillDir: () => join(root, 'skill', 'yanmo-history'),
    isStoreHealthy: () => !store.error,
    shouldPushLastCall: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && controller.state.page === 'settings'),
    onStatusChanged: status => {
      controller.state.mcp = status;
      controller.changed();
    },
    queryDeps: {
      getDb: () => store.getReadDatabase(),
      getSettings: () => controller.state.settings,
      getLibraryVersion: () => store.libraryVersion,
      getSyncInfo: () => {
        const sync = controller.state.sync;
        const lastSyncAtMs = sync?.knownHubs.reduce<number | undefined>((max, h) => (
          h.lastSyncAtMs && (!max || h.lastSyncAtMs > max) ? h.lastSyncAtMs : max
        ), undefined);
        return { enabled: Boolean(sync?.enabled), knownHubsCount: sync?.knownHubs.length ?? 0, ...(lastSyncAtMs ? { lastSyncAtMs } : {}) };
      },
      fetchRemoteAttachments: id => syncEngine.ensureManuscriptAttachments(id, undefined, undefined, ['screenshot']),
      renderScreenshot: async (raw, opts) => native.call('screenshot.render', {
        imageBase64: Buffer.from(raw).toString('base64'),
        detail: opts.detail,
        ...(opts.crop ? { crop: opts.crop } : {}),
      }),
    },
  });
  controller.on('state', broadcast);
  controller.on('meter', value => { if (overlay && !overlay.isDestroyed()) overlay.webContents.send('yanmo:meter', value); });
  controller.on('reveal', reveal);
  controller.on('translationShow', () => { translation.showInactive(); });
  controller.on('preferences', nextSettings => {
    updateDock(mainWindow?.isVisible() ?? false);
    if (nextSettings?.mcp) void mcpHost.reconcile(nextSettings.mcp);
  });
  await createWindows();
  const icon = nativeImage.createFromPath(join(__dirname, 'tray.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon); tray.setToolTip('言墨'); tray.on('click', reveal);
  // A menu attached with setContextMenu also opens on a macOS left-click.
  tray.on('right-click', () => { if (trayMenu) tray.popUpContextMenu(trayMenu); });
  initialized = true;
  const diagnostics: Electron.MenuItemConstructorOptions[] = (!app.isPackaged || process.env.YANMO_QA === '1') ? [
    { type: 'separator' },
    { id: 'verifyTextEditInsertion', label: '验证文本编辑写入', click: () => {
      if (busy(controller.state.stage)) return;
      void (async () => {
        await native.call('insert', { text: '言墨 Electron 写入验证（合成文本）。\n' });
        controller.notice('已发送写入自检，请核对当前输入位置。');
      })().catch(error => controller.notice(error.message));
    } },
    { id: 'verifyTextEditTranslation', label: '验证文本编辑划词翻译', click: () => {
      if (busy(controller.state.stage)) return;
      void native.call('capture', { applicationBundleID: 'com.apple.TextEdit' }).then(target => controller.translateSelection(target)).catch(error => controller.notice(error.message));
    } },
  ] : [];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '言墨', submenu: [{ role: 'about' }, ...(controller.state.update ? [{ label: '检查更新…', click: showUpdates }] : []), { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => { controller.setPage('settings'); reveal(); } }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
    { label: '文件', submenu: [{ label: '导入音频…', accelerator: 'CmdOrCtrl+O', click: () => void importAudio() }, { role: 'close' }, ...diagnostics] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { label: '打开言墨', click: reveal }] },
  ]));
  await controller.initialize();
  await mcpHost.reconcile(controller.state.settings.mcp);
  try {
    if (!store.error) store.gcExpiredTombstones();
  } catch { /* Tombstone GC stays best-effort on startup. */ }
  scheduleBackgroundSync(4000);
  syncPeriodicTimer = setInterval(() => {
    try {
      if (!store.error) store.gcExpiredTombstones();
    } catch { /* Ignore periodic GC failures. */ }
    scheduleBackgroundSync(0);
  }, 5 * 60_000);
  syncPeriodicTimer.unref();
  if (!app.isPackaged && process.argv.includes('--preview-overlay')) { showOverlay(); setTimeout(() => overlay.hide(), 5000); }
  const importIndex = process.argv.indexOf('--import-audio');
  if (importIndex >= 0 && process.argv[importIndex + 1]) await controller.importAudio(resolve(process.argv[importIndex + 1]));
}).catch(error => { dialog.showErrorBox('言墨启动未完成', error.message); app.quit(); });
app.on('activate', reveal);
app.on('window-all-closed', () => {});
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault(); quitting = true;
  if (syncDebounceTimer) { clearTimeout(syncDebounceTimer); syncDebounceTimer = undefined; }
  if (syncPeriodicTimer) { clearInterval(syncPeriodicTimer); syncPeriodicTimer = undefined; }
  void Promise.resolve()
    .then(() => mcpHost?.stop())
    .catch(() => {})
    .finally(() => {
      if (controller) void controller.shutdown().finally(() => app.exit(0));
      else app.exit(0);
    });
});
