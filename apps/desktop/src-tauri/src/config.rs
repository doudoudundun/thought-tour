use std::env;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use url::Url;

pub const DEFAULT_WINDOW_ID: &str = "default";

#[derive(Debug, Clone)]
pub struct RuntimePaths {
    pub server_cli: PathBuf,
    pub web_dist: PathBuf,
    pub skills_dir: Option<PathBuf>,
    pub resource_root: PathBuf,
}

/// Strips Windows extended-length verbatim prefixes (`\\?\` / `\\?\UNC\`) returned by
/// `fs::canonicalize` / Tauri's `resource_dir()` so Node.js `realpathSync` handles them cleanly.
pub fn normalize_fs_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{stripped}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

/// Resolves embedded `server/cli.cjs`, `web/`, and `skills/` across both
/// `tauri dev` (`src-tauri/resources/...`) and packaged Windows/macOS bundles.
pub fn resolve_runtime_paths(resource_dir: Option<&Path>) -> Result<RuntimePaths, String> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(dir) = resource_dir {
        let clean = normalize_fs_path(dir);
        roots.push(clean.clone());
        roots.push(clean.join("resources"));
    }
    if let Ok(exe) = env::current_exe() {
        let clean_exe = normalize_fs_path(&exe);
        if let Some(exe_dir) = clean_exe.parent() {
            roots.push(exe_dir.to_path_buf());
            roots.push(exe_dir.join("resources"));
            // macOS .app/Contents/MacOS -> .app/Contents/Resources
            if let Some(contents_dir) = exe_dir.parent() {
                roots.push(contents_dir.join("Resources"));
                roots.push(contents_dir.join("Resources").join("resources"));
            }
        }
    }
    let dev_resources = normalize_fs_path(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources"));
    roots.push(dev_resources);

    for root in &roots {
        let cli = root.join("server").join("cli.cjs");
        let web = root.join("web");
        if cli.is_file() && web.join("index.html").is_file() {
            let skills_candidate = root.join("skills");
            let skills_dir = if skills_candidate.is_dir() {
                Some(normalize_fs_path(&skills_candidate))
            } else {
                None
            };
            return Ok(RuntimePaths {
                server_cli: normalize_fs_path(&cli),
                web_dist: normalize_fs_path(&web),
                skills_dir,
                resource_root: normalize_fs_path(root),
            });
        }
    }

    Err(
        "找不到内置的 ThoughtTour 服务资源（server/cli.cjs 与 web/index.html）。请先运行 pnpm build:desktop。"
            .to_string(),
    )
}

/// Ordered candidate loopback ports: 4318 (VS Code interoperable) -> 4320 (stable desktop fallback) -> 0 (ephemeral).
pub fn resolve_preferred_ports() -> Vec<u16> {
    let raw = env::var("THOUGHT_TOUR_DESKTOP_PORT")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            env::var("THOUGHT_TOUR_PORT")
                .ok()
                .filter(|v| !v.trim().is_empty())
        });

    if let Some(val) = raw {
        if let Ok(port) = val.trim().parse::<u16>() {
            return if port == 0 { vec![0] } else { vec![port, 0] };
        }
    }
    vec![4318, 4320, 0]
}

/// Finds an available loopback port from the preferred list.
pub fn pick_available_port() -> Result<u16, String> {
    for candidate in resolve_preferred_ports() {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", candidate)) {
            if let Ok(addr) = listener.local_addr() {
                return Ok(addr.port());
            }
        }
    }
    Err("无法在 127.0.0.1 分配可用本地端口。".to_string())
}

/// Validates ThoughtTour window IDs (`^[A-Za-z0-9_-]{1,64}$`).
pub fn is_valid_window_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Extracts a validated `?win=` window ID from a local URL (defaulting to `"default"`).
pub fn extract_window_id(target: &Url) -> String {
    for (k, v) in target.query_pairs() {
        if k == "win" {
            let trimmed = v.trim();
            if is_valid_window_id(trimmed) {
                return trimmed.to_string();
            }
        }
    }
    DEFAULT_WINDOW_ID.to_string()
}

/// Maps a ThoughtTour window ID to a safe Tauri window label (`"main"` or `"win-<id>"`).
pub fn window_label_for_id(window_id: &str) -> String {
    if window_id == DEFAULT_WINDOW_ID || !is_valid_window_id(window_id) {
        "main".to_string()
    } else {
        format!("win-{}", window_id)
    }
}

/// Inverse of `window_label_for_id`: maps a Tauri window label back to a ThoughtTour window ID.
pub fn window_id_from_label(label: &str) -> &str {
    if label == "main" {
        DEFAULT_WINDOW_ID
    } else if let Some(rest) = label.strip_prefix("win-") {
        if is_valid_window_id(rest) {
            rest
        } else {
            DEFAULT_WINDOW_ID
        }
    } else {
        DEFAULT_WINDOW_ID
    }
}

