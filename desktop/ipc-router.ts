import { app, clipboard, dialog, type BrowserWindow, type WebContents } from 'electron';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import type { Controller } from './controller';
import type { ActionMap, ActionName, GuideAnchorRect } from './ipc-contract';
import {
  ACTIONS,
  type Action,
  busy,
  type Capability,
  CAPABILITIES,
  cocoaNow,
  isSkillTargetId,
  type Language,
  type Page,
  type Settings,
  type Shortcut,
  type SkillTargetId,
} from './shared';
import type { AcpmScope } from './acpm-transport';
import type { SyncEngine } from './sync-engine';
import type { SyncPairingService } from './sync-pairing';

export interface IpcRouterDeps {
  getController: () => Controller | undefined;
  isQuitting: () => boolean;
  getMainWindow: () => BrowserWindow;
  getTranslationWindow: () => BrowserWindow;
  getSyncPairing: () => SyncPairingService | undefined;
  getSyncEngine: () => SyncEngine | undefined;
  appBundle: () => string;
  reveal: () => void;
  importAudio: () => Promise<void>;
  checkUpdates: () => Promise<void>;
  saveAcpm: (value: unknown) => Promise<void>;
  saveOnline: (value: unknown) => Promise<void>;
  clearAcpmToken: () => Promise<void>;
  clearOnlineKey: (capability: Capability) => void;
  refreshScreenRecordingAccess: () => void;
  canRequestScreenRecording: () => boolean;
  refreshSyncState: () => void;
  setDiscoveredHubs: (matched: string[], spoofed: string[]) => void;
  mcpGetConfig: () => ActionMap['mcpGetConfig']['result'];
  mcpRotateToken: () => ActionMap['mcpRotateToken']['result'];
  skillInspect: () => ActionMap['skillInspect']['result'];
  skillInstall: (targetId: SkillTargetId, force?: boolean) => ActionMap['skillInstall']['result'];
  skillUninstall: (targetId: SkillTargetId, force?: boolean) => ActionMap['skillUninstall']['result'];
}

const syncDeviceName = () => hostname() || '言墨 Mac';

function sanitizeDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return syncDeviceName();
  const clean = raw.trim();
  if (!clean) return syncDeviceName();
  if (clean.length > 100) throw new Error('设备名称过长。');
  return clean;
}

function sanitizeScopes(raw: unknown): AcpmScope[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some(s => s !== 'inference' && s !== 'yanmo.sync')) {
    throw new Error('设备权限配置无效。');
  }
  return [...new Set(raw)] as AcpmScope[];
}

function sanitizeAdvertiseAddrs(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16 || raw.some(a => typeof a !== 'string' || !a.trim() || a.length > 256)) {
    throw new Error('广播地址列表无效。');
  }
  return raw.map(a => a.trim());
}

