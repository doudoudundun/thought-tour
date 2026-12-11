mod config;
mod server;

use std::sync::{Arc, Mutex};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(not(target_os = "macos"))]
use tauri::webview::Color;
use tauri::webview::NewWindowResponse;
#[cfg(target_os = "macos")]
use tauri::window::{Effect, EffectState, EffectsBuilder};
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, TitleBarStyle};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::config::{
    build_window_url, extract_repo_arg, extract_window_id, hydrate_mac_login_shell_path,
    is_allowed_local_navigation, is_safe_external_url, is_valid_window_id, resolve_runtime_paths, window_label_for_id,
    DEFAULT_WINDOW_ID,
};
use crate::server::{http_request, EmbeddedServer};

struct AppServerState {
    port: u16,
    origin: String,
    origin_url: Url,
}

fn focus_window(win: &WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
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

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target_url))
        .title("ThoughtTour")
        .inner_size(1440.0, 900.0)
        .min_inner_size(960.0, 640.0)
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

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.background_color(Color(12, 20, 20, 255));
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
                "(function(){window.__THOUGHT_TOUR_SURFACE__='liquid-glass';if(document.documentElement){document.documentElement.setAttribute('data-surface','liquid-glass');}else{document.addEventListener('DOMContentLoaded',function(){document.documentElement&&document.documentElement.setAttribute('data-surface','liquid-glass');},{once:true});}})();",
            );
    }

    if label == "main" {
        builder = builder.center();
    }

    builder.build()
}

fn create_new_project_window(app: &AppHandle, port: u16, origin_url: Url) -> Result<(), String> {
    let (status, body) = http_request(port, "POST", "/api/windows", Some("{}"))?;
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }
    let payload: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let id = payload["window"]["id"].as_str()
        .filter(|id| *id != DEFAULT_WINDOW_ID && is_valid_window_id(id))
        .ok_or("服务未返回有效的新窗口 ID")?;
    let target_url = build_window_url(origin_url.as_str(), id)?;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(err) = open_or_focus_window(&handle, target_url, origin_url, true) {
            eprintln!("打开项目窗口失败：{err}");
        }
    }).map_err(|e| e.to_string())
}

fn setup_menu(app: &AppHandle) -> tauri::Result<()> {
    let new_win_item = MenuItemBuilder::with_id("new_window", "新建项目窗口")
        .accelerator("CmdOrCtrl+Shift+N")
        .build(app)?;
    let open_browser_item =
        MenuItemBuilder::with_id("open_in_browser", "在系统浏览器中打开当前服务").build(app)?;
    let reload_item = MenuItemBuilder::with_id("reload", "刷新工作台")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;

    let file_menu = SubmenuBuilder::new(app, "文件")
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
                let active = app_handle.webview_windows().into_values().find(|win| matches!(win.is_focused(), Ok(true)));
                if let Some(win) = active.or_else(|| app_handle.get_webview_window("main")) {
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
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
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

            app.manage(AppServerState {
                port,
                origin: origin.clone(),
                origin_url: origin_url.clone(),
            });

            let _ = setup_menu(app.handle());

            let main_url = build_window_url(&origin, DEFAULT_WINDOW_ID)
                .map_err(std::io::Error::other)?;
            let _main_win = open_or_focus_window(app.handle(), main_url, origin_url, !is_smoke)?;

            if is_smoke {
                let (html_status, html) = http_request(port, "GET", "/", None).unwrap_or_else(|err| {
                    eprintln!("读取工作台失败：{err}");
                    (0, String::new())
                });
                let (skills_status, skills) = http_request(port, "GET", "/api/skills", None).unwrap_or_else(|err| {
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

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            let server = shutdown_holder.lock().ok().and_then(|mut guard| guard.take());
            drop(server);
        }
    });
}