/// Builds a loopback workbench URL for a server origin and optional window ID.
pub fn build_window_url(origin: &str, window_id: &str) -> Result<Url, String> {
    let mut url = Url::parse(origin).map_err(|e| format!("无效服务地址: {e}"))?;
    if window_id != DEFAULT_WINDOW_ID && is_valid_window_id(window_id) {
        url.query_pairs_mut().append_pair("win", window_id);
    }
    Ok(url)
}

/// Strict navigation allowlist: permits only same-origin loopback URLs inside WebViews.
pub fn is_allowed_local_navigation(target: &Url, server_origin: &Url) -> bool {
    (target.scheme() == "http" || target.scheme() == "https")
        && target.origin() == server_origin.origin()
}

/// Permits opening external URLs only for safe http/https schemes.
pub fn is_safe_external_url(target: &Url) -> bool {
    target.scheme() == "https" || target.scheme() == "http"
}

fn compatible_node_version(raw: &str) -> bool {
    let Some(version) = raw.trim().strip_prefix('v') else {
        return false;
    };
    let parts: Result<Vec<u32>, _> = version.split('.').map(str::parse).collect();
    matches!(parts.as_deref(), Ok([major, minor, patch]) if (*major, *minor, *patch) >= (22, 15, 0))
}

#[cfg(test)]
#[test]
fn compares_node_versions_numerically() {
    for allowed in ["v22.15.0\r\n", "v22.16.1", "v23.0.0", "v100.0.0"] {
        assert!(compatible_node_version(allowed), "{allowed}");
    }
    for rejected in ["v16.20.2", "v18.20.8", "v20.19.0", "v22.9.0", "v22.14.9", "v22.15.0-rc.1", "22.15.0", "bad"] {
        assert!(!compatible_node_version(rejected), "{rejected}");
    }
}

fn is_compatible_node(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let mut cmd = Command::new(path);
    cmd.arg("-v").stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.output().is_ok_and(|output| {
        output.status.success() && compatible_node_version(&String::from_utf8_lossy(&output.stdout))
    })
}

/// Resolves the Node.js runtime executable:
/// 1. Optional bundled sidecar under `<resource_root>/runtime/node(.exe)`
/// 2. Explicit `THOUGHT_TOUR_NODE_PATH` environment override
/// 3. `node` on `PATH`
/// 4. Well-known Windows / macOS installation locations (Program Files, Homebrew, Volta, nvm)
pub fn resolve_node_binary(resource_root: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    let bin_name = "node.exe";
    #[cfg(not(windows))]
    let bin_name = "node";

    let bundled = resource_root.join("runtime").join(bin_name);
    if is_compatible_node(&bundled) {
        return Some(bundled);
    }

    if let Ok(explicit) = env::var("THOUGHT_TOUR_NODE_PATH") {
        let candidate = PathBuf::from(explicit.trim());
        if is_compatible_node(&candidate) {
            return Some(candidate);
        }
    }

    if let Some(path) = env::var_os("PATH") {
        if let Some(candidate) = env::split_paths(&path)
            .map(|dir| dir.join(bin_name))
            .find(|path| is_compatible_node(path))
        {
            return Some(candidate);
        }
    }

    #[cfg(windows)]
    {
        let mut candidates = Vec::new();
        if let Ok(pf) = env::var("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs").join("node.exe"));
        }
        if let Ok(local) = env::var("LOCALAPPDATA") {
            candidates.push(PathBuf::from(&local).join("Programs").join("nodejs").join("node.exe"));
            candidates.push(PathBuf::from(&local).join("Volta").join("bin").join("node.exe"));
            candidates.push(PathBuf::from(&local).join("fnm_multishells").join("node.exe"));
        }
        for c in candidates {
            if is_compatible_node(&c) {
                return Some(c);
            }
        }
    }

    #[cfg(not(windows))]
    {
        let mut candidates = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ];
        if let Ok(home) = env::var("HOME") {
            let home_path = PathBuf::from(home);
            candidates.push(home_path.join(".volta/bin/node"));
            candidates.push(home_path.join(".local/bin/node"));
            let nvm_versions = home_path.join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(nvm_versions) {
                let mut version_bins: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("bin/node"))
                    .filter(|p| p.is_file())
                    .collect();
                version_bins.sort();
                candidates.splice(0..0, version_bins.into_iter().rev());
            }
        }
        for c in candidates {
            if is_compatible_node(&c) {
                return Some(c);
            }
        }
    }

    None
}

