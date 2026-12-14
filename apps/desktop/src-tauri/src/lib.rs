mod config;
mod server;
mod window_state;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(not(target_os = "windows"))]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(not(target_os = "macos"))]
use tauri::window::Color;
use tauri::webview::NewWindowResponse;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri::window::{Effect, EffectsBuilder};
#[cfg(target_os = "macos")]
use tauri::window::EffectState;
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, TitleBarStyle};
use tauri::{
    AppHandle, DragDropEvent, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[cfg(not(target_os = "windows"))]
use crate::config::is_valid_window_id;
use crate::config::{
    build_window_url, extract_html_arg, extract_repo_arg, extract_window_id,
    hydrate_mac_login_shell_path, is_allowed_local_navigation, is_html_tour_file,
    is_safe_external_url, normalize_fs_path, resolve_runtime_paths, window_id_from_label,
    window_label_for_id, DEFAULT_WINDOW_ID,
};
use crate::server::{http_request, http_request_with_options, EmbeddedServer};
use crate::window_state::{
    clamp_window_state, load_window_state, save_window_state, MonitorBounds, SavedWindowState,
    DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};

const MAX_DROPPED_HTML_BYTES: u64 = 16 * 1024 * 1024;

struct AppServerState {
    port: u16,
    #[cfg_attr(target_os = "windows", allow(dead_code))]
    origin: String,
    #[cfg_attr(target_os = "windows", allow(dead_code))]
    origin_url: Url,
    window_state_path: PathBuf,
    saved_window_state: Arc<Mutex<Option<SavedWindowState>>>,
}

fn focus_window(win: &WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
}

#[cfg(not(target_os = "windows"))]
fn focused_or_main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.webview_windows()
        .into_values()
        .find(|win| matches!(win.is_focused(), Ok(true)))
        .or_else(|| app.get_webview_window("main"))
}

fn resolve_window_state_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("thought-tour-desktop"))
        .join("window-state.json")
}

fn collect_monitor_bounds(app: &AppHandle) -> Vec<MonitorBounds> {
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let scale = m.scale_factor().max(0.5);
            let pos = m.position();
            let size = m.size();
            MonitorBounds {
                x: (pos.x as f64 / scale).round() as i32,
                y: (pos.y as f64 / scale).round() as i32,
                width: (size.width as f64 / scale).round().max(1.0) as u32,
                height: (size.height as f64 / scale).round().max(1.0) as u32,
            }
        })
        .collect()
}

fn capture_window_state(win: &WebviewWindow, prev: Option<&SavedWindowState>) -> Option<SavedWindowState> {
    if matches!(win.is_minimized(), Ok(true)) {
        return None;
    }
    let maximized = matches!(win.is_maximized(), Ok(true));
    if maximized {
        let base = prev.cloned().unwrap_or_default();
        return Some(SavedWindowState {
            maximized: true,
            ..base
        });
    }
    let scale = win.scale_factor().ok().unwrap_or(1.0).max(0.5);
    let pos = win.outer_position().ok()?;
    let size = win.inner_size().ok()?;
    let width = (size.width as f64 / scale).round() as u32;
    let height = (size.height as f64 / scale).round() as u32;
    if width < MIN_WINDOW_WIDTH / 2 || height < MIN_WINDOW_HEIGHT / 2 {
        return None;
    }
    Some(SavedWindowState {
        x: (pos.x as f64 / scale).round() as i32,
        y: (pos.y as f64 / scale).round() as i32,
        width: width.max(MIN_WINDOW_WIDTH),
        height: height.max(MIN_WINDOW_HEIGHT),
        maximized: false,
    })
}

fn scan_repo_in_window(port: u16, window_id: &str, repo_path: &Path) -> Result<(), String> {
    let clean = normalize_fs_path(repo_path);
    let body = serde_json::json!({ "repoRoot": clean.to_string_lossy() }).to_string();
    let (status, resp) = http_request_with_options(
        port,
        "POST",
        "/api/workspace/scan",
        Some(&body),
        Some(window_id),
        Duration::from_secs(120),
    )?;
    if status != 200 {
        return Err(format!("扫描仓库失败（HTTP {status}）: {resp}"));
    }
    Ok(())
}

