import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type {
  ExternalActionId,
  ExternalActionState,
  NoteDoc,
  RunExternalArgs,
} from '@/bindings/types';
import type { ContextMenuEntry } from '@/components/QnContextMenu.vue';
import { useNotesStore } from '@/features/notes';
import { isAppError } from '@/lib/ipc/commands';
import { pushStatusNotice, pushToastNotice, useNotificationStore } from '@/lib/notifications';
import { extractEditorErrorMessage, resolveExternalActions, runExternalAction } from './api';
import { deriveTabTitle } from './core/tabModel';
import { useEditorTabsStore } from './store';

const UNSAVED_CONFIRM_EXTERNAL_ACTION_IDS = new Set<ExternalActionId>([
  'external.vscode',
  'external.sublime',
  'external.workspace',
  'external.default',
]);

export interface PendingExternalUnsavedConfirm {
  actionId: ExternalActionId;
  actionTitle: string;
  tabKey: string;
  tabTitle: string;
  options?: {
    overrideStates?: readonly ExternalActionState[];
    pinned?: boolean;
    targetTabKey?: string;
  };
}

export interface ExternalActionSpec {
  id: ExternalActionId;
  title: string;
  shortcutLabel?: string;
  pathMode: 'file' | 'dir';
}

export const EXTERNAL_ACTION_SPECS: readonly ExternalActionSpec[] = [
  { id: 'external.reveal', title: '在访达中显示', shortcutLabel: '⇧⌘O', pathMode: 'file' },
  { id: 'external.terminal', title: '在外部终端中打开', shortcutLabel: '⌥⌘T', pathMode: 'dir' },
  { id: 'external.vscode', title: '在 VS Code 中打开', pathMode: 'dir' },
  { id: 'external.sublime', title: '在 Sublime Text 中打开', pathMode: 'dir' },
  { id: 'external.workspace', title: '在外部编辑器打开工作区', pathMode: 'file' },
  { id: 'external.default', title: '使用系统默认应用打开', pathMode: 'file' },
  { id: 'external.copyPath', title: '复制文件路径', pathMode: 'file' },
  { id: 'external.pin', title: '固定 / 取消固定常用文件', pathMode: 'file' },
];

const EXTERNAL_SPEC_MAP = new Map<ExternalActionId, ExternalActionSpec>(
  EXTERNAL_ACTION_SPECS.map((spec) => [spec.id, spec]),
);

export interface ExternalActionFeedback {
  tone: 'success' | 'warning' | 'danger';
  message: string;
}

export function formatExternalActionError(
  error: unknown,
  fallback = '执行外部动作失败',
): ExternalActionFeedback {
  if (isAppError(error)) {
    const detailSuffix = error.detail ? `（${error.detail}）` : '';
    if (error.code === 'workspaceDirMissing') {
      return {
        tone: 'warning',
        message: error.message
          ? `未配置工作区：${error.message}${detailSuffix}`
          : `当前文档未配置关联工作区，请在文档属性或目录 .quicknote.yaml 中配置后再试${detailSuffix}`,
      };
    }
    if (error.code === 'notFound') {
      return {
        tone: 'warning',
        message: error.message
          ? `目标路径不存在：${error.message}${detailSuffix}`
          : `目标路径不存在，请检查文件或工作区目录是否已移动或删除${detailSuffix}`,
      };
    }
    if (error.code === 'externalAppMissing') {
      return {
        tone: 'warning',
        message: extractEditorErrorMessage(error, '未找到对应的外部应用，请在设置中检查应用配置'),
      };
    }
    if (error.code === 'permissionDenied') {
      return {
        tone: 'danger',
        message: extractEditorErrorMessage(error, '无权限访问目标路径'),
      };
    }
  }
  return {
    tone: 'danger',
    message: extractEditorErrorMessage(error, fallback),
  };
}

export function isExternalActionId(id: string): id is ExternalActionId {
  return EXTERNAL_SPEC_MAP.has(id as ExternalActionId);
}

export function buildExternalRunArgs(
  id: ExternalActionId,
  state: ExternalActionState,
): RunExternalArgs {
  const spec = EXTERNAL_SPEC_MAP.get(id);
  if (spec?.pathMode === 'dir') {
    return {
      id,
      absPath: null,
      dirPath: state.resolvedPath,
    };
  }
  return {
    id,
    absPath: state.resolvedPath,
    dirPath: null,
  };
}

export function buildExternalContextMenuItems(
  actionStates: readonly ExternalActionState[],
): ContextMenuEntry[] {
  const stateMap = new Map<ExternalActionId, ExternalActionState>(
    actionStates.map((item) => [item.id, item]),
  );

  return EXTERNAL_ACTION_SPECS.map((spec) => {
    const state = stateMap.get(spec.id);
    const enabled = Boolean(state?.enabled && state?.resolvedPath);
    return {
      type: 'item',
      id: spec.id,
      title: spec.title,
      shortcutLabel: spec.shortcutLabel,
      disabled: !enabled,
      disabledReason: enabled ? null : (state?.disabledReason ?? '当前文档不可用'),
    };
  });
}

