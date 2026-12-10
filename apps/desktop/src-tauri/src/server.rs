use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::config::{pick_available_port, resolve_node_binary, RuntimePaths};

const START_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(60);
const MAX_STDERR_TAIL: usize = 800;

pub struct EmbeddedServer {
    child: Option<Child>,
    pub port: u16,
    pub origin: String,
    pub node_path: String,
    stderr_tail: Arc<Mutex<String>>,
}

impl EmbeddedServer {
    /// Spawns the bundled ThoughtTour local Node server (`server/cli.cjs`) on a free
    /// loopback port and waits until `GET /api/health` responds `200 OK`.
    pub fn start(paths: &RuntimePaths, initial_repo: Option<&Path>) -> Result<Self, String> {
        let node_bin = resolve_node_binary(&paths.resource_root).ok_or_else(|| {
            "未检测到可用的 Node.js 运行时（需 Node.js >= 22.15）。请安装 Node.js 或设置环境变量 THOUGHT_TOUR_NODE_PATH。"
                .to_string()
        })?;
        let port = pick_available_port()?;
        let origin = format!("http://127.0.0.1:{port}");

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&paths.server_cli);
        if let Some(repo) = initial_repo {
            cmd.arg(repo);
        } else {
            cmd.arg("--no-scan");
        }
        cmd.args([
            "--port",
            &port.to_string(),
            "--no-browser",
            "--web-dist",
        ])
        .arg(&paths.web_dist);

        if let Some(skills) = &paths.skills_dir {
            cmd.arg("--skills-dir").arg(skills);
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动内置 Node 服务失败（{}）: {e}", node_bin.display()))?;

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    if let Ok(mut guard) = tail.lock() {
                        guard.push_str(&line);
                        guard.push('\n');
                        if guard.len() > MAX_STDERR_TAIL {
                            let trim_at = guard.len() - MAX_STDERR_TAIL;
                            let safe_idx = guard
                                .char_indices()
                                .find(|(i, _)| *i >= trim_at)
                                .map(|(i, _)| i)
                                .unwrap_or(0);
                            guard.drain(..safe_idx);
                        }
                    }
                }
            });
        }

        let mut server = Self {
            child: Some(child),
            port,
            origin,
            node_path: node_bin.display().to_string(),
            stderr_tail,
        };

        if let Err(err) = server.wait_until_healthy() {
            server.shutdown();
            return Err(err);
        }
        Ok(server)
    }

    fn wait_until_healthy(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(child) = self.child.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    let tail = self
                        .stderr_tail
                        .lock()
                        .map(|g| g.trim().to_string())
                        .unwrap_or_default();
                    return Err(format!(
                        "ThoughtTour 本地服务提前退出（{status}）{}",
                        if tail.is_empty() {
                            String::new()
                        } else {
                            format!("：{tail}")
                        }
                    ));
                }
            }

            if let Ok((status, body)) = http_request(self.port, "GET", "/api/health", None) {
                if status == 200 && body.contains("\"ok\":true") {
                    return Ok(());
                }
            }
            thread::sleep(HEALTH_POLL_INTERVAL);
        }

        Err(format!(
            "ThoughtTour 本地服务在 {} 秒内未就绪（端口 {}）。",
            START_TIMEOUT.as_secs(),
            self.port
        ))
    }

    pub fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for EmbeddedServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Minimal loopback HTTP/1.1 client using `std::net::TcpStream` (zero extra crate overhead).
pub fn http_request(
    port: u16,
    method: &str,
    path: &str,
    json_body: Option<&str>,
) -> Result<(u16, String), String> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500))
        .map_err(|e| format!("连接本地服务失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

    let body = json_body.unwrap_or("");
    let req = if json_body.is_some() {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    } else {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )
    };

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送请求失败: {e}"))?;

    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| format!("读取响应失败: {e}"))?;

    let (head, body_str) = raw.split_once("\r\n\r\n").unwrap_or((raw.as_str(), ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);

    Ok((status, body_str.to_string()))
}
