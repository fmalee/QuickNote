<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { ExternalBookmark, ExternalDirectoryListing, NoteMetaPatch } from '@/bindings/types';
import {
  type ContextMenuEntry,
  QnBadge,
  QnButton,
  QnContextMenu,
  QnModalShell,
} from '@/components';
import { actionRegistry } from '@/lib/actions';
import { pushStatusNotice, pushToastNotice } from '@/lib/notifications';
import {
  extractEditorErrorMessage,
  fetchExternalBookmarks,
  listCurrentDocSiblings,
  removeExternalBookmark,
  upsertExternalBookmark,
} from './api';
import DocPropertiesPopover from './DocPropertiesPopover.vue';
import { copyMarkdownAsRichText } from './export/markdownExport';
import SiblingFilesPopover from './SiblingFilesPopover.vue';
import { needsExternalFrontmatterConfirm, useEditorTabsStore } from './store';
import { isExternalActionId, useExternalActions } from './useExternalActions';

const editorTabsStore = useEditorTabsStore();
const externalActions = useExternalActions();

const tagInputDraft = ref('');
const propertiesOpen = ref(false);
const siblingsOpen = ref(false);
const siblingDirPath = ref<string | null>(null);
const externalBookmarks = ref<ExternalBookmark[]>([]);
const bookmarkBusy = ref(false);
const externalMenuOpen = ref(false);
const externalMenuPos = ref({ x: 0, y: 0 });
const moreMenuOpen = ref(false);
const moreMenuPos = ref({ x: 0, y: 0 });
const externalConfirmOpen = ref(false);
const pendingAction = ref<
  { kind: 'open-properties' } | { kind: 'patch'; patch: NoteMetaPatch } | null
>(null);

const doc = computed(() => editorTabsStore.activeDoc);
const tab = computed(() => editorTabsStore.activeTab);
const isExternalDoc = computed(() => Boolean(doc.value && !doc.value.isLibrary));

const isMarkdown = computed(() => {
  const currentDoc = doc.value;
  if (!currentDoc) {
    return false;
  }
  if (!currentDoc.absPath && currentDoc.key.startsWith('draft:')) {
    return true;
  }
  const path = currentDoc.absPath || currentDoc.relPath || '';
  return /\.(md|markdown)$/i.test(path);
});

const isInboxWithSelection = computed(() => {
  const currentDoc = doc.value;
  const currentTab = tab.value;
  if (!currentDoc || !currentTab) {
    return false;
  }
  return (currentDoc.isInbox || currentDoc.relPath === 'inbox.md') && currentTab.hasSelection;
});

const isCurrentFileBookmarked = computed(() => {
  const currentDoc = doc.value;
  if (!currentDoc || currentDoc.isLibrary) {
    return false;
  }
  if (currentDoc.meta.pinned) {
    return true;
  }
  return externalBookmarks.value.some(
    (item) => item.kind === 'file' && item.path === currentDoc.absPath,
  );
});

const resolvedExternalDirPath = computed(() => {
  if (!isExternalDoc.value) {
    return null;
  }
  return (
    siblingDirPath.value ??
    externalActions.getResolvedPath('external.terminal') ??
    externalActions.getResolvedPath('external.sublime') ??
    null
  );
});

const isCurrentDirBookmarked = computed(() => {
  const dirPath = resolvedExternalDirPath.value;
  if (!dirPath) {
    return false;
  }
  return externalBookmarks.value.some((item) => item.kind === 'directory' && item.path === dirPath);
});

const vsCodeActionTitle = computed(
  () => externalActions.getDisabledReason('external.vscode') ?? '在 VS Code 中打开',
);

async function loadExternalBookmarks(): Promise<void> {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    externalBookmarks.value = await fetchExternalBookmarks();
  } catch {
    // 独立单元测试或非桌面环境容错
  }
}

const moreMenuItems: ContextMenuEntry[] = [
  { type: 'item', id: 'editor.copyRichText', title: '复制为富文本' },
  { type: 'separator', id: 'export-separator' },
  { type: 'item', id: 'editor.exportPdf', title: '导出为 PDF…' },
];