fn import_html_in_window(port: u16, window_id: &str, html_path: &Path) -> Result<(), String> {
    let clean = normalize_fs_path(html_path);
    let meta = fs::metadata(&clean).map_err(|e| format!("无法读取 HTML 文件信息: {e}"))?;
    if meta.len() > MAX_DROPPED_HTML_BYTES {
        return Err("HTML 导览文件超过 16 MB 上限".to_string());
    }
    let html = fs::read_to_string(&clean).map_err(|e| format!("读取 HTML 导览文件失败: {e}"))?;
    let filename = clean
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("walkthrough.html");
    let body = serde_json::json!({
        "html": html,
        "filename": filename
    })
    .to_string();
    let (status, resp) = http_request_with_options(
        port,
        "POST",
        "/api/session/import-html",
        Some(&body),
        Some(window_id),
        Duration::from_secs(60),
    )?;
    if status != 200 {
        return Err(format!("回导静态 HTML 失败（HTTP {status}）: {resp}"));
    }
    Ok(())
}

fn handle_dropped_paths(port: u16, window_id: String, paths: Vec<PathBuf>) {
    let Some(first) = paths.into_iter().next() else {
        return;
    };
    let clean = normalize_fs_path(&first);
    if clean.is_dir() {
        std::thread::spawn(move || {
            if let Err(err) = scan_repo_in_window(port, &window_id, &clean) {
                eprintln!("拖放打开目录失败：{err}");
            }
        });
    } else if is_html_tour_file(&clean) {
        std::thread::spawn(move || {
            if let Err(err) = import_html_in_window(port, &window_id, &clean) {
                eprintln!("拖放回导静态 HTML 失败：{err}");
            }
        });
    }
}

fn open_or_focus_window(
    app: &AppHandle,
    target_url: Url,
    origin_url: Url,
    visible: bool,
) -> tauri::Result<WebviewWindow> {
    let win_id = extract_window_id(&target_url);
    let label = window_label_for_id(&win_id);

    if let Some(existing) = app.get_webview_window(&label) {
        if visible {
            focus_window(&existing);
        }
        return Ok(existing);
    }

    let nav_app = app.clone();
    let nav_origin = origin_url.clone();
    let popup_app = app.clone();
    let popup_origin = origin_url.clone();

    let restored_state = if label == "main" {
        let state = app.state::<AppServerState>();
        let loaded = state
            .saved_window_state
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        loaded.map(|saved| clamp_window_state(&saved, &collect_monitor_bounds(app)))
    } else {
        None
    };

    let init_w = restored_state
        .as_ref()
        .map(|s| s.width as f64)
        .unwrap_or(DEFAULT_WINDOW_WIDTH as f64);
    let init_h = restored_state
        .as_ref()
        .map(|s| s.height as f64)
        .unwrap_or(DEFAULT_WINDOW_HEIGHT as f64);

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target_url))
        .title("ThoughtTour")
        .inner_size(init_w, init_h)
        .min_inner_size(MIN_WINDOW_WIDTH as f64, MIN_WINDOW_HEIGHT as f64)
        .visible(visible)
        .on_navigation(move |url| {
            if is_allowed_local_navigation(url, &nav_origin) {
                return true;
            }
            if is_safe_external_url(url) {
                let _ = nav_app.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .on_new_window(move |url, _features| {
            if is_allowed_local_navigation(&url, &popup_origin) {
                let handle = popup_app.clone();
                let orig = popup_origin.clone();
                let next_url = url.clone();
                let _ = popup_app.run_on_main_thread(move || {
                    let _ = open_or_focus_window(&handle, next_url, orig, true);
                });
                return NewWindowResponse::Deny;
            }
            if is_safe_external_url(&url) {
                let _ = popup_app.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        });

    #[cfg(target_os = "windows")]
    {
        builder = builder
            .transparent(true)
            .decorations(false)
            .shadow(true)
            .effects(
                EffectsBuilder::new()
                    .effects([Effect::Acrylic])
                    .color(Color(14, 20, 26, 28))
                    .build(),
            )
            .initialization_script(
                "(function(){window.__THOUGHT_TOUR_DESKTOP__=true;window.__THOUGHT_TOUR_PLATFORM__='windows';window.__THOUGHT_TOUR_SURFACE__='liquid-glass';var apply=function(){if(!document.documentElement)return;document.documentElement.setAttribute('data-surface','liquid-glass');document.documentElement.setAttribute('data-platform','windows');};if(document.documentElement){apply();}else{document.addEventListener('DOMContentLoaded',apply,{once:true});}})();",
            );
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        builder = builder
            .background_color(Color(12, 20, 20, 255))
            .initialization_script("window.__THOUGHT_TOUR_DESKTOP__=true;");
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .transparent(true)
            .title_bar_style(TitleBarStyle::Overlay)
            .traffic_light_position(LogicalPosition::new(18.0, 31.0))
            .hidden_title(true)
            .effects(
                EffectsBuilder::new()
                    .effects([Effect::LiquidGlassRegular, Effect::UnderWindowBackground])
                    .state(EffectState::FollowsWindowActiveState)
                    .interactive(true)
                    .build(),
            )
            .initialization_script(
                "(function(){window.__THOUGHT_TOUR_DESKTOP__=true;window.__THOUGHT_TOUR_PLATFORM__='macos';window.__THOUGHT_TOUR_SURFACE__='liquid-glass';var apply=function(){if(!document.documentElement)return;document.documentElement.setAttribute('data-surface','liquid-glass');document.documentElement.setAttribute('data-platform','macos');};if(document.documentElement){apply();}else{document.addEventListener('DOMContentLoaded',apply,{once:true});}})();",
            );
    }

    if let Some(ref saved) = restored_state {
        builder = builder.position(saved.x as f64, saved.y as f64);
    } else if label == "main" {
        builder = builder.center();
    }

    let win = builder.build()?;

    if visible && restored_state.as_ref().is_some_and(|s| s.maximized) {
        let _ = win.maximize();
    }

    let event_win = win.clone();
    let event_label = label.clone();
    let event_port = app.state::<AppServerState>().port;
    let event_state_path = app.state::<AppServerState>().window_state_path.clone();
    let event_saved_arc = Arc::clone(&app.state::<AppServerState>().saved_window_state);

    win.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) if event_label == "main" => {
            if let Ok(mut guard) = event_saved_arc.lock() {
                if let Some(next) = capture_window_state(&event_win, guard.as_ref()) {
                    *guard = Some(next);
                }
            }
        }
        WindowEvent::CloseRequested { .. } if event_label == "main" => {
            if let Ok(mut guard) = event_saved_arc.lock() {
                if let Some(next) = capture_window_state(&event_win, guard.as_ref()) {
                    *guard = Some(next);
                }
                if let Some(ref current) = *guard {
                    let _ = save_window_state(&event_state_path, current);
                }
            }
        }
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            let target_win_id = window_id_from_label(&event_label).to_string();
            handle_dropped_paths(event_port, target_win_id, paths.clone());
        }
        _ => {}
    });

    Ok(win)
}