/// On macOS, GUI apps launched from Finder/Dock inherit a minimal PATH.
/// Hydrates PATH from the user's login shell and standard Homebrew/local bins.
#[cfg(target_os = "macos")]
pub fn hydrate_mac_login_shell_path() {
    use std::process::{Command, Stdio};

    const START: &str = "__TT_PATH_START__";
    const END: &str = "__TT_PATH_END__";
    let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let probe = format!("printf '{START}%s{END}' \"$PATH\"");

    let shell_path = Command::new(&shell)
        .args(["-ilc", &probe])
        .env("DISABLE_AUTO_UPDATE", "true")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|stdout| {
            let s = stdout.find(START)? + START.len();
            let e = stdout[s..].find(END)?;
            let val = stdout[s..s + e].trim();
            if val.is_empty() {
                None
            } else {
                Some(val.to_string())
            }
        });

    let home = env::var("HOME").unwrap_or_default();
    let fallback = format!(
        "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:{home}/.local/bin:{home}/.volta/bin:{home}/.cargo/bin"
    );
    let current = env::var("PATH").unwrap_or_default();

    let mut seen = std::collections::HashSet::new();
    let mut merged = Vec::new();
    for source in [shell_path.as_deref().unwrap_or(""), &current, &fallback] {
        for part in source.split(':') {
            let trimmed = part.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                merged.push(trimmed.to_string());
            }
        }
    }
    if !merged.is_empty() {
        env::set_var("PATH", merged.join(":"));
    }
}

#[cfg(not(target_os = "macos"))]
pub fn hydrate_mac_login_shell_path() {}

/// Extracts an optional existing repository directory passed on CLI arguments.
pub fn extract_repo_arg(args: &[String]) -> Option<PathBuf> {
    for arg in args.iter().skip(1) {
        let trimmed = arg.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        let path = normalize_fs_path(&PathBuf::from(trimmed));
        if path.is_dir() {
            return Some(path);
        }
    }
    None
}

/// Returns true if a path points to a readable `.html` / `.htm` file.
pub fn is_html_tour_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
}

/// Extracts an optional existing `.html` walkthrough file passed on CLI arguments.
pub fn extract_html_arg(args: &[String]) -> Option<PathBuf> {
    for arg in args.iter().skip(1) {
        let trimmed = arg.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        let path = normalize_fs_path(&PathBuf::from(trimmed));
        if is_html_tour_file(&path) {
            return Some(path);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_window_ids_and_urls() {
        assert!(is_valid_window_id("default"));
        assert!(is_valid_window_id("w-abc_123"));
        assert!(!is_valid_window_id(""));
        assert!(!is_valid_window_id("../evil"));

        let u1 = Url::parse("http://127.0.0.1:4320/?win=w-abc").unwrap();
        assert_eq!(extract_window_id(&u1), "w-abc");
        assert_eq!(window_label_for_id("w-abc"), "win-w-abc");
        assert_eq!(window_label_for_id("default"), "main");
        assert_eq!(window_id_from_label("main"), "default");
        assert_eq!(window_id_from_label("win-w-abc"), "w-abc");
        assert_eq!(window_id_from_label("win-../bad"), "default");

        let bad = Url::parse("http://127.0.0.1:4320/?win=../bad").unwrap();
        assert_eq!(extract_window_id(&bad), "default");

        assert_eq!(
            build_window_url("http://127.0.0.1:4320", "w-1").unwrap().as_str(),
            "http://127.0.0.1:4320/?win=w-1"
        );
        assert_eq!(
            build_window_url("http://127.0.0.1:4320", "default").unwrap().as_str(),
            "http://127.0.0.1:4320/"
        );
    }

    #[test]
    fn strips_windows_verbatim_path_prefixes() {
        assert_eq!(
            normalize_fs_path(Path::new(r"\\?\D:\projects\thought-tour\cli.cjs")),
            PathBuf::from(r"D:\projects\thought-tour\cli.cjs")
        );
        assert_eq!(
            normalize_fs_path(Path::new(r"\\?\UNC\server\share\repo")),
            PathBuf::from(r"\\server\share\repo")
        );
        assert_eq!(
            normalize_fs_path(Path::new("/Users/dev/thought-tour/cli.cjs")),
            PathBuf::from("/Users/dev/thought-tour/cli.cjs")
        );
    }

    #[test]
    fn enforces_same_origin_loopback_navigation_and_safe_external_schemes() {
        let origin = Url::parse("http://127.0.0.1:4320").unwrap();
        assert!(is_allowed_local_navigation(
            &Url::parse("http://127.0.0.1:4320/?win=w-1").unwrap(),
            &origin
        ));
        assert!(!is_allowed_local_navigation(
            &Url::parse("http://127.0.0.1:4318/").unwrap(),
            &origin
        ));
        assert!(!is_allowed_local_navigation(
            &Url::parse("https://example.com/").unwrap(),
            &origin
        ));
        assert!(!is_allowed_local_navigation(
            &Url::parse("file:///C:/Windows/win.ini").unwrap(),
            &origin
        ));

        assert!(is_safe_external_url(&Url::parse("https://github.com").unwrap()));
        assert!(is_safe_external_url(&Url::parse("http://localhost:3000").unwrap()));
        assert!(!is_safe_external_url(&Url::parse("javascript:alert(1)").unwrap()));
        assert!(!is_safe_external_url(&Url::parse("file:///etc/passwd").unwrap()));
    }
}
