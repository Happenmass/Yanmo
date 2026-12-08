import type {
  AcpmRuntimeInfo,
  AcpmSettings,
  Action,
  AppState,
  ASRResult,
  Capability,
  CapabilitySource,
  DailyUsage,
  Language,
  Library,
  ManuscriptAttachments,
  McpStatusSummary,
  NativeStatus,
  Page,
  RuntimeState,
  Settings,
  Shortcut,
  SkillTargetId,
  SkillTargetState,
  Stage,
  SyncStateSummary,
  TermGroup,
  Translation,
} from './shared';
import type { AcpmPairedDeviceDTO } from './acpm-transport';
import type { SyncRunResult } from './sync-engine';

export interface SyncDiscoverKnownHubsResult {
  matched: Array<{ hubInstanceId: string; [key: string]: unknown }>;
  spoofedHubIds: string[];
  [key: string]: unknown;
}

export interface MainWindowState {
  seq: number;
  update?: { version: string; busy: boolean; message: string };
  screenRecording?: boolean;
  learnedTerms?: string[];
  page: Page;
  stage: Stage;
  action: Action;
  settings: Settings;
  libraryVersion: number;
  selectedID: string | null;
  draft: string;
  original: string;
  notice: string;
  asrResults: ASRResult[];
  seconds: number;
  destinationName: string;
  checking: boolean;
  modelsChecked: boolean;
  acpm: AcpmRuntimeInfo;
  acpmTokenSaved: boolean;
  sync?: SyncStateSummary;
  mcp?: McpStatusSummary;
  native: NativeStatus;
  captureAction: Action | null;
  shortcutNotice: string;
  launchAtLogin: boolean;
  onlineKeys: Record<Capability, boolean>;
  runtime: RuntimeState;
}

export interface LibrarySnapshot {
  version: number;
  library: Library;
}

export interface OverlayWindowState {
  seq: number;
  stage: Stage;
  action: Action;
  seconds: number;
  level: number;
  liveTranscript?: string;
  liveProvisional?: string;
  notice: string;
  destinationName: string;
  overlayVisible: boolean;
  learnedTerms?: string[];
  draft: string;
}

export interface TranslationWindowState {
  seq: number;
  translation: Translation;
  textCapability: CapabilitySource;
}

export type GuideAnchorRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export interface ActionMap {
  page: { args: Page; result: void };
  clearNotice: { args: undefined; result: void };
  record: { args: Action; result: void };
  finish: { args: undefined; result: void };
  cancel: { args: undefined; result: void };
  import: { args: undefined; result: void };
  check: { args: undefined; result: void };
  checkUpdates: { args: undefined; result: void };
  acpmSave: { args: AcpmSettings & { token?: string }; result: void };
  acpmTokenClear: { args: undefined; result: void };
  permissions: { args: GuideAnchorRect | undefined; result: void };
  screenRecordingGuide: { args: GuideAnchorRect | undefined; result: void };
  screenRecordingRequest: { args: undefined; result: void };
  settings: { args: Partial<Settings>; result: void };
  capture: { args: Action; result: void };
  captureEnd: { args: undefined; result: void };
  captureSave: { args: Shortcut; result: void };
  shortcutRemove: { args: { action: Action; id: string }; result: void };
  shortcutReset: { args: Action; result: void };
  select: { args: string; result: void };
  draft: { args: { id: string | null; text: string }; result: void };
  deleteManuscript: { args: string; result: void };
  termSave: { args: { id?: string; term: string; group?: TermGroup }; result: void };
  undoLearnedTerms: { args: undefined; result: void };
  termRemove: { args: string; result: void };
  polish: { args: undefined; result: void };
  copyDraft: { args: undefined; result: void };
  copyText: { args: string; result: void };
  export: { args: undefined; result: void };
  translationRetry: { args: Language; result: void };
  translationClose: { args: undefined; result: void };
  revealDraft: { args: undefined; result: void };
  online: {
    args: { capability: Capability; enabled: boolean; baseURL: string; model: string; key?: string };
    result: void;
  };
  onlineKeyClear: { args: Capability; result: void };
  login: { args: boolean; result: void };
  syncStatus: { args: undefined; result: SyncStateSummary | undefined };
  syncEnableLocal: { args: { deviceName?: string } | undefined; result: SyncStateSummary };
  syncCreateInvite: {
    args: { scopes?: ('inference' | 'yanmo.sync')[]; hubId?: string; advertiseAddrs?: string[] } | undefined;
    result: { qrPayload: unknown; qrUri: string; expiresAtMs: number };
  };
  syncRedeemInvite: { args: { qr: string; deviceName?: string }; result: SyncStateSummary };
  syncCreateJoinWait: {
    args: { advertiseAddrs?: string[] } | undefined;
    result: { qrPayload: unknown; qrUri: string; sessionId: string; expiresAtMs: number };
  };
  syncCompleteJoinWait: { args: { sessionId: string; deviceName?: string }; result: SyncStateSummary };
  syncExportRecoveryCode: { args: undefined; result: { recoveryCode: string } };
  syncRestoreRecoveryCode: {
    args: { code: string; deviceName?: string; registerLocal?: boolean };
    result: SyncStateSummary;
  };
  syncDiscoverHubs: { args: { timeoutMs?: number } | undefined; result: SyncDiscoverKnownHubsResult };
  syncNow: { args: { hubId?: string; uploadBlobs?: boolean } | undefined; result: SyncRunResult | Record<string, SyncRunResult> };
  syncUploadBlobs: { args: { manuscriptId: string; hubId?: string }; result: { uploaded: string[]; skipped: string[] } };
  syncSetHubUrl: { args: { hubId: string; manualRemoteUrl?: string }; result: SyncStateSummary };
  syncDisable: { args: undefined; result: SyncStateSummary | undefined };
  syncListDevices: { args: { hubId?: string } | undefined; result: AcpmPairedDeviceDTO[] };
  syncUpdateDevice: {
    args: { deviceId: string; hubId?: string; deviceName?: string; scopes?: ('inference' | 'yanmo.sync')[] };
    result: AcpmPairedDeviceDTO;
  };
  syncRevokeDevice: { args: { deviceId: string; hubId?: string }; result: { device_id: string; revoked_at_ms: number } };
  mcpGetConfig: {
    args: undefined;
    result: {
      bridgePath: string;
      stdioConfigJson: string;
      httpUrl?: string;
      httpToken?: string;
      knownApps: { appKey?: string; application: string; count: number }[];
    };
  };
  mcpRotateToken: { args: undefined; result: { httpToken: string; httpUrl?: string } };
  skillInspect: { args: undefined; result: SkillTargetState[] };
  skillInstall: {
    args: { targetId: SkillTargetId; force?: boolean };
    result: { installed: boolean; needsConfirmation?: boolean; targets: SkillTargetState[] };
  };
  skillUninstall: {
    args: { targetId: SkillTargetId; force?: boolean };
    result: { uninstalled: boolean; needsConfirmation?: boolean; targets: SkillTargetState[] };
  };
}

