use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use quicknote_lib::application::capture::CaptureManager;
use quicknote_lib::application::library::set_library_root;
use quicknote_lib::application::notes::{
    note_check_disk_state, note_create, note_read, note_save_as, note_write,
};
use quicknote_lib::application::persistence::PersistenceManager;
use quicknote_lib::domain::capture::AppendNoteArgs;
use quicknote_lib::domain::markdown::{extract_headings, heading_to_slug};
use quicknote_lib::domain::note::{
    parse_note, CheckNoteDiskStateArgs, CreateNoteArgs, NoteDiskStateKind, NoteMeta, NoteType,
    ReadNoteArgs, SaveAsNoteArgs, WriteNoteArgs, INBOX_REL_PATH,
};
use quicknote_lib::domain::settings::SetRootArgs;
use quicknote_lib::domain::ui_state::CaptureMode;
use quicknote_lib::domain::watch::{QuickBarDraft, RecoverySnapshot};

static TEST_DIR_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Result<Self, std::io::Error> {
        let seq = TEST_DIR_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "quicknote_slug_recovery_test_{}_{}",
            std::process::id(),
            seq
        ));
        fs::create_dir_all(&path)?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn cn_headings_anchors_fixture_and_code_block_skipping() -> Result<(), Box<dyn std::error::Error>> {
    let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/vault/cn-headings-anchors.md");
    let raw = fs::read_to_string(&fixture_path)?;
    let parsed = parse_note(&raw, "cn-headings-anchors");

    let headings = extract_headings(&parsed.body);
    let slugs: Vec<(&str, u8, &str)> = headings
        .iter()
        .map(|h| (h.text.as_str(), h.level, h.slug.as_str()))
        .collect();

    assert_eq!(
        slugs,
        vec![
            ("中文标题与 Anchor 混排", 1, "中文标题与-anchor-混排"),
            ("安装 Install 指南", 2, "安装-install-指南"),
            ("安装 Install 指南", 2, "安装-install-指南-1"),
            ("API：接口说明（v2）", 2, "api接口说明v2"),
            ("搜索中文分词", 3, "搜索中文分词"),
        ]
    );

    // Verify fenced code blocks and inline markdown stripping.
    let sample = "\
# **粗体** 与 [链接文本](https://example.com)

```bash
# 这是注释不应进入大纲
## 也不应生成 slug
```

~~~python
# 同样跳过
~~~

## `inline_code` 标题
";
    let sample_headings = extract_headings(sample);
    assert_eq!(sample_headings.len(), 2);
    assert_eq!(sample_headings[0].text, "粗体 与 链接文本");
    assert_eq!(sample_headings[0].slug, "粗体-与-链接文本");
    assert_eq!(sample_headings[1].text, "inline_code 标题");
    assert_eq!(sample_headings[1].slug, "inline_code-标题");

    // Verify third duplicate gets `-2`.
    let mut seen = HashMap::new();
    assert_eq!(heading_to_slug("重复标题", &mut seen), "重复标题");
    assert_eq!(heading_to_slug("重复标题", &mut seen), "重复标题-1");
    assert_eq!(heading_to_slug("重复标题", &mut seen), "重复标题-2");

    Ok(())
}

