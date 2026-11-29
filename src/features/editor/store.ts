import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import type { EditorState } from '@codemirror/state';
import type {
  AppendResult,
  ExternalChangeEvent,
  NoteDoc,
  NoteMetaPatch,
  NoteSummary,
  RecoverySnapshot,
  TabsUiState,
} from '@/bindings/types';
import { useNotesStore } from '@/features/notes';
import { useSettingsStore } from '@/features/settings';
import type { UnlistenFn } from '@/lib/ipc/events';
import { pushToastNotice } from '@/lib/notifications';
import {
  checkNoteDiskState,
  cleanUnusedAssets,
  clearRecoverySnapshot,
  extractEditorErrorMessage,
  extractInboxToNote,
  fetchUiState,
  isConflictError,
  isNoteNotFoundError,
  listAllNotes,
  listRecoverySnapshots,
  parseConflictInfo,
  patchUiState,
  pickNoteSavePath,
  readNote,
  saveAsNote,
  saveRecoverySnapshot,
  subscribeFsExternalChange,
  updateNoteMeta,
  writeNote,
} from './api';
import type { DocTabStub } from './core/docSession';
import { DEFAULT_EDITOR_STATE_POOL_CAPACITY, EditorStatePool } from './core/editorPool';
import { extractAssetRefsFromMarkdown } from './extensions/markdownImages';
import {
  applyMetaPatchToNoteMeta,
  buildTabFromDoc,
  buildUntitledTab,
  DEFAULT_INBOX_BLOAT_THRESHOLD_LINES,
  DEFAULT_RECOVERY_DEBOUNCE_MS,
  DEFAULT_UNTITLED_TITLE,
  deriveH1TitleFromMarkdown,
  deriveTabTitle,
  type EditorConflictState,
  type EditorPoolEntry,
  type EditorSaveStatus,
  type EditorScrollTarget,
  type EditorStatusInfo,
  type EditorTab,
  hasCustomDraftMeta,
  isSameNoteMeta,
  isUntitledTab,
  MAX_CLOSED_STACK_SIZE,
  needsExternalFrontmatterConfirm,
  type OpenNoteOptions,
  type PendingCloseConfirm,
  toDocTabStub,
  toTabItemState,
  UNTITLED_TAB_KEY_PREFIX,
} from './core/tabModel';

export {
  DEFAULT_INBOX_BLOAT_THRESHOLD_LINES,
  DEFAULT_RECOVERY_DEBOUNCE_MS,
  DEFAULT_UNTITLED_TITLE,
  type EditorConflictState,
  type EditorPoolEntry,
  type EditorSaveStatus,
  type EditorScrollTarget,
  type EditorStatusInfo,
  type EditorTab,
  isUntitledTab,
  MAX_CLOSED_STACK_SIZE,
  needsExternalFrontmatterConfirm,
  type OpenNoteOptions,
  type PendingCloseConfirm,
  UNTITLED_TAB_KEY_PREFIX,
};

const TABS_PERSIST_DEBOUNCE_MS = 250;
const SELF_WRITE_ECHO_WINDOW_MS = 6000;
const MAX_SELF_WRITE_HASH_HISTORY = 16;

