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
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(4);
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
        let instance_id = uuid::Uuid::new_v4().to_string();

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

        cmd.env("THOUGHT_TOUR_INSTANCE_ID", &instance_id)
            .env("THOUGHT_TOUR_EXIT_ON_STDIN_EOF", "1")
            .env("THOUGHT_TOUR_APP_VERSION", env!("CARGO_PKG_VERSION"))
            .stdin(Stdio::piped())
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

        if let Err(err) = server.wait_until_healthy(&instance_id) {
            server.shutdown();
            return Err(err);
        }
        Ok(server)
    }

    fn wait_until_healthy(&mut self, instance_id: &str) -> Result<(), String> {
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
                if status == 200 && is_instance_healthy(&body, instance_id) {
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
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(b"shutdown\n");
            }
            let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => thread::sleep(HEALTH_POLL_INTERVAL),
                    Err(_) => break,
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn is_instance_healthy(body: &str, instance_id: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body).is_ok_and(|json| {
        json["ok"].as_bool() == Some(true) && json["instanceId"].as_str() == Some(instance_id)
    })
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
    http_request_with_options(port, method, path, json_body, None, Duration::from_secs(3))
}

/// Loopback HTTP/1.1 client with optional `X-Thought-Tour-Window` targeting and custom read timeout.
pub fn http_request_with_options(
    port: u16,
    method: &str,
    path: &str,
    json_body: Option<&str>,
    window_id: Option<&str>,
    read_timeout: Duration,
) -> Result<(u16, String), String> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500))
        .map_err(|e| format!("连接本地服务失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(read_timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let win_header = window_id
        .map(|id| format!("X-Thought-Tour-Window: {id}\r\n"))
        .unwrap_or_default();

    let body = json_body.unwrap_or("");
    let req = if json_body.is_some() {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{win_header}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    } else {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{win_header}Connection: close\r\n\r\n"
        )
    };

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送请求失败: {e}"))?;

    read_response(BufReader::new(stream)).map_err(|e| format!("读取响应失败: {e}"))
}

fn read_response(mut reader: impl BufRead) -> std::io::Result<(u16, String)> {
    use std::io::{Error, ErrorKind};

    let mut line = String::new();
    reader.read_line(&mut line)?;
    let status = line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| Error::new(ErrorKind::InvalidData, "Invalid HTTP status"))?;
    let mut chunked = false;
    let mut content_length = None;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(Error::new(ErrorKind::UnexpectedEof, "Incomplete HTTP headers"));
        }
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding") {
                chunked = value.split(',').any(|part| part.trim().eq_ignore_ascii_case("chunked"));
            } else if name.eq_ignore_ascii_case("content-length") {
                content_length = Some(value.trim().parse::<u64>()
                    .map_err(|e| Error::new(ErrorKind::InvalidData, e))?);
            }
        }
    }

    let mut body = Vec::new();
    if chunked {
        loop {
            line.clear();
            reader.read_line(&mut line)?;
            let size = u64::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16)
                .map_err(|e| Error::new(ErrorKind::InvalidData, e))?;
            if size == 0 {
                break;
            }
            if reader.by_ref().take(size).read_to_end(&mut body)? as u64 != size {
                return Err(Error::new(ErrorKind::UnexpectedEof, "Incomplete HTTP chunk"));
            }
            let mut end = [0; 2];
            reader.read_exact(&mut end)?;
            if end != *b"\r\n" {
                return Err(Error::new(ErrorKind::InvalidData, "Invalid HTTP chunk delimiter"));
            }
        }
    } else if let Some(length) = content_length {
        if reader.take(length).read_to_end(&mut body)? as u64 != length {
            return Err(Error::new(ErrorKind::UnexpectedEof, "Incomplete HTTP body"));
        }
    } else {
        reader.read_to_end(&mut body)?;
    }

    String::from_utf8(body)
        .map(|body| (status, body))
        .map_err(|e| Error::new(ErrorKind::InvalidData, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_chunked_response_with_extensions_and_trailers() {
        let response = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n\
            5;ext=value\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: done\r\n\r\n";
        assert_eq!(read_response(&response[..]).unwrap(), (200, "hello world".into()));
    }

    #[test]
    fn decodes_content_length_in_bytes() {
        let response = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n你好";
        assert_eq!(read_response(response.as_bytes()).unwrap(), (200, "你好".into()));
        assert!(read_response(&b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nshort"[..]).is_err());
    }

    #[test]
    fn health_requires_matching_instance() {
        assert!(is_instance_healthy(r#"{"ok":true,"instanceId":"expected"}"#, "expected"));
        assert!(!is_instance_healthy(r#"{"ok":true,"instanceId":"other"}"#, "expected"));
        assert!(!is_instance_healthy(r#"{"ok":true}"#, "expected"));
    }
}
