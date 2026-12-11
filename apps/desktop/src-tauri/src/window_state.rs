use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const MIN_WINDOW_WIDTH: u32 = 960;
pub const MIN_WINDOW_HEIGHT: u32 = 640;
pub const DEFAULT_WINDOW_WIDTH: u32 = 1440;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 900;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedWindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Default for SavedWindowState {
    fn default() -> Self {
        Self {
            x: 80,
            y: 60,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            maximized: false,
        }
    }
}

/// Ensures restored window bounds stay >= minimum size and visible on at least one attached monitor.
pub fn clamp_window_state(
    state: &SavedWindowState,
    monitors: &[MonitorBounds],
) -> SavedWindowState {
    let mut width = state.width.max(MIN_WINDOW_WIDTH);
    let mut height = state.height.max(MIN_WINDOW_HEIGHT);
    let mut x = state.x;
    let mut y = state.y;

    if !monitors.is_empty() {
        let visible_on_any = monitors.iter().any(|m| {
            let m_right = m.x.saturating_add(m.width as i32);
            let m_bottom = m.y.saturating_add(m.height as i32);
            let w_right = x.saturating_add(width as i32);
            let titlebar_bottom = y.saturating_add(48);
            let overlap_x = w_right > m.x.saturating_add(64) && x < m_right.saturating_sub(64);
            let overlap_y = titlebar_bottom > m.y && y < m_bottom.saturating_sub(48);
            overlap_x && overlap_y
        });

        if !visible_on_any {
            let primary = monitors[0];
            width = width.min(primary.width.max(MIN_WINDOW_WIDTH));
            height = height.min(primary.height.max(MIN_WINDOW_HEIGHT));
            let offset_x = ((primary.width as i32).saturating_sub(width as i32)) / 2;
            let offset_y = ((primary.height as i32).saturating_sub(height as i32)) / 2;
            x = primary.x.saturating_add(offset_x.max(0));
            y = primary.y.saturating_add(offset_y.max(0));
        }
    }

    SavedWindowState {
        x,
        y,
        width,
        height,
        maximized: state.maximized,
    }
}

pub fn load_window_state(path: &Path) -> Option<SavedWindowState> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: SavedWindowState = serde_json::from_str(&raw).ok()?;
    if parsed.width == 0 || parsed.height == 0 {
        return None;
    }
    Some(parsed)
}

pub fn save_window_state(path: &Path, state: &SavedWindowState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建窗口状态目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    let tmp_path: PathBuf = path.with_extension("json.tmp");
    fs::write(&tmp_path, json).map_err(|e| format!("写入窗口状态临时文件失败: {e}"))?;
    if fs::rename(&tmp_path, path).is_err() {
        // Windows rename onto an existing file can fail; fall back to direct overwrite.
        let _ = fs::remove_file(&tmp_path);
        fs::write(path, serde_json::to_string_pretty(state).map_err(|e| e.to_string())?)
            .map_err(|e| format!("保存窗口状态失败: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_minimum_dimensions_and_recovers_offscreen_window() {
        let primary = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let offscreen = SavedWindowState {
            x: 3400,
            y: 120,
            width: 600,
            height: 400,
            maximized: false,
        };
        let clamped = clamp_window_state(&offscreen, &[primary]);
        assert_eq!(clamped.width, MIN_WINDOW_WIDTH);
        assert_eq!(clamped.height, MIN_WINDOW_HEIGHT);
        assert!(clamped.x >= 0 && clamped.x < 1920);
        assert!(clamped.y >= 0 && clamped.y < 1080);
    }

    #[test]
    fn preserves_valid_position_on_secondary_monitor() {
        let monitors = [
            MonitorBounds { x: 0, y: 0, width: 1920, height: 1080 },
            MonitorBounds { x: 1920, y: 0, width: 2560, height: 1440 },
        ];
        let valid = SavedWindowState {
            x: 2100,
            y: 120,
            width: 1500,
            height: 920,
            maximized: true,
        };
        let clamped = clamp_window_state(&valid, &monitors);
        assert_eq!(clamped, valid);
    }

    #[test]
    fn persists_and_reloads_window_state_and_handles_corrupt_file() {
        let dir = std::env::temp_dir().join(format!("tt-win-state-{}", uuid::Uuid::new_v4()));
        let file = dir.join("window-state.json");
        let state = SavedWindowState {
            x: 120,
            y: 80,
            width: 1600,
            height: 960,
            maximized: false,
        };
        save_window_state(&file, &state).unwrap();
        assert_eq!(load_window_state(&file), Some(state));

        fs::write(&file, "{broken json").unwrap();
        assert_eq!(load_window_state(&file), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