watch(
  () => doc.value?.absPath,
  () => {
    propertiesOpen.value = false;
    siblingsOpen.value = false;
    siblingDirPath.value = null;
    externalMenuOpen.value = false;
    moreMenuOpen.value = false;
    externalConfirmOpen.value = false;
    pendingAction.value = null;
    if (isExternalDoc.value) {
      void loadExternalBookmarks();
    }
  },
);

onMounted(() => {
  if (isExternalDoc.value) {
    void loadExternalBookmarks();
  }
});

function requiresExternalConfirm(): boolean {
  const currentDoc = doc.value;
  if (!currentDoc) {
    return false;
  }
  return (
    needsExternalFrontmatterConfirm(currentDoc) &&
    !editorTabsStore.hasConfirmedExternalMeta(currentDoc.absPath)
  );
}

async function commitMetaPatch(patch: NoteMetaPatch): Promise<void> {
  if (requiresExternalConfirm()) {
    pendingAction.value = { kind: 'patch', patch };
    externalConfirmOpen.value = true;
    return;
  }
  await editorTabsStore.updateActiveMeta(patch);
}

async function handleAddTag(): Promise<void> {
  const currentDoc = doc.value;
  if (!currentDoc) {
    return;
  }
  const cleaned = tagInputDraft.value.trim().replace(/^#+/, '').trim();
  if (!cleaned) {
    tagInputDraft.value = '';
    return;
  }
  tagInputDraft.value = '';
  if (currentDoc.meta.tags.includes(cleaned)) {
    return;
  }
  await commitMetaPatch({ tags: [...currentDoc.meta.tags, cleaned] });
}

async function handleTagKeydown(event: KeyboardEvent): Promise<void> {
  if (event.isComposing || event.keyCode === 229) {
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    await handleAddTag();
  }
}

async function handleRemoveTag(tag: string): Promise<void> {
  const currentDoc = doc.value;
  if (!currentDoc) {
    return;
  }
  const nextTags = currentDoc.meta.tags.filter((item) => item !== tag);
  await commitMetaPatch({ tags: nextTags });
}

function handlePropertiesClick(): void {
  if (propertiesOpen.value) {
    propertiesOpen.value = false;
    return;
  }
  if (requiresExternalConfirm()) {
    pendingAction.value = { kind: 'open-properties' };
    externalConfirmOpen.value = true;
    return;
  }
  propertiesOpen.value = true;
}

function handleExternalMenuClick(event: MouseEvent): void {
  if (externalMenuOpen.value) {
    externalMenuOpen.value = false;
    return;
  }
  const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  const rect = target?.getBoundingClientRect();
  externalMenuPos.value = rect
    ? { x: rect.left, y: rect.bottom + 4 }
    : { x: event.clientX, y: event.clientY };
  externalMenuOpen.value = true;
}

async function handleExternalMenuSelect(id: string): Promise<void> {
  if (!isExternalActionId(id)) {
    return;
  }
  await externalActions.executeAction(id, { pinned: doc.value?.meta.pinned });
}

function handleMoreMenuClick(event: MouseEvent): void {
  if (moreMenuOpen.value) {
    moreMenuOpen.value = false;
    return;
  }
  const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  const rect = target?.getBoundingClientRect();
  moreMenuPos.value = rect
    ? { x: rect.left, y: rect.bottom + 4 }
    : { x: event.clientX, y: event.clientY };
  moreMenuOpen.value = true;
}

async function handleMoreMenuSelect(id: string): Promise<void> {
  moreMenuOpen.value = false;
  const currentDoc = doc.value;
  if (!currentDoc) {
    return;
  }
  if (id === 'editor.copyRichText') {
    const body = tab.value?.draftBody ?? currentDoc.body;
    const mode = await copyMarkdownAsRichText(body);
    pushStatusNotice({
      tone: 'success',
      message: mode === 'rich' ? '已复制为富文本' : '已复制纯文本',
    });
  } else if (id === 'editor.exportPdf') {
    await actionRegistry.executeById('editor.exportPdf', {
      activeScope: 'editor',
      hasActiveDoc: true,
    });
  }
}

async function handleToggleFileBookmark(): Promise<void> {
  const currentDoc = doc.value;
  if (!currentDoc || currentDoc.isLibrary || bookmarkBusy.value) {
    return;
  }
  bookmarkBusy.value = true;
  try {
    if (isCurrentFileBookmarked.value) {
      externalBookmarks.value = await removeExternalBookmark(currentDoc.absPath);
      if (currentDoc.meta.pinned) {
        await externalActions.executeAction('external.pin', { pinned: true });
      }
      pushStatusNotice({ tone: 'success', message: '已取消收藏文件书签' });
    } else {
      externalBookmarks.value = await upsertExternalBookmark({
        path: currentDoc.absPath,
        kind: 'file',
        alias: null,
        pinned: true,
        lastOpenedAt: null,
      });
      pushStatusNotice({ tone: 'success', message: '已收藏此文件为书签' });
    }
  } catch (error) {
    pushToastNotice({
      tone: 'danger',
      title: '更新书签失败',
      message: extractEditorErrorMessage(error, '更新外部文件书签失败'),
    });
  } finally {
    bookmarkBusy.value = false;
  }
}

async function handleToggleDirBookmark(): Promise<void> {
  const currentDoc = doc.value;
  if (!currentDoc || currentDoc.isLibrary || bookmarkBusy.value) {
    return;
  }
  bookmarkBusy.value = true;
  try {
    let dirPath = resolvedExternalDirPath.value;
    if (!dirPath) {
      const listing = await listCurrentDocSiblings(currentDoc.absPath);
      siblingDirPath.value = listing.rootPath;
      dirPath = listing.rootPath;
    }
    if (!dirPath) {
      pushStatusNotice({
        tone: 'warning',
        message: '未能解析当前外部文件所在目录',
      });
      return;
    }
    if (isCurrentDirBookmarked.value) {
      externalBookmarks.value = await removeExternalBookmark(dirPath);
      pushStatusNotice({ tone: 'success', message: '已取消收藏常用目录书签' });
    } else {
      externalBookmarks.value = await upsertExternalBookmark({
        path: dirPath,
        kind: 'directory',
        alias: null,
        pinned: true,
        lastOpenedAt: null,
      });
      pushStatusNotice({ tone: 'success', message: '已收藏所在目录为常用目录书签' });
    }
  } catch (error) {
    pushToastNotice({
      tone: 'danger',
      title: '更新书签失败',
      message: extractEditorErrorMessage(error, '更新常用目录书签失败'),
    });
  } finally {
    bookmarkBusy.value = false;
  }
}

function handleToggleSiblingsPopover(): void {
  if (siblingsOpen.value) {
    siblingsOpen.value = false;
    return;
  }
  propertiesOpen.value = false;
  externalMenuOpen.value = false;
  moreMenuOpen.value = false;
  siblingsOpen.value = true;
}

function handleSiblingsLoaded(listing: ExternalDirectoryListing): void {
  siblingDirPath.value = listing.rootPath;
}

async function handleTogglePinnedDoc(event: Event): Promise<void> {
  const currentDoc = doc.value;
  if (!currentDoc || !currentDoc.isLibrary) {
    return;
  }
  const target = event.target as HTMLInputElement | null;
  const nextPinned = target ? target.checked : !currentDoc.meta.pinned;
  await commitMetaPatch({ pinned: nextPinned });
}

async function handleOpenInVsCode(): Promise<void> {
  await externalActions.executeAction('external.vscode');
}

async function confirmExternalFrontmatter(): Promise<void> {
  const currentDoc = doc.value;
  const action = pendingAction.value;
  externalConfirmOpen.value = false;
  pendingAction.value = null;
  if (!currentDoc || !action) {
    return;
  }
  editorTabsStore.markExternalMetaConfirmed(currentDoc.absPath);
  if (action.kind === 'open-properties') {
    propertiesOpen.value = true;
  } else {
    await editorTabsStore.updateActiveMeta(action.patch);
  }
}

function cancelExternalFrontmatter(): void {
  externalConfirmOpen.value = false;
  pendingAction.value = null;
}
</script>

<template>
  <header v-if="doc" class="qn-doc-header" data-testid="doc-header-bar">
    <div class="qn-doc-header__top">
      <div
        v-if="isExternalDoc"
        class="qn-doc-header__external-path"
        data-testid="doc-header-external-path"
        :title="doc.absPath"
      >
        {{ doc.absPath }}
      </div>
      <div v-else-if="isMarkdown" class="qn-doc-header__tags" data-testid="doc-header-tags">
        <span v-for="tag in doc.meta.tags" :key="tag" class="qn-doc-header__tag-chip">
          <span>#{{ tag }}</span>
          <button
            type="button"
            class="qn-doc-header__tag-remove"
            :aria-label="`移除标签 ${tag}`"
            @click="handleRemoveTag(tag)"
          >
            ×
          </button>
        </span>

        <input
          v-model="tagInputDraft"
          type="text"
          class="qn-doc-header__tag-input"
          data-testid="doc-header-tag-input"
          placeholder="+ 标签"
          @keydown.enter="handleTagKeydown"
        />
      </div>
      <div v-else class="qn-doc-header__tags-spacer" />

      <div class="qn-doc-header__controls">
        <QnButton
          v-if="!isExternalDoc && isMarkdown && isInboxWithSelection"
          variant="secondary"
          size="sm"
          data-testid="inbox-extract-btn"
          @click="editorTabsStore.openInboxExtractModal()"
        >
          移到新笔记…
        </QnButton>

        <template v-if="isExternalDoc">
          <label
            :class="[
              'qn-doc-header__check-control',
              { 'qn-doc-header__check-control--disabled': bookmarkBusy },
            ]"
            title="固定或取消固定此外部文件书签"
          >
            <input
              type="checkbox"
              :checked="isCurrentFileBookmarked"
              :disabled="bookmarkBusy"
              data-testid="doc-header-pin-external-checkbox"
              @change="handleToggleFileBookmark"
            />
            <span>固定书签</span>
          </label>

          <label
            :class="[
              'qn-doc-header__check-control',
              { 'qn-doc-header__check-control--disabled': bookmarkBusy },
            ]"
            title="固定或取消固定当前文件所在目录"
          >
            <input
              type="checkbox"
              :checked="isCurrentDirBookmarked"
              :disabled="bookmarkBusy"
              data-testid="doc-header-bookmark-dir-checkbox"
              @change="handleToggleDirBookmark"
            />
            <span>固定目录</span>
          </label>

          <div class="qn-doc-header__prop-anchor">
            <QnButton
              variant="ghost"
              size="sm"
              data-testid="doc-header-siblings-btn"
              @click="handleToggleSiblingsPopover"
            >
              同目录文件 ▾
            </QnButton>
            <SiblingFilesPopover
              :open="siblingsOpen"
              :doc-path="doc.absPath"
              @close="siblingsOpen = false"
              @loaded="handleSiblingsLoaded"
            />
          </div>
        </template>

        <label v-else-if="isMarkdown" class="qn-doc-header__check-control" title="置顶当前文档">
          <input
            type="checkbox"
            :checked="doc.meta.pinned"
            data-testid="doc-header-pinned-checkbox"
            @change="handleTogglePinnedDoc"
          />
          <span>置顶</span>
        </label>

        <QnButton
          variant="ghost"
          size="sm"
          data-testid="doc-header-open-vscode-btn"
          :title="vsCodeActionTitle"
          @click="handleOpenInVsCode"
        >
          在 VS Code 中打开
        </QnButton>

        <div class="qn-doc-header__prop-anchor">
          <QnButton
            variant="ghost"
            size="sm"
            data-testid="doc-header-external-btn"
            @click="handleExternalMenuClick"
          >
            外部动作 ▾
          </QnButton>
          <QnContextMenu
            :open="externalMenuOpen"
            :x="externalMenuPos.x"
            :y="externalMenuPos.y"
            :items="externalActions.menuItems"
            @select="handleExternalMenuSelect"
            @close="externalMenuOpen = false"
          />
        </div>

        <div v-if="isMarkdown" class="qn-doc-header__prop-anchor">
          <QnButton
            variant="ghost"
            size="sm"
            data-testid="doc-header-properties-btn"
            @click="handlePropertiesClick"
          >
            属性
          </QnButton>
          <DocPropertiesPopover
            :open="propertiesOpen"
            :meta="doc.meta"
            @close="propertiesOpen = false"
          />
        </div>

        <div class="qn-doc-header__prop-anchor">
          <QnButton
            variant="ghost"
            size="sm"
            data-testid="doc-header-more-btn"
            aria-label="更多操作"
            @click="handleMoreMenuClick"
          >
            ⋯
          </QnButton>
          <QnContextMenu
            :open="moreMenuOpen"
            :x="moreMenuPos.x"
            :y="moreMenuPos.y"
            :items="moreMenuItems"
            @select="handleMoreMenuSelect"
            @close="moreMenuOpen = false"
          />
        </div>
      </div>
    </div>

    <div v-if="doc.meta.metaError" class="qn-doc-header__meta-row">
      <QnBadge tone="warning" data-testid="editor-doc-meta-error">
        Frontmatter 异常：{{ doc.meta.metaError }}
      </QnBadge>
    </div>

    <QnModalShell
      :open="externalConfirmOpen"
      title="写入 YAML Frontmatter 确认"
      max-width="sm"
      @close="cancelExternalFrontmatter"
    >
      <p class="qn-doc-header__confirm-text" data-testid="external-frontmatter-confirm-text">
        该外部文件当前不包含 YAML frontmatter，保存属性将在文件顶部写入最小 frontmatter，是否继续？
      </p>
      <template #footer>
        <QnButton variant="ghost" size="sm" @click="cancelExternalFrontmatter">取消</QnButton>
        <QnButton
          variant="primary"
          size="sm"
          data-testid="external-frontmatter-confirm-btn"
          @click="confirmExternalFrontmatter"
        >
          继续写入
        </QnButton>
      </template>
    </QnModalShell>
  </header>