#[cfg(not(target_os = "windows"))]
fn create_new_project_window(app: &AppHandle, port: u16, origin_url: Url) -> Result<(), String> {
    let (status, body) = http_request(port, "POST", "/api/windows", Some("{}"))?;
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }
    let payload: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let id = payload["window"]["id"]
        .as_str()
        .filter(|id| *id != DEFAULT_WINDOW_ID && is_valid_window_id(id))
        .ok_or("服务未返回有效的新窗口 ID")?;
    let target_url = build_window_url(origin_url.as_str(), id)?;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(err) = open_or_focus_window(&handle, target_url, origin_url, true) {
            eprintln!("打开项目窗口失败：{err}");
        }
    })
    .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "windows"))]
fn trigger_open_repo_dialog(app: &AppHandle, port: u16) {
    let target_win = focused_or_main_window(app);
    let label = target_win
        .as_ref()
        .map(|w| w.label().to_string())
        .unwrap_or_else(|| "main".to_string());
    let win_id = window_id_from_label(&label).to_string();
    let handle = app.clone();

    std::thread::spawn(move || {
        match http_request_with_options(
            port,
            "POST",
            "/api/workspace/pick",
            Some("{}"),
            Some(&win_id),
            Duration::from_secs(300),
        ) {
            Ok((200, body)) => {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
                    let canceled = json["canceled"].as_bool().unwrap_or(false);
                    if !canceled {
                        if let Some(picked) = json["path"].as_str().filter(|s| !s.is_empty()) {
                            let path = PathBuf::from(picked);
                            if let Err(err) = scan_repo_in_window(port, &win_id, &path) {
                                eprintln!("切换本地仓库失败：{err}");
                            }
                        }
                    }
                }
            }
            Ok((501, _)) => {
                let fallback_label = label.clone();
                let main_handle = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(win) = main_handle
                        .get_webview_window(&fallback_label)
                        .or_else(|| main_handle.get_webview_window("main"))
                    {
                        let _ = win.eval(
                            "window.dispatchEvent(new CustomEvent('thought-tour:open-folder-picker'))",
                        );
                    }
                });
            }
            Ok((status, body)) => {
                eprintln!("打开本地仓库选择器失败（HTTP {status}）: {body}");
            }
            Err(err) => {
                eprintln!("调用本地仓库选择器失败：{err}");
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn setup_menu(app: &AppHandle) -> tauri::Result<()> {
    let open_repo_item = MenuItemBuilder::with_id("open_repo", "打开本地仓库…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let import_html_item = MenuItemBuilder::with_id("import_html", "导入静态 HTML 导览…")
        .accelerator("CmdOrCtrl+Shift+O")
        .build(app)?;
    let new_win_item = MenuItemBuilder::with_id("new_window", "新建项目窗口")
        .accelerator("CmdOrCtrl+Shift+N")
        .build(app)?;
    let open_browser_item =
        MenuItemBuilder::with_id("open_in_browser", "在系统浏览器中打开当前服务").build(app)?;
    let reload_item = MenuItemBuilder::with_id("reload", "刷新工作台")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;

    let file_menu = SubmenuBuilder::new(app, "文件")
        .item(&open_repo_item)
        .item(&import_html_item)
        .separator()
        .item(&new_win_item)
        .item(&open_browser_item)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?)
        .item(&PredefinedMenuItem::quit(app, Some("退出 ThoughtTour"))?)
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&PredefinedMenuItem::undo(app, Some("撤销"))?)
        .item(&PredefinedMenuItem::redo(app, Some("重做"))?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some("剪切"))?)
        .item(&PredefinedMenuItem::copy(app, Some("复制"))?)
        .item(&PredefinedMenuItem::paste(app, Some("粘贴"))?)
        .item(&PredefinedMenuItem::select_all(app, Some("全选"))?)
        .build()?;

    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(&reload_item)
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, Some("切换全屏"))?)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&PredefinedMenuItem::minimize(app, Some("最小化"))?)
        .item(&PredefinedMenuItem::close_window(app, Some("关闭"))?)
        .build()?;

    #[allow(unused_mut)]
    let mut builder = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(app, "ThoughtTour")
            .item(&PredefinedMenuItem::about(app, Some("关于 ThoughtTour"), None)?)
            .separator()
            .item(&PredefinedMenuItem::services(app, Some("服务"))?)
            .separator()
            .item(&PredefinedMenuItem::hide(app, Some("隐藏 ThoughtTour"))?)
            .item(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)
            .item(&PredefinedMenuItem::show_all(app, Some("全部显示"))?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, Some("退出 ThoughtTour"))?)
            .build()?;
        builder = builder.item(&app_menu);
    }

    let menu = builder
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&window_menu)
        .build()?;

    app.set_menu(menu)?;

    app.on_menu_event(|app_handle, event| {
        let state = app_handle.state::<AppServerState>();
        match event.id().as_ref() {
            "open_repo" => {
                trigger_open_repo_dialog(app_handle, state.port);
            }
            "import_html" => {
                if let Some(win) = focused_or_main_window(app_handle) {
                    let _ = win.eval(
                        "window.dispatchEvent(new CustomEvent('thought-tour:import-html-prompt'))",
                    );
                }
            }
            "new_window" => {
                let handle = app_handle.clone();
                let (port, origin) = (state.port, state.origin_url.clone());
                std::thread::spawn(move || {
                    if let Err(err) = create_new_project_window(&handle, port, origin) {
                        eprintln!("新建项目窗口失败：{err}");
                    }
                });
            }
            "open_in_browser" => {
                let _ = app_handle
                    .opener()
                    .open_url(state.origin.as_str(), None::<&str>);
            }
            "reload" => {
                if let Some(win) = focused_or_main_window(app_handle) {
                    let _ = win.eval("window.location.reload()");
                }
            }
            _ => {}
        }
    });

    Ok(())
}

