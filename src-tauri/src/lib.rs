use std::sync::{Arc, OnceLock};

use tauri::menu::{
    CheckMenuItem, CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem,
    SubmenuBuilder,
};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Listener, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::application::capture::CaptureManager;
use crate::application::hotkey::HotkeyManager;
use crate::application::open_files::PendingOpenFilesQueue;
use crate::application::persistence::PersistenceManager;
use crate::application::terminal::{TauriTerminalEventSink, TerminalManager};
use crate::application::window::{MainWindowLayoutMode, WindowManager};
use crate::domain::settings::WindowMode;
use crate::domain::window::{HideReason, WindowState};
use crate::infra::external_open::{ExternalLauncher, MacosExternalLauncher};
use crate::infra::macos::{NativeWindowBridge, NoopNativeBridge};
use crate::infra::settings_watch::SettingsWatcher;
use crate::infra::vault_watch::VaultWatcher;

pub mod application;
pub mod bindings;
pub mod commands;
pub mod domain;
pub mod infra;

static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// C callback invoked by Carbon `RegisterEventHotKey` when the global hotkey fires.
pub extern "C" fn on_hotkey_pressed() {
    if let Some(app) = GLOBAL_APP_HANDLE.get() {
        if let Some(hm) = app.try_state::<Arc<HotkeyManager>>() {
            if let Err(err) = hm.mark_hotkey_triggered() {
                eprintln!("[hotkey] mark_hotkey_triggered failed: code={:?}", err.code);
            }
        }
        let wm = app.state::<Arc<WindowManager>>();
        if let Err(err) = wm.toggle_quick_bar(app) {
            eprintln!("[hotkey] toggle_quick_bar failed: code={:?}", err.code);
        }
    }
}

extern "C" fn on_quick_bar_esc() {
    if let Some(app) = GLOBAL_APP_HANDLE.get() {
        let wm = app.state::<Arc<WindowManager>>();
        if let Err(err) = wm.hide_quick_bar(app, HideReason::Esc) {
            eprintln!("[quickbar] hide_quick_bar(esc) failed: code={:?}", err.code);
        }
    }
}

extern "C" fn on_quick_bar_resign() {
    if let Some(app) = GLOBAL_APP_HANDLE.get() {
        let wm = app.state::<Arc<WindowManager>>();
        let pm = app.state::<Arc<PersistenceManager>>();
        if let Err(err) = wm.on_quick_bar_lost_focus(app, &pm) {
            eprintln!("[quickbar] focus_lost hide failed: code={:?}", err.code);
        }
    }
}

extern "C" fn on_space_changed() {
    if let Some(app) = GLOBAL_APP_HANDLE.get() {
        let wm = app.state::<Arc<WindowManager>>();
        if wm.is_quick_bar_visible().unwrap_or(false) {
            if let Err(err) = wm.hide_quick_bar(app, HideReason::SpaceChanged) {
                eprintln!(
                    "[quickbar] hide_quick_bar(space_changed) failed: code={:?}",
                    err.code
                );
            }
        }
    }
}

fn create_native_bridge() -> Arc<dyn NativeWindowBridge> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(crate::infra::macos::darwin::MacosNativeBridge)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(NoopNativeBridge)
    }
}

#[allow(dead_code)]
fn noop_bridge() -> Arc<dyn NativeWindowBridge> {
    Arc::new(NoopNativeBridge)
}

struct BuiltAppMenu {
    menu: Menu<tauri::Wry>,
    pin_quick_bar_item: CheckMenuItem<tauri::Wry>,
    show_tab_close_button_item: CheckMenuItem<tauri::Wry>,
    theme_system_item: CheckMenuItem<tauri::Wry>,
    theme_light_item: CheckMenuItem<tauri::Wry>,
    theme_dark_item: CheckMenuItem<tauri::Wry>,
}

fn to_tauri_theme(theme: crate::domain::settings::EditorTheme) -> Option<tauri::Theme> {
    match theme {
        crate::domain::settings::EditorTheme::Light => Some(tauri::Theme::Light),
        crate::domain::settings::EditorTheme::Dark => Some(tauri::Theme::Dark),
        crate::domain::settings::EditorTheme::System => None,
    }
}

fn apply_theme_to_window(win: &tauri::WebviewWindow, theme: crate::domain::settings::EditorTheme) {
    let tauri_theme = to_tauri_theme(theme);
    let _ = win.set_theme(tauri_theme);
    if win.label() == "toast" {
        return;
    }
    let resolved_dark = match tauri_theme {
        Some(tauri::Theme::Dark) => true,
        Some(tauri::Theme::Light) => false,
        _ => matches!(win.theme(), Ok(tauri::Theme::Dark)),
    };
    let bg = if resolved_dark {
        tauri::window::Color(20, 22, 26, 255)
    } else {
        tauri::window::Color(255, 255, 255, 255)
    };
    let _ = win.set_background_color(Some(bg));
}

fn apply_theme_to_all_windows(app: &AppHandle, theme: crate::domain::settings::EditorTheme) {
    for win in app.webview_windows().values() {
        apply_theme_to_window(win, theme);
    }
}

