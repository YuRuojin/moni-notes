use crate::model::*;
use crate::sync;
use atomicwrites::{AtomicFile, OverwriteBehavior};
use notify::RecommendedWatcher;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

/// Rust 核心向外发布的信号。核心函数只接收 `AppState`，由宿主决定如何送达窗口。
pub enum CoreEvent {
    VaultChanged(VaultChangeEvent),
    VaultError { vault_id: String, message: String },
    VaultScan(ScanStateEvent),
    SessionChanged,
    SyncChanged(SyncState),
    Presence(PresenceEvent),
    PluginsChanged,
    PluginSyncRequested(PluginSyncRequest),
}

type EventSink = Box<dyn Fn(&CoreEvent) + Send + Sync>;

pub struct WatcherHandle {
    _watcher: RecommendedWatcher,
}

impl WatcherHandle {
    pub fn new(watcher: RecommendedWatcher) -> Self {
        Self { _watcher: watcher }
    }
}

/// 当前在某些窗口中打开的仓库。只记录窗口归属与扫描状态，不保存目录树。
#[derive(Clone, Debug, Default)]
pub struct OpenVault {
    pub windows: Vec<String>,
    pub nested_roots: Vec<PathBuf>,
}

pub struct AppState {
    pub config_dir: PathBuf,
    pub run_id: String,
    pub session: Mutex<DeviceSession>,
    pub settings: Mutex<Option<Value>>,
    pub settings_locked: AtomicBool,
    pub boot_failures: Mutex<Vec<CommandError>>,
    pub watchers: Mutex<HashMap<String, WatcherHandle>>,
    pub vault_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub open: Mutex<HashMap<String, OpenVault>>,
    pub events: Mutex<Vec<EventSink>>,
    pub sync_wake: tokio::sync::watch::Sender<u64>,
    pub sync_start: tokio::sync::watch::Sender<bool>,
    pub presence_tx: tokio::sync::broadcast::Sender<PresenceEnvelope>,
    pub sync_profile_version: AtomicU64,
    pub sync_runtime: Mutex<HashMap<String, sync::Runtime>>,
    pub plugin_sync_requests: Mutex<HashMap<String, PluginSyncRequest>>,
    /// 进程启动之后是否已经有窗口完成过启动。只有第一个窗口清理上一次运行遗留的窗口归属。
    boot_claimed: AtomicBool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyWorkspaceFile {
    version: u32,
    #[serde(default)]
    vaults: Vec<LegacyWorkspaceVault>,
    #[serde(default)]
    preferences: LegacyWorkspacePreferences,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyWorkspaceVault {
    id: String,
    name: String,
    #[serde(rename = "type")]
    vault_type: VaultType,
    #[serde(default)]
    root_path: String,
    #[serde(default)]
    mounted: bool,
    #[serde(default)]
    availability: String,
    #[serde(default)]
    nodes: Vec<TreeNode>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyWorkspacePreferences {
    #[serde(default)]
    expanded_ids: Vec<String>,
    selected_id: Option<String>,
    selected_vault_id: Option<String>,
    open_document_id: Option<String>,
    #[serde(default = "default_true")]
    sidebar_visible: bool,
    #[serde(default)]
    sort_mode: String,
    #[serde(default)]
    auto_reveal: bool,
}

fn default_true() -> bool {
    true
}

/// 从磁盘读取设备会话与设置。读取失败的每一项都记录为启动失败，并保留原文件。
struct DiskState {
    session: DeviceSession,
    settings: Option<Value>,
    settings_locked: bool,
    failures: Vec<CommandError>,
}

fn read_disk_state(config_dir: &Path) -> DiskState {
    let (session, session_failure) = match load_or_migrate_session(config_dir) {
        Ok(session) => (session, None),
        Err(error) => (DeviceSession::default(), Some(error)),
    };
    let settings_path = config_dir.join("settings.json");
    // 设置文件尚未创建时从空对象开始，由界面第一次保存时写入完整设置。
    let mut settings = Some(serde_json::json!({}));
    let mut settings_locked = false;
    let mut failures = Vec::new();
    if let Some(error) = session_failure {
        failures.push(error);
    }
    if settings_path.exists() {
        match read_json::<Value>(&settings_path).and_then(|value| {
            validate_settings(&value)?;
            Ok(value)
        }) {
            Ok(value) => settings = Some(value),
            Err(error) => {
                settings = None;
                settings_locked = true;
                failures.push(CommandError::with_details(
                    "settings-corrupt",
                    format!("应用设置无法读取：{error}"),
                    serde_json::json!({ "path": settings_path.to_string_lossy() }),
                ));
            }
        }
    }
    DiskState {
        session,
        settings,
        settings_locked,
        failures,
    }
}

impl AppState {
    /// 读取设备会话与设置。会话或设置损坏时记录启动失败并保留原文件，不覆盖现场。
    pub fn new(config_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&config_dir)
            .map_err(|error| format!("无法创建应用配置目录：{error}"))?;
        let disk = read_disk_state(&config_dir);
        let (sync_wake, _) = tokio::sync::watch::channel(0);
        let (sync_start, _) = tokio::sync::watch::channel(false);
        let (presence_tx, _) = tokio::sync::broadcast::channel(256);
        Ok(Self {
            config_dir,
            run_id: uuid::Uuid::new_v4().to_string(),
            session: Mutex::new(disk.session),
            settings: Mutex::new(disk.settings),
            settings_locked: AtomicBool::new(disk.settings_locked),
            boot_failures: Mutex::new(disk.failures),
            watchers: Mutex::new(HashMap::new()),
            vault_locks: Mutex::new(HashMap::new()),
            open: Mutex::new(HashMap::new()),
            events: Mutex::new(Vec::new()),
            sync_wake,
            sync_start,
            presence_tx,
            sync_profile_version: AtomicU64::new(0),
            sync_runtime: Mutex::new(HashMap::new()),
            plugin_sync_requests: Mutex::new(HashMap::new()),
            boot_claimed: AtomicBool::new(false),
        })
    }

    /// 开屏界面上的重试：重新从磁盘读取设备会话与设置，用读取结果替换启动时记录的失败状态。
    /// 启动失败期间没有任何窗口打开仓库，内存中的会话与设置可以直接替换。
    pub fn retry_boot(&self) {
        let disk = read_disk_state(&self.config_dir);
        *self.session.lock().expect("设备会话锁已失效") = disk.session;
        *self.settings.lock().expect("设置锁已失效") = disk.settings;
        self.settings_locked
            .store(disk.settings_locked, Ordering::SeqCst);
        *self.boot_failures.lock().expect("启动失败记录锁已失效") = disk.failures;
    }

    /// 当前窗口是否是进程启动之后第一个完成启动的窗口。
    pub fn claim_boot(&self) -> bool {
        !self.boot_claimed.swap(true, Ordering::SeqCst)
    }

    pub fn subscribe(&self, sink: EventSink) {
        self.events.lock().expect("事件订阅表锁已失效").push(sink);
    }

    pub fn emit(&self, event: CoreEvent) {
        let sinks = self.events.lock().expect("事件订阅表锁已失效");
        for sink in sinks.iter() {
            sink(&event);
        }
    }

    pub fn wake_sync(&self) {
        self.sync_wake.send_modify(|value| *value += 1);
    }

    /// 同步配置发生变化，调度器据此重新读取各仓库的配置。
    pub fn bump_profile_version(&self) {
        self.sync_profile_version.fetch_add(1, Ordering::SeqCst);
        self.wake_sync();
    }

    pub fn sync_profile_version(&self) -> u64 {
        self.sync_profile_version.load(Ordering::SeqCst)
    }

    pub fn vault_is_active(&self, vault_id: &str) -> bool {
        self.session
            .lock()
            .map(|session| session.is_active(vault_id))
            .unwrap_or(false)
    }

    /// 旧版同步条目已经迁移进仓库，内存中的设置同步移除。
    pub fn drop_legacy_sync(&self, vault_id: &str) {
        if let Ok(mut settings) = self.settings.lock() {
            if let Some(entries) = settings.as_mut().and_then(serde_json::Value::as_object_mut) {
                if let Some(sync) = entries
                    .get_mut("sync")
                    .and_then(serde_json::Value::as_object_mut)
                {
                    sync.remove(vault_id);
                }
            }
        }
    }

    pub fn session(&self) -> CoreResult<DeviceSession> {
        self.session
            .lock()
            .map(|session| session.clone())
            .map_err(|_| "设备会话锁已失效。".into())
    }

    /// 在副本上修改设备会话，写入成功后才替换内存状态。写入失败时内存与磁盘都保持原状。
    pub fn update_session<T>(
        &self,
        change: impl FnOnce(&mut DeviceSession) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let mut session = self
            .session
            .lock()
            .map_err(|_| "设备会话锁已失效。".to_string())?;
        let mut draft = session.clone();
        let value = change(&mut draft)?;
        draft.version = SESSION_VERSION;
        write_json(&session_path(&self.config_dir), &draft)?;
        *session = draft;
        drop(session);
        self.emit(CoreEvent::SessionChanged);
        Ok(value)
    }

    pub fn boot_failures(&self) -> Vec<CommandError> {
        self.boot_failures
            .lock()
            .expect("启动失败记录锁已失效")
            .clone()
    }

    fn clear_boot_failure(&self, code: &str) {
        self.boot_failures
            .lock()
            .expect("启动失败记录锁已失效")
            .retain(|failure| failure.code != code);
    }

    pub fn vault_lock(&self, vault_id: &str) -> CoreResult<Arc<Mutex<()>>> {
        let mut locks = self
            .vault_locks
            .lock()
            .map_err(|_| "仓库操作锁表已失效。".to_string())?;
        Ok(locks
            .entry(vault_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone())
    }

    pub fn settings(&self) -> CoreResult<Value> {
        self.settings
            .lock()
            .map_err(|_| "设置锁已失效。".to_string())?
            .clone()
            .ok_or_else(|| {
                CommandError::new(
                    "settings-corrupt",
                    "应用设置文件损坏，修复或恢复备份前不能读取设置。",
                )
            })
    }

    /// 保存设置。磁盘上的设置损坏时保持锁定，禁止用默认值覆盖现场。
    pub fn save_settings(&self, value: Value) -> CoreResult<()> {
        if self.settings_locked.load(Ordering::SeqCst) {
            return Err(CommandError::new(
                "settings-corrupt",
                "应用设置文件损坏，修复或恢复备份前不能保存设置。",
            ));
        }
        validate_settings(&value)?;
        let path = self.config_dir.join("settings.json");
        let merged = merge_legacy_sync(&self.settings()?, value);
        write_json(&path, &merged)?;
        let verified: Value = read_json(&path)?;
        if verified != merged {
            return Err("设置保存后的重新读取校验失败。".into());
        }
        *self
            .settings
            .lock()
            .map_err(|_| "设置锁已失效。".to_string())? = Some(merged);
        Ok(())
    }

    /// 把损坏的设置文件改名保留，然后用给定内容开始新的设置文件。
    pub fn reset_settings_after_backup(&self, value: Value) -> CoreResult<PathBuf> {
        validate_settings(&value)?;
        let path = self.config_dir.join("settings.json");
        let backup = self.config_dir.join(format!(
            "settings.corrupt-{}.json",
            chrono::Utc::now().format("%Y%m%d%H%M%S")
        ));
        if path.exists() {
            fs::rename(&path, &backup)
                .map_err(|error| format!("无法保留损坏的设置文件：{error}"))?;
        }
        write_json(&path, &value)?;
        let verified: Value = read_json(&path)?;
        if verified != value {
            return Err("设置重建后的重新读取校验失败。".into());
        }
        *self
            .settings
            .lock()
            .map_err(|_| "设置锁已失效。".to_string())? = Some(value);
        self.settings_locked.store(false, Ordering::SeqCst);
        self.clear_boot_failure("settings-corrupt");
        Ok(backup)
    }

    /// 把损坏的设备会话改名保留，然后从空的最近列表开始。
    pub fn reset_session_after_backup(&self) -> CoreResult<PathBuf> {
        let path = session_path(&self.config_dir);
        let backup = self.config_dir.join(format!(
            "session.corrupt-{}.json",
            chrono::Utc::now().format("%Y%m%d%H%M%S")
        ));
        if path.exists() {
            fs::rename(&path, &backup)
                .map_err(|error| format!("无法保留损坏的设备会话：{error}"))?;
        }
        let session = DeviceSession::default();
        write_json(&path, &session)?;
        let verified: DeviceSession = read_json(&path)?;
        if verified.version != SESSION_VERSION {
            return Err("设备会话重建后的重新读取校验失败。".into());
        }
        *self
            .session
            .lock()
            .map_err(|_| "设备会话锁已失效".to_string())? = session;
        self.clear_boot_failure("session-corrupt");
        self.clear_boot_failure("session-version");
        self.emit(CoreEvent::SessionChanged);
        Ok(backup)
    }

    pub fn record_stage(
        &self,
        stage: &str,
        at_ms: f64,
        origin: &str,
        detail: Option<Value>,
    ) -> CoreResult<()> {
        let directory = self.config_dir.join("startup");
        fs::create_dir_all(&directory).map_err(|error| format!("无法创建启动记录目录：{error}"))?;
        let record = StartupStage {
            run_id: self.run_id.clone(),
            stage: stage.into(),
            at_ms,
            build: if cfg!(debug_assertions) {
                "dev"
            } else {
                "release"
            }
            .into(),
            origin: origin.into(),
            detail,
        };
        let mut line = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
        line.push(b'\n');
        let path = directory.join(format!("{}.jsonl", chrono::Utc::now().format("%Y-%m-%d")));
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| format!("无法写入启动记录：{error}"))?;
        file.write_all(&line)
            .map_err(|error| format!("无法写入启动记录：{error}"))?;
        Ok(())
    }
}

/// 系统时间距 Unix 纪元的毫秒数，启动记录中的阶段全部使用这一时间基准
pub fn epoch_ms(time: SystemTime) -> f64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .map(|value| value.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// 旧版设置把同步配置保存在 `sync[vaultId]`。前端不再读写这个字段，
/// Rust 在对应仓库打开时把它迁移进仓库自己的 `SyncProfile`，期间始终保留磁盘上的原值。
fn merge_legacy_sync(current: &Value, incoming: Value) -> Value {
    let legacy = current.get("sync").cloned();
    let mut object = match incoming {
        Value::Object(map) => map,
        _ => return incoming,
    };
    match legacy {
        Some(Value::Object(entries)) if !entries.is_empty() => {
            object.insert("sync".into(), Value::Object(entries));
        }
        _ => {
            object.remove("sync");
        }
    }
    Value::Object(object)
}

fn session_path(config_dir: &Path) -> PathBuf {
    config_dir.join("session.json")
}

/// 读取 `session.json`；不存在时把版本 2 的 `workspace.json` 事务化迁移为单仓库设备会话。
fn load_or_migrate_session(config_dir: &Path) -> CoreResult<DeviceSession> {
    let path = session_path(config_dir);
    if path.exists() {
        let session: DeviceSession = read_json(&path).map_err(|error| {
            CommandError::with_details(
                "session-corrupt",
                format!("设备会话无法读取：{error}"),
                serde_json::json!({ "path": path.to_string_lossy() }),
            )
        })?;
        if session.version != SESSION_VERSION {
            return Err(CommandError::with_details(
                "session-version",
                format!("设备会话版本 {} 不受当前客户端支持。", session.version),
                serde_json::json!({ "path": path.to_string_lossy(), "version": session.version }),
            ));
        }
        return Ok(session);
    }
    let legacy_path = config_dir.join("workspace.json");
    if !legacy_path.exists() {
        return Ok(DeviceSession::default());
    }
    let migrated = migrate_v2_workspace(&legacy_path)?;
    write_json(&path, &migrated)?;
    let verified: Value = read_json(&path)?;
    let expected = serde_json::to_value(&migrated).map_err(|error| error.to_string())?;
    if verified != expected {
        return Err("设备会话迁移后的重新读取校验失败。".into());
    }
    let backup = config_dir.join(format!(
        "workspace.v2-{}.bak",
        chrono::Utc::now().format("%Y%m%d%H%M%S")
    ));
    fs::rename(&legacy_path, &backup)
        .map_err(|error| format!("无法保留旧版工作区文件：{error}"))?;
    Ok(migrated)
}

/// 版本 2 多仓库工作区转换为最近列表与单仓库会话。全部仓库进入最近列表，
/// 最后使用的仓库成为活动仓库，目录展开与打开文档按 `vaultId` 分开，清理分组与仓库根节点的显示偏好。
fn migrate_v2_workspace(legacy_path: &Path) -> CoreResult<DeviceSession> {
    let legacy: LegacyWorkspaceFile = read_json(legacy_path)?;
    if legacy.version != 2 {
        return Err(format!("不支持的工作区配置版本：{}", legacy.version).into());
    }
    let timestamp = now();
    let mut folder_owner: HashMap<&str, &str> = HashMap::new();
    let mut node_owner: HashMap<&str, &str> = HashMap::new();
    fn visit<'a>(
        nodes: &'a [TreeNode],
        vault_id: &'a str,
        folders: &mut HashMap<&'a str, &'a str>,
        owners: &mut HashMap<&'a str, &'a str>,
    ) {
        for node in nodes {
            owners.insert(node.id.as_str(), vault_id);
            if node.kind == NodeKind::Folder {
                folders.insert(node.id.as_str(), vault_id);
                if let Some(children) = &node.children {
                    visit(children, vault_id, folders, owners);
                }
            }
        }
    }
    for vault in &legacy.vaults {
        visit(
            &vault.nodes,
            vault.id.as_str(),
            &mut folder_owner,
            &mut node_owner,
        );
    }
    let legacy_vault_of = |node_id: Option<&str>| -> Option<String> {
        node_owner.get(node_id?).map(|value| value.to_string())
    };
    let last_active = legacy
        .preferences
        .selected_vault_id
        .clone()
        .filter(|id| legacy.vaults.iter().any(|vault| &vault.id == id))
        .or_else(|| legacy_vault_of(legacy.preferences.open_document_id.as_deref()))
        .or_else(|| legacy_vault_of(legacy.preferences.selected_id.as_deref()))
        .or_else(|| {
            legacy
                .vaults
                .iter()
                .find(|vault| vault.mounted || vault.availability == "missing")
                .map(|vault| vault.id.clone())
        })
        .or_else(|| legacy.vaults.first().map(|vault| vault.id.clone()));
    let mut session = DeviceSession {
        version: SESSION_VERSION,
        recent_vaults: legacy
            .vaults
            .iter()
            .map(|vault| VaultRecord {
                id: vault.id.clone(),
                name: vault.name.clone(),
                vault_type: vault.vault_type,
                root_path: vault.root_path.clone(),
                last_opened_at: timestamp.clone(),
                availability: if vault.availability.is_empty() {
                    "available".into()
                } else {
                    vault.availability.clone()
                },
                message: None,
            })
            .collect(),
        last_active_vault_id: last_active.clone(),
        window_vaults: BTreeMap::new(),
        vault_sessions: BTreeMap::new(),
        legacy_targets: BTreeMap::new(),
    };
    if last_active.is_some() {
        session
            .window_vaults
            .insert("main".into(), last_active.clone());
    }
    for vault in &legacy.vaults {
        let is_active = last_active.as_deref() == Some(vault.id.as_str());
        let expanded_ids: Vec<String> = legacy
            .preferences
            .expanded_ids
            .iter()
            .filter(|id| !id.starts_with("group:") && !id.starts_with("vault:"))
            .filter(|id| folder_owner.get(id.as_str()) == Some(&vault.id.as_str()))
            .cloned()
            .collect();
        let open_document_id = if is_active {
            legacy
                .preferences
                .open_document_id
                .clone()
                .filter(|id| node_owner.get(id.as_str()) == Some(&vault.id.as_str()))
        } else {
            None
        };
        let selected_id = if is_active {
            legacy
                .preferences
                .selected_id
                .clone()
                .filter(|id| node_owner.get(id.as_str()) == Some(&vault.id.as_str()))
        } else {
            None
        };
        let open_tabs: Vec<String> = open_document_id.iter().cloned().collect();
        session.vault_sessions.insert(
            vault.id.clone(),
            VaultUiSession {
                expanded_ids,
                selected_id,
                open_tabs,
                open_document_id,
                scroll_top: 0.0,
                sidebar_visible: legacy.preferences.sidebar_visible,
                info_tab: "outline".into(),
                view: "tree".into(),
                search_query: String::new(),
                sort_mode: if legacy.preferences.sort_mode.is_empty() {
                    "manual".into()
                } else {
                    legacy.preferences.sort_mode.clone()
                },
                auto_reveal: legacy.preferences.auto_reveal,
            },
        );
    }
    Ok(session)
}

pub fn validate_settings(value: &Value) -> CoreResult<()> {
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
            return Err(format!("命令 {command} 最多允许两个绑定。").into());
        }
        if values
            .iter()
            .any(|value| value.as_str().map(str::trim).unwrap_or_default().is_empty())
        {
            return Err(format!("命令 {command} 包含无效按键。").into());
        }
    }
    Ok(())
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> CoreResult<T> {
    let data = fs::read(path).map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
    Ok(serde_json::from_slice(&data)
        .map_err(|error| format!("无法解析 {}：{error}", path.display()))?)
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> CoreResult<()> {
    let data = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("无法序列化 {}：{error}", path.display()))?;
    atomic_write(path, &data)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> CoreResult<()> {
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
    .map_err(|error| format!("无法原子写入 {}：{error}", path.display()))?;
    Ok(())
}

pub fn normalize_root(path: &Path) -> CoreResult<PathBuf> {
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("无法规范化目录 {}：{error}", path.display()))?;
    if !canonical.is_dir() {
        return Err(format!("所选目标不是目录：{}", canonical.display()).into());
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

/// 保存下来的根目录字符串的路径身份。Windows 下不区分大小写，分隔符统一。
pub fn stored_path_key(path: &Path) -> String {
    let separator = std::path::MAIN_SEPARATOR;
    let text = strip_verbatim_prefix(path)
        .to_string_lossy()
        .replace('/', &separator.to_string());
    let text = text.trim_end_matches(separator);
    let normalized = if text.ends_with(':') {
        format!("{text}{separator}")
    } else if text.is_empty() {
        format!("{separator}")
    } else {
        text.to_string()
    };
    if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    }
}

/// 解析符号链接与重解析点后的真实路径身份。目标尚不存在时规范化最近的已存在父目录。
pub fn path_identity_key(path: &Path) -> CoreResult<String> {
    let resolved = if path.exists() {
        fs::canonicalize(path)
            .map_err(|error| format!("无法规范化目录 {}：{error}", path.display()))?
    } else {
        let name = path
            .file_name()
            .ok_or_else(|| format!("路径缺少名称：{}", path.display()))?
            .to_os_string();
        let parent = path
            .parent()
            .ok_or_else(|| format!("路径缺少父目录：{}", path.display()))?;
        if !parent.exists() {
            return Err(format!("父目录不存在，请选择已经存在的目录：{}", parent.display()).into());
        }
        fs::canonicalize(parent)
            .map_err(|error| format!("无法规范化目录 {}：{error}", parent.display()))?
            .join(name)
    };
    Ok(stored_path_key(&strip_verbatim_prefix(&resolved)))
}

/// 两个根目录相同或互为祖先、后代时返回冲突类型。
pub fn root_conflict(left: &str, right: &str) -> Option<&'static str> {
    let separator = std::path::MAIN_SEPARATOR;
    if left == right {
        return Some("duplicate");
    }
    let left_prefix = format!("{left}{separator}");
    let right_prefix = format!("{right}{separator}");
    if left.starts_with(&right_prefix) || right.starts_with(&left_prefix) {
        return Some("nested");
    }
    None
}

pub fn path_to_unix(path: &Path) -> CoreResult<String> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(value) => parts.push(value.to_string_lossy().to_string()),
            _ => return Err(format!("相对路径包含无效部分：{}", path.display()).into()),
        }
    }
    Ok(parts.join("/"))
}

