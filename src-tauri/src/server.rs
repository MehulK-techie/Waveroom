//! The embedded WaveRoom room server.
//!
//! The desktop app ships the bundled Node server (`resources/server/server.cjs`) plus a pinned
//! Node.js runtime as a sidecar. On launch we pick free ports, start the server as a child
//! process, wait for `/health`, and hand back the local URL for the webview. The child keeps a
//! pipe to our stdin open: when the app exits (or crashes) the pipe closes and the server exits
//! with it, so no orphan Node process is left behind.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

/// Default ports, the same as running `npm start`. If either is taken we fall back to the next
/// free one (up to +20), then to any free port the OS hands out.
pub const DEFAULT_HTTP_PORT: u16 = 3000;
pub const DEFAULT_HTTPS_PORT: u16 = 3443;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);

/// The running server child process, so it can be stopped when the app exits.
#[derive(Default)]
pub struct ServerProcess(pub Mutex<Option<Child>>);

pub struct Started {
    pub http_port: u16,
    pub log_path: PathBuf,
}

fn port_is_free(port: u16) -> bool {
    TcpListener::bind(("0.0.0.0", port)).is_ok()
}

fn pick_port(preferred: u16, avoid: u16) -> u16 {
    for port in preferred..preferred.saturating_add(20) {
        if port != avoid && port_is_free(port) {
            return port;
        }
    }
    TcpListener::bind(("0.0.0.0", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(preferred)
}

fn env_port(name: &str, fallback: u16) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(fallback)
}

/// `GET /health` must answer 200 before the webview is pointed at the server.
pub fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let request =
        format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    let n = stream.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

/// The bundled Node runtime sits next to the app executable (Tauri's `externalBin`).
/// In development without a fetched sidecar, fall back to `node` on PATH.
fn node_binary() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
    {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(name)
}

fn server_entry(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join("server").join("server.cjs");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    // `tauri dev` before resources were copied: use the freshly built bundle in the repo.
    let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/server/server.cjs");
    dev.is_file().then_some(dev)
}

/// Starts the server and blocks until `/health` answers (or a timeout / early exit).
pub fn start(app: &AppHandle) -> Result<Started, String> {
    let entry = server_entry(app).ok_or(
        "The bundled WaveRoom server (server/server.cjs) is missing. Run `npm run build` first.",
    )?;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data folder: {e}"))?;
    let log_dir = app
        .path()
        .app_log_dir()
        .unwrap_or_else(|_| data_dir.join("logs"));
    fs::create_dir_all(&data_dir)
        .map_err(|e| format!("Can't create {}: {e}", data_dir.display()))?;
    fs::create_dir_all(&log_dir).map_err(|e| format!("Can't create {}: {e}", log_dir.display()))?;
    let log_path = log_dir.join("server.log");
    let log =
        File::create(&log_path).map_err(|e| format!("Can't write {}: {e}", log_path.display()))?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;

    let http_port = pick_port(env_port("HTTP_PORT", DEFAULT_HTTP_PORT), 0);
    let https_port = pick_port(env_port("PORT", DEFAULT_HTTPS_PORT), http_port);

    let mut cmd = Command::new(node_binary());
    cmd.arg(&entry)
        .current_dir(entry.parent().unwrap_or(&data_dir))
        .env("HTTP_PORT", http_port.to_string())
        .env("PORT", https_port.to_string())
        .env("CLOUD_MODE", "false")
        .env("WAVEROOM_DESKTOP", "1")
        .env("WAVEROOM_EXIT_ON_STDIN_CLOSE", "1")
        .env("WAVEROOM_DATA_DIR", &data_dir)
        .env("WAVEROOM_VERSION", app.package_info().version.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().map_err(|e| {
        format!(
            "Couldn't start the bundled Node.js runtime ({}): {e}",
            node_binary().display()
        )
    })?;
    let state = app.state::<ServerProcess>();
    *state.0.lock().map_err(|_| "server lock poisoned")? = Some(child);

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while Instant::now() < deadline {
        if health_ok(http_port) {
            return Ok(Started {
                http_port,
                log_path,
            });
        }
        if let Some(child) = state.0.lock().map_err(|_| "server lock poisoned")?.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "The WaveRoom server exited during startup ({status})."
                ));
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    stop(app);
    Err(format!(
        "The WaveRoom server did not answer on port {http_port} within {}s.",
        STARTUP_TIMEOUT.as_secs()
    ))
}

/// Stops the server: close its stdin (it exits on its own), then kill it if it lingers.
pub fn stop(app: &AppHandle) {
    let Some(state) = app.try_state::<ServerProcess>() else {
        return;
    };
    let Ok(mut guard) = state.0.lock() else {
        return;
    };
    let Some(mut child) = guard.take() else {
        return;
    };
    drop(child.stdin.take());
    let deadline = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}