#[test]
fn quickbar_draft_and_recovery_snapshots_lifecycle() -> Result<(), Box<dyn std::error::Error>> {
    let app_dir = TempDir::new()?;
    let vault_dir = TempDir::new()?;
    let pm = PersistenceManager::open(app_dir.path().to_path_buf())?;
    set_library_root(
        &pm,
        SetRootArgs {
            root: vault_dir.path().to_string_lossy().to_string(),
            create_if_missing: true,
        },
    )?;

    // 1. QuickBarDraft save/load/auto-clear on note_append.
    assert!(pm.load_quickbar_draft()?.is_none());
    let draft = QuickBarDraft {
        mode: CaptureMode::List,
        target_rel_path: Some("inbox.md".to_string()),
        text: "未发送的草稿内容".to_string(),
        updated_at: 1_700_000_000_000,
    };
    pm.save_quickbar_draft(&draft)?;
    assert_eq!(pm.load_quickbar_draft()?, Some(draft));

    let capture = CaptureManager::new();
    capture.note_append(
        &pm,
        AppendNoteArgs {
            target_rel_path: INBOX_REL_PATH.to_string(),
            mode: CaptureMode::List,
            content: "正式提交的捕捉内容".to_string(),
        },
        None,
    )?;
    assert!(
        pm.load_quickbar_draft()?.is_none(),
        "quickbar-draft.json should be cleared after note_append"
    );

    // 2. RecoverySnapshot save/list/auto-clear on note_write.
    let doc = note_create(
        &pm,
        CreateNoteArgs {
            title: "崩溃恢复测试".to_string(),
            dir_rel_path: "notes".to_string(),
            template_name: None,
            body: Some("# 崩溃恢复测试\n\n原始正文。\n".to_string()),
        },
    )?;

    let snap = RecoverySnapshot {
        tab_key: Some(doc.key.clone()),
        abs_path: doc.abs_path.clone(),
        rel_path: doc.rel_path.clone(),
        title: Some(doc.meta.title.clone()),
        dirty_body: "# 崩溃恢复测试\n\n未保存的脏正文。\n".to_string(),
        base_body_hash: doc.body_hash.clone(),
        draft_meta: None,
        updated_at: 1_700_000_123_000,
    };
    pm.save_recovery_snapshot(&snap)?;

    let listed = pm.list_recovery_snapshots()?;
    assert_eq!(listed, vec![snap]);

    note_write(
        &pm,
        WriteNoteArgs {
            abs_path: doc.abs_path.clone(),
            body: "# 崩溃恢复测试\n\n正式保存的正文。\n".to_string(),
            base_body_hash: doc.body_hash,
        },
    )?;

    assert!(
        pm.list_recovery_snapshots()?.is_empty(),
        "recovery snapshot should be cleared after successful note_write"
    );

    Ok(())
}

#[test]
fn external_file_disk_state_check_and_cross_restart_hot_exit_persistence(
) -> Result<(), Box<dyn std::error::Error>> {
    let app_dir = TempDir::new()?;
    let vault_dir = TempDir::new()?;
    let external_dir = TempDir::new()?;

    let ext_file = external_dir.path().join("config.ts");
    fs::write(&ext_file, "export const v = 1;\n")?;
    let ext_abs = ext_file.to_string_lossy().to_string();

    let initial_hash = {
        let pm = PersistenceManager::open(app_dir.path().to_path_buf())?;
        set_library_root(
            &pm,
            SetRootArgs {
                root: vault_dir.path().to_string_lossy().to_string(),
                create_if_missing: true,
            },
        )?;

        let ext_doc = note_read(
            &pm,
            ReadNoteArgs {
                abs_path: ext_abs.clone(),
            },
        )?;

        // 1. 外部文件未变 -> Unchanged
        let unchanged = note_check_disk_state(
            &pm,
            CheckNoteDiskStateArgs {
                abs_path: ext_abs.clone(),
                known_body_hash: ext_doc.body_hash.clone(),
            },
        )?;
        assert_eq!(unchanged.kind, NoteDiskStateKind::Unchanged);
        assert!(unchanged.new_body.is_none());

        // 2. 外部编辑器修改文件 -> Modified + 最新内容与哈希
        fs::write(&ext_file, "export const v = 2;\n")?;
        let modified = note_check_disk_state(
            &pm,
            CheckNoteDiskStateArgs {
                abs_path: ext_abs.clone(),
                known_body_hash: ext_doc.body_hash.clone(),
            },
        )?;
        assert_eq!(modified.kind, NoteDiskStateKind::Modified);
        assert_eq!(modified.new_body.as_deref(), Some("export const v = 2;\n"));
        assert!(modified.new_body_hash.is_some());

        // 3. 保存两份草稿（有物理路径草稿 + 无物理路径临时空白草稿）与主窗口几何，模拟重启
        pm.save_recovery_snapshot(&RecoverySnapshot {
            tab_key: Some(ext_doc.key.clone()),
            abs_path: ext_abs.clone(),
            rel_path: None,
            title: Some("config.ts".to_string()),
            dirty_body: "export const v = 99; // local unsaved\n".to_string(),
            base_body_hash: ext_doc.body_hash.clone(),
            draft_meta: None,
            updated_at: 1_700_000_200_000,
        })?;
        pm.save_recovery_snapshot(&RecoverySnapshot {
            tab_key: Some("draft:untitled-1".to_string()),
            abs_path: String::new(),
            rel_path: None,
            title: Some("未命名草稿".to_string()),
            dirty_body: "临时记录，无物理文件\n".to_string(),
            base_body_hash: String::new(),
            draft_meta: None,
            updated_at: 1_700_000_300_000,
        })?;
        pm.update_main_window_geometry(260, 140, 1440, 900)?;
        pm.flush_ui_state()?;

        ext_doc.body_hash
    };

    // 模拟进程重启：重新打开 PersistenceManager
    let reopened = PersistenceManager::open(app_dir.path().to_path_buf())?;
    let ui = reopened.ui_state_get()?;
    assert_eq!(ui.windows.main.x, 260);
    assert_eq!(ui.windows.main.y, 140);
    assert_eq!(ui.windows.main.width, 1440);
    assert_eq!(ui.windows.main.height, 900);

    let snapshots = reopened.list_recovery_snapshots()?;
    assert_eq!(snapshots.len(), 2);
    assert_eq!(snapshots[0].tab_key.as_deref(), Some("draft:untitled-1"));
    assert_eq!(snapshots[0].dirty_body, "临时记录，无物理文件\n");
    assert_eq!(snapshots[1].abs_path, ext_abs);
    assert_eq!(snapshots[1].base_body_hash, initial_hash);

    // 4. 外部删除文件 -> Deleted
    fs::remove_file(&ext_file)?;
    let deleted = note_check_disk_state(
        &reopened,
        CheckNoteDiskStateArgs {
            abs_path: ext_abs,
            known_body_hash: initial_hash,
        },
    )?;
    assert_eq!(deleted.kind, NoteDiskStateKind::Deleted);

    Ok(())
}