export function appendExternalContextMenuItems(
  baseEntries: readonly ContextMenuEntry[],
  actionStates: readonly ExternalActionState[],
  separatorId = 'ctx-ext-sep',
): ContextMenuEntry[] {
  const entries = [...baseEntries];
  if (actionStates.length > 0) {
    if (entries.length > 0) {
      entries.push({ type: 'separator', id: separatorId });
    }
    entries.push(...buildExternalContextMenuItems(actionStates));
  }
  return entries;
}

export const useExternalActions = defineStore('externalActions', () => {
  const states = ref<ExternalActionState[]>([]);
  const resolvedAbsPath = ref<string | null>(null);
  const loading = ref<boolean>(false);
  const feedback = ref<ExternalActionFeedback | null>(null);
  const pendingUnsavedConfirm = ref<PendingExternalUnsavedConfirm | null>(null);

  let resolveSeq = 0;

  function emitFeedback(
    next: ExternalActionFeedback,
    channel: 'status' | 'toast' = 'status',
    title?: string,
  ): void {
    feedback.value = next;
    if (channel === 'toast') {
      pushToastNotice({
        tone: next.tone,
        title,
        message: next.message,
      });
    } else {
      pushStatusNotice({
        tone: next.tone,
        message: next.message,
      });
    }
  }

  const stateMap = computed(() => {
    const map = new Map<ExternalActionId, ExternalActionState>();
    for (const item of states.value) {
      map.set(item.id, item);
    }
    return map;
  });

  const menuItems = computed<ContextMenuEntry[]>(() => buildExternalContextMenuItems(states.value));

  function isActionEnabled(id: ExternalActionId): boolean {
    const state = stateMap.value.get(id);
    return Boolean(state?.enabled && state?.resolvedPath);
  }

  function getDisabledReason(id: ExternalActionId): string | null {
    const state = stateMap.value.get(id);
    if (!state || state.enabled) {
      return null;
    }
    return state.disabledReason;
  }

  function getResolvedPath(id: ExternalActionId): string | null {
    return stateMap.value.get(id)?.resolvedPath ?? null;
  }

  async function refreshForDoc(
    doc: Pick<NoteDoc, 'absPath' | 'meta'> | null,
  ): Promise<ExternalActionState[]> {
    const reqSeq = ++resolveSeq;
    if (!doc?.absPath) {
      states.value = [];
      resolvedAbsPath.value = null;
      loading.value = false;
      return [];
    }

    loading.value = true;
    try {
      const nextStates = await resolveExternalActions({
        absPath: doc.absPath,
        commandId: null,
      });
      if (reqSeq !== resolveSeq) {
        return states.value;
      }
      states.value = nextStates;
      resolvedAbsPath.value = doc.absPath;
      return nextStates;
    } catch (error) {
      if (reqSeq !== resolveSeq) {
        return states.value;
      }
      states.value = [];
      const parsed = formatExternalActionError(error, '解析外部动作状态失败');
      emitFeedback(parsed, parsed.tone === 'danger' ? 'toast' : 'status', '外部动作解析失败');
      return [];
    } finally {
      if (reqSeq === resolveSeq) {
        loading.value = false;
      }
    }
  }

  async function resolveForTarget(target: {
    absPath: string | null;
  }): Promise<ExternalActionState[]> {
    if (!target.absPath) {
      return [];
    }
    return resolveExternalActions({
      absPath: target.absPath,
      commandId: null,
    });
  }

  function findDirtyTargetTabForExternalAction(
    id: ExternalActionId,
    state: ExternalActionState,
    targetTabKey?: string,
  ): { key: string; title: string } | null {
    if (!UNSAVED_CONFIRM_EXTERNAL_ACTION_IDS.has(id)) {
      return null;
    }
    try {
      const tabsStore = useEditorTabsStore();
      if (targetTabKey) {
        const byKey = tabsStore.tabs.find((tab) => tab.key === targetTabKey);
        if (byKey && byKey.isDirty) {
          return { key: byKey.key, title: deriveTabTitle(byKey) };
        }
        return null;
      }
      if (state.resolvedPath) {
        const byPath = tabsStore.tabs.find(
          (tab) => tab.absPath === state.resolvedPath && tab.isDirty,
        );
        if (byPath) {
          return { key: byPath.key, title: deriveTabTitle(byPath) };
        }
      }
      const active = tabsStore.activeTab;
      if (active && active.isDirty) {
        return { key: active.key, title: deriveTabTitle(active) };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function executeAction(
    id: ExternalActionId,
    options?: {
      overrideStates?: readonly ExternalActionState[];
      pinned?: boolean;
      targetTabKey?: string;
      skipUnsavedConfirm?: boolean;
    },
  ): Promise<boolean> {
    const targetList = options?.overrideStates ?? states.value;
    const state = targetList.find((item) => item.id === id);

    if (!state || !state.enabled || !state.resolvedPath) {
      emitFeedback(
        {
          tone: 'warning',
          message: state?.disabledReason ?? '当前文档未配置工作区或目标路径不存在',
        },
        'status',
      );
      return false;
    }

    if (!options?.skipUnsavedConfirm) {
      const dirtyTarget = findDirtyTargetTabForExternalAction(id, state, options?.targetTabKey);
      if (dirtyTarget) {
        const spec = EXTERNAL_SPEC_MAP.get(id);
        pendingUnsavedConfirm.value = {
          actionId: id,
          actionTitle: spec?.title ?? '外部打开',
          tabKey: dirtyTarget.key,
          tabTitle: dirtyTarget.title,
          options: {
            overrideStates: options?.overrideStates,
            pinned: options?.pinned,
            targetTabKey: options?.targetTabKey,
          },
        };
        return false;
      }
    }

    try {
      await runExternalAction(buildExternalRunArgs(id, state));
      if (id === 'external.copyPath') {
        emitFeedback({ tone: 'success', message: '已复制文件路径' }, 'status');
      } else if (id === 'external.pin') {
        let wasPinned = options?.pinned;
        try {
          const tabsStore = useEditorTabsStore();
          if (wasPinned === undefined) {
            const matchedTab = tabsStore.tabs.find((tab) => tab.absPath === state.resolvedPath);
            wasPinned = matchedTab?.doc?.meta.pinned ?? false;
          }
          const nextPinned = !wasPinned;
          for (const tab of tabsStore.tabs) {
            if (tab.absPath === state.resolvedPath && tab.doc) {
              tab.doc = {
                ...tab.doc,
                meta: {
                  ...tab.doc.meta,
                  pinned: nextPinned,
                },
              };
            }
          }
          emitFeedback(
            {
              tone: 'success',
              message: nextPinned ? '已固定到常用文件' : '已取消固定常用文件',
            },
            'status',
          );
        } catch {
          const nextPinned = !wasPinned;
          emitFeedback(
            {
              tone: 'success',
              message: nextPinned ? '已固定到常用文件' : '已取消固定常用文件',
            },
            'status',
          );
        }
        try {
          const notesStore = useNotesStore();
          void notesStore.refreshPinnedExternalFiles();
        } catch {
          // 独立单元测试环境容错
        }
      } else {
        const spec = EXTERNAL_SPEC_MAP.get(id);
        emitFeedback(
          {
            tone: 'success',
            message: spec ? `已执行：${spec.title}` : '外部动作已执行',
          },
          'status',
        );
      }
      return true;
    } catch (error) {
      const parsed = formatExternalActionError(error, '执行外部动作失败');
      emitFeedback(parsed, 'toast', '外部动作失败');
      return false;
    }
  }

  function cancelUnsavedConfirm(): void {
    pendingUnsavedConfirm.value = null;
  }

  async function confirmUnsavedSaveAndRun(): Promise<boolean> {
    const pending = pendingUnsavedConfirm.value;
    if (!pending) {
      return false;
    }
    pendingUnsavedConfirm.value = null;
    try {
      const tabsStore = useEditorTabsStore();
      const tab = tabsStore.tabs.find((item) => item.key === pending.tabKey);
      if (tab) {
        if (tab.conflictState !== null) {
          if (tab.conflictState.kind === 'modified' && tab.conflictState.bannerDismissed) {
            tabsStore.reopenConflictBanner(tab.key);
          }
          await tabsStore.activateTab(tab.key);
          return false;
        }
        const saved = await tabsStore.saveTab(tab.key);
        if (!saved) {
          await tabsStore.activateTab(tab.key);
          return false;
        }
      }
    } catch {
      return false;
    }
    return await executeAction(pending.actionId, {
      ...pending.options,
      skipUnsavedConfirm: true,
    });
  }

  async function confirmUnsavedRunWithoutSave(): Promise<boolean> {
    const pending = pendingUnsavedConfirm.value;
    if (!pending) {
      return false;
    }
    pendingUnsavedConfirm.value = null;
    return await executeAction(pending.actionId, {
      ...pending.options,
      skipUnsavedConfirm: true,
    });
  }

  function clearFeedback(): void {
    feedback.value = null;
    try {
      useNotificationStore().clearStatus();
    } catch {
      // 独立单元测试环境容错
    }
  }

  return {
    states,
    resolvedAbsPath,
    loading,
    feedback,
    pendingUnsavedConfirm,
    menuItems,
    isActionEnabled,
    getDisabledReason,
    getResolvedPath,
    refreshForDoc,
    resolveForTarget,
    executeAction,
    confirmUnsavedSaveAndRun,
    confirmUnsavedRunWithoutSave,
    cancelUnsavedConfirm,
    clearFeedback,
  };
});
