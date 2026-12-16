mod server;

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const MAIN: &str = "main";

fn create_main_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title("WaveRoom")
        .inner_size(1280.0, 800.0)
        .min_inner_size(900.0, 600.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .background_color(tauri::window::Color(7, 8, 11, 255))
        // The UI draws its own dark titlebar (drag region + window controls), so the OS frame goes away.
        .decorations(false)
        .shadow(true)
        // Let the page handle drag & drop (uploading tracks to Music Jam).
        .disable_drag_drop_handler()
        // Calls need the camera, microphone and screen capture. Everything else (location,
        // notifications, clipboard, MIDI, ...) keeps the platform's default behaviour.
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Camera
            | PermissionKind::Microphone
            | PermissionKind::DisplayCapture => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        });

    // macOS keeps its native traffic-light buttons, floated over our titlebar.
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    let window = builder.build()?;

    // WebKitGTK ships with media capture switched off, and it denies the device-list request that
    // gives the mic/camera pickers their names.
    #[cfg(target_os = "linux")]
    window.with_webview(|webview| {
        use webkit2gtk::glib::ObjectExt;
        use webkit2gtk::{PermissionRequestExt, SettingsExt, WebViewExt};
        let view = webview.inner();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
            settings.set_enable_webrtc(true);
            settings.set_enable_mediasource(true);
            settings.set_media_playback_requires_user_gesture(false);
        }
        view.connect_permission_request(|_, request| {
            if request.is::<webkit2gtk::DeviceInfoPermissionRequest>() {
                request.allow();
                return true;
            }
            false
        });
    })?;

    Ok(window)
}

/// Starts the room server off the main thread, then points the window at it.
fn boot_server(app: AppHandle) {
    std::thread::spawn(move || {
        let result = server::start(&app);
        let Some(window) = app.get_webview_window(MAIN) else {
            return;
        };
        match result {
            Ok(started) => {
                let url = format!("http://127.0.0.1:{}/", started.http_port);
                match Url::parse(&url) {
                    Ok(url) => {
                        if let Err(err) = window.navigate(url) {
                            show_start_error(
                                &window,
                                &format!("Couldn't open the room UI: {err}"),
                                &started.log_path.display().to_string(),
                            );
                        }
                    }
                    Err(err) => show_start_error(&window, &err.to_string(), ""),
                }
            }
            Err(message) => {
                let log = app
                    .path()
                    .app_log_dir()
                    .map(|d| d.join("server.log").display().to_string())
                    .unwrap_or_default();
                show_start_error(&window, &message, &log);
            }
        }
    });
}

fn show_start_error(window: &tauri::WebviewWindow, message: &str, log_path: &str) {
    let script = format!(
        "window.waveroomStartFailed && window.waveroomStartFailed({}, {});",
        serde_json::to_string(message).unwrap_or_else(|_| "\"\"".into()),
        serde_json::to_string(log_path).unwrap_or_else(|_| "\"\"".into())
    );
    let _ = window.eval(&script);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // A second launch focuses the running window instead of starting another server.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window(MAIN) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init());

    // 1-click updates from GitHub Releases (latest.json) and relaunch after installing.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    let app = builder
        .manage(server::ServerProcess::default())
        .setup(|app| {
            create_main_window(app.handle())?;
            boot_server(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building WaveRoom");

    app.run(|handle, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == MAIN => {
            server::stop(handle);
        }
        RunEvent::Exit => server::stop(handle),
        _ => {}
    });
}