pub fn path_from_unix(root: &Path, value: &str) -> CoreResult<PathBuf> {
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
            return Err(format!("仓库相对路径无效：{value}").into());
        }
        path.push(part);
    }
    Ok(path)
}

pub fn ensure_within(root: &Path, target: &Path) -> CoreResult<()> {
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
        return Err(format!("目标越过仓库根目录：{}", target.display()).into());
    }
    Ok(())
}

/// 把标识符转换成 Windows 与 POSIX 都安全的文件名。其余字节按 `%XX` 编码，编码结果互不冲突。
pub fn safe_file_name(text: &str) -> String {
    let mut safe = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.') {
            safe.push(byte as char);
        } else {
            safe.push_str(&format!("%{byte:02X}"));
        }
    }
    safe
}

pub fn validate_name(name: &str) -> CoreResult<String> {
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

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// 供同步模块读取设置中的旧版 `sync[vaultId]` 条目。
pub fn legacy_sync_entry(settings: &Value, vault_id: &str) -> Option<Value> {
    settings
        .get("sync")
        .and_then(|sync| sync.get(vault_id))
        .cloned()
}

pub fn drop_legacy_sync_entry(config_dir: &Path, vault_id: &str) -> CoreResult<()> {
    let path = config_dir.join("settings.json");
    if !path.exists() {
        return Ok(());
    }
    let mut value: Value = read_json(&path)?;
    let changed = match value.get_mut("sync").and_then(Value::as_object_mut) {
        Some(entries) => entries.remove(vault_id).is_some(),
        None => false,
    };
    if changed {
        write_json(&path, &value)?;
        let verified: Value = read_json(&path)?;
        if verified
            .get("sync")
            .and_then(|sync| sync.get(vault_id))
            .is_some()
        {
            return Err("旧版同步配置清理后的重新读取校验失败。".into());
        }
    }
    Ok(())
}
