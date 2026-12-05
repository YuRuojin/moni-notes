use crate::model::{Vault, WorkspaceData, WorkspacePreferences, WorkspaceSnapshot};
use atomicwrites::{AtomicFile, OverwriteBehavior};
use notify::RecommendedWatcher;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct AppState {
    pub config_dir: PathBuf,
    pub workspace: Mutex<WorkspaceData>,
    pub preferences: Mutex<WorkspacePreferences>,
    pub settings: Mutex<Value>,
    pub watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    pub vault_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceFile {
    version: u32,
    vaults: Vec<Vault>,
    preferences: WorkspacePreferences,
}

impl AppState {
    pub fn new(config_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&config_dir)
            .map_err(|error| format!("无法创建应用配置目录：{error}"))?;
        let workspace_path = config_dir.join("workspace.json");
        let (workspace, preferences) = if workspace_path.exists() {
            let file: WorkspaceFile = read_json(&workspace_path)?;
            if file.version != 2 {
                return Err(format!("不支持的工作区配置版本：{}", file.version));
            }
            (
                WorkspaceData {
                    version: 2,
                    vaults: file.vaults,
                    trash: Vec::new(),
                },
                file.preferences,
            )
        } else {
            (WorkspaceData::default(), WorkspacePreferences::default())
        };
        let settings_path = config_dir.join("settings.json");
        let settings = if settings_path.exists() {
            read_json(&settings_path)?
        } else {
            Value::Null
        };
        Ok(Self {
            config_dir,
            workspace: Mutex::new(workspace),
            preferences: Mutex::new(preferences),
            settings: Mutex::new(settings),
            watchers: Mutex::new(HashMap::new()),
            vault_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn snapshot(&self) -> Result<WorkspaceSnapshot, String> {
        let workspace = self
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?
            .clone();
        let preferences = self
            .preferences
            .lock()
            .map_err(|_| "工作区偏好锁已失效。".to_string())?
            .clone();
        Ok(WorkspaceSnapshot {
            workspace,
            preferences,
        })
    }

    pub fn save_workspace(&self) -> Result<(), String> {
        let workspace = self
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?
            .clone();
        let preferences = self
            .preferences
            .lock()
            .map_err(|_| "工作区偏好锁已失效。".to_string())?
            .clone();
        let file = WorkspaceFile {
            version: 2,
            vaults: workspace.vaults,
            preferences,
        };
        write_json(&self.config_dir.join("workspace.json"), &file)
    }

    pub fn vault_lock(&self, vault_id: &str) -> Result<Arc<Mutex<()>>, String> {
        let mut locks = self
            .vault_locks
            .lock()
            .map_err(|_| "Vault 锁表已失效。".to_string())?;
        Ok(locks
            .entry(vault_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone())
    }

    pub fn load_settings(&self, legacy: Option<String>) -> Result<Value, String> {
        let path = self.config_dir.join("settings.json");
        if path.exists() {
            let value: Value = read_json(&path)?;
            validate_settings(&value)?;
            return Ok(value);
        }
        let migrated = match legacy {
            Some(source) => migrate_settings(&source)?,
            None => Value::Null,
        };
        if !migrated.is_null() {
            validate_settings(&migrated)?;
            write_json(&path, &migrated)?;
            let verified: Value = read_json(&path)?;
            if verified != migrated {
                return Err("设置迁移后的重新读取校验失败。".into());
            }
        }
        let mut settings = self
            .settings
            .lock()
            .map_err(|_| "设置锁已失效。".to_string())?;
        *settings = migrated.clone();
        Ok(migrated)
    }

    pub fn save_settings(&self, value: Value) -> Result<(), String> {
        validate_settings(&value)?;
        write_json(&self.config_dir.join("settings.json"), &value)?;
        let verified: Value = read_json(&self.config_dir.join("settings.json"))?;
        if verified != value {
            return Err("设置保存后的重新读取校验失败。".into());
        }
        let mut settings = self
            .settings
            .lock()
            .map_err(|_| "设置锁已失效。".to_string())?;
        *settings = value;
        Ok(())
    }
}

pub fn validate_settings(value: &Value) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or_else(|| "设置必须是 JSON 对象。".to_string())?;
    if object.get("version").and_then(Value::as_u64) != Some(2) {
        return Err("设置版本必须为 2。".into());
    }
    let shortcuts = object
        .get("shortcuts")
        .and_then(Value::as_object)
        .ok_or_else(|| "缺少快捷键设置。".to_string())?;
    let bindings = shortcuts
        .get("bindings")
        .and_then(Value::as_object)
        .ok_or_else(|| "快捷键绑定格式无效。".to_string())?;
    for (command, values) in bindings {
        if command.trim().is_empty() {
            return Err("快捷键命令标识不能为空。".into());
        }
        let values = values
            .as_array()
            .ok_or_else(|| format!("命令 {command} 的绑定必须是数组。"))?;
        if values.len() > 2 {
            return Err(format!("命令 {command} 最多允许两个绑定。"));
        }
        if values
            .iter()
            .any(|value| value.as_str().map(str::trim).unwrap_or_default().is_empty())
        {
            return Err(format!("命令 {command} 包含无效按键。"));
        }
    }
    Ok(())
}

fn migrate_settings(source: &str) -> Result<Value, String> {
    let mut value: Value =
        serde_json::from_str(source).map_err(|error| format!("无法读取旧版设置：{error}"))?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| "旧版设置格式无效。".to_string())?;
    object.insert("version".into(), Value::from(2));
    object
        .entry("shortcuts")
        .or_insert_with(|| serde_json::json!({ "bindings": {}, "updatedAt": Value::Null }));
    Ok(value)
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let data = fs::read(path).map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
    serde_json::from_slice(&data).map_err(|error| format!("无法解析 {}：{error}", path.display()))
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let data = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("无法序列化 {}：{error}", path.display()))?;
    atomic_write(path, &data)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("目标没有父目录：{}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
    let file = AtomicFile::new(path, OverwriteBehavior::AllowOverwrite);
    file.write(|target| {
        target.write_all(data)?;
        target.sync_all()
    })
    .map_err(|error| format!("无法原子写入 {}：{error}", path.display()))
}

pub fn normalize_root(path: &Path) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("无法规范化目录 {}：{error}", path.display()))?;
    if !canonical.is_dir() {
        return Err(format!("所选目标不是目录：{}", canonical.display()));
    }
    Ok(strip_verbatim_prefix(&canonical))
}

pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(value) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{value}"));
    }
    if let Some(value) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(value);
    }
    path.to_path_buf()
}

pub fn path_to_unix(path: &Path) -> Result<String, String> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(value) => parts.push(value.to_string_lossy().to_string()),
            _ => return Err(format!("相对路径包含无效部分：{}", path.display())),
        }
    }
    Ok(parts.join("/"))
}

pub fn path_from_unix(root: &Path, value: &str) -> Result<PathBuf, String> {
    if value.is_empty() {
        return Ok(root.to_path_buf());
    }
    let mut path = root.to_path_buf();
    for part in value.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.contains('\\')
            || part.contains(':')
        {
            return Err(format!("Vault 相对路径无效：{value}"));
        }
        path.push(part);
    }
    Ok(path)
}

pub fn ensure_within(root: &Path, target: &Path) -> Result<(), String> {
    let normalized_root = normalize_root(root)?;
    let mut existing = target;
    while !existing.exists() {
        existing = existing
            .parent()
            .ok_or_else(|| format!("目标缺少已存在的父目录：{}", target.display()))?;
    }
    let normalized_existing = strip_verbatim_prefix(
        &fs::canonicalize(existing)
            .map_err(|error| format!("无法解析目标 {}：{error}", existing.display()))?,
    );
    if !normalized_existing.starts_with(&normalized_root) {
        return Err(format!("目标越过 Vault 根目录：{}", target.display()));
    }
    Ok(())
}

pub fn validate_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("请输入名称。".into());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("名称不能使用单个点或两个点。".into());
    }
    if trimmed.chars().any(|character| {
        matches!(
            character,
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
        )
    }) {
        return Err("名称不能包含斜杠、冒号、星号、问号或尖括号。".into());
    }
    if trimmed.ends_with([' ', '.']) {
        return Err("Windows 名称不能以空格或点结束。".into());
    }
    if trimmed.chars().any(|character| character.is_control()) {
        return Err("名称不能包含控制字符。".into());
    }
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        return Err("名称使用了 Windows 保留设备名。".into());
    }
    Ok(trimmed.to_string())
}
