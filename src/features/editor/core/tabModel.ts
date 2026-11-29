import type { EditorState } from '@codemirror/state';
import type { NoteDoc, NoteMeta, NoteMetaPatch, TabItemState } from '@/bindings/types';
import { deriveFallbackTitleFromPath } from '@/lib/utils/docTitle';
import { createDocTabStub, type DocTabKind, type DocTabStub } from './docSession';

export const DEFAULT_INBOX_BLOAT_THRESHOLD_LINES = 500;
export const MAX_CLOSED_STACK_SIZE = 20;
export const DEFAULT_RECOVERY_DEBOUNCE_MS = 300;
export const UNTITLED_TAB_KEY_PREFIX = 'draft:';
export const DEFAULT_UNTITLED_TITLE = '未命名';

export type EditorSaveStatus =
  'saved' | 'dirty' | 'saving' | 'conflict' | 'deleted' | 'external-synced' | 'error';

export type EditorConflictState =
  | {
      kind: 'modified';
      diskBody: string;
      diskBodyHash: string;
      diskMeta: NoteMeta | null;
      bannerDismissed?: boolean;
      mergeMode?: boolean;
      mergeSaving?: boolean;
      mergeError?: string | null;
    }
  | {
      kind: 'deleted';
    };

export interface EditorPoolEntry {
  state: EditorState | null;
  syncedSeq: number;
  doc: NoteDoc | null;
  draftBody: string;
  baseBodyHash: string;
}

export interface EditorTab extends TabItemState {
  doc: NoteDoc | null;
  cachedTitle: string | null;
  isDirty: boolean;
  isMissing: boolean;
  evicted?: boolean;
  lastAccessedAt?: number;
  draftBody: string;
  baseBodyHash: string;
  conflictState: EditorConflictState | null;
  saveStatus: EditorSaveStatus;
  cursorLine: number;
  cursorCol: number;
  selectionFromLine: number;
  selectionToLine: number;
  hasSelection: boolean;
  syncSeq: number;
}

export interface OpenNoteOptions {
  preview?: boolean;
  absPath?: string;
}

export interface EditorScrollTarget {
  key: string;
  line: number;
  from: number;
  seq: number;
}

export interface EditorStatusInfo {
  docKindLabel: string;
  indentLabel: string;
  diagnosticsLabel: string;
}

export interface PendingCloseConfirm {
  mode: 'single' | 'others';
  tabKeys: string[];
  keepKey: string | null;
  primaryTitle: string;
  dirtyCount: number;
}

export function needsExternalFrontmatterConfirm(doc: NoteDoc): boolean {
  return (
    !doc.isLibrary &&
    doc.meta.id === null &&
    doc.meta.created === null &&
    doc.meta.tags.length === 0 &&
    doc.meta.openDir === null &&
    doc.meta.codeWorkspace === null &&
    doc.meta.terminalDir === null &&
    !doc.meta.pinned &&
    !doc.meta.archived &&
    doc.meta.docType === 'note' &&
    doc.meta.metaError === null
  );
}

export function toTabItemState(tab: EditorTab): TabItemState {
  return {
    key: tab.key,
    relPath: tab.relPath,
    absPath: tab.absPath,
    isPinned: tab.isPinned,
    isPreview: tab.isPreview,
    scrollTop: tab.scrollTop,
    cursorPos: tab.cursorPos,
  };
}

export function isUntitledTab(tab: Pick<EditorTab, 'key' | 'absPath'> | null | undefined): boolean {
  return Boolean(tab && tab.key.startsWith(UNTITLED_TAB_KEY_PREFIX) && !tab.absPath);
}

