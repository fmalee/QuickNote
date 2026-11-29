import { createPinia, setActivePinia } from 'pinia';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExternalChangeEvent,
  NavTreeSnapshot,
  NoteDoc,
  NoteMeta,
  NoteSummary,
  UiState,
  WriteResult,
} from '@/bindings/types';

const {
  mockNoteRead,
  mockNoteWrite,
  mockNoteSaveAs,
  mockPickNoteSavePath,
  mockNoteCheckDiskState,
  mockRecoverySnapshotSave,
  mockRecoverySnapshotsList,
  mockRecoverySnapshotClear,
  mockExternalActionsResolve,
  mockExternalActionRun,
  mockNotesList,
  mockNotesGetTreeAndTags,
  mockUiStateGet,
  mockUiStateSet,
  mockOnFsExternalChange,
  mockOnIndexStatus,
} = vi.hoisted(() => ({
  mockNoteRead: vi.fn(),
  mockNoteWrite: vi.fn(),
  mockNoteSaveAs: vi.fn(),
  mockPickNoteSavePath: vi.fn(),
  mockNoteCheckDiskState: vi.fn(),
  mockRecoverySnapshotSave: vi.fn(),
  mockRecoverySnapshotsList: vi.fn(),
  mockRecoverySnapshotClear: vi.fn(),
  mockExternalActionsResolve: vi.fn(),
  mockExternalActionRun: vi.fn(),
  mockNotesList: vi.fn(),
  mockNotesGetTreeAndTags: vi.fn(),
  mockUiStateGet: vi.fn(),
  mockUiStateSet: vi.fn(),
  mockOnFsExternalChange: vi.fn(),
  mockOnIndexStatus: vi.fn(),
}));

vi.mock('@/lib/ipc/commands', () => ({
  isAppError: (err: unknown): err is { code: string; message: string; detail?: string } =>
    typeof err === 'object' && err !== null && 'code' in err && 'message' in err,
  noteRead: mockNoteRead,
  noteWrite: mockNoteWrite,
  noteSaveAs: mockNoteSaveAs,
  pickNoteSavePath: mockPickNoteSavePath,
  noteCheckDiskState: mockNoteCheckDiskState,
  recoverySnapshotSave: mockRecoverySnapshotSave,
  recoverySnapshotsList: mockRecoverySnapshotsList,
  recoverySnapshotClear: mockRecoverySnapshotClear,
  externalActionsResolve: mockExternalActionsResolve,
  externalActionRun: mockExternalActionRun,
  notesList: mockNotesList,
  notesGetTreeAndTags: mockNotesGetTreeAndTags,
  uiStateGet: mockUiStateGet,
  uiStateSet: mockUiStateSet,
}));

vi.mock('@/lib/ipc/events', () => ({
  onFsExternalChange: mockOnFsExternalChange,
  onIndexStatus: mockOnIndexStatus,
}));

import { EditorConflictBanner, useEditorTabsStore, useExternalActions } from '@/features/editor';
import { useNotesStore } from '@/features/notes';

function makeMeta(overrides: Partial<NoteMeta> = {}): NoteMeta {
  return {
    id: '01JTESTNOTE00000000000001',
    title: '测试笔记',
    tags: [],
    docType: 'note',
    openDir: null,
    codeWorkspace: null,
    terminalDir: null,
    created: '2026-11-24T00:00:00Z',
    pinned: false,
    archived: false,
    metaError: null,
    ...overrides,
  };
}

function makeDoc(overrides: Partial<NoteDoc> = {}): NoteDoc {
  const relPath = overrides.relPath ?? 'notes/demo.md';
  return {
    key: overrides.key ?? '01JTESTNOTE00000000000001',
    relPath,
    absPath: overrides.absPath ?? `/vault/${relPath ?? 'demo.md'}`,
    isInbox: overrides.isInbox ?? false,
    isLibrary: overrides.isLibrary ?? true,
    meta: makeMeta(overrides.meta),
    body: overrides.body ?? '初始正文',
    bodyHash: overrides.bodyHash ?? 'hash-v1',
    mtimeMs: overrides.mtimeMs ?? 1000,
    sizeBytes: overrides.sizeBytes ?? 128,
  };
}

function makeUiState(): UiState {
  return {
    windows: {
      main: { x: 100, y: 100, width: 1200, height: 800, mode: 'standard', isOpen: true },
    },
    tabs: { items: [], activeKey: null, closedStack: [] },
    filters: { activeTab: 'inbox', selectedDir: null, selectedTags: [], listScrollTop: 0 },
    lastActiveDoc: null,
    hotkey: { combo: 'ctrl+alt+space', backupCombo: 'ctrl+alt+cmd+space', selfCheck: 'ok' },
  };
}

