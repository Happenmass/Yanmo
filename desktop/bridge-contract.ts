import type { Action, Destination, NativeStatus, RenderedScreenshot, ScreenshotCrop, ScreenshotDetail, Shortcut } from './shared';

export interface ShortcutBindingPayload {
  action: Action;
  shortcut: Shortcut;
}

export interface ScreenRecordingGuideRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BridgePermissionGuide {
  app?: string;
  source?: ScreenRecordingGuideRect;
}

export interface BridgeRecordFinishResult {
  path?: string;
  audioBase64?: string;
  seconds?: number;
  emittedSegments?: number;
  tailAudioBase64?: string;
  tailPreviewPcm16Base64?: string;
}

export interface BridgeInsertResult {
  delivery: string;
  message?: string;
  name?: string;
  appKey?: string;
  dispatchReported?: boolean;
}

export interface BridgeCommandMap {
  status: { args: Record<string, never>; result: NativeStatus };
  permissions: { args: { request?: boolean } & BridgePermissionGuide; result: NativeStatus };
  'screenRecording.request': { args: Record<string, never>; result: { granted?: boolean } | undefined };
  'screenRecording.guide': { args: BridgePermissionGuide; result: { ok?: boolean } | undefined };
  configure: { args: { bindings: ShortcutBindingPayload[]; readContext: boolean }; result: NativeStatus };
  captureShortcut: { args: { enabled: boolean }; result: { ok?: boolean } | undefined };
  active: { args: { value: boolean }; result: { ok?: boolean } | undefined };
  capture: { args: { applicationBundleID?: string; readContext?: boolean }; result: Destination };
  release: { args: { destinationId: string }; result: { ok?: boolean } | undefined };
  selection: { args: { destinationId: string }; result: { text: string } };
  'correction.stop': { args: Record<string, never>; result: { ok?: boolean } | undefined };
  appIcons: { args: { appKeys: string[] }; result: Record<string, string> };
  insert: {
    args: {
      text: string;
      inputEventId?: string;
      characterCount?: number;
      observationId?: string;
      transcript?: string;
    };
    result: BridgeInsertResult;
  };
  'record.start': {
    args: { device: string; taskId: string; streamingVad: boolean; livePreview: boolean };
    result: { ok?: boolean } | undefined;
  };
  'record.finish': {
    args: { includeWav?: boolean; keepForArchive?: boolean };
    result: BridgeRecordFinishResult;
  };
  'record.cancel': { args: Record<string, never>; result: { ok?: boolean } | undefined };
  /** Reads stashed `lastRecording` WAV without clearing it (used for fallback transcription or secondary ASR). */
  'audio.fetch': { args: { taskId: string }; result: { audioBase64?: string } };
  /** Clears stashed `lastRecording` for `taskId`. */
  'audio.release': { args: { taskId: string }; result: { ok?: boolean } | undefined };
  /** Encodes and clears stashed `lastRecording` for `taskId`, or encodes from `path`/`audioBase64`. */
  'audio.archive': {
    args: { taskId?: string; path?: string; audioBase64?: string };
    result: { audioBase64?: string };
  };
  'audio.import': { args: { path: string }; result: { path: string; seconds: number } };
  'audio.delete': { args: { path: string }; result: { ok?: boolean } | undefined };
  'screenshot.encode': { args: { png: string }; result: { avif?: string } };
  'screenshot.preview': { args: { avif: string }; result: { png?: string } };
  'screenshot.render': {
    args: {
      imageBase64: string;
      detail: ScreenshotDetail;
      crop?: ScreenshotCrop;
    };
    result: RenderedScreenshot;
  };
  quit: { args: Record<string, never>; result: undefined };
}

export type BridgeCommandName = keyof BridgeCommandMap;