function toScreenSourceRect(mainWindow: BrowserWindow, value: unknown): GuideAnchorRect | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const rect = value as Record<string, unknown>;
  if (!['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]))) return undefined;
  const bounds = mainWindow.getContentBounds();
  return {
    x: bounds.x + Number(rect.x),
    y: bounds.y + Number(rect.y),
    width: Number(rect.width),
    height: Number(rect.height),
  };
}

export function createIpcRouter(deps: IpcRouterDeps) {
  return async function routeAction(action: ActionName | string, value: any, sender?: WebContents): Promise<unknown> {
    const controller = deps.getController();
    if (!controller || deps.isQuitting()) throw new Error('请等待言墨启动或退出完成。');
    const mainWindow = deps.getMainWindow();
    if ((action.startsWith('sync') || action.startsWith('mcp') || action.startsWith('skill')) && sender !== mainWindow?.webContents) {
      throw new Error('同步与 Agent 设置操作仅限在主窗口中执行。');
    }

    const syncPairing = deps.getSyncPairing()!;
    const syncEngine = deps.getSyncEngine()!;

    const confirmReplaceSpaceIfEnabled = async (): Promise<boolean> => {
      if (!syncPairing.getStatus().enabled) return false;
      const choice = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        message: '当前已加入个人同步空间。若目标空间不同，将继续并重置本机同步进度；是否继续？',
        buttons: ['取消', '确认切换'],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice.response !== 1) throw new Error('已取消切换同步空间。');
      return true;
    };

    switch (action) {
      case 'page': controller.setPage(value as Page); break;
      case 'clearNotice': controller.notice(''); break;
      case 'record': if (Object.hasOwn(ACTIONS, value)) await controller.perform(value as Action); break;
      case 'finish': await controller.finishRecording(); break;
      case 'cancel': await controller.cancel(); break;
      case 'import': await deps.importAudio(); break;
      case 'check': await controller.checkModels(); break;
      case 'checkUpdates': await deps.checkUpdates(); break;
      case 'acpmSave': await deps.saveAcpm(value); break;
      case 'acpmTokenClear': await deps.clearAcpmToken(); break;
      case 'permissions':
      case 'screenRecordingGuide': {
        if (action === 'screenRecordingGuide' && !deps.canRequestScreenRecording()) break;
        const guide = { app: deps.appBundle(), source: toScreenSourceRect(mainWindow, value) };
        if (action === 'permissions') await controller.permissions(true, guide);
        else await controller.native.call('screenRecording.guide', guide);
        break;
      }
      case 'settings': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('设置值无效。');
        const patch = value as Partial<Settings>;
        if (patch.retention && controller.state.library.manuscripts.some(item => item.date < cocoaNow() - patch.retention! * 86400)) {
          const choice = await dialog.showMessageBox(mainWindow, { type: 'warning', message: '超期文稿及其录音和截屏将从本机永久删除。', buttons: ['取消', '更改并删除超期文稿'], defaultId: 0, cancelId: 0 });
          if (choice.response !== 1) return;
        }
        await controller.updateSettings(patch);
        if ('keepHistory' in patch || 'saveRecordingScreenshot' in patch) deps.refreshScreenRecordingAccess();
        break;
      }
      case 'screenRecordingRequest': {
        if (!deps.canRequestScreenRecording()) break;
        deps.refreshScreenRecordingAccess();
        if (controller.state.screenRecording) break;
        await controller.native.call('screenRecording.request');
        deps.refreshScreenRecordingAccess();
        break;
      }
      case 'capture': await controller.beginCapture(value as Action); break;
      case 'captureEnd': await controller.endCapture(); break;
      case 'captureSave': await controller.saveCaptured(value as Shortcut); break;
      case 'shortcutRemove': if (value && Object.hasOwn(ACTIONS, value.action) && typeof value.id === 'string') await controller.removeShortcut(value.action as Action, value.id); break;
      case 'shortcutReset': if (Object.hasOwn(ACTIONS, value)) await controller.resetShortcut(value as Action); break;
      case 'select': if (typeof value === 'string') controller.select(value); break;
      case 'draft': if (value && typeof value.text === 'string') controller.updateDraft(value.id, value.text); break;
      case 'deleteManuscript': {
        if (typeof value !== 'string' || busy(controller.state.stage)) return;
        const choice = await dialog.showMessageBox(mainWindow, { type: 'warning', message: '删除这份文稿及其录音和截屏？此操作无法撤销。', buttons: ['取消', '删除文稿'], defaultId: 0, cancelId: 0 });
        if (choice.response === 1) controller.deleteManuscript(value);
        break;
      }
      case 'termSave':
        if (value && typeof value.term === 'string' && (value.id === undefined || typeof value.id === 'string') && (value.group === undefined || typeof value.group === 'string')) {
          controller.saveTerm({ id: value.id, term: value.term, group: value.group });
        } else {
          throw new Error('词条格式无效。');
        }
        break;
      case 'undoLearnedTerms': controller.undoLearnedTerms(); break;
      case 'termRemove': if (typeof value === 'string') controller.removeTerm(value); break;
      case 'polish': await controller.polishDraft(); break;
      case 'copyDraft': clipboard.writeText(controller.state.draft); controller.notice('正文已复制。'); break;
      case 'copyText': if (typeof value === 'string') clipboard.writeText(value); break;
      case 'export': {
        const result = await dialog.showSaveDialog(mainWindow, { title: '导出文稿', defaultPath: '言墨文稿.txt', filters: [{ name: '纯文本', extensions: ['txt'] }] });
        if (!result.canceled && result.filePath) {
          await writeFile(result.filePath, controller.state.draft, { encoding: 'utf8', mode: 0o600 });
          controller.notice('文稿已导出。');
        }
        break;
      }
      case 'translationRetry': await controller.retryTranslation(value as Language); break;
      case 'translationClose': deps.getTranslationWindow().hide(); await controller.closeTranslation(); break;
      case 'revealDraft': controller.setPage('manuscripts'); deps.reveal(); break;
      case 'online': await deps.saveOnline(value); break;
      case 'onlineKeyClear': {
        if (!Object.hasOwn(CAPABILITIES, value)) throw new Error('在线模型配置无效。');
        deps.clearOnlineKey(value as Capability);
        break;
      }
      case 'login':
        app.setLoginItemSettings({ openAtLogin: value === true });
        controller.state.launchAtLogin = app.getLoginItemSettings().openAtLogin;
        controller.changed();
        break;
      case 'syncStatus':
        deps.refreshSyncState();
        return controller.state.sync;
      case 'syncEnableLocal': {
        const status = await syncPairing.enableOnLocalHub(sanitizeDeviceName(value?.deviceName), 'macos');
        syncEngine.ensureConfigured();
        deps.refreshSyncState();
        return controller.state.sync ?? status;
      }
      case 'syncCreateInvite': {
        const scopes = sanitizeScopes(value?.scopes);
        const advertiseAddrs = sanitizeAdvertiseAddrs(value?.advertiseAddrs);
        const hubId = typeof value?.hubId === 'string' && value.hubId.trim() ? value.hubId.trim() : undefined;
        return await syncPairing.createInvitePairing({ scopes, hubId, advertiseAddrs });
      }
      case 'syncRedeemInvite': {
        if (typeof value?.qr !== 'string' || !value.qr.trim()) throw new Error('请提供邀请配对二维码内容。');
        const allowReplaceSpace = await confirmReplaceSpaceIfEnabled();
        const status = await syncPairing.redeemInvitePairing(value.qr, sanitizeDeviceName(value?.deviceName), 'macos', { allowReplaceSpace });
        syncEngine.ensureConfigured();
        deps.refreshSyncState();
        return controller.state.sync ?? status;
      }
      case 'syncCreateJoinWait': {
        const advertiseAddrs = sanitizeAdvertiseAddrs(value?.advertiseAddrs);
        return await syncPairing.createJoinWaitPairing({ advertiseAddrs });
      }
      case 'syncCompleteJoinWait': {
        if (typeof value?.sessionId !== 'string' || !value.sessionId.trim()) throw new Error('缺少配对会话 ID。');
        const allowReplaceSpace = await confirmReplaceSpaceIfEnabled();
        const status = await syncPairing.completeJoinWaitOnNewDevice(value.sessionId.trim(), sanitizeDeviceName(value?.deviceName), 'macos', { allowReplaceSpace });
        syncEngine.ensureConfigured();
        deps.refreshSyncState();
        return controller.state.sync ?? status;
      }
      case 'syncExportRecoveryCode': {
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          message: '恢复码可完全访问并解密您的个人同步空间，请妥善保管并勿发送给他人。确认查看恢复码？',
          buttons: ['取消', '显示恢复码'],
          defaultId: 0,
          cancelId: 0,
        });
        if (choice.response !== 1) throw new Error('已取消导出恢复码。');
        return { recoveryCode: syncPairing.exportRecoveryCode() };
      }
      case 'syncRestoreRecoveryCode': {
        if (typeof value?.code !== 'string' || !value.code.trim()) throw new Error('请输入恢复码。');
        const allowReplaceSpace = await confirmReplaceSpaceIfEnabled();
        const status = await syncPairing.restoreFromRecoveryCode(value.code, sanitizeDeviceName(value?.deviceName), 'macos', {
          registerLocal: value?.registerLocal !== false,
          allowReplaceSpace,
        });
        syncEngine.ensureConfigured();
        deps.refreshSyncState();
        return controller.state.sync ?? status;
      }
      case 'syncDiscoverHubs': {
        const rawTimeout = typeof value?.timeoutMs === 'number' && Number.isFinite(value.timeoutMs)
          ? Math.min(15_000, Math.max(500, Math.floor(value.timeoutMs)))
          : undefined;
        const result = await syncPairing.discoverKnownHubs(rawTimeout);
        deps.setDiscoveredHubs(result.matched.map(m => m.hubInstanceId), [...result.spoofedHubIds]);
        deps.refreshSyncState();
        return result;
      }
      case 'syncNow': {
        const uploadBlobs = typeof value?.uploadBlobs === 'boolean'
          ? value.uploadBlobs
          : controller.state.settings.syncAutoCacheBlobs;
        const result = typeof value?.hubId === 'string' && value.hubId.trim()
          ? await syncEngine.syncWithHub(value.hubId.trim(), undefined, { uploadBlobs })
          : await syncEngine.syncAllKnownHubs(undefined, { uploadBlobs });
        deps.refreshSyncState();
        return result;
      }
      case 'syncUploadBlobs': {
        if (typeof value?.manuscriptId !== 'string' || !value.manuscriptId.trim()) throw new Error('缺少文稿 ID。');
        return await syncEngine.uploadManuscriptBlobs(value.manuscriptId.trim(), typeof value?.hubId === 'string' && value.hubId.trim() ? value.hubId.trim() : undefined);
      }
      case 'syncSetHubUrl': {
        if (typeof value?.hubId !== 'string' || !value.hubId.trim()) throw new Error('缺少同步节点 ID。');
        const url = typeof value?.manualRemoteUrl === 'string' ? value.manualRemoteUrl.trim() : '';
        const status = syncPairing.setHubManualUrl(value.hubId.trim(), url);
        deps.refreshSyncState();
        return controller.state.sync ?? status;
      }
      case 'syncDisable': {
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          message: '停用并清除本机同步配置？本机已保存的文稿与词库仍保留，但本机同步密钥和已配对节点状态将被移除。',
          buttons: ['取消', '停用同步'],
          defaultId: 0,
          cancelId: 0,
        });
        if (choice.response !== 1) throw new Error('已取消停用同步。');
        syncPairing.disableSync();
        controller.store.resetSyncMetadata();
        deps.setDiscoveredHubs([], []);
        deps.refreshSyncState();
        return controller.state.sync;
      }
      case 'syncListDevices':
        return await syncPairing.listDevices(typeof value?.hubId === 'string' && value.hubId.trim() ? value.hubId.trim() : undefined);
      case 'syncUpdateDevice': {
        if (typeof value?.deviceId !== 'string' || !value.deviceId.trim()) throw new Error('缺少设备 ID。');
        const patch: { device_name?: string; scopes?: AcpmScope[] } = {};
        if (value?.deviceName !== undefined) {
          if (typeof value.deviceName !== 'string' || !value.deviceName.trim() || value.deviceName.trim().length > 100) {
            throw new Error('设备名称无效。');
          }
          patch.device_name = value.deviceName.trim();
        }
        if (value?.scopes !== undefined) patch.scopes = sanitizeScopes(value.scopes);
        return await syncPairing.updateDevice(value.deviceId.trim(), patch, typeof value?.hubId === 'string' && value.hubId.trim() ? value.hubId.trim() : undefined);
      }
      case 'syncRevokeDevice':
        if (typeof value?.deviceId !== 'string' || !value.deviceId.trim()) throw new Error('缺少设备 ID。');
        return await syncPairing.revokeDevice(value.deviceId.trim(), typeof value?.hubId === 'string' && value.hubId.trim() ? value.hubId.trim() : undefined);
      case 'mcpGetConfig':
        return deps.mcpGetConfig();
      case 'mcpRotateToken':
        return deps.mcpRotateToken();
      case 'skillInspect':
        return deps.skillInspect();
      case 'skillInstall':
        if (!value || !isSkillTargetId(value.targetId)) throw new Error('无效的 Skill 安装目标。');
        return deps.skillInstall(value.targetId, value.force === true);
      case 'skillUninstall':
        if (!value || !isSkillTargetId(value.targetId)) throw new Error('无效的 Skill 卸载目标。');
        return deps.skillUninstall(value.targetId, value.force === true);
      default: throw new Error('未知的言墨操作。');
    }
  };
}
