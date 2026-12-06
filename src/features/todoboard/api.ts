import type { TodoBoardGroup } from '@/bindings/types';
import { notesCollectTodos } from '@/lib/ipc/commands';

export const DEFAULT_TODO_HEADINGS = ['待办', '待开发', '待处理'];
const HEADINGS_STORAGE_KEY = 'qn.todoBoard.headings';
const SHOW_DONE_STORAGE_KEY = 'qn.todoBoard.showDone';

export function parseHeadingList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、\n]/)) {
    const name = part.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      out.push(name);
    }
  }
  return out;
}

export function loadHeadingList(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(HEADINGS_STORAGE_KEY);
    const parsed = raw ? parseHeadingList(raw) : [];
    return parsed.length > 0 ? parsed : [...DEFAULT_TODO_HEADINGS];
  } catch {
    return [...DEFAULT_TODO_HEADINGS];
  }
}

export function saveHeadingList(headings: string[]): void {
  try {
    globalThis.localStorage?.setItem(HEADINGS_STORAGE_KEY, headings.join(','));
  } catch {
    // 存储不可用时仅本次会话生效
  }
}

export function loadShowDone(): boolean {
  try {
    return globalThis.localStorage?.getItem(SHOW_DONE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveShowDone(value: boolean): void {
  try {
    globalThis.localStorage?.setItem(SHOW_DONE_STORAGE_KEY, value ? '1' : '0');
  } catch {
    // ignore
  }
}

export async function fetchTodoGroups(headings: string[]): Promise<TodoBoardGroup[]> {
  return notesCollectTodos({ headings });
}

/** 按显示开关过滤已完成项，并丢弃因此变空的分组。 */
export function filterTodoGroups(groups: TodoBoardGroup[], showDone: boolean): TodoBoardGroup[] {
  if (showDone) {
    return groups;
  }
  return groups
    .map((group) => ({ ...group, items: group.items.filter((item) => !item.checked) }))
    .filter((group) => group.items.length > 0);
}

/** 取相对路径所在的顶层目录作为项目名；根目录文档归入「根目录」。 */
export function projectLabelOf(relPath: string): string {
  const idx = relPath.indexOf('/');
  return idx > 0 ? relPath.slice(0, idx) : '根目录';
}