pub fn run() {
    hydrate_mac_login_shell_path();
    let is_smoke = std::env::var("THOUGHT_TOUR_DESKTOP_SMOKE").ok().as_deref() == Some("1");
    let server_holder: Arc<Mutex<Option<EmbeddedServer>>> = Arc::new(Mutex::new(None));
    let shutdown_holder = Arc::clone(&server_holder);

    let mut builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());

    if !is_smoke {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(state) = app.try_state::<AppServerState>() {
                let port = state.port;
                if let Some(repo) = extract_repo_arg(&argv) {
                    std::thread::spawn(move || {
                        let _ = scan_repo_in_window(port, DEFAULT_WINDOW_ID, &repo);
                    });
                } else if let Some(html_file) = extract_html_arg(&argv) {
                    std::thread::spawn(move || {
                        let _ = import_html_in_window(port, DEFAULT_WINDOW_ID, &html_file);
                    });
                }
            }
            if let Some(win) = app.get_webview_window("main") {
                focus_window(&win);
            }
        }));
    }

    let app = builder
        .setup(move |app| {
            let resource_dir = app.path().resource_dir().ok();
            let paths = resolve_runtime_paths(resource_dir.as_deref())
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::NotFound, msg))?;

            let args: Vec<String> = std::env::args().collect();
            let initial_repo = extract_repo_arg(&args);
            let initial_html = extract_html_arg(&args);

            let embedded = EmbeddedServer::start(&paths, initial_repo.as_deref())
                .map_err(std::io::Error::other)?;

            let port = embedded.port;
            let origin = embedded.origin.clone();
            let node_path = embedded.node_path.clone();
            let origin_url = Url::parse(&origin)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;

            if let Ok(mut guard) = server_holder.lock() {
                *guard = Some(embedded);
            }

            let window_state_path = resolve_window_state_path(app.handle());
            let initial_window_state = load_window_state(&window_state_path);

            app.manage(AppServerState {
                port,
                origin: origin.clone(),
                origin_url: origin_url.clone(),
                window_state_path,
                saved_window_state: Arc::new(Mutex::new(initial_window_state)),
            });

            #[cfg(not(target_os = "windows"))]
            {
                let _ = setup_menu(app.handle());
            }

            let main_url = build_window_url(&origin, DEFAULT_WINDOW_ID)
                .map_err(std::io::Error::other)?;
            let _main_win = open_or_focus_window(app.handle(), main_url, origin_url, !is_smoke)?;

            if !is_smoke {
                if let Some(html_file) = initial_html {
                    std::thread::spawn(move || {
                        if let Err(err) = import_html_in_window(port, DEFAULT_WINDOW_ID, &html_file) {
                            eprintln!("启动导入静态 HTML 失败：{err}");
                        }
                    });
                }
            }

            if is_smoke {
                let (html_status, html) = http_request(port, "GET", "/", None).unwrap_or_else(|err| {
                    eprintln!("读取工作台失败：{err}");
                    (0, String::new())
                });
                let (skills_status, skills) =
                    http_request(port, "GET", "/api/skills", None).unwrap_or_else(|err| {
                        eprintln!("读取技能列表失败：{err}");
                        (0, String::new())
                    });
                let has_root = html.contains("<div id=\"root\">");
                let has_skills = serde_json::from_str::<serde_json::Value>(&skills).is_ok_and(|json| {
                    json["skills"].as_array().is_some_and(|items| !items.is_empty())
                });
                let passed = html_status == 200 && has_root && skills_status == 200 && has_skills;
                let smoke_payload = serde_json::json!({
                    "url": origin,
                    "port": port,
                    "nodePath": node_path,
                    "htmlStatus": html_status,
                    "hasRoot": has_root,
                    "skillsStatus": skills_status,
                    "hasSkills": has_skills,
                    "platform": std::env::consts::OS,
                    "arch": std::env::consts::ARCH
                });
                if passed {
                    println!("TAURI_SMOKE_OK {smoke_payload}");
                } else {
                    eprintln!("TAURI_SMOKE_FAILED {smoke_payload}");
                }
                app.handle().exit(if passed { 0 } else { 1 });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to build ThoughtTour Tauri application");

    app.run(move |app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            if let Some(state) = app_handle.try_state::<AppServerState>() {
                if let Ok(guard) = state.saved_window_state.lock() {
                    if let Some(ref current) = *guard {
                        let _ = save_window_state(&state.window_state_path, current);
                    }
                }
            }
            let server = shutdown_holder.lock().ok().and_then(|mut guard| guard.take());
            drop(server);
        }
    });
}
