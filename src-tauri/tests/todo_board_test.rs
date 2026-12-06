use std::fs;
use std::path::{Path, PathBuf};

use quicknote_lib::application::index::index_rebuild;
use quicknote_lib::application::library::set_library_root;
use quicknote_lib::application::notes::notes_collect_todos;
use quicknote_lib::application::persistence::PersistenceManager;
use quicknote_lib::domain::markdown::extract_todo_items;
use quicknote_lib::domain::note::CollectTodosArgs;
use quicknote_lib::domain::settings::SetRootArgs;

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

#[test]
fn extracts_tasks_only_under_matching_headings_until_same_level_heading() {
    let body = "# 项目\n\n## 待办\n\n- [ ] 写文档\n- [x] 修 bug\n  - [ ] 子任务\n普通文字\n### 细分\n- [ ] 深层任务\n\n## 其他\n- [ ] 不应出现\n";
    let items = extract_todo_items(body, &names(&["待办"]));
    let texts: Vec<_> = items.iter().map(|i| i.text.as_str()).collect();
    assert_eq!(texts, vec!["写文档", "修 bug", "子任务", "深层任务"]);
    assert!(!items[0].checked);
    assert!(items[1].checked);
    assert_eq!(items[0].line, 5);
    assert_eq!(items[3].line, 10);
}

#[test]
fn heading_match_is_case_insensitive_and_skips_code_fences() {
    let body = "## TODO\n```\n- [ ] 代码里的\n```\n- [ ] 真任务\n";
    let items = extract_todo_items(body, &names(&["todo"]));
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].text, "真任务");
    assert!(extract_todo_items(body, &[]).is_empty());
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "quicknote_todo_board_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn collects_todos_across_library_with_frontmatter_offset_lines() {
    let app = TempDir::new("app");
    let lib = TempDir::new("lib");
    fs::create_dir_all(lib.path().join("项目A")).expect("mkdir");
    fs::write(
        lib.path().join("项目A/计划.md"),
        "---\ntitle: 计划\n---\n# 计划\n\n## 待开发\n- [ ] 功能一\n- [x] 功能二\n",
    )
    .expect("write a");
    fs::write(
        lib.path().join("无待办.md"),
        "# 无\n\n- [ ] 不在待办标题下\n",
    )
    .expect("write b");

    let pm = PersistenceManager::open(app.path().to_path_buf()).expect("pm");
    set_library_root(
        &pm,
        SetRootArgs {
            root: lib.path().to_string_lossy().to_string(),
            create_if_missing: true,
        },
    )
    .expect("set root");
    index_rebuild(&pm, None).expect("index");

    let groups = notes_collect_todos(
        &pm,
        CollectTodosArgs {
            headings: names(&["待办", "待开发"]),
        },
    )
    .expect("collect");

    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].rel_path, "项目A/计划.md");
    assert_eq!(groups[0].items.len(), 2);
    // line 为剥离 frontmatter 后正文的 1-based 行号：# 计划(1) 空(2) ## 待开发(3) 功能一(4)
    assert_eq!(groups[0].items[0].line, 4);
    assert_eq!(groups[0].items[0].text, "功能一");
    assert!(groups[0].items[1].checked);
}