</template>

<style scoped>
.qn-doc-header {
  display: flex;
  flex-direction: column;
  gap: var(--qn-space-2);
  padding-bottom: var(--qn-space-3);
  border-bottom: 1px solid var(--qn-border-subtle);
}

.qn-doc-header__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--qn-space-3);
}

.qn-doc-header__tags-spacer {
  flex: 1;
  min-width: 0;
}

.qn-doc-header__controls {
  display: flex;
  align-items: center;
  gap: var(--qn-space-2);
  flex-shrink: 0;
}

.qn-doc-header__prop-anchor {
  position: relative;
}

.qn-doc-header__meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--qn-space-2);
}

.qn-doc-header__tags {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--qn-space-1);
}

.qn-doc-header__tag-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--qn-space-1);
  padding: 2px var(--qn-space-2);
  border-radius: var(--qn-radius-full);
  background-color: var(--qn-accent-soft);
  color: var(--qn-accent);
  font-size: var(--qn-text-xs);
}

.qn-doc-header__tag-remove {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  font-size: var(--qn-text-xs);
  line-height: 1;
}

.qn-doc-header__tag-input {
  width: 88px;
  padding: 2px var(--qn-space-2);
  border: 1px dashed var(--qn-border-subtle);
  border-radius: var(--qn-radius-full);
  background: transparent;
  color: var(--qn-text-secondary);
  font-size: var(--qn-text-xs);
}

.qn-doc-header__tag-input:focus {
  outline: none;
  border-color: var(--qn-accent);
  border-style: solid;
  color: var(--qn-text-primary);
}

.qn-doc-header__confirm-text {
  margin: 0;
  font-size: var(--qn-text-sm);
  color: var(--qn-text-primary);
  line-height: 1.5;
}

.qn-doc-header__external-path {
  flex: 1;
  min-width: 0;
  font-size: var(--qn-text-xs);
  font-family: var(--qn-font-mono);
  color: var(--qn-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qn-doc-header__check-control {
  display: inline-flex;
  align-items: center;
  gap: var(--qn-space-1);
  padding: 2px var(--qn-space-1);
  border-radius: var(--qn-radius-sm);
  font-size: var(--qn-text-xs);
  color: var(--qn-text-secondary);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}

.qn-doc-header__check-control:hover {
  background-color: var(--qn-bg-hover);
  color: var(--qn-text-primary);
}

.qn-doc-header__check-control--disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.qn-doc-header__check-control input[type='checkbox'] {
  margin: 0;
  accent-color: var(--qn-accent);
  cursor: inherit;
}
</style>