export const useEditorTabsStore = defineStore('editorTabs', () => {
  const settingsStore = useSettingsStore();

  const tabs = ref<EditorTab[]>([]);
  const activeKey = ref<string | null>(null);
  const closedStack = ref<string[]>([]);
  const editorStatus = ref<EditorStatusInfo>({
    docKindLabel: '',
    indentLabel: '',
    diagnosticsLabel: '',
  });

  function setEditorStatus(next: EditorStatusInfo): void {
    editorStatus.value = next;
  }
  const loading = ref<boolean>(false);
  const errorMessage = ref<string | null>(null);

  function reportEditorError(error: unknown, title = '文档操作失败'): void {
    const message = extractEditorErrorMessage(error);
    errorMessage.value = message;
    pushToastNotice({
      tone: 'danger',
      title,
      message,
    });
  }
  const initialized = ref<boolean>(false);
  const activeTopLine = ref<number>(1);
  const scrollTarget = ref<EditorScrollTarget | null>(null);
  const confirmedExternalMetaPaths = ref<Set<string>>(new Set());
  const inboxExtractModalOpen = ref<boolean>(false);
  const pendingCloseConfirm = ref<PendingCloseConfirm | null>(null);

  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollSeq = 0;
  let tabActivationSeq = 0;
  let untitledSeq = 0;
  let unlistenExternalChange: UnlistenFn | null = null;
  let lastQuickBarAppendedRelPath: string | null = null;
  const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingRecoveryByKey = new Map<string, RecoverySnapshot>();
  const recentSelfWrittenHashesByPath = new Map<
    string,
    Array<{ hash: string; expiresAt: number }>
  >();
  const inFlightSaveMap = new Map<string, Promise<boolean>>();
  const diskCheckInFlight = new Set<string>();

  const activeTab = computed<EditorTab | null>(
    () => tabs.value.find((tab) => tab.key === activeKey.value) ?? null,
  );

  const activeDoc = computed<NoteDoc | null>(() => activeTab.value?.doc ?? null);

  const inboxBloatThreshold = computed<number>(
    () =>
      settingsStore.snapshot?.settings?.inbox.bloatThresholdLines ??
      DEFAULT_INBOX_BLOAT_THRESHOLD_LINES,
  );

  const maxActiveEditorRenders = computed<number>(() => {
    const settings = settingsStore.snapshot?.settings as
      | (Record<string, unknown> & {
          maxActiveEditorRenders?: number;
          max_active_editor_renders?: number;
          editor?: Record<string, unknown> & {
            maxActiveEditorRenders?: number;
            max_active_editor_renders?: number;
          };
        })
      | undefined;
    const raw =
      settings?.maxActiveEditorRenders ??
      settings?.max_active_editor_renders ??
      settings?.editor?.maxActiveEditorRenders ??
      settings?.editor?.max_active_editor_renders;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? raw
      : DEFAULT_EDITOR_STATE_POOL_CAPACITY;
  });

  const editorStatePool = new EditorStatePool<EditorPoolEntry>(maxActiveEditorRenders.value);

  const autoCleanUnusedAssets = computed<boolean>(
    () => settingsStore.snapshot?.settings?.autoCleanUnusedAssets ?? true,
  );
  const seenAssetsByAbsPath = new Map<string, Set<string>>();

  function isLibraryTab(tab: Pick<EditorTab, 'relPath' | 'doc'>): boolean {
    return tab.doc ? tab.doc.isLibrary : tab.relPath !== null;
  }

  function recordSeenAssets(
    tab: Pick<EditorTab, 'absPath' | 'relPath' | 'doc'>,
    body: string,
  ): void {
    if (!isLibraryTab(tab)) {
      return;
    }
    const refs = extractAssetRefsFromMarkdown(body, tab.relPath);
    if (refs.length === 0) {
      return;
    }
    let set = seenAssetsByAbsPath.get(tab.absPath);
    if (!set) {
      set = new Set<string>();
      seenAssetsByAbsPath.set(tab.absPath, set);
    }
    for (const ref of refs) {
      set.add(ref);
    }
  }

  function collectRemovedAssetsForTab(
    tab: Pick<EditorTab, 'absPath' | 'relPath' | 'doc' | 'draftBody'>,
    clearTracking: boolean,
  ): string[] {
    if (!isLibraryTab(tab)) {
      seenAssetsByAbsPath.delete(tab.absPath);
      return [];
    }
    const seen = seenAssetsByAbsPath.get(tab.absPath);
    const currentRefs = new Set(extractAssetRefsFromMarkdown(tab.draftBody, tab.relPath));
    const removed: string[] = [];
    if (seen) {
      for (const asset of seen) {
        if (!currentRefs.has(asset)) {
          removed.push(asset);
        }
      }
    }
    if (clearTracking) {
      seenAssetsByAbsPath.delete(tab.absPath);
    } else if (currentRefs.size > 0) {
      seenAssetsByAbsPath.set(tab.absPath, currentRefs);
    } else {
      seenAssetsByAbsPath.delete(tab.absPath);
    }
    return removed;
  }

  function collectOpenTabsProtectedAssets(): string[] {
    const protectedSet = new Set<string>();
    for (const tab of tabs.value) {
      if (!isLibraryTab(tab)) {
        continue;
      }
      for (const asset of extractAssetRefsFromMarkdown(tab.draftBody, tab.relPath)) {
        protectedSet.add(asset);
      }
    }
    return Array.from(protectedSet);
  }

  async function scheduleDeferredAssetCleanup(
    removedAssets: string[],
    pendingWrites: Array<Promise<unknown>>,
  ): Promise<void> {
    if (!autoCleanUnusedAssets.value || removedAssets.length === 0) {
      return;
    }
    if (pendingWrites.length > 0) {
      await Promise.allSettled(pendingWrites);
    }
    try {
      const result = await cleanUnusedAssets({
        relPaths: Array.from(new Set(removedAssets)),
        protectedRelPaths: collectOpenTabsProtectedAssets(),
        gracePeriodSeconds: 0,
      });
      if (result.deletedPaths.length > 0) {
        pushToastNotice({
          tone: 'info',
          message: `已将 ${result.deletedPaths.length} 张未引用图片移至废纸篓`,
        });
      }
    } catch {
      // 延迟清理失败不阻断关闭或退出主流程
    }
  }

  const tabStubs = computed<DocTabStub[]>(() => tabs.value.map(toDocTabStub));

  function isTabProtectedFromEviction(key: string): boolean {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab) {
      return false;
    }
    return (
      isUntitledTab(tab) || tab.isDirty || tab.conflictState !== null || tab.saveStatus === 'saving'
    );
  }

  function evictOverflowTabs(): string[] {
    return editorStatePool.evictOverflow(
      activeKey.value,
      isTabProtectedFromEviction,
      (evictedKey, entry) => {
        const tab = tabs.value.find((item) => item.key === evictedKey);
        if (!tab) {
          return;
        }
        if (entry.state) {
          tab.cursorPos = entry.state.selection.main.head;
        }
        if (tab.doc?.meta.title?.trim()) {
          tab.cachedTitle = tab.doc.meta.title.trim();
        }
        tab.doc = null;
        tab.draftBody = '';
        tab.evicted = true;
      },
    );
  }

  function syncTabToPool(
    tab: EditorTab,
    options: { resetState?: boolean; touch?: boolean } = {},
  ): void {
    const existing = editorStatePool.has(tab.key) ? editorStatePool.get(tab.key) : undefined;
    const nextState = options.resetState ? null : (existing?.state ?? null);
    const nextEntry: EditorPoolEntry = {
      state: nextState,
      syncedSeq: options.resetState ? -1 : (existing?.syncedSeq ?? tab.syncSeq),
      doc: tab.doc,
      draftBody: tab.draftBody,
      baseBodyHash: tab.baseBodyHash,
    };
    editorStatePool.set(tab.key, nextEntry);
    tab.evicted = false;
    if (options.touch !== false) {
      tab.lastAccessedAt = Date.now();
      editorStatePool.touch(tab.key);
    }
  }

  function touchTabInPool(key: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (tab) {
      tab.lastAccessedAt = Date.now();
    }
    editorStatePool.touch(key);
    evictOverflowTabs();
  }

  function migratePoolKey(oldKey: string, newKey: string): void {
    if (oldKey === newKey || !editorStatePool.has(oldKey)) {
      return;
    }
    const existing = editorStatePool.get(oldKey);
    editorStatePool.delete(oldKey);
    if (existing) {
      const stateStale =
        existing.state !== null && existing.state.doc.toString() !== existing.draftBody;
      editorStatePool.set(newKey, {
        ...existing,
        state: stateStale ? null : existing.state,
        syncedSeq: stateStale ? -1 : existing.syncedSeq,
      });
    }
  }

  function getPooledEditorState(key: string): { state: EditorState; syncedSeq: number } | null {
    if (!editorStatePool.has(key)) {
      return null;
    }
    const entry = editorStatePool.get(key);
    if (!entry || !entry.state) {
      return null;
    }
    return {
      state: entry.state,
      syncedSeq: entry.syncedSeq,
    };
  }

  function setPooledEditorState(key: string, state: EditorState, syncedSeq: number): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.evicted) {
      return;
    }
    editorStatePool.set(key, {
      state,
      syncedSeq,
      doc: tab.doc,
      draftBody: tab.draftBody,
      baseBodyHash: tab.baseBodyHash,
    });
    tab.lastAccessedAt = Date.now();
    editorStatePool.touch(key);
    evictOverflowTabs();
  }

  function setPoolCapacity(limit: number): number {
    const applied = editorStatePool.setCapacity(limit);
    evictOverflowTabs();
    return applied;
  }

  function getPoolCapacity(): number {
    return editorStatePool.getCapacity();
  }

  function getPoolSize(): number {
    return editorStatePool.size();
  }

  function isTabInPool(key: string): boolean {
    return editorStatePool.has(key);
  }

  watch(maxActiveEditorRenders, (nextLimit) => {
    editorStatePool.setCapacity(nextLimit);
    evictOverflowTabs();
  });

  const isInboxBloated = computed<boolean>(() => {
    const tab = activeTab.value;
    const doc = tab?.doc;
    if (!tab || !doc) {
      return false;
    }
    if (!doc.isInbox && doc.relPath !== 'inbox.md') {
      return false;
    }
    const lineCount = tab.draftBody.split('\n').length;
    return lineCount > inboxBloatThreshold.value;
  });

  function notifyNotesRefresh(): void {
    try {
      const notesStore = useNotesStore();
      void notesStore.refreshAll().catch(() => undefined);
    } catch {
      // 独立单元测试环境忽略
    }
  }

  function getTabRecoveryStorageKey(tab: Pick<EditorTab, 'absPath' | 'key'>): string {
    return tab.absPath || tab.key;
  }

  function clearRecoveryTimer(storageKey: string): void {
    const timer = recoveryTimers.get(storageKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      recoveryTimers.delete(storageKey);
    }
  }

  function clearAllRecoveryTimersForTab(tab: Pick<EditorTab, 'absPath' | 'key'>): void {
    clearRecoveryTimer(getTabRecoveryStorageKey(tab));
    clearRecoveryTimer(tab.key);
  }

  function recordRecentSelfWrittenHash(absPath: string, bodyHash: string): void {
    if (!absPath || !bodyHash) {
      return;
    }
    const now = Date.now();
    const expiresAt = now + SELF_WRITE_ECHO_WINDOW_MS;
    const prev = (recentSelfWrittenHashesByPath.get(absPath) ?? []).filter(
      (entry) => entry.expiresAt >= now,
    );
    const existing = prev.find((entry) => entry.hash === bodyHash);
    if (existing) {
      existing.expiresAt = expiresAt;
    } else {
      prev.push({ hash: bodyHash, expiresAt });
      if (prev.length > MAX_SELF_WRITE_HASH_HISTORY) {
        prev.splice(0, prev.length - MAX_SELF_WRITE_HASH_HISTORY);
      }
    }
    recentSelfWrittenHashesByPath.set(absPath, prev);
  }

  function isRecentSelfWrittenHash(absPath: string, bodyHash: string): boolean {
    if (!absPath || !bodyHash) {
      return false;
    }
    const entries = recentSelfWrittenHashesByPath.get(absPath);
    if (!entries || entries.length === 0) {
      return false;
    }
    const now = Date.now();
    const valid = entries.filter((entry) => entry.expiresAt >= now);
    if (valid.length === 0) {
      recentSelfWrittenHashesByPath.delete(absPath);
      return false;
    }
    recentSelfWrittenHashesByPath.set(absPath, valid);
    return valid.some((entry) => entry.hash === bodyHash);
  }

  function findPendingRecoveryForTab(
    tab: Pick<EditorTab, 'absPath' | 'key'>,
  ): RecoverySnapshot | null {
    if (tab.absPath && pendingRecoveryByKey.has(tab.absPath)) {
      return pendingRecoveryByKey.get(tab.absPath) ?? null;
    }
    if (pendingRecoveryByKey.has(tab.key)) {
      return pendingRecoveryByKey.get(tab.key) ?? null;
    }
    return null;
  }

  function deletePendingRecoveryForTab(tab: Pick<EditorTab, 'absPath' | 'key'>): void {
    if (tab.absPath) {
      pendingRecoveryByKey.delete(tab.absPath);
    }
    pendingRecoveryByKey.delete(tab.key);
  }

  async function persistRecoverySnapshotForTab(tab: EditorTab): Promise<void> {
    if (!tab.isDirty) {
      return;
    }
    const storageKey = getTabRecoveryStorageKey(tab);
    if (!storageKey) {
      return;
    }
    clearRecoveryTimer(storageKey);
    try {
      await saveRecoverySnapshot({
        tabKey: tab.key,
        absPath: tab.absPath,
        relPath: tab.relPath,
        title: deriveTabTitle(tab),
        dirtyBody: tab.draftBody,
        baseBodyHash: tab.baseBodyHash,
        draftMeta: isUntitledTab(tab) ? (tab.doc?.meta ?? null) : null,
      });
    } catch {
      // 草稿快照失败不阻断正常编辑或独立单元测试
    }
  }

  function scheduleRecoverySnapshot(tab: EditorTab): void {
    const storageKey = getTabRecoveryStorageKey(tab);
    if (!storageKey) {
      return;
    }
    clearRecoveryTimer(storageKey);
    const timer = setTimeout(() => {
      recoveryTimers.delete(storageKey);
      const current = tabs.value.find(
        (item) => getTabRecoveryStorageKey(item) === storageKey || item.key === tab.key,
      );
      if (current && current.isDirty) {
        void persistRecoverySnapshotForTab(current);
      }
    }, DEFAULT_RECOVERY_DEBOUNCE_MS);
    recoveryTimers.set(storageKey, timer);
  }

  async function clearTabRecoverySnapshot(tab: Pick<EditorTab, 'absPath' | 'key'>): Promise<void> {
    clearAllRecoveryTimersForTab(tab);
    deletePendingRecoveryForTab(tab);
    const keys = new Set<string>();
    const primary = getTabRecoveryStorageKey(tab);
    if (primary) {
      keys.add(primary);
    }
    if (tab.key) {
      keys.add(tab.key);
    }
    await Promise.all(
      Array.from(keys).map((storageKey) =>
        clearRecoverySnapshot({ storageKey }).catch(() => undefined),
      ),
    );
  }

  async function flushAllRecoverySnapshots(): Promise<void> {
    const dirtyTabs = tabs.value.filter((tab) => tab.isDirty);
    await Promise.all(dirtyTabs.map((tab) => persistRecoverySnapshotForTab(tab)));
  }

  function pushClosedStack(absPath: string): void {
    if (!absPath) {
      return;
    }
    const filtered = closedStack.value.filter((item) => item !== absPath);
    filtered.push(absPath);
    if (filtered.length > MAX_CLOSED_STACK_SIZE) {
      filtered.splice(0, filtered.length - MAX_CLOSED_STACK_SIZE);
    }
    closedStack.value = filtered;
  }

  function buildTabsUiState(): TabsUiState {
    return {
      items: tabs.value.map(toTabItemState),
      activeKey: activeKey.value,
      closedStack: [...closedStack.value],
    };
  }

  function persistTabsDebounced(): void {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
    }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void patchUiState('tabs', buildTabsUiState()).catch(() => undefined);
    }, TABS_PERSIST_DEBOUNCE_MS);
  }

  async function persistTabsNow(): Promise<void> {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    await patchUiState('tabs', buildTabsUiState()).catch(() => undefined);
  }

  function recordLastActiveDoc(doc: NoteDoc): void {
    if (!doc.isLibrary) {
      return;
    }
    void patchUiState('lastActiveDoc', {
      relPath: doc.relPath,
      touchedAtMs: Date.now(),
    }).catch(() => undefined);
  }

  function applyDocToTab(tab: EditorTab, doc: NoteDoc): void {
    tab.relPath = doc.relPath;
    tab.absPath = doc.absPath;
    tab.doc = doc;
    tab.cachedTitle = doc.meta.title?.trim() || null;
    tab.isMissing = false;
    tab.evicted = false;
    tab.draftBody = doc.body;
    tab.baseBodyHash = doc.bodyHash;
    tab.isDirty = false;
    tab.conflictState = null;
    tab.saveStatus = 'saved';
    tab.syncSeq += 1;
    syncTabToPool(tab, { resetState: true, touch: true });
  }

  function applyRecoveryOnHydrate(
    tab: EditorTab,
    doc: NoteDoc,
    recovery: RecoverySnapshot | null,
    hadInMemoryDirty: boolean,
  ): void {
    const recoveredBody = hadInMemoryDirty ? tab.draftBody : (recovery?.dirtyBody ?? doc.body);
    const recoveredBaseHash = hadInMemoryDirty
      ? tab.baseBodyHash
      : (recovery?.baseBodyHash ?? doc.bodyHash);

    tab.relPath = doc.relPath;
    tab.absPath = doc.absPath;
    tab.doc = doc;
    tab.cachedTitle = doc.meta.title?.trim() || recovery?.title?.trim() || null;
    tab.isMissing = false;
    tab.evicted = false;
    deletePendingRecoveryForTab(tab);

    if (recoveredBody === doc.body) {
      tab.draftBody = doc.body;
      tab.baseBodyHash = doc.bodyHash;
      tab.isDirty = false;
      tab.conflictState = null;
      tab.saveStatus = 'saved';
      void clearTabRecoverySnapshot(tab);
    } else if (recoveredBaseHash && doc.bodyHash !== recoveredBaseHash) {
      tab.draftBody = recoveredBody;
      tab.baseBodyHash = recoveredBaseHash;
      tab.isDirty = true;
      tab.conflictState = {
        kind: 'modified',
        diskBody: doc.body,
        diskBodyHash: doc.bodyHash,
        diskMeta: doc.meta,
      };
      tab.saveStatus = 'conflict';
    } else {
      tab.draftBody = recoveredBody;
      tab.baseBodyHash = doc.bodyHash;
      tab.isDirty = true;
      tab.conflictState = null;
      tab.saveStatus = 'dirty';
    }
    tab.syncSeq += 1;
    syncTabToPool(tab, { resetState: true, touch: true });
  }

  async function hydrateTabFromDisk(tab: EditorTab): Promise<boolean> {
    if (isUntitledTab(tab)) {
      if (!tab.doc) {
        const rebuilt = buildUntitledTab(tab.key, tab.cachedTitle || DEFAULT_UNTITLED_TITLE, {
          body: tab.draftBody,
          scrollTop: tab.scrollTop,
          cursorPos: tab.cursorPos,
        });
        tab.doc = rebuilt.doc;
      }
      tab.evicted = false;
      tab.isMissing = false;
      syncTabToPool(tab, { touch: true });
      return true;
    }
    const pendingRecovery = findPendingRecoveryForTab(tab);
    const hadInMemoryDirty = tab.isDirty;

    if (tab.isMissing && !pendingRecovery && !hadInMemoryDirty) {
      return false;
    }

    const savedCursorOffset = tab.cursorPos;
    const savedScrollTop = tab.scrollTop;
    try {
      const doc = await readNote({ absPath: tab.absPath });
      if (hadInMemoryDirty || pendingRecovery) {
        applyRecoveryOnHydrate(tab, doc, pendingRecovery, hadInMemoryDirty);
      } else {
        applyDocToTab(tab, doc);
      }
      recordSeenAssets(tab, doc.body);
      if (tab.draftBody !== doc.body) {
        recordSeenAssets(tab, tab.draftBody);
      }
      tab.cursorPos = Math.max(0, Math.min(savedCursorOffset, tab.draftBody.length));
      tab.scrollTop = savedScrollTop;
      evictOverflowTabs();
      return true;
    } catch (error) {
      if (isNoteNotFoundError(error)) {
        if (hadInMemoryDirty || pendingRecovery) {
          if (!hadInMemoryDirty && pendingRecovery) {
            tab.draftBody = pendingRecovery.dirtyBody;
            tab.baseBodyHash = pendingRecovery.baseBodyHash;
            tab.isDirty = true;
          }
          tab.isMissing = false;
          tab.evicted = false;
          tab.conflictState = { kind: 'deleted' };
          tab.saveStatus = 'deleted';
          tab.syncSeq += 1;
          syncTabToPool(tab, { resetState: true, touch: true });
        } else {
          tab.isMissing = true;
        }
      } else {
        reportEditorError(error);
      }
      return false;
    }
  }

  function upsertOpenedDoc(doc: NoteDoc, preview: boolean): EditorTab {
    const existingByKey = tabs.value.find((tab) => tab.key === doc.key);
    if (existingByKey) {
      existingByKey.relPath = doc.relPath;
      existingByKey.absPath = doc.absPath;
      existingByKey.doc = doc;
      existingByKey.cachedTitle = doc.meta.title?.trim() || null;
      existingByKey.isMissing = false;
      existingByKey.evicted = false;
      const shouldResetState = !existingByKey.isDirty;
      if (shouldResetState) {
        existingByKey.draftBody = doc.body;
        existingByKey.baseBodyHash = doc.bodyHash;
        existingByKey.saveStatus = 'saved';
        existingByKey.syncSeq += 1;
      }
      if (!preview && existingByKey.isPreview) {
        existingByKey.isPreview = false;
        existingByKey.isPinned = true;
      }
      activeKey.value = existingByKey.key;
      recordSeenAssets(existingByKey, doc.body);
      syncTabToPool(existingByKey, { resetState: shouldResetState, touch: true });
      evictOverflowTabs();
      return existingByKey;
    }

    const nextTab = buildTabFromDoc(doc, preview);
    if (preview) {
      const previewIndex = tabs.value.findIndex((tab) => tab.isPreview && !tab.isDirty);
      if (previewIndex >= 0) {
        const replaced = tabs.value[previewIndex];
        if (replaced) {
          clearAllRecoveryTimersForTab(replaced);
          editorStatePool.delete(replaced.key);
        }
        tabs.value.splice(previewIndex, 1, nextTab);
      } else {
        tabs.value.push(nextTab);
      }
    } else {
      tabs.value.push(nextTab);
    }

    activeKey.value = nextTab.key;
    recordSeenAssets(nextTab, doc.body);
    syncTabToPool(nextTab, { resetState: true, touch: true });
    evictOverflowTabs();
    return nextTab;
  }

  async function resolveAbsPath(target: string, explicitAbsPath?: string): Promise<string> {
    if (explicitAbsPath) {
      return explicitAbsPath;
    }
    if (target.startsWith('/')) {
      return target;
    }
    try {
      const allNotes = await listAllNotes();
      const matched = allNotes.find((item) => item.relPath === target);
      if (matched) {
        return matched.absPath;
      }
    } catch {
      // 容错：回退使用传入路径
    }
    return target;
  }

  async function openNote(
    relPathOrAbs: string,
    options: OpenNoteOptions = {},
  ): Promise<EditorTab | null> {
    const preview = options.preview ?? true;
    const reqSeq = ++tabActivationSeq;
    lastQuickBarAppendedRelPath = null;
    errorMessage.value = null;

    const currentActive = activeTab.value;
    if (currentActive && currentActive.isDirty) {
      void persistRecoverySnapshotForTab(currentActive);
    }

    const existing = tabs.value.find(
      (tab) =>
        tab.relPath === relPathOrAbs ||
        tab.absPath === relPathOrAbs ||
        (options.absPath !== undefined && tab.absPath === options.absPath),
    );
    if (existing) {
      activeKey.value = existing.key;
      if (!preview && existing.isPreview) {
        existing.isPreview = false;
        existing.isPinned = true;
      }
      if ((existing.evicted || !existing.doc) && !existing.isMissing) {
        await hydrateTabFromDisk(existing);
      } else {
        touchTabInPool(existing.key);
        void checkTabDiskState(existing.key);
      }
      if (reqSeq !== tabActivationSeq) {
        return existing;
      }
      if (existing.doc) {
        recordLastActiveDoc(existing.doc);
      }
      persistTabsDebounced();
      return existing;
    }

    loading.value = true;
    try {
      const absPath = await resolveAbsPath(relPathOrAbs, options.absPath);
      const doc = await readNote({ absPath });
      if (reqSeq !== tabActivationSeq) {
        return null;
      }
      const opened = upsertOpenedDoc(doc, preview);
      const pendingRecovery = findPendingRecoveryForTab(opened);
      if (pendingRecovery) {
        applyRecoveryOnHydrate(opened, doc, pendingRecovery, false);
      }
      recordLastActiveDoc(doc);
      persistTabsDebounced();
      return opened;
    } catch (error) {
      reportEditorError(error);
      return null;
    } finally {
      loading.value = false;
    }
  }

  function nextUntitledTitle(): string {
    const used = new Set(tabs.value.map((tab) => deriveTabTitle(tab)));
    if (!used.has(DEFAULT_UNTITLED_TITLE)) {
      return DEFAULT_UNTITLED_TITLE;
    }
    let idx = 2;
    while (used.has(`${DEFAULT_UNTITLED_TITLE} ${idx}`)) {
      idx += 1;
    }
    return `${DEFAULT_UNTITLED_TITLE} ${idx}`;
  }

  function createUntitledTab(): EditorTab {
    lastQuickBarAppendedRelPath = null;
    errorMessage.value = null;

    const currentActive = activeTab.value;
    if (currentActive && currentActive.isDirty) {
      void persistRecoverySnapshotForTab(currentActive);
    }

    untitledSeq += 1;
    const key = `${UNTITLED_TAB_KEY_PREFIX}${Date.now().toString(36)}-${untitledSeq.toString(36)}`;
    const title = nextUntitledTitle();
    const tab = buildUntitledTab(key, title);
    tabs.value.push(tab);
    activeKey.value = tab.key;
    syncTabToPool(tab, { resetState: true, touch: true });
    evictOverflowTabs();
    persistTabsDebounced();
    return tab;
  }

  async function openNoteByAbsPath(
    absPath: string,
    options: OpenNoteOptions & { line?: number | null } = {},
  ): Promise<EditorTab | null> {
    const opened = await openNote(absPath, {
      ...options,
      absPath,
    });
    if (opened && options.line != null && options.line > 0) {
      requestScrollToLine(options.line, 0);
    }
    return opened;
  }

  async function activateTab(key: string): Promise<void> {
    const target = tabs.value.find((tab) => tab.key === key);
    if (!target) {
      return;
    }

    const reqSeq = ++tabActivationSeq;
    lastQuickBarAppendedRelPath = null;
    const prevTab = activeTab.value;
    if (prevTab && prevTab.key !== target.key && prevTab.isDirty) {
      void persistRecoverySnapshotForTab(prevTab);
    }

    activeKey.value = target.key;

    if ((target.evicted || !target.doc) && !target.isMissing) {
      await hydrateTabFromDisk(target);
    } else {
      touchTabInPool(target.key);
      void checkTabDiskState(target.key);
    }

    if (reqSeq !== tabActivationSeq) {
      return;
    }

    if (target.doc) {
      recordLastActiveDoc(target.doc);
    }
    persistTabsDebounced();
  }

  async function activateTabByIndex(index: number): Promise<void> {
    const target = tabs.value[index];
    if (!target) {
      return;
    }
    await activateTab(target.key);
  }

  function promoteTabToPinned(key: string): void {
    const target = tabs.value.find((tab) => tab.key === key);
    if (!target || !target.isPreview) {
      return;
    }
    target.isPreview = false;
    target.isPinned = true;
    persistTabsDebounced();
  }

  function updateTabBody(
    key: string,
    newBody: string,
    cursorOffset?: number,
    line?: number,
    col?: number,
    _composing = false,
  ): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab) {
      return;
    }

    tab.draftBody = newBody;
    recordSeenAssets(tab, newBody);
    if (cursorOffset !== undefined) {
      tab.cursorPos = cursorOffset;
    }
    if (line !== undefined) {
      tab.cursorLine = line;
    }
    if (col !== undefined) {
      tab.cursorCol = col;
    }

    let promoted = false;
    if (tab.isPreview) {
      tab.isPreview = false;
      tab.isPinned = true;
      promoted = true;
    }

    if (isUntitledTab(tab)) {
      const h1Title = deriveH1TitleFromMarkdown(newBody);
      if (h1Title && tab.doc) {
        tab.doc.meta.title = h1Title;
        tab.cachedTitle = h1Title;
      }
      const untitledDirty = newBody.length > 0 || hasCustomDraftMeta(tab.doc?.meta);
      if (!untitledDirty) {
        tab.isDirty = false;
        tab.saveStatus = 'saved';
        syncTabToPool(tab, { touch: true });
        void clearTabRecoverySnapshot(tab);
      } else {
        tab.isDirty = true;
        tab.saveStatus = 'dirty';
        syncTabToPool(tab, { touch: true });
        scheduleRecoverySnapshot(tab);
      }
      if (promoted) {
        persistTabsDebounced();
      }
      return;
    }

    const matchesDiskSaved =
      tab.doc !== null && tab.conflictState === null && !tab.isMissing && newBody === tab.doc.body;

    if (matchesDiskSaved) {
      tab.isDirty = false;
      tab.saveStatus = 'saved';
      syncTabToPool(tab, { touch: true });
      void clearTabRecoverySnapshot(tab);
    } else {
      tab.isDirty = true;
      syncTabToPool(tab, { touch: true });
      if (tab.conflictState === null && !tab.isMissing) {
        tab.saveStatus = 'dirty';
      }
      scheduleRecoverySnapshot(tab);
    }

    if (promoted) {
      persistTabsDebounced();
    }
  }

  function updateTabCursorAndScroll(
    key: string,
    payload: {
      scrollTop?: number;
      cursorPos?: number;
      cursorLine?: number;
      cursorCol?: number;
      persist?: boolean;
    },
  ): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab) {
      return;
    }
    if (payload.scrollTop !== undefined) {
      tab.scrollTop = payload.scrollTop;
    }
    if (payload.cursorPos !== undefined) {
      tab.cursorPos = payload.cursorPos;
    }
    if (payload.cursorLine !== undefined) {
      tab.cursorLine = payload.cursorLine;
    }
    if (payload.cursorCol !== undefined) {
      tab.cursorCol = payload.cursorCol;
    }
    if (payload.persist) {
      persistTabsDebounced();
    }
  }

  function setActiveTopLine(line: number): void {
    activeTopLine.value = line;
  }

  function requestScrollToLine(line: number, from: number): void {
    if (!activeKey.value) {
      return;
    }
    scrollSeq += 1;
    scrollTarget.value = {
      key: activeKey.value,
      line,
      from,
      seq: scrollSeq,
    };
  }

  function buildDefaultSavePathForUntitled(tab: EditorTab): string {
    const rawTitle = deriveTabTitle(tab).trim() || DEFAULT_UNTITLED_TITLE;
    const sanitized =
      rawTitle
        .replace(/[/\\:*?"<>|]/g, '-')
        .replace(/\s+/g, ' ')
        .trim() || DEFAULT_UNTITLED_TITLE;
    const fileName = /\.(md|markdown)$/i.test(sanitized) ? sanitized : `${sanitized}.md`;
    const libraryRoot = settingsStore.snapshot?.settings?.libraryRoot?.trim();
    if (libraryRoot) {
      const cleanRoot = libraryRoot.replace(/\/+$/, '');
      return `${cleanRoot}/${fileName}`;
    }
    return fileName;
  }

  async function saveUntitledTabAsFile(tab: EditorTab): Promise<boolean> {
    const oldKey = tab.key;
    const defaultPath = buildDefaultSavePathForUntitled(tab);
    let pickedPath: string | null = null;
    try {
      pickedPath = await pickNoteSavePath(defaultPath);
    } catch (error) {
      reportEditorError(error, '打开保存对话框失败');
      return false;
    }
    if (!pickedPath) {
      return false;
    }

    const savingBody = tab.draftBody;
    tab.saveStatus = 'saving';
    try {
      const savedDoc = await saveAsNote({
        absPath: pickedPath,
        body: savingBody,
        meta: tab.doc?.meta ?? null,
        clearRecoveryKey: oldKey,
      });

      recordRecentSelfWrittenHash(savedDoc.absPath, savedDoc.bodyHash);

      // 如果目标文件已在另一个标签页打开，先移除旧重复标签，原地保留当前编辑标签与状态
      const duplicateIdx = tabs.value.findIndex(
        (item) =>
          item.key !== oldKey && (item.absPath === savedDoc.absPath || item.key === savedDoc.key),
      );
      if (duplicateIdx >= 0) {
        const dup = tabs.value[duplicateIdx];
        if (dup) {
          editorStatePool.delete(dup.key);
          clearAllRecoveryTimersForTab(dup);
        }
        tabs.value.splice(duplicateIdx, 1);
      }

      tab.key = savedDoc.key;
      tab.relPath = savedDoc.relPath;
      tab.absPath = savedDoc.absPath;
      tab.doc = savedDoc;
      tab.baseBodyHash = savedDoc.bodyHash;
      tab.cachedTitle = savedDoc.meta.title?.trim() || null;
      tab.isMissing = false;
      tab.evicted = false;
      tab.conflictState = null;

      if (activeKey.value === oldKey) {
        activeKey.value = savedDoc.key;
      }
      migratePoolKey(oldKey, savedDoc.key);
      await clearTabRecoverySnapshot({ absPath: '', key: oldKey });

      if (tab.draftBody !== savingBody) {
        tab.isDirty = true;
        tab.saveStatus = 'dirty';
        scheduleRecoverySnapshot(tab);
      } else {
        tab.isDirty = false;
        tab.saveStatus = 'saved';
      }

      syncTabToPool(tab, { touch: true });
      evictOverflowTabs();
      recordLastActiveDoc(savedDoc);
      persistTabsDebounced();
      notifyNotesRefresh();
      return true;
    } catch (error) {
      tab.saveStatus = 'error';
      reportEditorError(error, '保存文档失败');
      return false;
    }
  }

  async function saveTab(key: string): Promise<boolean> {
    const existingInFlight = inFlightSaveMap.get(key);
    if (existingInFlight) {
      return existingInFlight;
    }

    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || !tab.doc || tab.isMissing || tab.conflictState !== null) {
      return false;
    }
    if (tab.saveStatus === 'saving') {
      return false;
    }

    if (isUntitledTab(tab)) {
      const saveAsPromise = saveUntitledTabAsFile(tab).finally(() => {
        inFlightSaveMap.delete(key);
        inFlightSaveMap.delete(tab.key);
      });
      inFlightSaveMap.set(key, saveAsPromise);
      return saveAsPromise;
    }

    if (!tab.isDirty && tab.draftBody === tab.doc.body) {
      tab.saveStatus = 'saved';
      return true;
    }

    const savingBody = tab.draftBody;
    const savingAbsPath = tab.absPath;
    tab.saveStatus = 'saving';

    const savePromise = (async (): Promise<boolean> => {
      try {
        const res = await writeNote({
          absPath: savingAbsPath,
          body: savingBody,
          baseBodyHash: tab.baseBodyHash,
        });

        recordRecentSelfWrittenHash(savingAbsPath, res.bodyHash);

        tab.baseBodyHash = res.bodyHash;
        tab.doc!.body = savingBody;
        tab.doc!.bodyHash = res.bodyHash;
        tab.doc!.mtimeMs = res.mtimeMs;

        // 若保存期间并发到达过自写回声造成误设冲突，清除同哈希冲突；真实外部新版本冲突保留
        if (
          tab.conflictState?.kind === 'modified' &&
          tab.conflictState.diskBodyHash === res.bodyHash
        ) {
          tab.conflictState = null;
        }

        const oldKeyBeforeMigration = tab.key;
        if (res.updatedMeta !== null) {
          tab.doc!.meta = res.updatedMeta;
          tab.cachedTitle = res.updatedMeta.title?.trim() || null;
          if (tab.key.startsWith('path:') && res.updatedMeta.id) {
            const oldKey = tab.key;
            const newKey = res.updatedMeta.id;
            tab.key = newKey;
            tab.doc!.key = newKey;
            if (activeKey.value === oldKey) {
              activeKey.value = newKey;
            }
            migratePoolKey(oldKey, newKey);
            persistTabsDebounced();
          }
          notifyNotesRefresh();
        }

        if (tab.conflictState !== null) {
          tab.isDirty = true;
          tab.saveStatus = 'conflict';
          scheduleRecoverySnapshot(tab);
        } else if (tab.draftBody !== savingBody) {
          tab.isDirty = true;
          tab.saveStatus = 'dirty';
          scheduleRecoverySnapshot(tab);
        } else {
          tab.isDirty = false;
          tab.saveStatus = 'saved';
          await clearTabRecoverySnapshot({ absPath: tab.absPath, key: oldKeyBeforeMigration });
          if (tab.key !== oldKeyBeforeMigration) {
            await clearTabRecoverySnapshot(tab);
          }
        }

        syncTabToPool(tab, { touch: false });
        evictOverflowTabs();

        return true;
      } catch (error) {
        if (isConflictError(error)) {
          const info = parseConflictInfo(error);
          tab.conflictState = {
            kind: 'modified',
            diskBody: info?.currentBody ?? '',
            diskBodyHash: info?.currentBodyHash ?? '',
            diskMeta: null,
          };
          tab.saveStatus = 'conflict';
          scheduleRecoverySnapshot(tab);
          return false;
        }
        tab.saveStatus = 'error';
        reportEditorError(error, '保存文档失败');
        return false;
      } finally {
        inFlightSaveMap.delete(key);
        inFlightSaveMap.delete(tab.key);
      }
    })();

    inFlightSaveMap.set(key, savePromise);
    return savePromise;
  }

  async function flushSave(key?: string, options: { manual?: boolean } = {}): Promise<void> {
    const targetKey = key ?? activeKey.value;
    if (!targetKey) {
      return;
    }
    const tab = tabs.value.find((item) => item.key === targetKey);
    if (!tab) {
      return;
    }
    if (
      options.manual &&
      tab.conflictState?.kind === 'modified' &&
      tab.conflictState.bannerDismissed
    ) {
      tab.conflictState = {
        ...tab.conflictState,
        bannerDismissed: false,
      };
      return;
    }
    const inFlight = inFlightSaveMap.get(tab.key) ?? inFlightSaveMap.get(targetKey);
    if (inFlight) {
      await inFlight;
    }
    if (
      tab.saveStatus === 'saving' ||
      (!tab.isDirty && !(options.manual && isUntitledTab(tab))) ||
      tab.conflictState !== null ||
      tab.isMissing
    ) {
      return;
    }
    await saveTab(tab.key);
  }

  async function flushAllDirtyTabs(): Promise<void> {
    const dirtyKeys = tabs.value
      .filter((tab) => tab.isDirty && tab.conflictState === null && !tab.isMissing)
      .map((tab) => tab.key);
    await Promise.all(dirtyKeys.map((key) => flushSave(key)));
  }

  async function flushSessionState(): Promise<void> {
    await Promise.all([flushAllRecoverySnapshots(), persistTabsNow()]);
  }

  async function flushAndCleanRemovedAssets(): Promise<void> {
    await flushSessionState();
    const removed: string[] = [];
    for (const tab of tabs.value) {
      if (!tab.isDirty && tab.conflictState === null) {
        removed.push(...collectRemovedAssetsForTab(tab, false));
      }
    }
    await scheduleDeferredAssetCleanup(removed, []);
  }

  function handleExternalChange(event: ExternalChangeEvent): void {
    for (const tab of tabs.value) {
      if (tab.absPath !== event.absPath) {
        continue;
      }

      if (event.kind === 'deleted') {
        tab.conflictState = { kind: 'deleted' };
        tab.saveStatus = 'deleted';
        if (tab.isDirty) {
          scheduleRecoverySnapshot(tab);
        }
        continue;
      }

      if (event.kind === 'modified') {
        if (tab.evicted && !tab.isDirty) {
          notifyNotesRefresh();
          continue;
        }
        if (event.newBodyHash && isRecentSelfWrittenHash(tab.absPath, event.newBodyHash)) {
          continue;
        }
        const hashMatchesBase =
          Boolean(event.newBodyHash) && event.newBodyHash === tab.baseBodyHash;
        if (hashMatchesBase) {
          if (event.newMeta && tab.doc && !isSameNoteMeta(event.newMeta, tab.doc.meta)) {
            tab.doc = { ...tab.doc, meta: event.newMeta };
            tab.cachedTitle = event.newMeta.title?.trim() || null;
            notifyNotesRefresh();
          }
          continue;
        }
        if (!tab.isDirty) {
          const nextBody = event.newBody ?? '';
          const nextHash = event.newBodyHash ?? tab.baseBodyHash;
          tab.draftBody = nextBody;
          tab.baseBodyHash = nextHash;
          if (tab.doc) {
            tab.doc.body = nextBody;
            tab.doc.bodyHash = nextHash;
            if (event.newMeta) {
              tab.doc.meta = event.newMeta;
              tab.cachedTitle = event.newMeta.title?.trim() || null;
            }
          } else if (event.newMeta) {
            tab.cachedTitle = event.newMeta.title?.trim() || null;
          }
          tab.conflictState = null;
          tab.saveStatus = 'external-synced';
          tab.cursorPos = Math.min(tab.cursorPos, nextBody.length);
          tab.syncSeq += 1;
          syncTabToPool(tab, { resetState: true, touch: false });
          notifyNotesRefresh();
        } else {
          const diskBody = event.newBody ?? '';
          const diskHash = event.newBodyHash ?? '';
          if (diskBody === tab.draftBody && diskHash) {
            tab.baseBodyHash = diskHash;
            if (tab.doc) {
              tab.doc.body = diskBody;
              tab.doc.bodyHash = diskHash;
              if (event.newMeta) {
                tab.doc.meta = event.newMeta;
                tab.cachedTitle = event.newMeta.title?.trim() || null;
              }
            }
            tab.isDirty = false;
            tab.conflictState = null;
            tab.saveStatus = 'saved';
            void clearTabRecoverySnapshot(tab);
            syncTabToPool(tab, { touch: false });
            notifyNotesRefresh();
            continue;
          }
          const inMergeMode =
            tab.conflictState?.kind === 'modified' && Boolean(tab.conflictState.mergeMode);
          tab.conflictState = {
            kind: 'modified',
            diskBody,
            diskBodyHash: diskHash,
            diskMeta: event.newMeta,
            ...(inMergeMode
              ? {
                  bannerDismissed: false,
                  mergeMode: true,
                  mergeSaving:
                    tab.conflictState?.kind === 'modified' ? tab.conflictState.mergeSaving : false,
                  mergeError:
                    tab.conflictState?.kind === 'modified' ? tab.conflictState.mergeError : null,
                }
              : {}),
          };
          tab.saveStatus = 'conflict';
          scheduleRecoverySnapshot(tab);
        }
      }
    }
  }

  async function checkTabDiskState(key: string): Promise<void> {
    const tab = tabs.value.find((item) => item.key === key);
    if (
      !tab ||
      !tab.absPath ||
      tab.isMissing ||
      tab.evicted ||
      !tab.doc ||
      tab.saveStatus === 'saving' ||
      inFlightSaveMap.has(tab.key)
    ) {
      return;
    }
    if (diskCheckInFlight.has(tab.absPath)) {
      return;
    }
    const knownHash =
      tab.conflictState?.kind === 'modified' && tab.conflictState.diskBodyHash
        ? tab.conflictState.diskBodyHash
        : tab.baseBodyHash;
    if (!knownHash) {
      return;
    }
    diskCheckInFlight.add(tab.absPath);
    try {
      const state = await checkNoteDiskState({
        absPath: tab.absPath,
        knownBodyHash: knownHash,
      });
      if (!state || state.kind === 'unchanged') {
        return;
      }
      if (state.kind === 'deleted') {
        handleExternalChange({
          absPath: tab.absPath,
          kind: 'deleted',
          newBody: null,
          newBodyHash: null,
          newMeta: null,
        });
      } else if (state.kind === 'modified') {
        handleExternalChange({
          absPath: tab.absPath,
          kind: 'modified',
          newBody: state.newBody,
          newBodyHash: state.newBodyHash,
          newMeta: state.newMeta,
        });
      }
    } catch {
      // 磁盘探测失败或非桌面单测环境静默容错
    } finally {
      diskCheckInFlight.delete(tab.absPath);
    }
  }

  async function checkOpenTabsDiskState(): Promise<void> {
    const targets = tabs.value.filter(
      (tab) =>
        Boolean(tab.absPath) &&
        !tab.isMissing &&
        !tab.evicted &&
        tab.doc !== null &&
        (tab.key === activeKey.value || !tab.doc.isLibrary),
    );
    await Promise.all(targets.map((tab) => checkTabDiskState(tab.key)));
  }

  function resolveConflictReload(key: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'modified') {
      return;
    }
    const { diskBody, diskBodyHash, diskMeta } = tab.conflictState;
    tab.draftBody = diskBody;
    tab.baseBodyHash = diskBodyHash;
    if (tab.doc) {
      tab.doc.body = diskBody;
      tab.doc.bodyHash = diskBodyHash;
      if (diskMeta) {
        tab.doc.meta = diskMeta;
        tab.cachedTitle = diskMeta.title?.trim() || null;
      }
    }
    tab.isDirty = false;
    tab.conflictState = null;
    tab.saveStatus = 'saved';
    tab.cursorPos = Math.min(tab.cursorPos, diskBody.length);
    tab.syncSeq += 1;
    void clearTabRecoverySnapshot(tab);
    syncTabToPool(tab, { resetState: true, touch: false });
    evictOverflowTabs();
  }

  async function resolveConflictOverwrite(key: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'modified') {
      return false;
    }
    const diskHash = tab.conflictState.diskBodyHash;
    tab.baseBodyHash = diskHash;
    tab.conflictState = null;
    tab.isDirty = true;
    return await saveTab(tab.key);
  }

  function dismissConflictBanner(key: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'modified') {
      return;
    }
    tab.conflictState = {
      ...tab.conflictState,
      bannerDismissed: true,
    };
  }

  function reopenConflictBanner(key: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'modified') {
      return;
    }
    tab.conflictState = {
      ...tab.conflictState,
      bannerDismissed: false,
    };
  }

  function enterConflictMerge(key: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'modified') {
      return;
    }
    tab.conflictState = {
      ...tab.conflictState,
      bannerDismissed: false,
      mergeMode: true,
      mergeSaving: false,
      mergeError: null,
    };
  }

  function cancelConflictMerge(key: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'modified') {
      return;
    }
    tab.conflictState = {
      ...tab.conflictState,
      bannerDismissed: false,
      mergeMode: false,
      mergeSaving: false,
      mergeError: null,
    };
    tab.syncSeq += 1;
  }

  function updateMergeDraftBody(key: string, nextBody: string): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab) {
      return;
    }
    tab.draftBody = nextBody;
    tab.isDirty = true;
    scheduleRecoverySnapshot(tab);
  }

  async function commitConflictMerge(key: string, mergedBody: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || !tab.doc || tab.conflictState?.kind !== 'modified') {
      return false;
    }
    if (tab.conflictState.mergeSaving) {
      return false;
    }

    const diskHash = tab.conflictState.diskBodyHash;
    const diskMeta = tab.conflictState.diskMeta;
    const oldKeyBeforeMigration = tab.key;
    tab.draftBody = mergedBody;
    tab.conflictState = {
      ...tab.conflictState,
      mergeSaving: true,
      mergeError: null,
    };

    try {
      const res = await writeNote({
        absPath: tab.absPath,
        body: mergedBody,
        baseBodyHash: diskHash,
      });

      recordRecentSelfWrittenHash(tab.absPath, res.bodyHash);

      tab.doc.body = mergedBody;
      tab.draftBody = mergedBody;
      tab.baseBodyHash = res.bodyHash;
      tab.doc.bodyHash = res.bodyHash;
      tab.doc.mtimeMs = res.mtimeMs;

      if (res.updatedMeta !== null) {
        tab.doc.meta = res.updatedMeta;
        tab.cachedTitle = res.updatedMeta.title?.trim() || null;
        if (tab.key.startsWith('path:') && res.updatedMeta.id) {
          const oldKey = tab.key;
          const newKey = res.updatedMeta.id;
          tab.key = newKey;
          tab.doc.key = newKey;
          if (activeKey.value === oldKey) {
            activeKey.value = newKey;
          }
          migratePoolKey(oldKey, newKey);
          persistTabsDebounced();
        }
        notifyNotesRefresh();
      } else if (diskMeta !== null) {
        tab.doc.meta = diskMeta;
        tab.cachedTitle = diskMeta.title?.trim() || null;
        notifyNotesRefresh();
      }

      tab.conflictState = null;
      tab.isDirty = false;
      tab.saveStatus = 'saved';
      tab.syncSeq += 1;
      await clearTabRecoverySnapshot({ absPath: tab.absPath, key: oldKeyBeforeMigration });
      if (tab.key !== oldKeyBeforeMigration) {
        await clearTabRecoverySnapshot(tab);
      }
      syncTabToPool(tab, { resetState: true, touch: true });
      evictOverflowTabs();
      return true;
    } catch (error) {
      if (isConflictError(error)) {
        const info = parseConflictInfo(error);
        const currentConflict = tab.conflictState;
        if (currentConflict?.kind === 'modified') {
          tab.conflictState = {
            ...currentConflict,
            diskBody: info?.currentBody ?? currentConflict.diskBody,
            diskBodyHash: info?.currentBodyHash ?? currentConflict.diskBodyHash,
            mergeSaving: false,
            mergeError: '合并保存期间磁盘又有新修改，已刷新左栏基线，请复核后再次完成合并',
          };
        }
        return false;
      }
      const msg = extractEditorErrorMessage(error);
      if (tab.conflictState?.kind === 'modified') {
        tab.conflictState = {
          ...tab.conflictState,
          mergeSaving: false,
          mergeError: msg,
        };
      }
      return false;
    }
  }

  async function restoreDeletedTabToDisk(key: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab || tab.conflictState?.kind !== 'deleted') {
      return false;
    }
    tab.conflictState = null;
    tab.isDirty = true;
    return await saveTab(tab.key);
  }

  async function ensureExternalChangeListener(): Promise<void> {
    if (unlistenExternalChange) {
      return;
    }
    try {
      unlistenExternalChange = await subscribeFsExternalChange((event) => {
        handleExternalChange(event);
      });
    } catch {
      // 非 Tauri 测试环境忽略
    }
  }

  function needsCloseConfirm(tab: EditorTab): boolean {
    return (
      !tab.isMissing &&
      (tab.isDirty ||
        tab.conflictState?.kind === 'modified' ||
        tab.conflictState?.kind === 'deleted')
    );
  }

  function forceCloseTab(key: string, options: { discardChanges?: boolean } = {}): void {
    const index = tabs.value.findIndex((tab) => tab.key === key);
    if (index < 0) {
      return;
    }
    const target = tabs.value[index];
    if (!target) {
      return;
    }
    const shouldCleanAssets =
      !options.discardChanges && !target.isDirty && target.conflictState === null;
    const removedAssets = shouldCleanAssets
      ? collectRemovedAssetsForTab(target, true)
      : (seenAssetsByAbsPath.delete(target.absPath), []);

    void clearTabRecoverySnapshot(target);
    editorStatePool.delete(target.key);
    pushClosedStack(target.absPath);
    tabs.value.splice(index, 1);

    if (removedAssets.length > 0) {
      void scheduleDeferredAssetCleanup(removedAssets, []);
    }

    if (activeKey.value === key) {
      const next = tabs.value[index] ?? tabs.value[index - 1] ?? null;
      activeKey.value = next?.key ?? null;
      if (next) {
        if ((next.evicted || !next.doc) && !next.isMissing) {
          void hydrateTabFromDisk(next).then(() => {
            if (activeKey.value === next.key && next.doc) {
              recordLastActiveDoc(next.doc);
            }
          });
        } else {
          touchTabInPool(next.key);
          void checkTabDiskState(next.key);
          if (next.doc) {
            recordLastActiveDoc(next.doc);
          }
        }
      }
    }
    persistTabsDebounced();
  }

  function forceCloseOtherTabs(key: string, options: { discardChanges?: boolean } = {}): void {
    const keep = tabs.value.find((tab) => tab.key === key);
    if (!keep) {
      return;
    }
    const removedAssets: string[] = [];
    for (const tab of tabs.value) {
      if (tab.key !== key) {
        if (!options.discardChanges && !tab.isDirty && tab.conflictState === null) {
          removedAssets.push(...collectRemovedAssetsForTab(tab, true));
        } else {
          seenAssetsByAbsPath.delete(tab.absPath);
        }
        void clearTabRecoverySnapshot(tab);
        editorStatePool.delete(tab.key);
        pushClosedStack(tab.absPath);
      }
    }
    tabs.value = [keep];
    if (removedAssets.length > 0) {
      void scheduleDeferredAssetCleanup(removedAssets, []);
    }
    activeKey.value = keep.key;
    if ((keep.evicted || !keep.doc) && !keep.isMissing) {
      void hydrateTabFromDisk(keep).then(() => {
        if (activeKey.value === keep.key && keep.doc) {
          recordLastActiveDoc(keep.doc);
        }
      });
    } else {
      touchTabInPool(keep.key);
      void checkTabDiskState(keep.key);
      if (keep.doc) {
        recordLastActiveDoc(keep.doc);
      }
    }
    persistTabsDebounced();
  }

  function closeTab(key: string): void {
    const target = tabs.value.find((tab) => tab.key === key);
    if (!target) {
      return;
    }
    if (needsCloseConfirm(target)) {
      pendingCloseConfirm.value = {
        mode: 'single',
        tabKeys: [target.key],
        keepKey: null,
        primaryTitle: deriveTabTitle(target),
        dirtyCount: 1,
      };
      return;
    }
    forceCloseTab(key);
  }

  function closeOtherTabs(key: string): void {
    const keep = tabs.value.find((tab) => tab.key === key);
    if (!keep) {
      return;
    }
    const others = tabs.value.filter((tab) => tab.key !== key);
    const dirtyOthers = others.filter(needsCloseConfirm);
    if (dirtyOthers.length > 0) {
      pendingCloseConfirm.value = {
        mode: 'others',
        tabKeys: others.map((tab) => tab.key),
        keepKey: keep.key,
        primaryTitle: deriveTabTitle(dirtyOthers[0]!),
        dirtyCount: dirtyOthers.length,
      };
      return;
    }
    forceCloseOtherTabs(key);
  }

  function cancelCloseConfirm(): void {
    pendingCloseConfirm.value = null;
  }

  async function confirmCloseSave(): Promise<boolean> {
    const req = pendingCloseConfirm.value;
    if (!req) {
      return true;
    }
    pendingCloseConfirm.value = null;

    let firstFailedKey: string | null = null;
    for (const tabKey of req.tabKeys) {
      const tab = tabs.value.find((item) => item.key === tabKey);
      if (!tab) {
        continue;
      }
      if (!needsCloseConfirm(tab)) {
        forceCloseTab(tab.key);
        continue;
      }
      // 未水合的脏标签（如刚从重启恢复）先水合再保存，防止盲目覆盖磁盘变更
      if (!tab.doc && !tab.isMissing) {
        await hydrateTabFromDisk(tab);
      }
      if (tab.conflictState !== null) {
        if (tab.conflictState.kind === 'modified' && tab.conflictState.bannerDismissed) {
          tab.conflictState = { ...tab.conflictState, bannerDismissed: false };
        }
        firstFailedKey ??= tab.key;
        continue;
      }
      const saved = await saveTab(tab.key);
      if (saved) {
        forceCloseTab(tab.key);
      } else {
        firstFailedKey ??= tab.key;
      }
    }

    if (firstFailedKey) {
      await activateTab(firstFailedKey);
      return false;
    }
    if (req.mode === 'others' && req.keepKey) {
      await activateTab(req.keepKey);
    }
    return true;
  }

  function confirmCloseDiscard(): void {
    const req = pendingCloseConfirm.value;
    if (!req) {
      return;
    }
    pendingCloseConfirm.value = null;
    if (req.mode === 'others' && req.keepKey) {
      forceCloseOtherTabs(req.keepKey, { discardChanges: true });
      return;
    }
    for (const tabKey of req.tabKeys) {
      forceCloseTab(tabKey, { discardChanges: true });
    }
  }

  function reorderTab(fromKey: string, toKey: string, position: 'before' | 'after'): void {
    const fromIndex = tabs.value.findIndex((tab) => tab.key === fromKey);
    const toIndex = tabs.value.findIndex((tab) => tab.key === toKey);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
      return;
    }
    const [moved] = tabs.value.splice(fromIndex, 1);
    if (!moved) {
      return;
    }
    const insertAt =
      tabs.value.findIndex((tab) => tab.key === toKey) + (position === 'after' ? 1 : 0);
    tabs.value.splice(insertAt, 0, moved);
    persistTabsDebounced();
  }

  async function reopenLastClosedTab(): Promise<EditorTab | null> {
    const absPath = closedStack.value.pop();
    if (!absPath) {
      return null;
    }
    loading.value = true;
    errorMessage.value = null;
    try {
      const doc = await readNote({ absPath });
      const reopened = upsertOpenedDoc(doc, false);
      recordLastActiveDoc(doc);
      persistTabsDebounced();
      return reopened;
    } catch (error) {
      reportEditorError(error);
      persistTabsDebounced();
      return null;
    } finally {
      loading.value = false;
    }
  }

  function handleNoteRenamed(oldRelPath: string, updatedDoc: NoteDoc): void {
    const target = tabs.value.find(
      (tab) => tab.relPath === oldRelPath || tab.key === updatedDoc.key,
    );
    if (!target) {
      return;
    }
    const oldAbsPath = target.absPath;
    target.relPath = updatedDoc.relPath;
    target.absPath = updatedDoc.absPath;
    target.cachedTitle = updatedDoc.meta.title?.trim() || null;
    target.isMissing = false;
    if (target.isDirty && oldAbsPath && oldAbsPath !== updatedDoc.absPath) {
      void clearRecoverySnapshot({ storageKey: oldAbsPath }).catch(() => undefined);
      scheduleRecoverySnapshot(target);
    }
    if (!target.evicted) {
      target.doc = updatedDoc;
      if (!target.isDirty) {
        target.draftBody = updatedDoc.body;
        target.baseBodyHash = updatedDoc.bodyHash;
        target.syncSeq += 1;
        syncTabToPool(target, { resetState: true, touch: false });
      } else {
        syncTabToPool(target, { touch: false });
      }
    }
    if (activeKey.value === target.key) {
      recordLastActiveDoc(updatedDoc);
    }
    persistTabsDebounced();
  }

  function handleNoteDeleted(relPath: string): void {
    const index = tabs.value.findIndex((tab) => tab.relPath === relPath);
    if (index < 0) {
      return;
    }
    const target = tabs.value[index];
    if (target) {
      void clearTabRecoverySnapshot(target);
      editorStatePool.delete(target.key);
    }
    tabs.value.splice(index, 1);
    if (target && activeKey.value === target.key) {
      const next = tabs.value[index] ?? tabs.value[index - 1] ?? null;
      activeKey.value = next?.key ?? null;
      if (next) {
        if ((next.evicted || !next.doc) && !next.isMissing) {
          void hydrateTabFromDisk(next).then(() => {
            if (activeKey.value === next.key && next.doc) {
              recordLastActiveDoc(next.doc);
            }
          });
        } else {
          touchTabInPool(next.key);
          if (next.doc) {
            recordLastActiveDoc(next.doc);
          }
        }
      }
    }
    persistTabsDebounced();
  }

  async function restoreTabsFromUiState(): Promise<void> {
    loading.value = true;
    errorMessage.value = null;
    try {
      await ensureExternalChangeListener();
      const [uiState, allNotes, recoverySnapshots] = await Promise.all([
        fetchUiState(),
        listAllNotes(),
        listRecoverySnapshots().catch(() => [] as RecoverySnapshot[]),
      ]);
      const byRelPath = new Map<string, NoteSummary>();
      for (const summary of allNotes) {
        if (summary.relPath) {
          byRelPath.set(summary.relPath, summary);
        }
      }
      const byKey = new Map<string, NoteSummary>(allNotes.map((summary) => [summary.key, summary]));

      pendingRecoveryByKey.clear();
      for (const snap of recoverySnapshots) {
        if (snap.absPath) {
          pendingRecoveryByKey.set(snap.absPath, snap);
        }
        if (snap.tabKey) {
          pendingRecoveryByKey.set(snap.tabKey, snap);
        }
      }

      closedStack.value = [...(uiState.tabs.closedStack ?? [])].slice(-MAX_CLOSED_STACK_SIZE);
      editorStatePool.clear();

      const restored: EditorTab[] = [];
      let seenPreview = false;

      for (const item of uiState.tabs.items) {
        if (item.key.startsWith(UNTITLED_TAB_KEY_PREFIX) && !item.absPath) {
          const recovery = pendingRecoveryByKey.get(item.key) ?? null;
          const restoredUntitled = buildUntitledTab(
            item.key,
            recovery?.title?.trim() || DEFAULT_UNTITLED_TITLE,
            {
              body: recovery?.dirtyBody ?? '',
              meta: recovery?.draftMeta ?? null,
              scrollTop: item.scrollTop,
              cursorPos: item.cursorPos,
            },
          );
          restored.push(restoredUntitled);
          syncTabToPool(restoredUntitled, { resetState: true, touch: false });
          pendingRecoveryByKey.delete(item.key);
          continue;
        }

        const matched =
          (item.relPath ? byRelPath.get(item.relPath) : undefined) ?? byKey.get(item.key) ?? null;
        const resolvedRelPath = matched?.relPath ?? item.relPath;
        const resolvedAbsPath = matched?.absPath ?? item.absPath;
        const resolvedKey = matched?.key ?? item.key;

        const recovery =
          (resolvedAbsPath ? pendingRecoveryByKey.get(resolvedAbsPath) : undefined) ??
          pendingRecoveryByKey.get(resolvedKey) ??
          pendingRecoveryByKey.get(item.key) ??
          null;

        const hasRecovery = recovery !== null;
        const isPreview = !hasRecovery && item.isPreview && !seenPreview;
        if (isPreview) {
          seenPreview = true;
        }

        const isMissing = Boolean(!hasRecovery && item.relPath !== null && matched === null);

        restored.push({
          key: resolvedKey,
          relPath: resolvedRelPath,
          absPath: resolvedAbsPath,
          isPinned: isPreview ? false : true,
          isPreview,
          scrollTop: item.scrollTop,
          cursorPos: item.cursorPos,
          doc: null,
          cachedTitle: matched?.title?.trim() || recovery?.title?.trim() || null,
          isDirty: hasRecovery,
          isMissing,
          evicted: true,
          lastAccessedAt: Date.now(),
          draftBody: recovery?.dirtyBody ?? '',
          baseBodyHash: recovery?.baseBodyHash ?? '',
          conflictState: null,
          saveStatus: hasRecovery ? 'dirty' : 'saved',
          cursorLine: 1,
          cursorCol: 1,
          selectionFromLine: 1,
          selectionToLine: 1,
          hasSelection: false,
          syncSeq: 0,
        });
      }

      tabs.value = restored;

      if (restored.length === 0) {
        initialized.value = true;
        const inboxSummary = allNotes.find((item) => item.isInbox || item.relPath === 'inbox.md');
        if (inboxSummary) {
          await openNote(inboxSummary.relPath ?? 'inbox.md', {
            preview: false,
            absPath: inboxSummary.absPath,
          });
        } else {
          await openNote('inbox.md', { preview: false });
        }
        return;
      }

      const preferredKey = uiState.tabs.activeKey;
      const activeTarget =
        (preferredKey ? tabs.value.find((tab) => tab.key === preferredKey) : undefined) ??
        tabs.value[0] ??
        null;
      activeKey.value = activeTarget?.key ?? null;
      if (activeTarget) {
        await hydrateTabFromDisk(activeTarget);
        if (activeTarget.doc) {
          recordLastActiveDoc(activeTarget.doc);
        }
      }
      initialized.value = true;
    } catch (error) {
      reportEditorError(error);
    } finally {
      loading.value = false;
    }
  }

  async function syncAppendedNote(
    relPath: string,
    options: { openIfMissing?: boolean; jumpToEnd?: boolean } = {},
  ): Promise<void> {
    const openIfMissing = options.openIfMissing ?? false;
    const jumpToEnd = options.jumpToEnd ?? true;
    const existing = tabs.value.find((tab) => tab.relPath === relPath);

    if (existing) {
      if (!existing.isDirty && !existing.isMissing) {
        try {
          const doc = await readNote({ absPath: existing.absPath });
          applyDocToTab(existing, doc);
          if (jumpToEnd) {
            existing.cursorPos = doc.body.length;
          }
          existing.syncSeq += 1;
          if (openIfMissing) {
            activeKey.value = existing.key;
          }
          if (jumpToEnd && activeKey.value === existing.key) {
            const totalLines = Math.max(1, doc.body.split('\n').length);
            requestScrollToLine(totalLines, doc.body.length);
          }
          recordLastActiveDoc(doc);
        } catch (error) {
          reportEditorError(error);
        }
      } else if (openIfMissing) {
        activeKey.value = existing.key;
      }
      return;
    }

    if (!openIfMissing) {
      return;
    }

    const opened = await openNote(relPath, { preview: false });
    if (opened?.doc && jumpToEnd) {
      opened.cursorPos = opened.doc.body.length;
      opened.syncSeq += 1;
      const totalLines = Math.max(1, opened.doc.body.split('\n').length);
      requestScrollToLine(totalLines, opened.doc.body.length);
    }
  }

  async function handleQuickBarAppendEvent(appendResult: AppendResult): Promise<void> {
    lastQuickBarAppendedRelPath = appendResult.relPath;
    notifyNotesRefresh();
    await syncAppendedNote(appendResult.relPath, {
      openIfMissing: false,
      jumpToEnd: true,
    });
  }

  async function handleMainWindowShown(): Promise<void> {
    try {
      const hasQuickBarAppend = lastQuickBarAppendedRelPath !== null;
      if (!hasQuickBarAppend && tabs.value.length > 0) {
        await checkOpenTabsDiskState();
        return;
      }
      const uiState = await fetchUiState();
      const targetRelPath = lastQuickBarAppendedRelPath ?? uiState.lastActiveDoc?.relPath ?? null;
      if (!targetRelPath) {
        return;
      }
      const shouldSync = hasQuickBarAppend || activeTab.value?.relPath !== targetRelPath;
      if (shouldSync) {
        await syncAppendedNote(targetRelPath, {
          openIfMissing: true,
          jumpToEnd: true,
        });
      }
      lastQuickBarAppendedRelPath = null;
    } catch {
      // 非 Tauri 测试环境或无 uiState 时容错
    }
  }

  function updateTabSelection(
    key: string,
    fromLine: number,
    toLine: number,
    hasSelection: boolean,
  ): void {
    const tab = tabs.value.find((item) => item.key === key);
    if (!tab) {
      return;
    }
    tab.selectionFromLine = Math.max(1, Math.min(fromLine, toLine));
    tab.selectionToLine = Math.max(tab.selectionFromLine, Math.max(fromLine, toLine));
    tab.hasSelection = hasSelection;
  }

  function hasConfirmedExternalMeta(absPath: string): boolean {
    return confirmedExternalMetaPaths.value.has(absPath);
  }

  function markExternalMetaConfirmed(absPath: string): void {
    confirmedExternalMetaPaths.value.add(absPath);
  }

  function openInboxExtractModal(): void {
    inboxExtractModalOpen.value = true;
  }

  function closeInboxExtractModal(): void {
    inboxExtractModalOpen.value = false;
  }

  async function updateActiveMeta(patch: NoteMetaPatch): Promise<NoteDoc | null> {
    const tab = activeTab.value;
    if (!tab || !tab.doc) {
      return null;
    }
    errorMessage.value = null;
    if (isUntitledTab(tab)) {
      const nextMeta = applyMetaPatchToNoteMeta(tab.doc.meta, patch);
      tab.doc = {
        ...tab.doc,
        meta: nextMeta,
        mtimeMs: Date.now(),
      };
      tab.cachedTitle = nextMeta.title?.trim() || tab.cachedTitle;
      const untitledDirty = tab.draftBody.length > 0 || hasCustomDraftMeta(nextMeta);
      tab.isDirty = untitledDirty;
      tab.saveStatus = untitledDirty ? 'dirty' : 'saved';
      syncTabToPool(tab, { touch: true });
      if (untitledDirty) {
        scheduleRecoverySnapshot(tab);
      } else {
        void clearTabRecoverySnapshot(tab);
      }
      return tab.doc;
    }
    try {
      const updatedDoc = await updateNoteMeta({
        absPath: tab.absPath,
        patch,
      });
      // 严格遵守 D-0006（meta + body 分离）：只更新 meta 与 mtimeMs，绝不覆写未保存的 draftBody
      tab.doc = {
        ...tab.doc,
        meta: updatedDoc.meta,
        mtimeMs: updatedDoc.mtimeMs,
      };
      tab.cachedTitle = updatedDoc.meta.title?.trim() || null;
      confirmedExternalMetaPaths.value.add(tab.absPath);
      notifyNotesRefresh();
      return tab.doc;
    } catch (error) {
      reportEditorError(error);
      return null;
    }
  }

  async function extractInboxSelectionToNote(args: {
    newTitle: string;
    targetDirRelPath: string;
    templateName: string;
    fromLine?: number;
    toLine?: number;
  }): Promise<NoteDoc | null> {
    const inboxTab = activeTab.value;
    const doc = inboxTab?.doc;
    if (!inboxTab || !doc || (!doc.isInbox && doc.relPath !== 'inbox.md')) {
      return null;
    }

    errorMessage.value = null;
    try {
      await flushSave(inboxTab.key);
      const fromLine = args.fromLine ?? inboxTab.selectionFromLine;
      const toLine = args.toLine ?? inboxTab.selectionToLine;
      const newDoc = await extractInboxToNote({
        fromLine,
        toLine,
        newTitle: args.newTitle.trim() || '未命名笔记',
        targetDirRelPath: args.targetDirRelPath.trim(),
        templateName: args.templateName || 'note',
      });

      const refreshedInbox = await readNote({ absPath: inboxTab.absPath });
      applyDocToTab(inboxTab, refreshedInbox);
      inboxTab.selectionFromLine = 1;
      inboxTab.selectionToLine = 1;
      inboxTab.hasSelection = false;

      notifyNotesRefresh();
      await openNote(newDoc.relPath ?? newDoc.absPath, {
        preview: false,
        absPath: newDoc.absPath,
      });
      return newDoc;
    } catch (error) {
      reportEditorError(error);
      return null;
    }
  }

  async function refreshOpenTabsMetaFromDisk(): Promise<void> {
    for (const tab of tabs.value) {
      if (tab.evicted || isUntitledTab(tab) || !tab.absPath) {
        continue;
      }
      try {
        const latest = await readNote({ absPath: tab.absPath });
        tab.doc = latest;
        tab.cachedTitle = latest.meta.title?.trim() || null;
        if (!tab.isDirty) {
          tab.draftBody = latest.body;
          tab.baseBodyHash = latest.bodyHash;
          tab.saveStatus = 'saved';
          tab.syncSeq += 1;
          syncTabToPool(tab, { resetState: true, touch: false });
        } else {
          syncTabToPool(tab, { touch: false });
        }
      } catch {
        // 忽略单文件刷新失败
      }
    }
  }

  function dispose(): void {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    for (const timer of recoveryTimers.values()) {
      clearTimeout(timer);
    }
    recoveryTimers.clear();
    pendingRecoveryByKey.clear();
    recentSelfWrittenHashesByPath.clear();
    diskCheckInFlight.clear();
    pendingCloseConfirm.value = null;
    editorStatePool.clear();
    if (unlistenExternalChange) {
      unlistenExternalChange();
      unlistenExternalChange = null;
    }
  }

  return {
    tabs,
    tabStubs,
    activeKey,
    closedStack,
    loading,
    errorMessage,
    initialized,
    activeTab,
    activeDoc,
    activeTopLine,
    scrollTarget,
    editorStatus,
    setEditorStatus,
    confirmedExternalMetaPaths,
    inboxExtractModalOpen,
    pendingCloseConfirm,
    inboxBloatThreshold,
    maxActiveEditorRenders,
    isInboxBloated,
    getPooledEditorState,
    setPooledEditorState,
    setPoolCapacity,
    getPoolCapacity,
    getPoolSize,
    isTabInPool,
    openNote,
    openNoteByAbsPath,
    createUntitledTab,
    activateTab,
    activateTabByIndex,
    promoteTabToPinned,
    updateTabBody,
    updateTabCursorAndScroll,
    updateTabSelection,
    hasConfirmedExternalMeta,
    markExternalMetaConfirmed,
    openInboxExtractModal,
    closeInboxExtractModal,
    updateActiveMeta,
    extractInboxSelectionToNote,
    setActiveTopLine,
    requestScrollToLine,
    saveTab,
    flushSave,
    flushAllDirtyTabs,
    flushAllRecoverySnapshots,
    flushSessionState,
    persistTabsNow,
    flushAndCleanRemovedAssets,
    handleExternalChange,
    checkTabDiskState,
    checkOpenTabsDiskState,
    resolveConflictReload,
    resolveConflictOverwrite,
    dismissConflictBanner,
    reopenConflictBanner,
    enterConflictMerge,
    cancelConflictMerge,
    updateMergeDraftBody,
    commitConflictMerge,
    restoreDeletedTabToDisk,
    ensureExternalChangeListener,
    closeTab,
    closeOtherTabs,
    forceCloseTab,
    forceCloseOtherTabs,
    cancelCloseConfirm,
    confirmCloseSave,
    confirmCloseDiscard,
    reorderTab,
    reopenLastClosedTab,
    handleNoteRenamed,
    handleNoteDeleted,
    syncAppendedNote,
    handleQuickBarAppendEvent,
    handleMainWindowShown,
    restoreTabsFromUiState,
    refreshOpenTabsMetaFromDisk,
    dispose,
  };
});
