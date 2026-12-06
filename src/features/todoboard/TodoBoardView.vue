<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { TodoBoardGroup, TodoBoardItem } from '@/bindings/types';
import { QnButton } from '@/components';
import { useEditorTabsStore } from '@/features/editor';
import {
  fetchTodoGroups,
  filterTodoGroups,
  loadHeadingList,
  loadShowDone,
  parseHeadingList,
  projectLabelOf,
  saveHeadingList,
  saveShowDone,
} from './api';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const editorTabsStore = useEditorTabsStore();

const headingsInput = ref(loadHeadingList().join('、'));
const showDone = ref(loadShowDone());
const groups = ref<TodoBoardGroup[]>([]);
const loading = ref(false);
const errorMessage = ref<string | null>(null);
let requestSeq = 0;

const visibleGroups = computed(() => filterTodoGroups(groups.value, showDone.value));

const projects = computed(() => {
  const map = new Map<string, TodoBoardGroup[]>();
  for (const group of visibleGroups.value) {
    const label = projectLabelOf(group.relPath);
    const list = map.get(label) ?? [];
    list.push(group);
    map.set(label, list);
  }
  return Array.from(map, ([label, items]) => ({ label, groups: items }));
});

const totalCount = computed(() =>
  visibleGroups.value.reduce((sum, group) => sum + group.items.length, 0),
);

async function refresh(): Promise<void> {
  const headings = parseHeadingList(headingsInput.value);
  if (headings.length === 0) {
    groups.value = [];
    return;
  }
  saveHeadingList(headings);
  const seq = ++requestSeq;
  loading.value = true;
  errorMessage.value = null;
  try {
    const result = await fetchTodoGroups(headings);
    if (seq === requestSeq) {
      groups.value = result;
    }
  } catch (error) {
    if (seq === requestSeq) {
      errorMessage.value = error instanceof Error ? error.message : '读取待办失败';
    }
  } finally {
    if (seq === requestSeq) {
      loading.value = false;
    }
  }
}

function handleShowDoneChange(): void {
  saveShowDone(showDone.value);
}

async function openItem(group: TodoBoardGroup, item: TodoBoardItem): Promise<void> {
  emit('close');
  await editorTabsStore.openNoteByAbsPath(group.absPath, {
    preview: false,
    line: item.line,
  });
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      void refresh();
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="qn-todo-board" data-testid="todo-board">
    <div class="qn-todo-board__toolbar">
      <label class="qn-todo-board__field">
        <span class="qn-todo-board__label">标题</span>
        <input
          v-model="headingsInput"
          class="qn-todo-board__input"
          type="text"
          placeholder="待办、待开发、待处理"
          data-testid="todo-board-headings"
          @keydown.enter.prevent="refresh"
          @blur="refresh"
        />
      </label>
      <label class="qn-todo-board__check">
        <input v-model="showDone" type="checkbox" @change="handleShowDoneChange" />
        显示已完成
      </label>
      <QnButton variant="ghost" size="sm" :disabled="loading" @click="refresh">刷新</QnButton>
      <span class="qn-todo-board__count" data-testid="todo-board-count"> {{ totalCount }} 项 </span>
    </div>

    <div v-if="errorMessage" class="qn-todo-board__state">{{ errorMessage }}</div>
    <div v-else-if="loading && groups.length === 0" class="qn-todo-board__state">正在汇总待办…</div>
    <div v-else-if="projects.length === 0" class="qn-todo-board__state" data-testid="todo-empty">
      没有找到待处理事项
    </div>

    <div v-else class="qn-todo-board__list">
      <section v-for="project in projects" :key="project.label" class="qn-todo-board__project">
        <h3 class="qn-todo-board__project-title">{{ project.label }}</h3>
        <div v-for="group in project.groups" :key="group.relPath" class="qn-todo-board__doc">
          <div class="qn-todo-board__doc-title" :title="group.relPath">{{ group.title }}</div>
          <button
            v-for="item in group.items"
            :key="`${group.relPath}:${item.line}`"
            type="button"
            :class="['qn-todo-board__item', { 'is-done': item.checked }]"
            :data-testid="`todo-item-${group.relPath}:${item.line}`"
            @click="openItem(group, item)"
          >
            <span class="qn-todo-board__box" aria-hidden="true">{{
              item.checked ? '☑' : '☐'
            }}</span>
            <span class="qn-todo-board__text">{{ item.text }}</span>
            <span class="qn-todo-board__heading">{{ item.heading }}</span>
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.qn-todo-board {
  display: flex;
  flex-direction: column;
  gap: var(--qn-space-3);
  min-height: 240px;
  max-height: 65vh;
}

.qn-todo-board__toolbar {
  display: flex;
  align-items: center;
  gap: var(--qn-space-3);
  flex-wrap: wrap;
}

.qn-todo-board__field {
  display: flex;
  align-items: center;
  gap: var(--qn-space-2);
  flex: 1 1 220px;
}

.qn-todo-board__label,
.qn-todo-board__count {
  color: var(--qn-text-muted);
  font-size: var(--qn-text-xs);
  white-space: nowrap;
}

.qn-todo-board__input {
  flex: 1;
  min-width: 0;
  padding: var(--qn-space-1) var(--qn-space-2);
  border: 1px solid var(--qn-border-subtle);
  border-radius: var(--qn-radius-sm);
  background: var(--qn-bg-base);
  color: var(--qn-text-primary);
  font-family: inherit;
  font-size: var(--qn-text-sm);
}

.qn-todo-board__check {
  display: inline-flex;
  align-items: center;
  gap: var(--qn-space-1);
  color: var(--qn-text-secondary);
  font-size: var(--qn-text-sm);
  white-space: nowrap;
}

.qn-todo-board__state {
  padding: var(--qn-space-6) 0;
  text-align: center;
  color: var(--qn-text-muted);
  font-size: var(--qn-text-sm);
}

.qn-todo-board__list {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--qn-space-4);
}

.qn-todo-board__project-title {
  margin: 0 0 var(--qn-space-2);
  padding-bottom: var(--qn-space-1);
  border-bottom: 1px solid var(--qn-border-subtle);
  color: var(--qn-text-primary);
  font-size: var(--qn-text-md);
  font-weight: 600;
}

.qn-todo-board__doc {
  margin-bottom: var(--qn-space-2);
}

.qn-todo-board__doc-title {
  padding: var(--qn-space-1) 0;
  color: var(--qn-text-muted);
  font-size: var(--qn-text-xs);
}

.qn-todo-board__item {
  display: flex;
  align-items: baseline;
  gap: var(--qn-space-2);
  width: 100%;
  padding: var(--qn-space-1) var(--qn-space-2);
  border: none;
  border-radius: var(--qn-radius-sm);
  background: transparent;
  color: var(--qn-text-primary);
  font-family: inherit;
  font-size: var(--qn-text-sm);
  text-align: left;
  cursor: pointer;
}

.qn-todo-board__item:hover {
  background-color: var(--qn-bg-hover);
}

.qn-todo-board__item.is-done .qn-todo-board__text {
  color: var(--qn-text-muted);
  text-decoration: line-through;
}

.qn-todo-board__box {
  flex: 0 0 auto;
  color: var(--qn-accent);
}

.qn-todo-board__text {
  flex: 1;
  min-width: 0;
}

.qn-todo-board__heading {
  flex: 0 0 auto;
  color: var(--qn-text-muted);
  font-size: var(--qn-text-xs);
}
</style>
