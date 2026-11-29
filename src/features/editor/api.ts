import type {
  CheckNoteDiskStateArgs,
  CleanUnusedAssetsArgs,
  CleanUnusedAssetsResult,
  ClearRecoverySnapshotArgs,
  ExternalActionState,
  ExternalBookmark,
  ExternalChangeEvent,
  ExternalDirectoryListing,
  ExportPdfArgs,
  InboxExtractArgs,
  NoteDiskState,
  NoteDoc,
  NoteSummary,
  NoteUpdateMetaArgs,
  OpenExternalUrlArgs,
  ReadNoteArgs,
  RecoverySnapshot,
  ResolveExternalArgs,
  RunExternalArgs,
  SaveAsNoteArgs,
  SaveImageArgs,
  SaveRecoverySnapshotArgs,
  SavedImageResult,
  UiState,
  UiStatePatchKey,
  WriteNoteArgs,
  WriteResult,
} from '@/bindings/types';
import {
  appOpenExternalUrl,
  assetsCleanUnused as assetsCleanUnusedIpc,
  externalActionRun,
  externalActionsResolve,
  inboxExtractToNote,
  isAppError,
  listCurrentDocSiblings as listCurrentDocSiblingsIpc,
  noteCheckDiskState,
  noteExportPdf,
  noteRead,
  noteSaveAs,
  noteSaveImage,
  noteUpdateMeta,
  noteWrite,
  notesList,
  pickNoteSavePath as pickNoteSavePathIpc,
  recoverySnapshotClear,
  recoverySnapshotSave,
  recoverySnapshotsList,
  removeExternalBookmark as removeExternalBookmarkIpc,
  settingsGet,
  uiStateGet,
  uiStateSet,
  upsertExternalBookmark as upsertExternalBookmarkIpc,
} from '@/lib/ipc/commands';
import { onFsExternalChange, type UnlistenFn } from '@/lib/ipc/events';

export interface ConflictInfoPayload {
  currentBody: string;
  currentBodyHash: string;
}

export function readNote(args: ReadNoteArgs): Promise<NoteDoc> {
  return noteRead(args);
}

export async function checkNoteDiskState(args: CheckNoteDiskStateArgs): Promise<NoteDiskState> {
  return await noteCheckDiskState(args);
}

export async function saveRecoverySnapshot(
  args: SaveRecoverySnapshotArgs,
): Promise<RecoverySnapshot> {
  return await recoverySnapshotSave(args);
}

export async function listRecoverySnapshots(): Promise<RecoverySnapshot[]> {
  return await recoverySnapshotsList();
}

export async function clearRecoverySnapshot(args: ClearRecoverySnapshotArgs): Promise<void> {
  return await recoverySnapshotClear(args);
}

export function writeNote(args: WriteNoteArgs): Promise<WriteResult> {
  return noteWrite(args);
}

export async function saveAsNote(args: SaveAsNoteArgs): Promise<NoteDoc> {
  return await noteSaveAs(args);
}

export async function pickNoteSavePath(defaultPath?: string | null): Promise<string | null> {
  return await pickNoteSavePathIpc(defaultPath);
}

export function updateNoteMeta(args: NoteUpdateMetaArgs): Promise<NoteDoc> {
  return noteUpdateMeta(args);
}

export function extractInboxToNote(args: InboxExtractArgs): Promise<NoteDoc> {
  return inboxExtractToNote(args);
}

export function saveNoteImage(args: SaveImageArgs): Promise<SavedImageResult> {
  return noteSaveImage(args);
}

export function cleanUnusedAssets(
  args: CleanUnusedAssetsArgs = {},
): Promise<CleanUnusedAssetsResult> {
  return assetsCleanUnusedIpc(args);
}

export function openExternalUrl(args: OpenExternalUrlArgs): Promise<void> {
  return appOpenExternalUrl(args);
}

export function resolveExternalActions(args: ResolveExternalArgs): Promise<ExternalActionState[]> {
  return externalActionsResolve(args);
}

export function runExternalAction(args: RunExternalArgs): Promise<void> {
  return externalActionRun(args);
}

export function listCurrentDocSiblings(docPath: string): Promise<ExternalDirectoryListing> {
  return listCurrentDocSiblingsIpc(docPath);
}

export async function fetchExternalBookmarks(): Promise<ExternalBookmark[]> {
  const snapshot = await settingsGet();
  return snapshot?.settings?.externalBookmarks ?? [];
}

export function upsertExternalBookmark(bookmark: ExternalBookmark): Promise<ExternalBookmark[]> {
  return upsertExternalBookmarkIpc(bookmark);
}

export function removeExternalBookmark(path: string): Promise<ExternalBookmark[]> {
  return removeExternalBookmarkIpc(path);
}

export function exportNotePdf(args: ExportPdfArgs): Promise<void> {
  return noteExportPdf(args);
}

export function listTemplates(): Promise<NoteSummary[]> {
  return notesList({
    tab: 'templates',
    dirRelPath: null,
    tags: [],
    filterText: null,
  });
}

export function listAllNotes(): Promise<NoteSummary[]> {
  return notesList({
    tab: 'recent',
    dirRelPath: null,
    tags: [],
    filterText: null,
  });
}

export function fetchUiState(): Promise<UiState> {
  return uiStateGet();
}

export function patchUiState(key: UiStatePatchKey, value: unknown): Promise<UiState> {
  return uiStateSet({ key, value });
}

export function subscribeFsExternalChange(
  handler: (event: ExternalChangeEvent) => void,
): Promise<UnlistenFn> {
  return onFsExternalChange(handler);
}

export function extractEditorErrorMessage(
  error: unknown,
  fallback = '读取或恢复标签页失败',
): string {
  if (isAppError(error)) {
    return error.detail ? `${error.message} (${error.detail})` : error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return fallback;
}

export function isNoteNotFoundError(error: unknown): boolean {
  return isAppError(error) && error.code === 'notFound';
}

export function isConflictError(error: unknown): boolean {
  return isAppError(error) && error.code === 'conflict';
}

export function parseConflictInfo(error: unknown): ConflictInfoPayload | null {
  if (!isAppError(error) || error.code !== 'conflict' || !error.detail) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(error.detail);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'currentBody' in parsed &&
      'currentBodyHash' in parsed &&
      typeof (parsed as { currentBody: unknown }).currentBody === 'string' &&
      typeof (parsed as { currentBodyHash: unknown }).currentBodyHash === 'string'
    ) {
      return {
        currentBody: (parsed as { currentBody: string }).currentBody,
        currentBodyHash: (parsed as { currentBodyHash: string }).currentBodyHash,
      };
    }
  } catch {
    return null;
  }
  return null;
}