export type ActionName = keyof ActionMap;
export type ActionArgs<K extends ActionName> = undefined extends ActionMap[K]['args']
  ? (ActionMap[K]['args'] extends undefined ? [] : [args?: Exclude<ActionMap[K]['args'], undefined>])
  : [args: ActionMap[K]['args']];
export type ActionResponse<T = unknown> = { ok: true; data?: T } | { ok: false; error: string };

export function toMainWindowState(state: AppState, libraryVersion: number, seq = 0): MainWindowState {
  return {
    seq,
    ...(state.update !== undefined ? { update: state.update } : {}),
    ...(state.screenRecording !== undefined ? { screenRecording: state.screenRecording } : {}),
    ...(state.learnedTerms !== undefined ? { learnedTerms: state.learnedTerms } : {}),
    page: state.page,
    stage: state.stage,
    action: state.action,
    settings: state.settings,
    libraryVersion,
    selectedID: state.selectedID,
    draft: state.draft,
    original: state.original,
    notice: state.notice,
    asrResults: state.asrResults,
    seconds: state.seconds,
    destinationName: state.destinationName,
    checking: state.checking,
    modelsChecked: state.modelsChecked,
    acpm: state.acpm,
    acpmTokenSaved: state.acpmTokenSaved,
    ...(state.sync !== undefined ? { sync: state.sync } : {}),
    ...(state.mcp !== undefined ? { mcp: state.mcp } : {}),
    native: state.native,
    captureAction: state.captureAction,
    shortcutNotice: state.shortcutNotice,
    launchAtLogin: state.launchAtLogin,
    onlineKeys: state.onlineKeys,
    runtime: state.runtime,
  };
}

export function toOverlayWindowState(state: AppState, seq = 0): OverlayWindowState {
  return {
    seq,
    stage: state.stage,
    action: state.action,
    seconds: state.seconds,
    level: state.level,
    ...(state.liveTranscript !== undefined ? { liveTranscript: state.liveTranscript } : {}),
    ...(state.liveProvisional !== undefined ? { liveProvisional: state.liveProvisional } : {}),
    notice: state.notice,
    destinationName: state.destinationName,
    overlayVisible: state.overlayVisible,
    ...(state.learnedTerms !== undefined ? { learnedTerms: state.learnedTerms } : {}),
    draft: state.draft,
  };
}

export function toTranslationWindowState(state: AppState, seq = 0): TranslationWindowState {
  return {
    seq,
    translation: state.translation,
    textCapability: state.runtime.capabilities.text,
  };
}

export interface DesktopAPI {
  state(): Promise<AppState>;
  mainState(): Promise<MainWindowState>;
  library(): Promise<LibrarySnapshot>;
  overlayState(): Promise<OverlayWindowState>;
  translationState(): Promise<TranslationWindowState>;
  dailyUsage(day: string): Promise<DailyUsage>;
  manuscriptAttachments(id: string): Promise<ManuscriptAttachments>;
  invoke<K extends ActionName>(action: K, ...args: ActionArgs<K>): Promise<ActionResponse<ActionMap[K]['result']>>;
  subscribeMain(listener: (state: MainWindowState) => void): () => void;
  subscribeLibrary(listener: (snapshot: LibrarySnapshot) => void): () => void;
  subscribeOverlay(listener: (state: OverlayWindowState) => void): () => void;
  subscribeTranslation(listener: (state: TranslationWindowState) => void): () => void;
}

declare global {
  interface Window {
    yanmo: DesktopAPI;
  }
}
