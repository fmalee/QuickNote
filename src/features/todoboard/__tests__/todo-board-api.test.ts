import { describe, expect, it } from 'vitest';
import type { TodoBoardGroup } from '@/bindings/types';
import { filterTodoGroups, parseHeadingList, projectLabelOf } from '../api';

const groups: TodoBoardGroup[] = [
  {
    relPath: 'A/plan.md',
    absPath: '/lib/A/plan.md',
    title: 'plan',
    items: [
      { line: 3, checked: false, text: '做事', heading: '待办' },
      { line: 4, checked: true, text: '做完', heading: '待办' },
    ],
  },
  {
    relPath: 'done.md',
    absPath: '/lib/done.md',
    title: 'done',
    items: [{ line: 2, checked: true, text: '全完成', heading: '待办' }],
  },
];

describe('todo board api helpers', () => {
  it('parses heading list with mixed separators and dedupes case-insensitively', () => {
    expect(parseHeadingList('待办、待开发, TODO，todo\n 待办 ')).toEqual([
      '待办',
      '待开发',
      'TODO',
    ]);
    expect(parseHeadingList('  ')).toEqual([]);
  });

  it('hides done items and drops emptied groups unless showDone', () => {
    const hidden = filterTodoGroups(groups, false);
    expect(hidden).toHaveLength(1);
    expect(hidden[0]?.items.map((i) => i.text)).toEqual(['做事']);
    expect(filterTodoGroups(groups, true)).toHaveLength(2);
  });

  it('labels project by top-level directory', () => {
    expect(projectLabelOf('A/sub/x.md')).toBe('A');
    expect(projectLabelOf('x.md')).toBe('根目录');
  });
});