fn sync_theme_menu_items(
    theme: crate::domain::settings::EditorTheme,
    system_item: &CheckMenuItem<tauri::Wry>,
    light_item: &CheckMenuItem<tauri::Wry>,
    dark_item: &CheckMenuItem<tauri::Wry>,
) {
    let _ = system_item.set_checked(theme == crate::domain::settings::EditorTheme::System);
    let _ = light_item.set_checked(theme == crate::domain::settings::EditorTheme::Light);
    let _ = dark_item.set_checked(theme == crate::domain::settings::EditorTheme::Dark);
}

fn build_app_menu(app: &AppHandle) -> Result<BuiltAppMenu, tauri::Error> {
    let app_submenu = SubmenuBuilder::new(app, "QuickNote")
        .item(&PredefinedMenuItem::about(
            app,
            Some("关于 QuickNote"),
            None,
        )?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("menu_settings", "设置…")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::hide(app, Some("隐藏 QuickNote"))?)
        .item(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("显示全部"))?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("退出 QuickNote"))?)
        .build()?;

    let file_submenu = SubmenuBuilder::new(app, "文件")
        .item(
            &MenuItemBuilder::with_id("window.newNote", "新建笔记")
                .accelerator("CmdOrCtrl+N")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("window.openFile", "打开…")
                .accelerator("CmdOrCtrl+O")
                .build(app)?,
        )
        .item(&MenuItemBuilder::with_id("menu_quick_bar", "快速捕捉").build(app)?)
        .item(
            &MenuItemBuilder::with_id("window.quickOpen", "快速打开…")
                .accelerator("CmdOrCtrl+K")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("window.commandBook", "命令库…")
                .accelerator("CmdOrCtrl+Shift+K")
                .build(app)?,
        )
        .separator()
        .item(&MenuItemBuilder::with_id("editor.exportPdf", "导出为 PDF…").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("menu_hide_window", "关闭窗口").build(app)?)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "编辑")
        .item(&PredefinedMenuItem::undo(app, Some("撤销"))?)
        .item(&PredefinedMenuItem::redo(app, Some("重做"))?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some("剪切"))?)
        .item(&PredefinedMenuItem::copy(app, Some("复制"))?)
        .item(&MenuItemBuilder::with_id("editor.copyRichText", "复制为富文本").build(app)?)
        .item(
            &MenuItemBuilder::with_id("editor.find", "查找…")
                .accelerator("CmdOrCtrl+F")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.replace", "查找并替换…")
                .accelerator("Alt+CmdOrCtrl+F")
                .build(app)?,
        )
        .item(&PredefinedMenuItem::paste(app, Some("粘贴"))?)
        .item(&PredefinedMenuItem::select_all(app, Some("全选"))?)
        .build()?;

    let format_submenu = SubmenuBuilder::new(app, "格式")
        .item(
            &MenuItemBuilder::with_id("editor.bold", "加粗")
                .accelerator("CmdOrCtrl+B")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.italic", "斜体")
                .accelerator("CmdOrCtrl+I")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.codeBlock", "代码块")
                .accelerator("Alt+CmdOrCtrl+C")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.table", "表格")
                .accelerator("Alt+CmdOrCtrl+G")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.toggleTodo", "切换待办")
                .accelerator("Alt+CmdOrCtrl+X")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.link", "插入链接")
                .accelerator("Alt+CmdOrCtrl+K")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.image", "插入图片")
                .accelerator("Alt+CmdOrCtrl+I")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.bulletList", "无序列表")
                .accelerator("Alt+CmdOrCtrl+L")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.blockquote", "引用块")
                .accelerator("Alt+CmdOrCtrl+Q")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("editor.heading1", "标题 1")
                .accelerator("Alt+CmdOrCtrl+1")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.heading2", "标题 2")
                .accelerator("Alt+CmdOrCtrl+2")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.heading3", "标题 3")
                .accelerator("Alt+CmdOrCtrl+3")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.heading4", "标题 4")
                .accelerator("Alt+CmdOrCtrl+4")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.heading5", "标题 5")
                .accelerator("Alt+CmdOrCtrl+5")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("editor.heading6", "标题 6")
                .accelerator("Alt+CmdOrCtrl+6")
                .build(app)?,
        )
        .build()?;

    let view_submenu = SubmenuBuilder::new(app, "显示")
        .item(
            &MenuItemBuilder::with_id("panel.toggle.outline", "大纲面板")
                .accelerator("Ctrl+CmdOrCtrl+O")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("panel.toggle.related", "相关文档面板")
                .accelerator("Ctrl+CmdOrCtrl+R")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("panel.toggle.terminal", "终端面板")
                .accelerator("Ctrl+`")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("window.toggleAuxiliary", "切换 45% 侧栏辅助模式")
                .build(app)?,
        )
        .item(&PredefinedMenuItem::fullscreen(app, Some("进入/退出全屏"))?)
        .build()?;

    let initial_pinned = app
        .try_state::<Arc<PersistenceManager>>()
        .and_then(|pm| pm.settings_get().ok())
        .map(|s| s.settings.quick_bar.pinned)
        .unwrap_or(false);

    let pin_quick_bar_item = CheckMenuItemBuilder::with_id("window.pinQuickBar", "固定 Quick Bar")
        .checked(initial_pinned)
        .build(app)?;

    let initial_show_tab_close_button = app
        .try_state::<Arc<PersistenceManager>>()
        .and_then(|pm| pm.settings_get().ok())
        .map(|s| s.settings.editor.show_tab_close_button)
        .unwrap_or(false);

    let show_tab_close_button_item =
        CheckMenuItemBuilder::with_id("window.toggleTabCloseButton", "显示标签关闭按钮")
            .checked(initial_show_tab_close_button)
            .build(app)?;

    let initial_theme = app
        .try_state::<Arc<PersistenceManager>>()
        .and_then(|pm| pm.settings_get().ok())
        .map(|s| s.settings.editor.theme)
        .unwrap_or(crate::domain::settings::EditorTheme::System);

    let theme_system_item = CheckMenuItemBuilder::with_id("window.theme.system", "跟随系统")
        .checked(initial_theme == crate::domain::settings::EditorTheme::System)
        .build(app)?;
    let theme_light_item = CheckMenuItemBuilder::with_id("window.theme.light", "浅色")
        .checked(initial_theme == crate::domain::settings::EditorTheme::Light)
        .build(app)?;
    let theme_dark_item = CheckMenuItemBuilder::with_id("window.theme.dark", "深色")
        .checked(initial_theme == crate::domain::settings::EditorTheme::Dark)
        .build(app)?;

    let theme_submenu = SubmenuBuilder::new(app, "主题")
        .item(&theme_system_item)
        .item(&theme_light_item)
        .item(&theme_dark_item)
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, "窗口")
        .item(&PredefinedMenuItem::minimize(app, Some("最小化"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("缩放"))?)
        .item(
            &MenuItemBuilder::with_id("window.nextTab", "下一个标签")
                .accelerator("Ctrl+Tab")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("window.prevTab", "上一个标签")
                .accelerator("Ctrl+Shift+Tab")
                .build(app)?,
        )
        .item(&show_tab_close_button_item)
        .item(&theme_submenu)
        .separator()
        .item(&MenuItemBuilder::with_id("menu_show_main", "显示主窗口").build(app)?)
        .item(&pin_quick_bar_item)
        .build()?;

    let help_submenu = SubmenuBuilder::new(app, "帮助")
        .item(&MenuItemBuilder::with_id("menu_help_about", "QuickNote 快捷键指南").build(app)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&file_submenu)
        .item(&edit_submenu)
        .item(&format_submenu)
        .item(&view_submenu)
        .item(&window_submenu)
        .item(&help_submenu)
        .build()?;

    Ok(BuiltAppMenu {
        menu,
        pin_quick_bar_item,
        show_tab_close_button_item,
        theme_system_item,
        theme_light_item,
        theme_dark_item,
    })
}