describe('editor autosave, ULID backfill and external change handling', () => {
  let externalChangeHandler: ((event: ExternalChangeEvent) => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    externalChangeHandler = null;

    mockNoteRead.mockReset();
    mockNoteWrite.mockReset();
    mockNoteSaveAs.mockReset();
    mockPickNoteSavePath.mockReset();
    mockNoteCheckDiskState.mockReset();
    mockRecoverySnapshotSave.mockReset();
    mockRecoverySnapshotsList.mockReset();
    mockRecoverySnapshotClear.mockReset();
    mockExternalActionsResolve.mockReset();
    mockExternalActionRun.mockReset();
    mockNotesList.mockReset();
    mockNotesGetTreeAndTags.mockReset();
    mockUiStateGet.mockReset();
    mockUiStateSet.mockReset();
    mockOnFsExternalChange.mockReset();
    mockOnIndexStatus.mockReset();

    mockNoteCheckDiskState.mockResolvedValue({
      absPath: '/vault/notes/demo.md',
      kind: 'unchanged',
      newBody: null,
      newBodyHash: 'hash-v1',
      newMeta: null,
      mtimeMs: 1000,
    });
    mockRecoverySnapshotSave.mockImplementation(async (args: Record<string, unknown>) => ({
      ...args,
      updatedAt: Date.now(),
    }));
    mockRecoverySnapshotsList.mockResolvedValue([]);
    mockRecoverySnapshotClear.mockResolvedValue(undefined);
    mockExternalActionsResolve.mockResolvedValue([]);
    mockExternalActionRun.mockResolvedValue(undefined);
    mockUiStateGet.mockResolvedValue(makeUiState());
    mockUiStateSet.mockResolvedValue(makeUiState());
    mockNotesList.mockResolvedValue([] satisfies NoteSummary[]);
    mockNotesGetTreeAndTags.mockResolvedValue({
      dirs: [],
      tags: [],
    } satisfies NavTreeSnapshot);
    mockOnIndexStatus.mockResolvedValue(() => {});
    mockOnFsExternalChange.mockImplementation(async (cb: (event: ExternalChangeEvent) => void) => {
      externalChangeHandler = cb;
      return () => {
        externalChangeHandler = null;
      };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('promotes preview tab to pinned when editing body', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);

    const store = useEditorTabsStore();
    await store.openNote(doc.relPath!, { preview: true, absPath: doc.absPath });

    expect(store.activeTab?.isPreview).toBe(true);
    expect(store.activeTab?.isPinned).toBe(false);
    expect(store.activeTab?.isDirty).toBe(false);

    store.updateTabBody(doc.key, '修改后的内容', 6, 1, 7);

    expect(store.activeTab?.isPreview).toBe(false);
    expect(store.activeTab?.isPinned).toBe(true);
    expect(store.activeTab?.isDirty).toBe(true);
    expect(store.activeTab?.saveStatus).toBe('dirty');
    expect(store.activeTab?.cursorLine).toBe(1);
    expect(store.activeTab?.cursorCol).toBe(7);
  });

  it('never auto-writes physical file on edit, persists Hot Exit recovery draft, and writes + backfills ULID on manual save', async () => {
    const legacyDoc = makeDoc({
      key: 'path:notes/legacy.md',
      relPath: 'notes/legacy.md',
      absPath: '/vault/notes/legacy.md',
      meta: makeMeta({ id: '' }),
    });
    mockNoteRead.mockResolvedValue(legacyDoc);

    const newUlid = '01JBACKFILLEDULID000000001';
    const writeRes: WriteResult = {
      bodyHash: 'hash-v2',
      mtimeMs: 2000,
      updatedMeta: makeMeta({ id: newUlid, title: '旧笔记回填' }),
    };
    mockNoteWrite.mockResolvedValue(writeRes);

    const notesStore = useNotesStore();
    const refreshSpy = vi.spyOn(notesStore, 'refreshAll');
    const store = useEditorTabsStore();

    await store.openNote(legacyDoc.relPath!, { preview: false, absPath: legacyDoc.absPath });

    // 持续输入并等待超过原自动保存窗口，绝不静默写物理文件，但会落盘 Hot Exit 草稿快照
    for (let i = 1; i <= 5; i += 1) {
      store.updateTabBody(store.activeTab!.key, `内容-${i}`);
      await vi.advanceTimersByTimeAsync(400);
      expect(mockNoteWrite).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockNoteWrite).not.toHaveBeenCalled();
    expect(mockRecoverySnapshotSave).toHaveBeenCalledWith(
      expect.objectContaining({
        absPath: '/vault/notes/legacy.md',
        dirtyBody: '内容-5',
        baseBodyHash: 'hash-v1',
      }),
    );
    expect(store.activeTab?.isDirty).toBe(true);
    expect(store.activeTab?.saveStatus).toBe('dirty');

    // 显式手动保存（⌘S -> flushSave）才写物理文件，并完成 ULID 回填与清理草稿快照
    await store.flushSave(undefined, { manual: true });

    expect(mockNoteWrite).toHaveBeenCalledTimes(1);
    expect(mockNoteWrite).toHaveBeenCalledWith({
      absPath: '/vault/notes/legacy.md',
      body: '内容-5',
      baseBodyHash: 'hash-v1',
    });
    expect(store.activeKey).toBe(newUlid);
    expect(store.activeTab?.key).toBe(newUlid);
    expect(store.activeTab?.doc?.meta.id).toBe(newUlid);
    expect(store.activeTab?.baseBodyHash).toBe('hash-v2');
    expect(store.activeTab?.isDirty).toBe(false);
    expect(store.activeTab?.saveStatus).toBe('saved');
    expect(mockRecoverySnapshotClear).toHaveBeenCalledWith({
      storageKey: '/vault/notes/legacy.md',
    });
    expect(refreshSpy).toHaveBeenCalled();

    // 再次编辑并撤回至已保存内容时，自动清除脏态与草稿快照
    store.updateTabBody(newUlid, '临时改动');
    expect(store.activeTab?.isDirty).toBe(true);
    store.updateTabBody(newUlid, '内容-5');
    expect(store.activeTab?.isDirty).toBe(false);
    expect(store.activeTab?.saveStatus).toBe('saved');
  });

  it('handles 3-state external changes: clean silent sync, dirty conflict, and deleted preservation', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);

    const store = useEditorTabsStore();
    await store.ensureExternalChangeListener();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });
    expect(externalChangeHandler).not.toBeNull();

    // 1. 干净态收到外部修改 -> 静默更新
    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'modified',
      newBody: '外部同步的正文',
      newBodyHash: 'hash-ext-1',
      newMeta: makeMeta({ title: '外部新标题' }),
    });

    expect(store.activeTab?.draftBody).toBe('外部同步的正文');
    expect(store.activeTab?.baseBodyHash).toBe('hash-ext-1');
    expect(store.activeTab?.isDirty).toBe(false);
    expect(store.activeTab?.saveStatus).toBe('external-synced');
    expect(store.activeTab?.doc?.meta.title).toBe('外部新标题');

    // 2. 脏态收到外部修改 -> 立即暂停自动保存并进入冲突态
    store.updateTabBody(doc.key, '本地未保存草稿');
    expect(store.activeTab?.isDirty).toBe(true);

    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'modified',
      newBody: '磁盘冲突版本',
      newBodyHash: 'hash-disk-2',
      newMeta: null,
    });

    expect(store.activeTab?.conflictState).toEqual({
      kind: 'modified',
      diskBody: '磁盘冲突版本',
      diskBodyHash: 'hash-disk-2',
      diskMeta: null,
    });
    expect(store.activeTab?.saveStatus).toBe('conflict');

    // 推进 5000ms 也不得自动保存覆盖磁盘
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockNoteWrite).not.toHaveBeenCalled();

    // 渲染 ConflictBanner 验证 UI 按钮存在
    const pinia = createPinia();
    setActivePinia(pinia);
    const uiStore = useEditorTabsStore();
    uiStore.tabs = [...store.tabs];
    uiStore.activeKey = store.activeKey;
    const conflictApp = createSSRApp(EditorConflictBanner);
    conflictApp.use(pinia);
    const conflictHtml = await renderToString(conflictApp);
    expect(conflictHtml).toContain('data-testid="editor-conflict-banner"');
    expect(conflictHtml).toContain('重新加载磁盘版本');
    expect(conflictHtml).toContain('备份并覆盖磁盘');

    // 测试“备份并覆盖磁盘”
    mockNoteWrite.mockResolvedValue({
      bodyHash: 'hash-overwrite-3',
      mtimeMs: 4000,
      updatedMeta: null,
    });
    const okOverwrite = await store.resolveConflictOverwrite(doc.key);
    expect(okOverwrite).toBe(true);
    expect(mockNoteWrite).toHaveBeenCalledWith({
      absPath: doc.absPath,
      body: '本地未保存草稿',
      baseBodyHash: 'hash-disk-2',
    });
    expect(store.activeTab?.conflictState).toBeNull();
    expect(store.activeTab?.saveStatus).toBe('saved');

    // 再测一次“重新加载磁盘版本”
    store.updateTabBody(doc.key, '准备放弃的本地修改');
    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'modified',
      newBody: '磁盘最新内容',
      newBodyHash: 'hash-disk-4',
      newMeta: null,
    });
    store.resolveConflictReload(doc.key);
    expect(store.activeTab?.draftBody).toBe('磁盘最新内容');
    expect(store.activeTab?.baseBodyHash).toBe('hash-disk-4');
    expect(store.activeTab?.isDirty).toBe(false);
    expect(store.activeTab?.conflictState).toBeNull();

    // 3. 收到外部删除 -> 不关闭标签、保留 draftBody 并支持写回原路径
    store.updateTabBody(doc.key, '绝对不能丢失的正文');
    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'deleted',
      newBody: null,
      newBodyHash: null,
      newMeta: null,
    });

    expect(store.tabs.length).toBe(1);
    expect(store.activeTab?.draftBody).toBe('绝对不能丢失的正文');
    expect(store.activeTab?.conflictState).toEqual({ kind: 'deleted' });
    expect(store.activeTab?.saveStatus).toBe('deleted');

    await vi.advanceTimersByTimeAsync(5000);
    expect(mockNoteWrite).toHaveBeenCalledTimes(1);

    // 写回原路径
    mockNoteWrite.mockResolvedValue({
      bodyHash: 'hash-restored-5',
      mtimeMs: 5000,
      updatedMeta: null,
    });
    const restored = await store.restoreDeletedTabToDisk(doc.key);
    expect(restored).toBe(true);
    expect(store.activeTab?.conflictState).toBeNull();
    expect(store.activeTab?.saveStatus).toBe('saved');
    expect(store.activeTab?.baseBodyHash).toBe('hash-restored-5');
  });

  it('flushSave 正在保存时防重入，不并发发出携带旧 baseBodyHash 的 writeNote', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);

    let resolveWrite: ((value: WriteResult) => void) | null = null;
    mockNoteWrite.mockImplementation(
      () =>
        new Promise<WriteResult>((resolve) => {
          resolveWrite = resolve;
        }),
    );

    const store = useEditorTabsStore();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });
    store.updateTabBody(doc.key, '第一版待保存正文');

    const firstFlush = store.flushSave(doc.key);
    expect(store.activeTab?.saveStatus).toBe('saving');
    expect(mockNoteWrite).toHaveBeenCalledTimes(1);

    // 在首次 writeNote 尚未返回前再次触发 flushSave，绝不能并发请求
    const secondFlush = store.flushSave(doc.key);
    expect(mockNoteWrite).toHaveBeenCalledTimes(1);

    resolveWrite!({
      bodyHash: 'hash-v2',
      mtimeMs: 2000,
      updatedMeta: null,
    });
    await Promise.all([firstFlush, secondFlush]);

    expect(mockNoteWrite).toHaveBeenCalledTimes(1);
    expect(store.activeTab?.saveStatus).toBe('saved');
    expect(store.activeTab?.baseBodyHash).toBe('hash-v2');
  });

  it('启动恢复：激活标签 hydrate 后 activeDoc 响应式更新（R03）', async () => {
    const mk = (key: string, relPath: string) => ({
      key,
      relPath,
      absPath: `/vault/${relPath}`,
      title: relPath,
      docType: 'note' as const,
      tags: [],
      excerpt: '',
      pinned: false,
      archived: false,
      isInbox: false,
      mtimeMs: 1000,
      metaError: null,
    });
    const a = mk('KEY_A', 'notes/a.md');
    const b = mk('KEY_B', 'notes/b.md');
    const item = (s: typeof a) => ({
      key: s.key,
      relPath: s.relPath,
      absPath: s.absPath,
      isPinned: true,
      isPreview: false,
      scrollTop: 0,
      cursorPos: 0,
    });
    const ui = makeUiState();
    ui.tabs = { items: [item(a), item(b)], activeKey: a.key, closedStack: [] };
    mockUiStateGet.mockResolvedValue(ui);
    mockNotesList.mockResolvedValue([a, b] satisfies NoteSummary[]);

    let resolveRead!: (doc: NoteDoc) => void;
    mockNoteRead.mockReturnValue(
      new Promise<NoteDoc>((resolve) => {
        resolveRead = resolve;
      }),
    );

    const store = useEditorTabsStore();
    const restoring = store.restoreTabsFromUiState();
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
    expect(store.activeDoc).toBeNull();

    resolveRead(
      makeDoc({ key: a.key, relPath: a.relPath, absPath: a.absPath, body: '恢复后的正文' }),
    );
    await restoring;

    expect(store.activeDoc?.body).toBe('恢复后的正文');
    expect(store.activeTab?.key).toBe(a.key);
    expect(store.activeTab?.evicted).toBe(false);
  });

  it('回声被忽略：脏态下哈希与元数据均一致的 modified 事件不弹冲突', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);
    const store = useEditorTabsStore();
    await store.ensureExternalChangeListener();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });

    store.updateTabBody(doc.key, '本地继续输入的草稿');
    expect(store.activeTab?.isDirty).toBe(true);

    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'modified',
      newBody: doc.body,
      newBodyHash: store.activeTab!.baseBodyHash,
      newMeta: makeMeta(),
    });

    expect(store.activeTab?.conflictState).toBeNull();
    expect(store.activeTab?.saveStatus).not.toBe('conflict');
    expect(store.activeTab?.draftBody).toBe('本地继续输入的草稿');
  });

  it('真实外部修改仍冲突：哈希不同时脏态弹冲突', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);
    const store = useEditorTabsStore();
    await store.ensureExternalChangeListener();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });

    store.updateTabBody(doc.key, '本地继续输入的草稿');
    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'modified',
      newBody: '外部编辑器改过的正文',
      newBodyHash: 'hash-real-external',
      newMeta: makeMeta(),
    });

    expect(store.activeTab?.conflictState?.kind).toBe('modified');
    expect(store.activeTab?.saveStatus).toBe('conflict');
  });

  it('迟到自写回声既不触发冲突，也绝不静默把最新正文回滚为旧版本', async () => {
    const doc = makeDoc({
      body: '版本 V0',
      bodyHash: 'hash-v0',
    });
    mockNoteRead.mockResolvedValue(doc);
    const store = useEditorTabsStore();
    await store.ensureExternalChangeListener();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });

    // 第一次手动保存 V1 -> hash-v1
    mockNoteWrite.mockResolvedValueOnce({ bodyHash: 'hash-v1', mtimeMs: 2000, updatedMeta: null });
    store.updateTabBody(doc.key, '版本 V1');
    await store.flushSave(doc.key, { manual: true });

    // 第二次手动保存 V2 -> hash-v2
    mockNoteWrite.mockResolvedValueOnce({ bodyHash: 'hash-v2', mtimeMs: 3000, updatedMeta: null });
    store.updateTabBody(doc.key, '版本 V2（最新内容）');
    await store.flushSave(doc.key, { manual: true });
    expect(store.activeTab?.isDirty).toBe(false);

    // 模拟迟到的第一次写入 V1 的 FSEvents 回声在 1 秒后到达
    externalChangeHandler!({
      absPath: doc.absPath,
      kind: 'modified',
      newBody: '版本 V1',
      newBodyHash: 'hash-v1',
      newMeta: makeMeta({ title: '旧标题' }),
    });

    // 绝不能被回滚为 V1，也不能触发冲突
    expect(store.activeTab?.draftBody).toBe('版本 V2（最新内容）');
    expect(store.activeTab?.baseBodyHash).toBe('hash-v2');
    expect(store.activeTab?.conflictState).toBeNull();
  });

  it('跨重启 Hot Exit：恢复未保存草稿、滚动进度，并在重启期间磁盘被外部修改时自动进入冲突态', async () => {
    const cleanDoc = makeDoc({
      key: 'KEY_CLEAN',
      relPath: 'notes/clean.md',
      absPath: '/vault/notes/clean.md',
      body: '磁盘原文 A',
      bodyHash: 'hash-a-disk',
    });
    const conflictDoc = makeDoc({
      key: 'KEY_CONFLICT',
      relPath: 'notes/conflict.md',
      absPath: '/vault/notes/conflict.md',
      body: '重启期间外部新版本 B',
      bodyHash: 'hash-b-new-disk',
    });

    mockNotesList.mockResolvedValue([
      {
        key: cleanDoc.key,
        relPath: cleanDoc.relPath,
        absPath: cleanDoc.absPath,
        title: 'Clean',
        docType: 'note',
        tags: [],
        excerpt: '',
        pinned: false,
        archived: false,
        isInbox: false,
        mtimeMs: 1000,
        metaError: null,
      },
      {
        key: conflictDoc.key,
        relPath: conflictDoc.relPath,
        absPath: conflictDoc.absPath,
        title: 'Conflict',
        docType: 'note',
        tags: [],
        excerpt: '',
        pinned: false,
        archived: false,
        isInbox: false,
        mtimeMs: 2000,
        metaError: null,
      },
    ]);

    const uiState = makeUiState();
    uiState.tabs = {
      activeKey: cleanDoc.key,
      closedStack: [],
      items: [
        {
          key: cleanDoc.key,
          relPath: cleanDoc.relPath,
          absPath: cleanDoc.absPath,
          isPinned: true,
          isPreview: false,
          scrollTop: 420,
          cursorPos: 6,
        },
        {
          key: conflictDoc.key,
          relPath: conflictDoc.relPath,
          absPath: conflictDoc.absPath,
          isPinned: true,
          isPreview: false,
          scrollTop: 180,
          cursorPos: 4,
        },
      ],
    };
    mockUiStateGet.mockResolvedValue(uiState);
    mockRecoverySnapshotsList.mockResolvedValue([
      {
        tabKey: cleanDoc.key,
        absPath: cleanDoc.absPath,
        relPath: cleanDoc.relPath,
        title: 'Clean',
        dirtyBody: '未保存草稿 A（重启前写了三分钟）',
        baseBodyHash: 'hash-a-disk',
        updatedAt: 5000,
      },
      {
        tabKey: conflictDoc.key,
        absPath: conflictDoc.absPath,
        relPath: conflictDoc.relPath,
        title: 'Conflict',
        dirtyBody: '重启前的本地未保存草稿 B',
        baseBodyHash: 'hash-b-old-disk',
        updatedAt: 6000,
      },
    ]);
    mockNoteRead.mockImplementation(async ({ absPath }: { absPath: string }) => {
      if (absPath === cleanDoc.absPath) return cleanDoc;
      if (absPath === conflictDoc.absPath) return conflictDoc;
      throw new Error(`unexpected read: ${absPath}`);
    });

    const store = useEditorTabsStore();
    await store.restoreTabsFromUiState();

    // 激活标签 A：磁盘未变 -> 无损恢复未保存草稿与滚动进度
    expect(store.activeTab?.key).toBe(cleanDoc.key);
    expect(store.activeTab?.isDirty).toBe(true);
    expect(store.activeTab?.draftBody).toBe('未保存草稿 A（重启前写了三分钟）');
    expect(store.activeTab?.scrollTop).toBe(420);
    expect(store.activeTab?.conflictState).toBeNull();

    // 未激活标签 B：启动时就带未保存红点标记；切过去水合发现磁盘已变 -> 自动进入冲突态且草稿不丢
    const tabB = store.tabs.find((t) => t.key === conflictDoc.key);
    expect(tabB?.isDirty).toBe(true);
    await store.activateTab(conflictDoc.key);
    expect(store.activeTab?.draftBody).toBe('重启前的本地未保存草稿 B');
    expect(store.activeTab?.conflictState?.kind).toBe('modified');
    expect(
      store.activeTab?.conflictState?.kind === 'modified' && store.activeTab.conflictState.diskBody,
    ).toBe('重启期间外部新版本 B');
  });

  it('外部文件切回焦点或标签时通过磁盘状态复核：干净态静默同步、脏态弹出冲突', async () => {
    const extDoc = makeDoc({
      key: 'abs:/tmp/external.ts',
      relPath: null,
      absPath: '/tmp/external.ts',
      isLibrary: false,
      body: 'const v = 1;',
      bodyHash: 'hash-ext-v1',
      meta: makeMeta({ id: null, title: 'external.ts' }),
    });
    mockNoteRead.mockResolvedValue(extDoc);

    const store = useEditorTabsStore();
    await store.openNoteByAbsPath(extDoc.absPath, { preview: false });

    // 1. 外部用 VS Code 修改该文件，切回 QuickNote 触发 checkOpenTabsDiskState -> 干净态静默同步
    mockNoteCheckDiskState.mockResolvedValueOnce({
      absPath: extDoc.absPath,
      kind: 'modified',
      newBody: 'const v = 2; // from vscode',
      newBodyHash: 'hash-ext-v2',
      newMeta: makeMeta({ id: null, title: 'external.ts' }),
      mtimeMs: 2000,
    });
    await store.checkOpenTabsDiskState();
    expect(store.activeTab?.draftBody).toBe('const v = 2; // from vscode');
    expect(store.activeTab?.baseBodyHash).toBe('hash-ext-v2');
    expect(store.activeTab?.saveStatus).toBe('external-synced');

    // 2. 本地修改处于脏态，同时外部再次修改 -> 复核立即进入冲突态
    store.updateTabBody(extDoc.key, 'const v = 3; // local draft');
    mockNoteCheckDiskState.mockResolvedValueOnce({
      absPath: extDoc.absPath,
      kind: 'modified',
      newBody: 'const v = 4; // external conflict',
      newBodyHash: 'hash-ext-v4',
      newMeta: makeMeta({ id: null, title: 'external.ts' }),
      mtimeMs: 3000,
    });
    await store.checkOpenTabsDiskState();
    expect(store.activeTab?.conflictState?.kind).toBe('modified');
    expect(store.activeTab?.saveStatus).toBe('conflict');
    expect(store.activeTab?.draftBody).toBe('const v = 3; // local draft');
  });

  it('关闭未保存标签弹窗确认（方案 A）：支持取消、不保存并清草稿、保存并关闭', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);
    mockNoteWrite.mockResolvedValue({ bodyHash: 'hash-saved', mtimeMs: 2000, updatedMeta: null });

    const store = useEditorTabsStore();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });
    store.updateTabBody(doc.key, '待确认的未保存修改');

    // 触发关闭 -> 不直接关闭，打开确认状态
    store.closeTab(doc.key);
    expect(store.tabs).toHaveLength(1);
    expect(store.pendingCloseConfirm?.tabKeys).toEqual([doc.key]);
    expect(mockNoteWrite).not.toHaveBeenCalled();

    // 点取消 -> 保持打开
    store.cancelCloseConfirm();
    expect(store.pendingCloseConfirm).toBeNull();
    expect(store.tabs).toHaveLength(1);

    // 再次关闭 -> 点保存并关闭 -> 先写盘再关闭
    store.closeTab(doc.key);
    const closed = await store.confirmCloseSave();
    expect(closed).toBe(true);
    expect(mockNoteWrite).toHaveBeenCalledTimes(1);
    expect(store.tabs).toHaveLength(0);

    // 重新打开、修改后关闭 -> 点不保存 -> 不写盘且清除草稿快照
    mockNoteWrite.mockClear();
    mockRecoverySnapshotClear.mockClear();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });
    store.updateTabBody(doc.key, '准备放弃的修改');
    store.closeTab(doc.key);
    store.confirmCloseDiscard();
    expect(mockNoteWrite).not.toHaveBeenCalled();
    expect(mockRecoverySnapshotClear).toHaveBeenCalled();
    expect(store.tabs).toHaveLength(0);
  });

  it('外部动作打开未保存文档弹窗确认（方案 A）：支持先保存再打开、直接打开磁盘版本、取消', async () => {
    const doc = makeDoc();
    mockNoteRead.mockResolvedValue(doc);
    mockNoteWrite.mockResolvedValue({ bodyHash: 'hash-v2', mtimeMs: 2000, updatedMeta: null });
    const resolvedStates = [
      {
        id: 'external.vscode' as const,
        enabled: true,
        resolvedPath: '/vault/notes',
        disabledReason: null,
      },
    ];
    mockExternalActionsResolve.mockResolvedValue(resolvedStates);

    const tabsStore = useEditorTabsStore();
    const externalActions = useExternalActions();
    await tabsStore.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });
    await externalActions.refreshForDoc(tabsStore.activeDoc);

    // 编辑产生未保存修改后触发「在 VS Code 中打开」-> 先弹窗，不立即调用 runExternalAction
    tabsStore.updateTabBody(doc.key, '未保存内容');
    const started = await externalActions.executeAction('external.vscode');
    expect(started).toBe(false);
    expect(externalActions.pendingUnsavedConfirm?.actionId).toBe('external.vscode');
    expect(mockExternalActionRun).not.toHaveBeenCalled();

    // 选择「直接打开磁盘版本」-> 不写盘，直接拉起外部应用
    const openedDisk = await externalActions.confirmUnsavedRunWithoutSave();
    expect(openedDisk).toBe(true);
    expect(mockNoteWrite).not.toHaveBeenCalled();
    expect(mockExternalActionRun).toHaveBeenCalledTimes(1);
    expect(tabsStore.activeTab?.isDirty).toBe(true);

    // 再次点击 -> 选择「先保存再打开」-> 先落盘再拉起外部应用
    mockExternalActionRun.mockClear();
    await externalActions.executeAction('external.vscode');
    const savedAndOpened = await externalActions.confirmUnsavedSaveAndRun();
    expect(savedAndOpened).toBe(true);
    expect(mockNoteWrite).toHaveBeenCalledTimes(1);
    expect(mockExternalActionRun).toHaveBeenCalledTimes(1);
    expect(tabsStore.activeTab?.isDirty).toBe(false);
  });

  it('无 id 文档首次保存补写 ULID 时，不保留内容过时的旧 EditorState 缓存', async () => {
    const { EditorState } = await import('@codemirror/state');
    const doc = makeDoc({
      key: 'path:Projects/QuickNote.md',
      relPath: 'Projects/QuickNote.md',
      absPath: '/vault/Projects/QuickNote.md',
      body: '旧版本正文（含已删旧需求）',
      bodyHash: 'hash-old',
      meta: makeMeta({ id: null, title: 'QuickNote' }),
    });
    mockNoteRead.mockResolvedValue(doc);
    mockNoteWrite.mockResolvedValue({
      bodyHash: 'hash-new',
      mtimeMs: 3000,
      updatedMeta: makeMeta({ id: '01JNEWULID0000000000000001', title: 'QuickNote' }),
    });

    const store = useEditorTabsStore();
    await store.openNote(doc.relPath!, { preview: false, absPath: doc.absPath });

    // 模拟挂载时池子里存入了打开时的旧 EditorState
    store.setPooledEditorState(doc.key, EditorState.create({ doc: doc.body }), 0);

    // 用户持续编辑删除旧条目并新增新需求
    store.updateTabBody(doc.key, '新版本正文（已删旧需求并新增改进项）');
    await store.flushSave(doc.key);

    expect(store.activeKey).toBe('01JNEWULID0000000000000001');
    expect(store.activeTab?.draftBody).toBe('新版本正文（已删旧需求并新增改进项）');
    // 迁移后绝不能命中包含旧版本正文的 EditorState
    const pooledAfterMigrate = store.getPooledEditorState('01JNEWULID0000000000000001');
    expect(pooledAfterMigrate).toBeNull();
  });

  it('冲突暂缓处理后，手动保存会重新展开冲突横幅；flushAllDirtyTabs 会保存所有非冲突脏标签', async () => {
    const docA = makeDoc({
      key: 'KEY_A',
      relPath: 'notes/a.md',
      absPath: '/vault/notes/a.md',
      body: 'A 初始',
      bodyHash: 'hash-a-1',
    });
    const docB = makeDoc({
      key: 'KEY_B',
      relPath: 'notes/b.md',
      absPath: '/vault/notes/b.md',
      body: 'B 初始',
      bodyHash: 'hash-b-1',
    });
    mockNoteRead.mockResolvedValueOnce(docA).mockResolvedValueOnce(docB);
    mockNoteWrite.mockResolvedValue({ bodyHash: 'hash-b-2', mtimeMs: 4000, updatedMeta: null });

    const store = useEditorTabsStore();
    await store.ensureExternalChangeListener();
    await store.openNote(docA.relPath!, { preview: false, absPath: docA.absPath });
    await store.openNote(docB.relPath!, { preview: false, absPath: docB.absPath });

    // docA 进入冲突并点暂缓处理
    store.updateTabBody(docA.key, 'A 本地修改');
    externalChangeHandler!({
      absPath: docA.absPath,
      kind: 'modified',
      newBody: 'A 外部修改',
      newBodyHash: 'hash-a-ext',
      newMeta: makeMeta(),
    });
    store.dismissConflictBanner(docA.key);
    expect(
      store.tabs.find((t) => t.key === docA.key)?.conflictState?.kind === 'modified' &&
        store.tabs.find((t) => t.key === docA.key)?.conflictState?.kind === 'modified' &&
        (store.tabs.find((t) => t.key === docA.key)?.conflictState as { bannerDismissed?: boolean })
          .bannerDismissed,
    ).toBe(true);

    // 手动触发 flushSave(docA.key, { manual: true }) 必须重新展开冲突横幅
    await store.flushSave(docA.key, { manual: true });
    expect(
      (store.tabs.find((t) => t.key === docA.key)?.conflictState as { bannerDismissed?: boolean })
        .bannerDismissed,
    ).toBe(false);

    // docB 正常脏态，flushAllDirtyTabs 只落盘 docB，不误覆写冲突态 docA
    store.updateTabBody(docB.key, 'B 本地修改');
    await store.flushAllDirtyTabs();
    expect(mockNoteWrite).toHaveBeenCalledTimes(1);
    expect(mockNoteWrite).toHaveBeenCalledWith(
      expect.objectContaining({ absPath: docB.absPath, body: 'B 本地修改' }),
    );
  });

  it('新建空白草稿文档：无物理文件直接编辑、元数据随草稿持久化、重启无损恢复并支持标准保存升级', async () => {
    const store = useEditorTabsStore();

    // 1. 新建空白标签（不走模板弹窗、不写物理文件）
    const tab1 = store.createUntitledTab();
    expect(tab1.key.startsWith('draft:')).toBe(true);
    expect(tab1.absPath).toBe('');
    expect(tab1.doc?.isLibrary).toBe(true);
    expect(tab1.doc?.meta.title).toBe('未命名');
    expect(tab1.isDirty).toBe(false);
    expect(mockNoteWrite).not.toHaveBeenCalled();

    // 空标签直接关闭不弹窗
    const tab2 = store.createUntitledTab();
    expect(tab2.doc?.meta.title).toBe('未命名 2');
    store.closeTab(tab2.key);
    expect(store.pendingCloseConfirm).toBeNull();
    expect(store.tabs).toHaveLength(1);

    // 2. 编辑正文 + 设置元数据（标签与工作区）-> 自动派生 H1 标题并持久化至 recovery/
    store.updateTabBody(tab1.key, '# 临时想法\n\n第一条记录');
    await store.updateActiveMeta({ tags: ['idea', 'draft'], openDir: '/tmp/workspace' });
    await vi.advanceTimersByTimeAsync(400);

    expect(store.activeTab?.isDirty).toBe(true);
    expect(store.activeTab?.doc?.meta.title).toBe('临时想法');
    expect(store.activeTab?.doc?.meta.tags).toEqual(['idea', 'draft']);
    expect(mockRecoverySnapshotSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tabKey: tab1.key,
        absPath: '',
        dirtyBody: '# 临时想法\n\n第一条记录',
        draftMeta: expect.objectContaining({
          title: '临时想法',
          tags: ['idea', 'draft'],
          openDir: '/tmp/workspace',
        }),
      }),
    );

    // 3. 模拟重启恢复：从 ui-state.json + recovery/ 无损还原空白草稿正文、元数据与滚动进度
    const persistedKey = tab1.key;
    const savedUiState = makeUiState();
    savedUiState.tabs = {
      activeKey: persistedKey,
      closedStack: [],
      items: [
        {
          key: persistedKey,
          relPath: null,
          absPath: '',
          isPinned: true,
          isPreview: false,
          scrollTop: 310,
          cursorPos: 10,
        },
      ],
    };
    mockUiStateGet.mockResolvedValueOnce(savedUiState);
    mockRecoverySnapshotsList.mockResolvedValueOnce([
      {
        tabKey: persistedKey,
        absPath: '',
        relPath: null,
        title: '临时想法',
        dirtyBody: '# 临时想法\n\n第一条记录',
        baseBodyHash: '',
        draftMeta: makeMeta({
          id: null,
          title: '临时想法',
          tags: ['idea', 'draft'],
          openDir: '/tmp/workspace',
        }),
        updatedAt: 9000,
      },
    ]);

    setActivePinia(createPinia());
    const restartedStore = useEditorTabsStore();
    await restartedStore.restoreTabsFromUiState();

    expect(restartedStore.activeTab?.key).toBe(persistedKey);
    expect(restartedStore.activeTab?.isMissing).toBe(false);
    expect(restartedStore.activeTab?.isDirty).toBe(true);
    expect(restartedStore.activeTab?.draftBody).toBe('# 临时想法\n\n第一条记录');
    expect(restartedStore.activeTab?.doc?.meta.tags).toEqual(['idea', 'draft']);
    expect(restartedStore.activeTab?.scrollTop).toBe(310);
    expect(mockNoteRead).not.toHaveBeenCalled();

    // 4. 手动 ⌘S：用户取消保存对话框 -> 保持空白草稿态
    mockPickNoteSavePath.mockResolvedValueOnce(null);
    await restartedStore.flushSave(undefined, { manual: true });
    expect(mockNoteSaveAs).not.toHaveBeenCalled();
    expect(restartedStore.activeTab?.key).toBe(persistedKey);

    // 5. 手动 ⌘S：选择物理路径 -> 调用 noteSaveAs 并原地升级为库内物理文件标签、清除草稿快照
    const savedDoc = makeDoc({
      key: '01JSAVEDUNTITLED0000000001',
      relPath: '临时想法.md',
      absPath: '/vault/临时想法.md',
      body: '# 临时想法\n\n第一条记录',
      bodyHash: 'hash-saved-untitled',
      meta: makeMeta({
        id: '01JSAVEDUNTITLED0000000001',
        title: '临时想法',
        tags: ['idea', 'draft'],
        openDir: '/tmp/workspace',
      }),
    });
    mockPickNoteSavePath.mockResolvedValueOnce('/vault/临时想法.md');
    mockNoteSaveAs.mockResolvedValueOnce(savedDoc);

    await restartedStore.flushSave(undefined, { manual: true });
    expect(mockNoteSaveAs).toHaveBeenCalledWith(
      expect.objectContaining({
        absPath: '/vault/临时想法.md',
        body: '# 临时想法\n\n第一条记录',
        clearRecoveryKey: persistedKey,
      }),
    );
    expect(restartedStore.activeKey).toBe('01JSAVEDUNTITLED0000000001');
    expect(restartedStore.activeTab?.absPath).toBe('/vault/临时想法.md');
    expect(restartedStore.activeTab?.isDirty).toBe(false);
    expect(restartedStore.activeTab?.saveStatus).toBe('saved');
    expect(mockRecoverySnapshotClear).toHaveBeenCalledWith({ storageKey: persistedKey });
  });
});