export function deriveH1TitleFromMarkdown(body: string): string | null {
  let fence: '```' | '~~~' | null = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith('```')) {
      fence = fence === '```' ? null : fence === null ? '```' : fence;
      continue;
    }
    if (trimmedStart.startsWith('~~~')) {
      fence = fence === '~~~' ? null : fence === null ? '~~~' : fence;
      continue;
    }
    if (fence !== null) {
      continue;
    }
    const leadingSpaces = rawLine.length - rawLine.replace(/^ +/, '').length;
    if (leadingSpaces > 3) {
      continue;
    }
    const afterSpaces = rawLine.slice(leadingSpaces);
    let rest: string | null = null;
    if (afterSpaces.startsWith('# ')) {
      rest = afterSpaces.slice(2);
    } else if (afterSpaces.startsWith('#\t')) {
      rest = afterSpaces.slice(2);
    }
    if (rest === null) {
      continue;
    }
    const cleaned = rest
      .trim()
      .replace(/[ \t]+#+$/, '')
      .trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return null;
}

export function hasCustomDraftMeta(meta: NoteMeta | null | undefined): boolean {
  if (!meta) {
    return false;
  }
  return (
    meta.docType !== 'note' ||
    meta.tags.length > 0 ||
    meta.openDir !== null ||
    meta.codeWorkspace !== null ||
    meta.terminalDir !== null ||
    meta.pinned ||
    meta.archived
  );
}