#[test]
fn note_save_as_persists_untitled_draft_with_meta_indexes_vault_and_clears_recovery(
) -> Result<(), Box<dyn std::error::Error>> {
    let app_dir = TempDir::new()?;
    let vault_dir = TempDir::new()?;
    let external_dir = TempDir::new()?;

    let pm = PersistenceManager::open(app_dir.path().to_path_buf())?;
    set_library_root(
        &pm,
        SetRootArgs {
            root: vault_dir.path().to_string_lossy().to_string(),
            create_if_missing: true,
        },
    )?;

    let draft_key = "draft:untitled-save-as-1";
    let draft_meta = NoteMeta {
        id: None,
        title: "空白草稿转正".to_string(),
        doc_type: NoteType::Doc,
        tags: vec!["scratch".to_string(), "idea".to_string()],
        open_dir: Some("/tmp/project".to_string()),
        ..NoteMeta::default()
    };
    pm.save_recovery_snapshot(&RecoverySnapshot {
        tab_key: Some(draft_key.to_string()),
        abs_path: String::new(),
        rel_path: None,
        title: Some("空白草稿转正".to_string()),
        dirty_body: "# 空白草稿转正\n\n待保存的正文。\n".to_string(),
        base_body_hash: String::new(),
        draft_meta: Some(draft_meta.clone()),
        updated_at: 1_700_000_500_000,
    })?;

    // 1. 保存到笔记库内 -> 自动生成 ULID、写入 Frontmatter、建立索引并清除原草稿快照
    let target_in_vault = vault_dir.path().join("notes").join("空白草稿转正.md");
    let saved = note_save_as(
        &pm,
        SaveAsNoteArgs {
            abs_path: target_in_vault.to_string_lossy().to_string(),
            body: "# 空白草稿转正\n\n待保存的正文。\n".to_string(),
            meta: Some(draft_meta),
            clear_recovery_key: Some(draft_key.to_string()),
        },
    )?;

    assert!(saved.is_library);
    assert_eq!(saved.rel_path.as_deref(), Some("notes/空白草稿转正.md"));
    assert!(saved.meta.id.is_some());
    assert_eq!(saved.meta.doc_type, NoteType::Doc);
    assert_eq!(saved.meta.tags, vec!["scratch", "idea"]);
    assert_eq!(saved.meta.open_dir.as_deref(), Some("/tmp/project"));
    assert!(pm.list_recovery_snapshots()?.is_empty());

    // 2. 无自定义元数据的纯正文保存到库外 -> 不强加 Frontmatter
    let external_target = external_dir.path().join("plain.md");
    let ext_saved = note_save_as(
        &pm,
        SaveAsNoteArgs {
            abs_path: external_target.to_string_lossy().to_string(),
            body: "# 纯外部笔记\n\n无 frontmatter。\n".to_string(),
            meta: Some(NoteMeta::default()),
            clear_recovery_key: None,
        },
    )?;
    assert!(!ext_saved.is_library);
    let raw_ext = fs::read_to_string(&external_target)?;
    assert!(raw_ext.starts_with("# 纯外部笔记"));

    Ok(())
}
