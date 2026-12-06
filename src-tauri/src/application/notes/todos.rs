use std::fs;

use crate::application::persistence::PersistenceManager;
use crate::domain::error::AppError;
use crate::domain::markdown::extract_todo_items;
use crate::domain::note::{parse_note, CollectTodosArgs, TodoBoardGroup, TodoBoardItem};
use crate::infra::sqlite::list_all_indexed_notes;

use super::require_library_root;

/// Aggregates checkbox tasks under the configured headings across all non-archived library notes.
///
/// Read-only: never rewrites user files. Unreadable files are skipped silently.
pub fn notes_collect_todos(
    pm: &PersistenceManager,
    args: CollectTodosArgs,
) -> Result<Vec<TodoBoardGroup>, AppError> {
    let root = require_library_root(pm)?;
    let rows = pm.with_db(list_all_indexed_notes)?;
    let mut groups = Vec::new();

    for row in rows {
        if row.archived || row.rel_path.starts_with("_templates/") {
            continue;
        }
        let abs_path = root.join(&row.rel_path);
        let Ok(raw) = fs::read_to_string(&abs_path) else {
            continue;
        };
        let stem = abs_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("untitled");
        let parsed = parse_note(&raw, stem);
        let items: Vec<TodoBoardItem> = extract_todo_items(&parsed.body, &args.headings)
            .into_iter()
            .map(|it| TodoBoardItem {
                line: it.line,
                checked: it.checked,
                text: it.text,
                heading: it.heading,
            })
            .collect();
        if items.is_empty() {
            continue;
        }
        groups.push(TodoBoardGroup {
            rel_path: row.rel_path.clone(),
            abs_path: abs_path.to_string_lossy().to_string(),
            title: row.title.clone(),
            items,
        });
    }

    groups.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(groups)
}