export function applyMetaPatchToNoteMeta(base: NoteMeta, patch: NoteMetaPatch): NoteMeta {
  const next: NoteMeta = {
    ...base,
    tags: [...base.tags],
  };
  if (patch.docType !== undefined && patch.docType !== null) {
    next.docType = patch.docType;
  }
  if (patch.tags !== undefined && patch.tags !== null) {
    const clean: string[] = [];
    for (const raw of patch.tags) {
      const cleaned = raw.trim().replace(/^#+/, '').trim();
      if (cleaned && !clean.includes(cleaned)) {
        clean.push(cleaned);
      }
    }
    next.tags = clean;
  }
  if (patch.openDir !== undefined) {
    const trimmed = patch.openDir?.trim() ?? '';
    next.openDir = trimmed ? trimmed : null;
  }
  if (patch.codeWorkspace !== undefined) {
    const trimmed = patch.codeWorkspace?.trim() ?? '';
    next.codeWorkspace = trimmed ? trimmed : null;
  }
  if (patch.terminalDir !== undefined) {
    const trimmed = patch.terminalDir?.trim() ?? '';
    next.terminalDir = trimmed ? trimmed : null;
  }
  if (patch.pinned !== undefined && patch.pinned !== null) {
    next.pinned = patch.pinned;
  }
  if (patch.archived !== undefined && patch.archived !== null) {
    next.archived = patch.archived;
  }
  return next;
}

export function buildUntitledDoc(
  key: string,
  title: string,
  body = '',
  metaOverride?: NoteMeta | null,
): NoteDoc {
  const derivedH1 = deriveH1TitleFromMarkdown(body);
  const resolvedTitle = derivedH1 || metaOverride?.title?.trim() || title || DEFAULT_UNTITLED_TITLE;
  const meta: NoteMeta = {
    id: null,
    title: resolvedTitle,
    docType: metaOverride?.docType ?? 'note',
    tags: metaOverride?.tags ? [...metaOverride.tags] : [],
    openDir: metaOverride?.openDir ?? null,
    codeWorkspace: metaOverride?.codeWorkspace ?? null,
    terminalDir: metaOverride?.terminalDir ?? null,
    created: metaOverride?.created ?? null,
    pinned: metaOverride?.pinned ?? false,
    archived: metaOverride?.archived ?? false,
    metaError: null,
  };
  return {
    key,
    relPath: null,
    absPath: '',
    isLibrary: true,
    isInbox: false,
    meta,
    body: '',
    bodyHash: '',
    mtimeMs: Date.now(),
    sizeBytes: body.length,
  };
}

export function buildUntitledTab(
  key: string,
  title: string,
  options: {
    body?: string;
    meta?: NoteMeta | null;
    scrollTop?: number;
    cursorPos?: number;
  } = {},
): EditorTab {
  const body = options.body ?? '';
  const doc = buildUntitledDoc(key, title, body, options.meta);
  const isDirty = body.length > 0 || hasCustomDraftMeta(doc.meta);
  return {
    key,
    relPath: null,
    absPath: '',
    isPinned: true,
    isPreview: false,
    scrollTop: options.scrollTop ?? 0,
    cursorPos: options.cursorPos ?? 0,
    doc,
    cachedTitle: doc.meta.title,
    isDirty,
    isMissing: false,
    evicted: false,
    lastAccessedAt: Date.now(),
    draftBody: body,
    baseBodyHash: '',
    conflictState: null,
    saveStatus: isDirty ? 'dirty' : 'saved',
    cursorLine: 1,
    cursorCol: 1,
    selectionFromLine: 1,
    selectionToLine: 1,
    hasSelection: false,
    syncSeq: 0,
  };
}

export function deriveTabTitle(
  tab: Pick<EditorTab, 'doc' | 'relPath' | 'absPath'> & {
    key?: string;
    cachedTitle?: string | null;
  },
): string {
  const metaTitle = tab.doc?.meta.title?.trim();
  if (metaTitle) {
    return metaTitle;
  }
  const cachedTitle = tab.cachedTitle?.trim();
  if (cachedTitle) {
    return cachedTitle;
  }
  if (tab.key?.startsWith(UNTITLED_TAB_KEY_PREFIX) && !tab.absPath) {
    return DEFAULT_UNTITLED_TITLE;
  }
  return deriveFallbackTitleFromPath(tab.relPath || tab.absPath);
}

export function deriveTabKind(
  tab: Pick<EditorTab, 'doc' | 'relPath'> & { key?: string; absPath?: string },
): DocTabKind {
  if (tab.key?.startsWith(UNTITLED_TAB_KEY_PREFIX) && !tab.absPath) {
    return 'vault';
  }
  if (tab.doc) {
    return tab.doc.isLibrary ? 'vault' : 'external';
  }
  return tab.relPath ? 'vault' : 'external';
}

export interface TabDisplayLabel {
  title: string;
  suffix: string | null;
}

export type TabDisplayLabelInput = Pick<EditorTab, 'key' | 'doc' | 'relPath' | 'absPath'> & {
  cachedTitle?: string | null;
};

function extractParentDirSegments(rawPath: string | null | undefined): string[] {
  if (!rawPath) {
    return [];
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) {
    return [];
  }
  const dirPart = normalized.slice(0, lastSlash);
  return dirPart.split('/').filter((seg) => seg.length > 0);
}

function buildSuffixForDepth(segments: readonly string[], depth: number): string {
  if (segments.length === 0) {
    return '/';
  }
  if (depth >= segments.length) {
    return segments.join('/');
  }
  return segments.slice(segments.length - depth).join('/');
}

/**
 * 为同名标签计算消歧显示（VS Code 风格：主标题 + 浅色父目录后缀）：
 * - 外部与内部文档同标题：内部保持原标题，外部追加最近父目录后缀。
 * - 多个外部文件同标题：全部追加父目录后缀，若仍冲突则对冲突项逐级向上追加祖先目录直至唯一。
 */
export function resolveTabDisplayLabels(
  tabs: readonly TabDisplayLabelInput[],
): Map<string, TabDisplayLabel> {
  const result = new Map<string, TabDisplayLabel>();
  const groups = new Map<
    string,
    Array<{
      key: string;
      title: string;
      isExternal: boolean;
      segments: string[];
    }>
  >();

  for (const tab of tabs) {
    const title = deriveTabTitle(tab);
    const entry = {
      key: tab.key,
      title,
      isExternal: deriveTabKind(tab) === 'external',
      segments: extractParentDirSegments(tab.absPath),
    };
    const bucket = groups.get(title);
    if (bucket) {
      bucket.push(entry);
    } else {
      groups.set(title, [entry]);
    }
  }

  for (const group of groups.values()) {
    if (group.length <= 1) {
      const only = group[0];
      if (only) {
        result.set(only.key, { title: only.title, suffix: null });
      }
      continue;
    }

    const externalEntries = group.filter((item) => item.isExternal);
    for (const item of group) {
      if (!item.isExternal) {
        result.set(item.key, { title: item.title, suffix: null });
      }
    }

    if (externalEntries.length === 0) {
      continue;
    }

    if (externalEntries.length === 1) {
      const onlyExternal = externalEntries[0];
      if (onlyExternal) {
        result.set(onlyExternal.key, {
          title: onlyExternal.title,
          suffix: buildSuffixForDepth(onlyExternal.segments, 1),
        });
      }
      continue;
    }

    const depths = new Map<string, number>();
    for (const item of externalEntries) {
      depths.set(item.key, 1);
    }

    // 最多扩展到最深路径段数，保证循环严格收敛
    const maxDepth = externalEntries.reduce((max, item) => Math.max(max, item.segments.length), 1);

    for (let step = 0; step < maxDepth; step += 1) {
      const suffixBuckets = new Map<string, typeof externalEntries>();
      for (const item of externalEntries) {
        const depth = depths.get(item.key) ?? 1;
        const suffix = buildSuffixForDepth(item.segments, depth);
        const list = suffixBuckets.get(suffix);
        if (list) {
          list.push(item);
        } else {
          suffixBuckets.set(suffix, [item]);
        }
      }

      let expandedAny = false;
      for (const collided of suffixBuckets.values()) {
        if (collided.length <= 1) {
          continue;
        }
        for (const item of collided) {
          const currentDepth = depths.get(item.key) ?? 1;
          if (currentDepth < item.segments.length) {
            depths.set(item.key, currentDepth + 1);
            expandedAny = true;
          }
        }
      }

      if (!expandedAny) {
        break;
      }
    }

    for (const item of externalEntries) {
      const depth = depths.get(item.key) ?? 1;
      result.set(item.key, {
        title: item.title,
        suffix: buildSuffixForDepth(item.segments, depth),
      });
    }
  }

  return result;
}

export function toDocTabStub(tab: EditorTab): DocTabStub {
  return createDocTabStub({
    tabKey: tab.key,
    kind: deriveTabKind(tab),
    path: tab.absPath || tab.relPath || '',
    title: deriveTabTitle(tab),
    isDirty: tab.isDirty,
    cursorOffset: tab.cursorPos,
    scrollTop: tab.scrollTop,
    lastAccessedAt: tab.lastAccessedAt ?? 0,
    evicted: Boolean(tab.evicted),
  });
}

export function buildTabFromDoc(doc: NoteDoc, isPreview: boolean): EditorTab {
  return {
    key: doc.key,
    relPath: doc.relPath,
    absPath: doc.absPath,
    isPinned: !isPreview,
    isPreview,
    scrollTop: 0,
    cursorPos: 0,
    doc,
    cachedTitle: doc.meta.title?.trim() || null,
    isDirty: false,
    isMissing: false,
    evicted: false,
    lastAccessedAt: Date.now(),
    draftBody: doc.body,
    baseBodyHash: doc.bodyHash,
    conflictState: null,
    saveStatus: 'saved',
    cursorLine: 1,
    cursorCol: 1,
    selectionFromLine: 1,
    selectionToLine: 1,
    hasSelection: false,
    syncSeq: 0,
  };
}

export function isSameNoteMeta(a: NoteMeta, b: NoteMeta | undefined): boolean {
  if (!b) {
    return false;
  }
  return (
    a.title === b.title &&
    a.docType === b.docType &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, idx) => tag === b.tags[idx]) &&
    a.openDir === b.openDir &&
    a.codeWorkspace === b.codeWorkspace &&
    a.terminalDir === b.terminalDir &&
    a.pinned === b.pinned &&
    a.archived === b.archived
  );
}