fn format_tray_auxiliary_label(is_active: bool) -> &'static str {
    if is_active {
        "切换 45% 侧栏辅助窗口（已开启）"
    } else {
        "切换 45% 侧栏辅助窗口"
    }
}

fn setup_tray_and_menu(app: &AppHandle) -> Result<(), tauri::Error> {
    let BuiltAppMenu {
        menu,
        pin_quick_bar_item,
        show_tab_close_button_item,
        theme_system_item,
        theme_light_item,
        theme_dark_item,
    } = build_app_menu(app)?;
    app.set_menu(menu)?;
    if let Some(wm) = app.try_state::<Arc<WindowManager>>() {
        let _ = wm.register_quick_bar_pin_menu_item(pin_quick_bar_item);
    }

    let initial_aux_active = app
        .try_state::<Arc<WindowManager>>()
        .map(|wm| {
            let visible = app
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            visible
                && wm
                    .current_main_layout_mode()
                    .map(|mode| mode == MainWindowLayoutMode::AuxiliarySidebar45)
                    .unwrap_or(false)
        })
        .unwrap_or(false);

    let tray_aux_item = CheckMenuItemBuilder::with_id(
        "tray_toggle_auxiliary",
        format_tray_auxiliary_label(initial_aux_active),
    )
    .checked(initial_aux_active)
    .build(app)?;

    let tray_menu = MenuBuilder::new(app)
        .item(&tray_aux_item)
        .separator()
        .item(&MenuItemBuilder::with_id("tray_quick_bar", "快速捕捉").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("tray_show_main", "打开主窗口").build(app)?)
        .item(&MenuItemBuilder::with_id("tray_hide_main", "隐藏主窗口").build(app)?)
        .item(&MenuItemBuilder::with_id("tray_settings", "设置…").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("tray_quit", "退出 QuickNote").build(app)?)
        .build()?;

    let mut tray_builder = TrayIconBuilder::with_id("quicknote-tray")
        .menu(&tray_menu)
        .tooltip("QuickNote")
        .show_menu_on_left_click(true);

    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    }

    tray_builder.build(app)?;

    let tray_aux_for_event = tray_aux_item.clone();
    app.listen("window:state", move |event| {
        if let Ok(state) = serde_json::from_str::<WindowState>(event.payload()) {
            if state.window_id == "main" {
                let is_active = state.visible && state.mode == Some(WindowMode::Auxiliary);
                let _ = tray_aux_for_event.set_checked(is_active);
                let _ = tray_aux_for_event.set_text(format_tray_auxiliary_label(is_active));
            }
        }
    });

    let show_tab_close_for_event = show_tab_close_button_item.clone();
    let theme_system_for_event = theme_system_item.clone();
    let theme_light_for_event = theme_light_item.clone();
    let theme_dark_for_event = theme_dark_item.clone();
    let app_for_settings_event = app.clone();
    app.listen("settings:status", move |_| {
        if let Some(pm) = app_for_settings_event.try_state::<Arc<PersistenceManager>>() {
            if let Ok(snapshot) = pm.settings_get() {
                let _ = show_tab_close_for_event
                    .set_checked(snapshot.settings.editor.show_tab_close_button);
                sync_theme_menu_items(
                    snapshot.settings.editor.theme,
                    &theme_system_for_event,
                    &theme_light_for_event,
                    &theme_dark_for_event,
                );
                apply_theme_to_all_windows(&app_for_settings_event, snapshot.settings.editor.theme);
            }
        }
    });

    let tray_aux_for_menu = tray_aux_item.clone();
    let show_tab_close_for_menu = show_tab_close_button_item;
    let theme_system_for_menu = theme_system_item;
    let theme_light_for_menu = theme_light_item;
    let theme_dark_for_menu = theme_dark_item;
    app.on_menu_event(move |app_handle, event| {
        let wm = app_handle.state::<Arc<WindowManager>>();
        let menu_id = event.id().as_ref();
        match menu_id {
            "tray_toggle_auxiliary" => {
                let aux_pct = app_handle
                    .try_state::<Arc<PersistenceManager>>()
                    .and_then(|pm| pm.settings_get().ok())
                    .map(|s| s.settings.main_window.auxiliary_width_percent)
                    .unwrap_or(crate::domain::window::DEFAULT_AUXILIARY_WIDTH_PERCENT);
                match wm.toggle_auxiliary_sidebar_mode(app_handle, aux_pct) {
                    Ok(win_state) => {
                        let is_active =
                            win_state.visible && win_state.mode == Some(WindowMode::Auxiliary);
                        let _ = tray_aux_for_menu.set_checked(is_active);
                        let _ = tray_aux_for_menu.set_text(format_tray_auxiliary_label(is_active));
                    }
                    Err(err) => {
                        eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                    }
                }
            }
            "tray_quick_bar" | "menu_quick_bar" => {
                if let Err(err) = wm.show_quick_bar(app_handle, None) {
                    eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                }
            }
            "tray_show_main" | "menu_show_main" => {
                let aux_pct = app_handle
                    .try_state::<Arc<PersistenceManager>>()
                    .and_then(|pm| pm.settings_get().ok())
                    .map(|s| s.settings.main_window.auxiliary_width_percent)
                    .unwrap_or(crate::domain::window::DEFAULT_AUXILIARY_WIDTH_PERCENT);
                if let Err(err) = wm.show_main(app_handle, None, aux_pct) {
                    eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                }
            }
            "tray_hide_main" => {
                if let Err(err) = wm.hide_main(app_handle) {
                    eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                }
            }
            "menu_hide_window" => {
                if let Err(err) = wm.hide_focused_window(app_handle) {
                    eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                }
            }
            "tray_settings" | "menu_settings" => {
                if let Err(err) = wm.open_settings(app_handle) {
                    eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                }
            }
            "tray_quit" => {
                app_handle.exit(0);
            }
            "window.pinQuickBar" => {
                let pinned = app_handle
                    .try_state::<Arc<PersistenceManager>>()
                    .and_then(|pm| pm.settings_get().ok())
                    .map(|s| s.settings.quick_bar.pinned)
                    .unwrap_or(false);
                if let (Some(pm), Some(wm)) = (
                    app_handle.try_state::<Arc<PersistenceManager>>(),
                    app_handle.try_state::<Arc<WindowManager>>(),
                ) {
                    if let Err(err) = wm.set_quick_bar_pinned(app_handle, &pm, !pinned) {
                        eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                    }
                }
            }
            "window.toggleTabCloseButton" => {
                if let Some(pm) = app_handle.try_state::<Arc<PersistenceManager>>() {
                    let current = pm
                        .settings_get()
                        .map(|s| s.settings.editor.show_tab_close_button)
                        .unwrap_or(false);
                    match pm.settings_update(crate::domain::settings::SettingsPatch {
                        editor: Some(crate::domain::settings::EditorSettingsPatch {
                            show_tab_close_button: Some(!current),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }) {
                        Ok(snapshot) => {
                            let _ = show_tab_close_for_menu
                                .set_checked(snapshot.settings.editor.show_tab_close_button);
                            let _ = app_handle.emit("settings:status", &snapshot.status);
                        }
                        Err(err) => {
                            let _ = show_tab_close_for_menu.set_checked(current);
                            eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                        }
                    }
                }
            }
            "window.theme.system" | "window.theme.light" | "window.theme.dark" => {
                if let Some(pm) = app_handle.try_state::<Arc<PersistenceManager>>() {
                    let prev_theme = pm
                        .settings_get()
                        .map(|s| s.settings.editor.theme)
                        .unwrap_or(crate::domain::settings::EditorTheme::System);
                    let next_theme = match menu_id {
                        "window.theme.light" => crate::domain::settings::EditorTheme::Light,
                        "window.theme.dark" => crate::domain::settings::EditorTheme::Dark,
                        _ => crate::domain::settings::EditorTheme::System,
                    };
                    match pm.settings_update(crate::domain::settings::SettingsPatch {
                        editor: Some(crate::domain::settings::EditorSettingsPatch {
                            theme: Some(next_theme),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }) {
                        Ok(snapshot) => {
                            sync_theme_menu_items(
                                snapshot.settings.editor.theme,
                                &theme_system_for_menu,
                                &theme_light_for_menu,
                                &theme_dark_for_menu,
                            );
                            apply_theme_to_all_windows(app_handle, snapshot.settings.editor.theme);
                            let _ = app_handle.emit("settings:status", &snapshot.status);
                        }
                        Err(err) => {
                            sync_theme_menu_items(
                                prev_theme,
                                &theme_system_for_menu,
                                &theme_light_for_menu,
                                &theme_dark_for_menu,
                            );
                            eprintln!("[menu] {menu_id} failed: code={:?}", err.code);
                        }
                    }
                }
            }
            "window.openFile" => {
                show_main_window_for_external_open(app_handle);
                if let Err(err) = app_handle.emit("menu:action", menu_id) {
                    eprintln!("[menu] emit menu:action failed: {err}");
                }
            }
            "window.newNote"
            | "window.quickOpen"
            | "window.commandBook"
            | "editor.bold"
            | "editor.italic"
            | "editor.codeBlock"
            | "editor.table"
            | "editor.toggleTodo"
            | "editor.link"
            | "editor.image"
            | "editor.bulletList"
            | "editor.blockquote"
            | "editor.heading1"
            | "editor.heading2"
            | "editor.heading3"
            | "editor.heading4"
            | "editor.heading5"
            | "editor.heading6"
            | "editor.copyRichText"
            | "editor.find"
            | "editor.replace"
            | "editor.exportPdf"
            | "panel.toggle.outline"
            | "panel.toggle.related"
            | "panel.toggle.terminal"
            | "window.toggleAuxiliary"
            | "window.nextTab"
            | "window.prevTab" => {
                let main_focused = app_handle
                    .get_webview_window("main")
                    .and_then(|win| win.is_focused().ok())
                    .unwrap_or(false);
                if main_focused {
                    if let Err(err) = app_handle.emit("menu:action", menu_id) {
                        eprintln!("[menu] emit menu:action failed: {err}");
                    }
                }
            }
            _ => {}
        }
    });

    Ok(())
}

fn create_aux_windows(app: &AppHandle) -> Result<(), tauri::Error> {
    if app.get_webview_window("quickbar").is_none() {
        WebviewWindowBuilder::new(
            app,
            "quickbar",
            WebviewUrl::App("index.html?window=quickbar".into()),
        )
        .title("QuickNote Quick Bar")
        .inner_size(640.0, 420.0)
        .decorations(false)
        .resizable(false)
        .visible(false)
        .skip_taskbar(true)
        .build()?;
    }

    if app.get_webview_window("toast").is_none() {
        WebviewWindowBuilder::new(
            app,
            "toast",
            WebviewUrl::App("index.html?window=toast".into()),
        )
        .title("QuickNote Toast")
        .inner_size(380.0, 44.0)
        .decorations(false)
        .resizable(false)
        .visible(false)
        .skip_taskbar(true)
        .build()?;
    }

    if app.get_webview_window("settings").is_none() {
        WebviewWindowBuilder::new(
            app,
            "settings",
            WebviewUrl::App("index.html?window=settings".into()),
        )
        .title("QuickNote 设置")
        .inner_size(760.0, 560.0)
        .visible(false)
        .build()?;
    }

    Ok(())
}

fn show_main_window_for_external_open(app_handle: &AppHandle) {
    if let Some(win) = app_handle.get_webview_window("main") {
        let is_visible = win.is_visible().unwrap_or(false);
        let is_minimized = win.is_minimized().unwrap_or(false);
        if is_visible && !is_minimized {
            let _ = win.set_focus();
            return;
        }
    }
    if let Some(wm) = app_handle.try_state::<Arc<WindowManager>>() {
        let aux_pct = app_handle
            .try_state::<Arc<PersistenceManager>>()
            .and_then(|pm| pm.settings_get().ok())
            .map(|s| s.settings.main_window.auxiliary_width_percent)
            .unwrap_or(crate::domain::window::DEFAULT_AUXILIARY_WIDTH_PERCENT);
        if let Err(err) = wm.show_main(app_handle, None, aux_pct) {
            eprintln!("[open-files] show_main failed: code={:?}", err.code);
        }
    }
}

/// Boots the Tauri desktop runtime with registered IPC commands, native macOS bridge, tray, and hotkey.
pub fn run() -> Result<(), tauri::Error> {
    // Manage `PendingOpenFilesQueue` on the builder BEFORE `app.run()` starts so macOS cold-start
    // `RunEvent::Opened` events (which can arrive before `RuntimeRunEvent::Ready` / `.setup()`)
    // are always captured instead of dropped.
    let pending_open_files = Arc::new(PendingOpenFilesQueue::new());
    let cli_args: Vec<String> = std::env::args().skip(1).collect();
    if !cli_args.is_empty() {
        let cwd = std::env::current_dir().ok();
        if let Err(err) = pending_open_files.enqueue_raw_args(&cli_args, cwd.as_deref()) {
            eprintln!("[startup] enqueue_raw_args failed: code={:?}", err.code);
        }
    }

    tauri::Builder::default()
        .manage(pending_open_files)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let mut has_new_files = false;
            if let Some(queue) = app.try_state::<Arc<PendingOpenFilesQueue>>() {
                let cwd_path = std::path::PathBuf::from(&cwd);
                let cwd_opt = if cwd.trim().is_empty() {
                    None
                } else {
                    Some(cwd_path.as_path())
                };
                if argv.len() > 1 {
                    match queue.enqueue_raw_args(&argv[1..], cwd_opt) {
                        Ok(report) => {
                            has_new_files = !report.accepted.is_empty();
                        }
                        Err(err) => {
                            eprintln!(
                                "[single-instance] enqueue_raw_args failed: code={:?}",
                                err.code
                            );
                        }
                    }
                }
            }
            show_main_window_for_external_open(app);
            if has_new_files {
                if let Err(err) = app.emit("app:pending-open-files", ()) {
                    eprintln!("[single-instance] emit app:pending-open-files failed: {err}");
                }
            }
        }))
        .setup(|app| {
            let _ = GLOBAL_APP_HANDLE.set(app.handle().clone());

            let app_data_dir = app.path().app_data_dir()?;
            let pm = Arc::new(
                PersistenceManager::open(app_data_dir)
                    .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?,
            );
            app.manage(Arc::clone(&pm));

            let bridge = create_native_bridge();
            app.manage(Arc::clone(&bridge));
            let main_initially_visible = true;
            let settings_snapshot = pm.settings_get().ok();
            let initial_theme = settings_snapshot
                .as_ref()
                .map(|s| s.settings.editor.theme)
                .unwrap_or(crate::domain::settings::EditorTheme::System);
            let has_persisted_ui_state = pm.app_data_dir().join("ui-state.json").exists();
            let initial_main_mode = if has_persisted_ui_state {
                pm.ui_state_get()
                    .map(|u| u.windows.main.mode)
                    .unwrap_or_else(|_| {
                        settings_snapshot
                            .as_ref()
                            .map(|s| s.settings.main_window.mode)
                            .unwrap_or(WindowMode::Standard)
                    })
            } else {
                settings_snapshot
                    .as_ref()
                    .map(|s| s.settings.main_window.mode)
                    .unwrap_or(WindowMode::Standard)
            };
            let initial_aux_width_percent = settings_snapshot
                .as_ref()
                .map(|s| s.settings.main_window.auxiliary_width_percent)
                .unwrap_or(crate::domain::window::DEFAULT_AUXILIARY_WIDTH_PERCENT);

            let wm = Arc::new(WindowManager::new(
                Arc::clone(&bridge),
                main_initially_visible,
                initial_main_mode,
            ));
            app.manage(Arc::clone(&wm));

            let hm = Arc::new(HotkeyManager::new(Arc::clone(&bridge), Arc::clone(&pm)));
            app.manage(Arc::clone(&hm));

            let cm = Arc::new(CaptureManager::new());
            app.manage(Arc::clone(&cm));

            let external_launcher: Arc<dyn ExternalLauncher> = Arc::new(MacosExternalLauncher);
            app.manage(external_launcher);

            let tm = TerminalManager::new(Arc::clone(&pm));
            tm.set_event_sink(Arc::new(TauriTerminalEventSink::new(app.handle().clone())))
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;
            app.manage(tm);

            create_aux_windows(app.handle())?;
            apply_theme_to_all_windows(app.handle(), initial_theme);
            wm.configure_native_panels(app.handle())
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;

            bridge.register_quick_bar_esc_handler(on_quick_bar_esc);
            bridge.register_quick_bar_resign_handler(on_quick_bar_resign);
            bridge
                .register_space_observer(on_space_changed)
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;

            if let Err(err) = hm.init_and_self_check(on_hotkey_pressed) {
                eprintln!("[hotkey] init_and_self_check failed: code={:?}", err.code);
            }
            setup_tray_and_menu(app.handle())?;

            let policy = wm
                .current_activation_policy()
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;
            wm.apply_activation_policy(app.handle(), policy);

            if main_initially_visible {
                if has_persisted_ui_state && initial_main_mode == WindowMode::Standard {
                    if let (Ok(ui_state), Some(main_win)) =
                        (pm.ui_state_get(), app.get_webview_window("main"))
                    {
                        let m = ui_state.windows.main;
                        if m.width >= 480 && m.height >= 360 {
                            let _ = main_win.set_size(tauri::Size::Logical(
                                tauri::LogicalSize::new(f64::from(m.width), f64::from(m.height)),
                            ));
                            let in_any_monitor = main_win
                                .available_monitors()
                                .ok()
                                .map(|monitors| {
                                    monitors.iter().any(|mon| {
                                        let scale = mon.scale_factor().max(1.0);
                                        let mx = (mon.position().x as f64 / scale).round() as i32;
                                        let my = (mon.position().y as f64 / scale).round() as i32;
                                        let mw = (mon.size().width as f64 / scale).round() as i32;
                                        let mh = (mon.size().height as f64 / scale).round() as i32;
                                        m.x >= mx - 200
                                            && m.x < mx + mw - 80
                                            && m.y >= my - 40
                                            && m.y < my + mh - 80
                                    })
                                })
                                .unwrap_or(true);
                            if in_any_monitor {
                                let _ = main_win.set_position(tauri::Position::Logical(
                                    tauri::LogicalPosition::new(f64::from(m.x), f64::from(m.y)),
                                ));
                            }
                        }
                    }
                }
                if let Err(err) = wm.show_main(
                    app.handle(),
                    Some(initial_main_mode),
                    initial_aux_width_percent,
                ) {
                    eprintln!("[window] initial show_main failed: code={:?}", err.code);
                }
            }

            let handle = app.handle().clone();
            let pm_for_watch = Arc::clone(&pm);
            let watcher = SettingsWatcher::start(pm.app_data_dir(), move || {
                match pm_for_watch.reload_settings() {
                    Ok(snapshot) => {
                        if let Err(err) = handle.emit("settings:status", &snapshot.status) {
                            eprintln!("[settings-watch] emit settings:status failed: {err}");
                        }
                    }
                    Err(err) => {
                        eprintln!(
                            "[settings-watch] reload_settings failed: code={:?}",
                            err.code
                        );
                    }
                }
            })
            .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?;
            app.manage(watcher);

            let initial_root = pm
                .current_library_root()
                .ok()
                .flatten()
                .map(std::path::PathBuf::from);
            if let Some(ref root) = initial_root {
                if root.is_dir() {
                    if let Err(err) = crate::application::index::index_rebuild(&pm, None) {
                        eprintln!(
                            "[startup] initial vault reconcile failed: code={:?}",
                            err.code
                        );
                    }
                }
            }
            let handle_for_vault = app.handle().clone();
            let pm_for_vault = Arc::clone(&pm);
            let vault_watcher = Arc::new(
                VaultWatcher::start(initial_root.as_deref(), move |path| {
                    match crate::application::watch::handle_vault_watch_path(&pm_for_vault, path) {
                        Ok(crate::application::watch::VaultWatchOutcome::ExternalChange(event)) => {
                            if let Err(err) =
                                handle_for_vault.emit("fs:external-change", event.as_ref())
                            {
                                eprintln!("[vault-watch] emit fs:external-change failed: {err}");
                            }
                        }
                        Ok(crate::application::watch::VaultWatchOutcome::ReconciledVault) => {
                            if let Ok(status) =
                                crate::application::index::index_get_status(&pm_for_vault)
                            {
                                if let Err(err) = handle_for_vault.emit("index:status", &status) {
                                    eprintln!("[vault-watch] emit index:status failed: {err}");
                                }
                            }
                        }
                        Ok(crate::application::watch::VaultWatchOutcome::Noop) => {}
                        Err(err) => {
                            eprintln!(
                                "[vault-watch] handle_vault_watch_path failed: code={:?}",
                                err.code
                            );
                        }
                    }
                })
                .map_err(|err| Box::new(err) as Box<dyn std::error::Error>)?,
            );
            app.manage(vault_watcher);

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let label = window.label();
                if label == "main" {
                    api.prevent_close();
                    if let Some(pm) = window.app_handle().try_state::<Arc<PersistenceManager>>() {
                        let _ = pm.flush_ui_state();
                    }
                    if let Some(wm) = window.app_handle().try_state::<Arc<WindowManager>>() {
                        if let Err(err) = wm.hide_main(window.app_handle()) {
                            eprintln!("[window] hide_main failed: code={:?}", err.code);
                        }
                    }
                } else if label == "settings" {
                    api.prevent_close();
                    if let Some(wm) = window.app_handle().try_state::<Arc<WindowManager>>() {
                        if let Err(err) = wm.close_settings(window.app_handle()) {
                            eprintln!("[window] close_settings failed: code={:?}", err.code);
                        }
                    }
                }
            } else if let WindowEvent::Moved(_) | WindowEvent::Resized(_) = event {
                if window.label() == "main" {
                    if let WindowEvent::Resized(_) = event {
                        if let Ok(is_fs) = window.is_fullscreen() {
                            if let Some(wm) = window.app_handle().try_state::<Arc<WindowManager>>()
                            {
                                let _ = wm.sync_main_fullscreen_state(window.app_handle(), is_fs);
                            }
                        }
                    }
                    let is_regular = window
                        .app_handle()
                        .try_state::<Arc<WindowManager>>()
                        .and_then(|wm| wm.current_main_layout_mode().ok())
                        .is_some_and(|mode| mode == MainWindowLayoutMode::Regular);
                    let visible = window.is_visible().unwrap_or(false);
                    let fullscreen = window.is_fullscreen().unwrap_or(false);
                    let minimized = window.is_minimized().unwrap_or(false);
                    if is_regular && visible && !fullscreen && !minimized {
                        if let (Ok(scale), Ok(pos), Ok(size)) = (
                            window.scale_factor(),
                            window.outer_position(),
                            window.inner_size(),
                        ) {
                            let safe_scale = if scale > 0.0 { scale } else { 1.0 };
                            let x = (pos.x as f64 / safe_scale).round() as i32;
                            let y = (pos.y as f64 / safe_scale).round() as i32;
                            let w = (size.width as f64 / safe_scale).round().max(0.0) as u32;
                            let h = (size.height as f64 / safe_scale).round().max(0.0) as u32;
                            if let Some(pm) =
                                window.app_handle().try_state::<Arc<PersistenceManager>>()
                            {
                                let _ = pm.update_main_window_geometry(x, y, w, h);
                            }
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_get_info,
            commands::app::app_open_external_url,
            commands::app::app_set_menu_accelerators,
            commands::app::app_take_pending_open_files,
            commands::settings::settings_get,
            commands::settings::settings_update,
            commands::settings::settings_export,
            commands::settings::settings_import,
            commands::settings::ui_state_get,
            commands::settings::ui_state_set,
            commands::library::library_get_info,
            commands::library::library_set_root,
            commands::window::window_show_main,
            commands::window::window_toggle_auxiliary_sidebar,
            commands::window::window_hide_main,
            commands::window::window_show_quick_bar,
            commands::window::window_hide_quick_bar,
            commands::window::window_open_settings,
            commands::window::window_close_settings,
            commands::window::window_dismiss_toast,
            commands::window::hotkey_update,
            commands::window::window_set_quick_bar_pinned,
            commands::index::index_get_status,
            commands::index::index_rebuild,
            commands::notes::notes_list,
            commands::notes::notes_get_tree_and_tags,
            commands::notes::note_read,
            commands::notes::note_check_disk_state,
            commands::notes::recovery_snapshot_save,
            commands::notes::recovery_snapshots_list,
            commands::notes::recovery_snapshot_clear,
            commands::notes::note_create,
            commands::notes::note_save_as,
            commands::notes::note_write,
            commands::notes::note_update_meta,
            commands::notes::note_rename,
            commands::notes::note_delete,
            commands::notes::note_save_image,
            commands::notes::assets_scan_unused,
            commands::notes::assets_clean_unused,
            commands::notes::notes_get_related,
            commands::notes::notes_collect_todos,
            commands::notes::tags_batch_rename,
            commands::notes::notes_backfill_missing_ids,
            commands::notes::note_export_pdf,
            commands::search::search_notes_and_files,
            commands::search::commands_search,
            commands::search::path_complete,
            commands::external::external_actions_resolve,
            commands::external::external_action_run,
            commands::external::probe_external_path,
            commands::external::list_external_directory,
            commands::external::list_current_doc_siblings,
            commands::external::upsert_external_bookmark,
            commands::external::remove_external_bookmark,
            commands::external::list_directory_workspace_configs,
            commands::external::set_directory_workspace_config,
            commands::capture::capture_resolve_target,
            commands::capture::note_append,
            commands::capture::note_undo_last_append,
            commands::capture::inbox_extract_to_note,
            commands::terminal::terminal_spawn,
            commands::terminal::terminal_write,
            commands::terminal::terminal_resize,
            commands::terminal::terminal_set_visibility,
            commands::terminal::terminal_kill,
            commands::terminal::terminal_list_sessions,
        ])
        .build(tauri::generate_context!())?
        .run(|app_handle, event| match event {
            tauri::RunEvent::Exit => {
                if let Some(pm) = app_handle.try_state::<Arc<PersistenceManager>>() {
                    let _ = pm.flush_ui_state();
                }
                if let Some(tm) = app_handle.try_state::<Arc<TerminalManager>>() {
                    tm.shutdown_all();
                }
            }
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            tauri::RunEvent::Opened { urls } => {
                if let Some(queue) = app_handle.try_state::<Arc<PendingOpenFilesQueue>>() {
                    match queue.enqueue_urls(&urls) {
                        Ok(report) => {
                            if !report.accepted.is_empty() {
                                show_main_window_for_external_open(app_handle);
                                if let Err(err) = app_handle.emit("app:pending-open-files", ()) {
                                    eprintln!(
                                        "[open-files] emit app:pending-open-files failed: {err}"
                                    );
                                }
                            }
                        }
                        Err(err) => {
                            eprintln!("[open-files] enqueue_urls failed: code={:?}", err.code);
                        }
                    }
                }
            }
            _ => {}
        });
    Ok(())
}
