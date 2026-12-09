use crate::documents;
use crate::model::*;
use crate::storage::{self, now, path_from_unix, AppState, CoreEvent};
use crate::vault;
use futures_util::{SinkExt, StreamExt};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use url::Url;

/// 非活动仓库两次后台增量同步之间的间隔。活动仓库使用常驻连接。
pub const BACKGROUND_INTERVAL: Duration = Duration::from_secs(30);
const PUSH_BATCH: usize = 64;
const PING_INTERVAL: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const WAKE_DEBOUNCE: Duration = Duration::from_millis(250);
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type SocketSink = futures_util::stream::SplitSink<Socket, Message>;
type SocketStream = futures_util::stream::SplitStream<Socket>;

/// 同步的最小单元：一篇 Markdown 文档在一次操作后的结果。
/// `put` 携带正文快照、路径与修订，`remove` 表示文档已删除。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncOperation {
    pub operation_id: String,
    pub vault_id: String,
    pub kind: String,
    pub document_id: String,
    pub base_revision: i64,
    pub revision: i64,
    pub path: String,
    pub content: Option<String>,
    #[serde(default)]
    pub updates: Vec<Vec<u8>>,
    pub updated_at: String,
}

/// `put` 操作描述的文档结果：一次操作之后的路径、正文与修订。
#[derive(Clone, Copy)]
pub struct DocumentPut<'a> {
    pub document_id: &'a str,
    pub base_revision: i64,
    pub revision: i64,
    pub path: &'a str,
    pub content: &'a str,
    pub updated_at: &'a str,
}

impl SyncOperation {
    pub fn put(operation_id: &str, vault_id: &str, document: DocumentPut<'_>) -> Self {
        Self {
            operation_id: operation_id.into(),
            vault_id: vault_id.into(),
            kind: "put".into(),
            document_id: document.document_id.into(),
            base_revision: document.base_revision,
            revision: document.revision,
            path: document.path.into(),
            content: Some(document.content.into()),
            updates: Vec::new(),
            updated_at: document.updated_at.into(),
        }
    }

    pub fn update(
        operation_id: &str,
        vault_id: &str,
        document: DocumentPut<'_>,
        update: Vec<u8>,
    ) -> Self {
        Self {
            operation_id: operation_id.into(),
            vault_id: vault_id.into(),
            kind: "put".into(),
            document_id: document.document_id.into(),
            base_revision: document.base_revision,
            revision: document.revision,
            path: document.path.into(),
            content: None,
            updates: vec![update],
            updated_at: document.updated_at.into(),
        }
    }

    pub fn with_state(mut self, state: Vec<u8>) -> Self {
        self.updates = vec![state];
        self
    }

    pub fn remove(
        operation_id: &str,
        vault_id: &str,
        document_id: &str,
        revision: i64,
        path: &str,
    ) -> Self {
        Self {
            operation_id: operation_id.into(),
            vault_id: vault_id.into(),
            kind: "remove".into(),
            document_id: document_id.into(),
            base_revision: revision,
            revision,
            path: path.into(),
            content: None,
            updates: Vec::new(),
            updated_at: now(),
        }
    }

    /// 节点及其全部后代笔记对应的删除操作。
    pub fn removes_for_node(node: &TreeNode, vault_id: &str, prefix: &str) -> Vec<Self> {
        fn visit(node: &TreeNode, vault_id: &str, prefix: &str, result: &mut Vec<SyncOperation>) {
            if node.kind == NodeKind::Note {
                result.push(SyncOperation::remove(
                    &format!("{prefix}:remove:{}", node.id),
                    vault_id,
                    &node.id,
                    node.revision,
                    &node.path,
                ));
            }
            if let Some(children) = &node.children {
                for child in children {
                    visit(child, vault_id, prefix, result);
                }
            }
        }
        let mut result = Vec::new();
        visit(node, vault_id, prefix, &mut result);
        result
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub protocol: u32,
    pub vault_id: String,
    pub team_id: String,
    pub device_id: String,
    pub device_name: String,
    pub token: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClientMessage {
    Hello(Hello),
    Push { operations: Vec<SyncOperation> },
    Pull { since: i64 },
    Ping { id: u64 },
    Presence { update: Vec<u8> },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rejection {
    pub operation_id: String,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ServerMessage {
    Welcome {
        protocol: u32,
        cursor: i64,
    },
    Error {
        code: String,
        message: String,
    },
    Ack {
        operation_ids: Vec<String>,
        cursor: i64,
    },
    Rejected {
        rejections: Vec<Rejection>,
    },
    Settled {
        operation_ids: Vec<String>,
        rejections: Vec<Rejection>,
        cursor: i64,
    },
    Changes {
        operations: Vec<SyncOperation>,
        from: i64,
        until: i64,
        has_more: bool,
    },
    Notify {
        cursor: i64,
    },
    Pong {
        id: u64,
    },
    Presence {
        update: Vec<u8>,
        device_id: String,
    },
}

/// 同步运行状态，只保存在内存中，由调度器维护并随 `SyncState` 发布。
#[derive(Clone, Debug, Default)]
pub struct Runtime {
    pub status: Option<SyncStatus>,
    pub last_error: Option<String>,
    pub last_synced_at: Option<String>,
    /// 最近一次读取数据库得到的待同步与冲突数量，供不打开仓库数据库的概览使用。
    pub pending: usize,
    pub conflicts: usize,
}

#[derive(Debug)]
pub struct SyncFailure {
    pub status: SyncStatus,
    pub message: String,
}

impl SyncFailure {
    fn new(status: SyncStatus, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PassOutcome {
    pub pushed: usize,
    pub pulled: usize,
    pub conflicts: usize,
}

fn profile_path(root: &Path) -> PathBuf {
    vault::internal_path_for_read(root).join("sync.json")
}

fn mode_from_text(value: Option<&str>) -> SyncMode {
    match value {
        Some("personalServer") => SyncMode::PersonalServer,
        Some("teamServer") => SyncMode::TeamServer,
        Some("webDav") => SyncMode::WebDav,
        Some("plugin") => SyncMode::Plugin,
        _ => SyncMode::LocalOnly,
    }
}

/// 读取仓库的同步配置。文件不存在时由旧版设置迁移或使用默认配置。
/// `persist` 为 false 时只在内存中推导，不向尚未打开的仓库写入任何文件。
pub fn load_profile(
    state: &AppState,
    root: &Path,
    record: &VaultRecord,
    persist: bool,
) -> CoreResult<SyncProfile> {
    let path = profile_path(root);
    if path.exists() {
        let mut profile: SyncProfile = storage::read_json(&path).map_err(|error| {
            CommandError::new(
                "sync-profile-invalid",
                format!(
                    "同步配置无法读取：{}。请修正或删除这个文件后重新打开仓库。",
                    error.message
                ),
            )
        })?;
        if profile.version == 0
            || profile.version > SYNC_PROFILE_VERSION
            || profile.vault_id != record.id
        {
            return Err(CommandError::new(
                "sync-profile-invalid",
                format!(
                    "同步配置 {} 的版本或仓库身份不受支持。请修正或删除这个文件后重新打开仓库。",
                    path.display()
                ),
            ));
        }
        if profile.version < SYNC_PROFILE_VERSION {
            profile.version = SYNC_PROFILE_VERSION;
            if persist {
                storage::write_json(&path, &profile)?;
                let verified: SyncProfile = storage::read_json(&path)?;
                if verified != profile {
                    return Err("同步配置升级后的重新读取校验失败。".into());
                }
            }
        }
        return Ok(profile);
    }
    let legacy = storage::legacy_sync_entry(&state.settings()?, &record.id);
    let mut profile = SyncProfile::new(&record.id);
    if let Some(legacy) = &legacy {
        let text = |key: &str| {
            legacy
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        };
        profile.mode = mode_from_text(legacy.get("mode").and_then(serde_json::Value::as_str));
        profile.server_url = text("serverUrl").unwrap_or_default();
        profile.device_name = text("deviceName").unwrap_or_else(|| "我的设备".into());
        profile.require_tls = legacy
            .get("requireTls")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true);
        profile.team_id = text("teamId").unwrap_or_default();
    }
    if !persist {
        return Ok(profile);
    }
    storage::write_json(&path, &profile)?;
    let verified: SyncProfile = storage::read_json(&path)?;
    if verified != profile {
        return Err(format!("同步配置写入后的重新读取校验失败：{}", path.display()).into());
    }
    if legacy.is_some() {
        storage::drop_legacy_sync_entry(&state.config_dir, &record.id)?;
        state.drop_legacy_sync(&record.id);
    }
    state.bump_profile_version();
    Ok(profile)
}
/// 地址与加密规则由当前同步方式决定；插件提供者使用自己的结构化设置。
pub fn validate_server_url(profile: &SyncProfile) -> CoreResult<()> {
    if !profile.network_enabled() {
        return Ok(());
    }
    if profile.mode == SyncMode::Plugin {
        if profile.provider_id.trim().is_empty() {
            return Err(CommandError::new(
                "sync-provider-required",
                "请选择同步插件提供者。",
            ));
        }
        return Ok(());
    }
    let url = profile.server_url.trim();
    let lower = url.to_lowercase();
    let (secure, plain, example) = if profile.mode == SyncMode::WebDav {
        (
            lower.starts_with("https://"),
            lower.starts_with("http://"),
            "https://notes.example.com/dav/",
        )
    } else {
        (
            lower.starts_with("wss://"),
            lower.starts_with("ws://"),
            "wss://notes.example.com/sync",
        )
    };
    if !(secure || plain) || Url::parse(url).is_err() {
        return Err(CommandError::new(
            "sync-server-url",
            format!("请输入完整地址，例如 {example}"),
        ));
    }
    if profile.require_tls && !secure {
        return Err(CommandError::new(
            "sync-server-url",
            "当前设置要求使用加密连接。",
        ));
    }
    if profile.mode == SyncMode::TeamServer && profile.team_id.trim().is_empty() {
        return Err(CommandError::new(
            "sync-team-id",
            "团队同步需要填写团队标识。",
        ));
    }
    Ok(())
}

pub fn enqueue_in_transaction(
    database: &Connection,
    operations: &[SyncOperation],
) -> CoreResult<()> {
    let sequence: i64 =
        database.query_row("SELECT COALESCE(MAX(sequence), 0) FROM outbox", [], |row| {
            row.get(0)
        })?;
    for (index, operation) in operations.iter().enumerate() {
        database.execute(
            "INSERT OR IGNORE INTO outbox (operation_id, sequence, kind, document_id, payload_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                operation.operation_id,
                sequence + index as i64 + 1,
                operation.kind,
                operation.document_id,
                serde_json::to_string(operation).map_err(|error| error.to_string())?,
                now()
            ],
        )?;
    }
    Ok(())
}

/// 从仅本地切换到服务器同步、且从未同步过时，把现有文档作为基线写入发送队列。
fn enqueue_baseline(database: &mut Connection, root: &Path, vault_id: &str) -> CoreResult<()> {
    let flat = vault::read_flat(database, vault_id)?;
    let transaction = database.transaction()?;
    let mut operations = Vec::new();
    for item in flat.iter().filter(|item| item.node.kind == NodeKind::Note) {
        let path = path_from_unix(root, &item.node.path)?;
        let content = fs::read_to_string(&path)
            .map_err(|error| format!("无法读取笔记 {}：{error}", path.display()))?;
        let state = vault::document_state(&transaction, &item.node.id)?;
        let document = documents::replace_content(state.as_deref(), &content, &content)?;
        vault::write_document_state(&transaction, &item.node.id, &document)?;
        operations.push(
            SyncOperation::put(
                &format!("baseline:{}", item.node.id),
                vault_id,
                DocumentPut {
                    document_id: &item.node.id,
                    base_revision: item.node.revision,
                    revision: item.node.revision,
                    path: &item.node.path,
                    content: &content,
                    updated_at: &item.node.updated_at,
                },
            )
            .with_state(document.state),
        );
    }
    enqueue_in_transaction(&transaction, &operations)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交同步基线事务：{error}"))?;
    Ok(())
}

/// 保存同步配置并写入仓库自己的 `.moninote/sync.json`。
pub fn save_profile(
    state: &Arc<AppState>,
    vault_id: &str,
    mut profile: SyncProfile,
) -> CoreResult<SyncState> {
    profile.server_url = profile.server_url.trim().to_string();
    profile.team_id = profile.team_id.trim().to_string();
    let record = state
        .session()?
        .record(vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
    let root = vault::vault_root(state, vault_id)?;
    if profile.mode == SyncMode::TeamServer && record.vault_type != VaultType::Team {
        vault::set_team(state, vault_id)?;
    }
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let previous = load_profile(state, &root, &record, true)?;
    if profile.token.is_empty() {
        profile.token = previous.token.clone();
    }
    validate_server_url(&profile)?;
    if profile.mode == SyncMode::Plugin {
        crate::plugins::provider(state, &profile.provider_id)?;
    }
    let mut database = vault::connection(&root)?;
    let path = profile_path(&root);
    storage::write_json(&path, &profile)?;
    let verified: SyncProfile = storage::read_json(&path)?;
    if verified != profile {
        return Err("同步配置保存后的重新读取校验失败。".into());
    }
    if matches!(
        profile.mode,
        SyncMode::PersonalServer | SyncMode::TeamServer
    ) && !matches!(
        previous.mode,
        SyncMode::PersonalServer | SyncMode::TeamServer
    ) && read_cursor(&database)?.is_none()
    {
        enqueue_baseline(&mut database, &root, vault_id)?;
    }
    drop(database);
    drop(_guard);
    drop(lock);
    if !state.vault_is_active(vault_id) {
        if profile.network_enabled() && !profile.paused && profile.policy == SyncPolicy::Background
        {
            vault::start_watcher(state, vault_id, &record.root_path)?;
        } else {
            vault::stop_watcher(state, vault_id)?;
        }
    }
    {
        let mut runtime = state
            .sync_runtime
            .lock()
            .map_err(|_| "同步状态锁已失效".to_string())?;
        let entry = runtime.entry(vault_id.to_string()).or_default();
        entry.status = None;
        entry.last_error = None;
    }
    state.bump_profile_version();
    let sync_state = state_for(state, vault_id, &profile, &root)?;
    state.emit(CoreEvent::SyncChanged(sync_state.clone()));
    state.wake_sync();
    Ok(sync_state)
}

fn row_operation(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncOperation> {
    let payload: String = row.get(0)?;
    serde_json::from_str(&payload).map_err(|_| rusqlite::Error::InvalidQuery)
}

/// 发送队列中的操作，按入队顺序排列。给出 `document_id` 时只返回该文档的操作。
pub fn pending_operations(
    database: &Connection,
    document_id: Option<&str>,
    limit: usize,
) -> CoreResult<Vec<SyncOperation>> {
    let mut statement = database.prepare(if document_id.is_some() {
        "SELECT payload_json FROM outbox WHERE document_id = ?1 ORDER BY sequence"
    } else {
        "SELECT payload_json FROM outbox ORDER BY sequence LIMIT ?1"
    })?;
    let rows = match document_id {
        Some(id) => statement.query_map(params![id], row_operation)?,
        None => statement.query_map(params![limit as i64], row_operation)?,
    };
    let mut result = Vec::new();
    for row in rows {
        result.push(row?);
    }
    Ok(result)
}

pub fn pending_count(database: &Connection) -> CoreResult<usize> {
    let count: i64 = database.query_row("SELECT count(*) FROM outbox", [], |row| row.get(0))?;
    Ok(count as usize)
}

pub fn conflict_count(database: &Connection) -> CoreResult<usize> {
    let count: i64 = database.query_row("SELECT count(*) FROM conflicts", [], |row| row.get(0))?;
    Ok(count as usize)
}

pub fn read_cursor(database: &Connection) -> CoreResult<Option<i64>> {
    let value: Option<String> = database
        .query_row(
            "SELECT value FROM meta WHERE key = 'syncCursor'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    value
        .map(|text| text.parse().map_err(|_| "同步游标无法解析。".into()))
        .transpose()
}

fn operation_seen(database: &Connection, operation_id: &str) -> CoreResult<bool> {
    let found: Option<i64> = database
        .query_row(
            "SELECT 1 FROM operations WHERE operation_id = ?1",
            params![operation_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn record_operation(database: &Connection, operation_id: &str) -> CoreResult<()> {
    database.execute(
        "INSERT OR IGNORE INTO operations (operation_id, result_json, created_at) VALUES (?1, '{}', ?2)",
        params![operation_id, now()],
    )?;
    Ok(())
}

fn record_conflict(
    database: &Connection,
    operation: &SyncOperation,
    local_revision: i64,
) -> CoreResult<()> {
    database.execute(
        "INSERT OR REPLACE INTO conflicts (operation_id, document_id, local_revision, remote_revision, payload_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            operation.operation_id,
            operation.document_id,
            local_revision,
            operation.revision,
            serde_json::to_string(operation).map_err(|error| error.to_string())?,
            now()
        ],
    )?;
    Ok(())
}

fn note_name(path: &str) -> String {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    file_name
        .strip_suffix(".md")
        .unwrap_or(file_name)
        .to_string()
}

fn parent_id_of(database: &Connection, path: &str) -> CoreResult<Option<String>> {
    match path.rfind('/') {
        Some(index) => {
            let id: Option<String> = database
                .query_row(
                    "SELECT id FROM nodes WHERE path = ?1",
                    params![&path[..index]],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(id)
        }
        None => Ok(None),
    }
}

fn write_node_row(
    database: &Connection,
    node: &TreeNode,
    hash: &str,
    root: &Path,
) -> CoreResult<()> {
    let path = path_from_unix(root, &node.path)?;
    let metadata = fs::metadata(&path)
        .map_err(|error| format!("无法读取 {} 的元数据：{error}", path.display()))?;
    database.execute(
        "INSERT OR REPLACE INTO nodes (id, path, name, kind, created_at, updated_at, revision, content_hash, file_size, file_mtime) VALUES (?1, ?2, ?3, 'note', ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            node.id,
            node.path,
            node.name,
            node.created_at,
            node.updated_at,
            node.revision,
            hash,
            metadata.len() as i64,
            metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|value| value.as_nanos() as i64)
                .unwrap_or(-1)
        ],
    )?;
    Ok(())
}

/// 在事务日志的保护下执行一次文件移动或新建，日志阶段为“文件已经提交”。
fn file_journal(
    root: &Path,
    operation: &SyncOperation,
    node: Option<&TreeNode>,
    content: Option<&str>,
) -> CoreResult<Option<JournalRecord>> {
    let Some(node) = node else {
        let record = JournalRecord {
            operation_id: operation.operation_id.clone(),
            kind: "create".into(),
            source_path: None,
            target_path: Some(operation.path.clone()),
            identities: vec![NodeIdentity {
                id: operation.document_id.clone(),
                path: operation.path.clone(),
                name: note_name(&operation.path),
                kind: NodeKind::Note,
            }],
            trash_entry: None,
            document_changes: Vec::new(),
            phase: "prepared".into(),
        };
        vault::write_journal(root, &record)?;
        let target = path_from_unix(root, &operation.path)?;
        storage::ensure_within(root, &target)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
        }
        let content = content.unwrap_or_default();
        if let Err(error) = storage::atomic_write(&target, content.as_bytes()) {
            vault::discard_journal(root, &operation.operation_id)?;
            return Err(error);
        }
        let mut committed = record;
        committed.phase = "fileCommitted".into();
        vault::commit_journal(root, &committed)?;
        return Ok(Some(committed));
    };
    if node.path == operation.path {
        if let Some(content) = content {
            let target = path_from_unix(root, &operation.path)?;
            storage::ensure_within(root, &target)?;
            storage::atomic_write(&target, content.as_bytes())?;
        }
        return Ok(None);
    }
    let record = JournalRecord {
        operation_id: operation.operation_id.clone(),
        kind: "move".into(),
        source_path: Some(node.path.clone()),
        target_path: Some(operation.path.clone()),
        identities: vec![NodeIdentity {
            id: node.id.clone(),
            path: operation.path.clone(),
            name: note_name(&operation.path),
            kind: NodeKind::Note,
        }],
        trash_entry: None,
        document_changes: Vec::new(),
        phase: "prepared".into(),
    };
    vault::write_journal(root, &record)?;
    let source = path_from_unix(root, &node.path)?;
    let target = path_from_unix(root, &operation.path)?;
    storage::ensure_within(root, &target)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
    }
    if let Err(error) = fs::rename(&source, &target) {
        vault::discard_journal(root, &operation.operation_id)?;
        return Err(format!("无法把笔记移动到 {}：{error}", target.display()).into());
    }
    let mut committed = record;
    committed.phase = "fileCommitted".into();
    vault::commit_journal(root, &committed)?;
    if let Some(content) = content {
        storage::atomic_write(&target, content.as_bytes())?;
    }
    Ok(Some(committed))
}

enum ApplyOutcome {
    Applied(Vec<TreeChange>),
    Converged(Vec<TreeChange>),
    Conflict(String),
}

fn upsert_change(node: TreeNode, database: &Connection) -> CoreResult<TreeChange> {
    let parent_id = parent_id_of(database, &node.path)?;
    Ok(TreeChange {
        kind: "upsert".into(),
        node_id: Some(node.id.clone()),
        node: Some(node),
        parent_id,
    })
}

fn apply_put(
    database: &mut Connection,
    root: &Path,
    vault_id: &str,
    operation: &SyncOperation,
    local: Option<TreeNode>,
) -> CoreResult<ApplyOutcome> {
    let local_content = match &local {
        Some(note) => {
            let path = path_from_unix(root, &note.path)?;
            if path.exists() {
                Some(
                    fs::read_to_string(&path)
                        .map_err(|error| format!("无法读取 {}：{error}", path.display()))?,
                )
            } else {
                None
            }
        }
        None => None,
    };
    let label = local
        .as_ref()
        .map(|note| note.name.clone())
        .unwrap_or_else(|| note_name(&operation.path));
    if local.is_none() && path_from_unix(root, &operation.path)?.exists() {
        let message = format!("目标路径已经被其他文件占用：{}", operation.path);
        record_conflict(database, operation, 0)?;
        return Ok(ApplyOutcome::Conflict(message));
    }
    if let Some(note) = &local {
        if note.path != operation.path && path_from_unix(root, &operation.path)?.exists() {
            let message = format!(
                "「{label}」的远端目标路径已经被其他文件占用：{}",
                operation.path
            );
            record_conflict(database, operation, note.revision)?;
            return Ok(ApplyOutcome::Conflict(message));
        }
    }
    let state = vault::document_state(database, &operation.document_id)?;
    let baseline = local_content
        .as_deref()
        .or(operation.content.as_deref())
        .unwrap_or_default();
    let document = crate::documents::apply_updates(state.as_deref(), baseline, &operation.updates)?;
    let journal = file_journal(root, operation, local.as_ref(), Some(&document.content))?;
    let changed = local.as_ref().is_none_or(|note| {
        note.path != operation.path || local_content.as_deref() != Some(document.content.as_str())
    });
    let mut revision = operation.revision;
    if let Some(note) = &local {
        revision = revision.max(note.revision);
        let history_exists: Option<i64> = database
            .query_row(
                "SELECT 1 FROM history WHERE document_id = ?1 AND revision = ?2",
                params![operation.document_id, revision],
                |row| row.get(0),
            )
            .optional()?;
        if history_exists.is_some() {
            revision = note.revision + 1;
        }
    }
    let node = TreeNode {
        id: operation.document_id.clone(),
        vault_id: vault_id.to_string(),
        name: note_name(&operation.path),
        kind: NodeKind::Note,
        path: operation.path.clone(),
        created_at: local
            .as_ref()
            .map(|note| note.created_at.clone())
            .unwrap_or_else(now),
        updated_at: operation.updated_at.clone(),
        revision,
        initial_content: None,
        media_type: None,
        size: None,
        children: None,
    };
    let hash = hex::encode(Sha256::digest(document.content.as_bytes()));
    let transaction = database.transaction()?;
    if let Some(journal) = &journal {
        vault::apply_journal_in(&transaction, root, journal)?;
    }
    write_node_row(&transaction, &node, &hash, root)?;
    vault::write_document_state(&transaction, &operation.document_id, &document)?;
    transaction.execute(
        "INSERT INTO history (document_id, revision, content, updated_at, operation_id, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![operation.document_id, revision, document.content, operation.updated_at, operation.operation_id, vault::operation_source(&operation.operation_id)],
    )?;
    record_operation(&transaction, &operation.operation_id)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交同步应用事务：{error}"))?;
    if changed {
        Ok(ApplyOutcome::Applied(vec![upsert_change(node, database)?]))
    } else {
        Ok(ApplyOutcome::Converged(Vec::new()))
    }
}

fn apply_remove(
    database: &mut Connection,
    root: &Path,
    vault_id: &str,
    operation: &SyncOperation,
    local: Option<TreeNode>,
) -> CoreResult<ApplyOutcome> {
    let Some(note) = local else {
        let transaction = database.transaction()?;
        record_operation(&transaction, &operation.operation_id)?;
        transaction
            .commit()
            .map_err(|error| format!("无法提交同步应用事务：{error}"))?;
        return Ok(ApplyOutcome::Converged(Vec::new()));
    };
    let pending = pending_operations(database, Some(&operation.document_id), usize::MAX)?;
    if !pending.is_empty() {
        let message = format!(
            "「{}」在服务器上已被删除，本地还有尚未送达的内容。",
            note.name
        );
        record_conflict(database, operation, note.revision)?;
        return Ok(ApplyOutcome::Conflict(message));
    }
    let trash_id = uuid::Uuid::new_v4().to_string();
    let storage_path = format!("{}/trash/{trash_id}", vault::INTERNAL_DIRECTORY);
    let record = JournalRecord {
        operation_id: operation.operation_id.clone(),
        kind: "delete".into(),
        source_path: Some(note.path.clone()),
        target_path: Some(storage_path.clone()),
        identities: Vec::new(),
        trash_entry: Some(TrashEntry {
            id: trash_id,
            vault_id: vault_id.to_string(),
            original_path: note.path.clone(),
            deleted_at: now(),
            node: note.clone(),
            storage_path: storage_path.clone(),
        }),
        document_changes: Vec::new(),
        phase: "prepared".into(),
    };
    let source = path_from_unix(root, &note.path)?;
    let target = path_from_unix(root, &storage_path)?;
    storage::ensure_within(root, &source)?;
    storage::ensure_within(root, &target)?;
    vault::write_journal(root, &record)?;
    if source.exists() {
        if let Err(error) = fs::rename(&source, &target) {
            vault::discard_journal(root, &operation.operation_id)?;
            return Err(format!(
                "无法把服务器上已删除的笔记移入回收站 {}：{error}",
                source.display()
            )
            .into());
        }
    }
    vault::commit_journal(root, &record)?;
    let transaction = database.transaction()?;
    vault::apply_journal_in(&transaction, root, &record)?;
    record_operation(&transaction, &operation.operation_id)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交同步应用事务：{error}"))?;
    Ok(ApplyOutcome::Applied(vec![TreeChange {
        kind: "remove".into(),
        node: None,
        parent_id: None,
        node_id: Some(operation.document_id.clone()),
    }]))
}

fn apply_remote(
    database: &mut Connection,
    root: &Path,
    vault_id: &str,
    operation: &SyncOperation,
) -> CoreResult<ApplyOutcome> {
    if operation.vault_id != vault_id {
        return Err("服务器返回了属于其他仓库的操作。".into());
    }
    if operation_seen(database, &operation.operation_id)? {
        return Ok(ApplyOutcome::Converged(Vec::new()));
    }
    let local = vault::find_node(database, vault_id, &operation.document_id)?;
    match operation.kind.as_str() {
        "put" => apply_put(database, root, vault_id, operation, local),
        "remove" => apply_remove(database, root, vault_id, operation, local),
        other => Err(format!("未知的同步操作类型：{other}").into()),
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct BatchOutcome {
    pub conflicts: usize,
}

/// 把一批服务器操作应用到真实文件与 SQLite。全部成功后才在同一事务内推进游标与目录树修订。
pub fn apply_batch(
    state: &AppState,
    vault_id: &str,
    root: &Path,
    operations: &[SyncOperation],
    until: i64,
) -> CoreResult<BatchOutcome> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let mut database = vault::connection(root)?;
    vault::recover_journals(root)?;
    let mut changes = Vec::new();
    let mut conflicts = 0;
    for operation in operations {
        match apply_remote(&mut database, root, vault_id, operation)? {
            ApplyOutcome::Applied(change) | ApplyOutcome::Converged(change) => {
                changes.extend(change)
            }
            ApplyOutcome::Conflict(message) => {
                conflicts += 1;
                state.emit(CoreEvent::VaultError {
                    vault_id: vault_id.to_string(),
                    message,
                });
            }
        }
    }
    let transaction = database.transaction()?;
    let tree_revision = vault::read_tree_revision(&transaction)? + 1;
    if !changes.is_empty() {
        transaction.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('treeRevision', ?1)",
            params![tree_revision.to_string()],
        )?;
    }
    transaction.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('syncCursor', ?1)",
        params![until.to_string()],
    )?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交同步游标事务：{error}"))?;
    drop(database);
    drop(_guard);
    if !changes.is_empty() {
        state.emit(CoreEvent::VaultChanged(VaultChangeEvent {
            vault_id: vault_id.to_string(),
            changes,
            tree_revision,
            operation_id: uuid::Uuid::new_v4().to_string(),
        }));
    }
    Ok(BatchOutcome { conflicts })
}

/// 服务器确认已经持久化的操作，从发送队列移除，并记为这台设备已经处理过的操作。
/// 之后拉取到自己发送过的操作时直接跳过，较早的修订不会与本地较新的修订比较出冲突。
pub fn acknowledge(
    state: &AppState,
    vault_id: &str,
    root: &Path,
    operation_ids: &[String],
) -> CoreResult<()> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let mut database = vault::connection(root)?;
    let transaction = database.transaction()?;
    for id in operation_ids {
        transaction.execute("DELETE FROM outbox WHERE operation_id = ?1", params![id])?;
        record_operation(&transaction, id)?;
    }
    transaction
        .commit()
        .map_err(|error| format!("无法提交同步确认事务：{error}"))?;
    drop(_guard);
    drop(lock);
    Ok(())
}

/// 服务器拒绝的操作离开发送队列并进入冲突表，本地内容保持不变。
pub fn record_rejections(
    state: &AppState,
    vault_id: &str,
    root: &Path,
    rejections: &[Rejection],
) -> CoreResult<usize> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let mut database = vault::connection(root)?;
    let mut conflicts = 0;
    let transaction = database.transaction()?;
    for rejection in rejections {
        if let Some(operation) = pending_operations(&transaction, None, usize::MAX)?
            .into_iter()
            .find(|operation| operation.operation_id == rejection.operation_id)
        {
            record_conflict(&transaction, &operation, operation.base_revision)?;
            conflicts += 1;
        }
        transaction.execute(
            "DELETE FROM outbox WHERE operation_id = ?1",
            params![rejection.operation_id],
        )?;
    }
    transaction
        .commit()
        .map_err(|error| format!("无法提交同步拒绝事务：{error}"))?;
    drop(_guard);
    drop(lock);
    Ok(conflicts)
}

pub fn state_for(
    state: &AppState,
    vault_id: &str,
    profile: &SyncProfile,
    root: &Path,
) -> CoreResult<SyncState> {
    let runtime = state
        .sync_runtime
        .lock()
        .map_err(|_| "同步状态锁已失效".to_string())?
        .get(vault_id)
        .cloned()
        .unwrap_or_default();
    let mut pending = 0;
    let mut conflicts = 0;
    if profile.network_enabled() && root.exists() {
        if profile.mode == SyncMode::WebDav {
            conflicts = crate::webdav::conflict_count(root);
        } else if profile.mode == SyncMode::Plugin {
            pending = runtime.pending;
            conflicts = runtime.conflicts;
        } else {
            let database = vault::connection(root)?;
            pending = pending_count(&database)?;
            conflicts = conflict_count(&database)?;
        }
    }
    {
        let mut runtimes = state
            .sync_runtime
            .lock()
            .map_err(|_| "同步状态锁已失效".to_string())?;
        let entry = runtimes.entry(vault_id.to_string()).or_default();
        entry.pending = pending;
        entry.conflicts = conflicts;
    }
    let status = if !profile.network_enabled() {
        SyncStatus::Idle
    } else if profile.paused {
        SyncStatus::Paused
    } else {
        runtime.status.unwrap_or(SyncStatus::OfflineWaiting)
    };
    Ok(SyncState {
        vault_id: vault_id.to_string(),
        status,
        policy: profile.policy,
        mode: profile.mode,
        paused: profile.paused,
        pending,
        conflicts,
        last_synced_at: runtime.last_synced_at,
        last_error: runtime.last_error,
    })
}

/// 启动器使用的同步概览：读取内存中的运行状态与缓存的待同步数量，
/// 同步配置只在内存中推导。不打开任何仓库数据库，也不写入配置文件。
pub fn overview(state: &Arc<AppState>) -> Vec<SyncState> {
    let session = match state.session() {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    let runtimes = state
        .sync_runtime
        .lock()
        .map(|value| value.clone())
        .unwrap_or_default();
    session
        .recent_vaults
        .iter()
        .map(|record| {
            let root = PathBuf::from(&record.root_path);
            let (profile, load_error) = match load_profile(state, &root, record, false) {
                Ok(value) => (value, None),
                Err(error) => (SyncProfile::new(&record.id), Some(error.message)),
            };
            let runtime = runtimes.get(&record.id).cloned().unwrap_or_default();
            let status = if load_error.is_some() {
                SyncStatus::OfflineWaiting
            } else if !profile.network_enabled() {
                SyncStatus::Idle
            } else if profile.paused {
                SyncStatus::Paused
            } else {
                runtime.status.unwrap_or(SyncStatus::OfflineWaiting)
            };
            SyncState {
                vault_id: record.id.clone(),
                status,
                policy: profile.policy,
                mode: profile.mode,
                paused: profile.paused,
                pending: runtime.pending,
                conflicts: runtime.conflicts,
                last_synced_at: runtime.last_synced_at,
                last_error: load_error.or(runtime.last_error),
            }
        })
        .collect()
}

/// 读取仓库当前的同步配置与根目录。`persist` 为 true 时把缺少的配置文件写入仓库。
pub fn context_of(
    state: &AppState,
    vault_id: &str,
    persist: bool,
) -> CoreResult<(SyncProfile, PathBuf)> {
    let session = state.session()?;
    let record = session
        .record(vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
    let root = vault::vault_root(state, vault_id)?;
    let profile = load_profile(state, &root, &record, persist)?;
    Ok((profile, root))
}

/// 发布仓库的同步状态。仓库不可用时只报告内存中的运行状态。
pub fn publish(state: &AppState, vault_id: &str, status: SyncStatus, message: Option<String>) {
    {
        let mut runtime = match state.sync_runtime.lock() {
            Ok(value) => value,
            Err(_) => return,
        };
        let entry = runtime.entry(vault_id.to_string()).or_default();
        entry.status = Some(status);
        entry.last_error = message.clone();
        if status == SyncStatus::Synced {
            entry.last_synced_at = Some(now());
        }
    }
    let published = context_of(state, vault_id, false)
        .and_then(|(profile, root)| state_for(state, vault_id, &profile, &root));
    if let Ok(sync_state) = published {
        state.emit(CoreEvent::SyncChanged(sync_state));
    }
}

/// 窗口发布自己的协作状态：转给同一仓库的其他窗口，并由活动仓库的连接送达其他设备。
pub fn forward_presence(state: &AppState, envelope: PresenceEnvelope) {
    state.emit(CoreEvent::Presence(PresenceEvent {
        vault_id: envelope.vault_id.clone(),
        source: envelope.source.clone(),
        update: envelope.update.clone(),
    }));
    let _ = state.presence_tx.send(envelope);
}

async fn blocking<T, F>(state: &Arc<AppState>, task: F) -> Result<T, SyncFailure>
where
    T: Send + 'static,
    F: FnOnce(&Arc<AppState>) -> CoreResult<T> + Send + 'static,
{
    let state = state.clone();
    let joined = tokio::task::spawn_blocking(move || task(&state)).await;
    match joined {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(SyncFailure::new(SyncStatus::OfflineWaiting, error.message)),
        Err(error) => Err(SyncFailure::new(
            SyncStatus::OfflineWaiting,
            format!("同步任务异常结束：{error}"),
        )),
    }
}

fn status_for_code(code: &str) -> SyncStatus {
    match code {
        "unauthorized" | "forbidden" => SyncStatus::AuthFailed,
        "protocolMismatch" => SyncStatus::ProtocolMismatch,
        _ => SyncStatus::OfflineWaiting,
    }
}

async fn send(sink: &mut SocketSink, message: &ClientMessage) -> Result<(), SyncFailure> {
    let text = serde_json::to_string(message)
        .map_err(|error| SyncFailure::new(SyncStatus::OfflineWaiting, error.to_string()))?;
    sink.send(Message::Text(text.into()))
        .await
        .map_err(|error| {
            SyncFailure::new(
                SyncStatus::OfflineWaiting,
                format!("无法发送同步消息：{error}"),
            )
        })
}

async fn receive(stream: &mut SocketStream) -> Result<ServerMessage, SyncFailure> {
    loop {
        match stream.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(text.as_str()).map_err(|error| {
                    SyncFailure::new(
                        SyncStatus::OfflineWaiting,
                        format!("服务器返回了无法解析的消息：{error}"),
                    )
                })
            }
            Some(Ok(Message::Close(_))) | None => {
                return Err(SyncFailure::new(
                    SyncStatus::OfflineWaiting,
                    "同步连接已经关闭。",
                ))
            }
            Some(Ok(_)) => continue,
            Some(Err(error)) => {
                return Err(SyncFailure::new(
                    SyncStatus::OfflineWaiting,
                    format!("同步连接中断：{error}"),
                ))
            }
        }
    }
}

fn decode(text: &str) -> Result<ServerMessage, SyncFailure> {
    serde_json::from_str(text).map_err(|error| {
        SyncFailure::new(
            SyncStatus::OfflineWaiting,
            format!("服务器返回了无法解析的消息：{error}"),
        )
    })
}

/// 推送全部待发送操作，直到服务器确认或拒绝。
async fn push_pending(
    state: &Arc<AppState>,
    vault_id: &str,
    root: &Path,
    sink: &mut SocketSink,
    stream: &mut SocketStream,
    outcome: &mut PassOutcome,
) -> Result<(), SyncFailure> {
    loop {
        let batch = blocking(state, {
            let vault_id = vault_id.to_string();
            let root = root.to_path_buf();
            move |state| {
                with_outbox(&vault_id, &root, state, |database| {
                    pending_operations(database, None, PUSH_BATCH)
                })
            }
        })
        .await?;
        let count = batch.len();
        if count == 0 {
            return Ok(());
        }
        send(sink, &ClientMessage::Push { operations: batch }).await?;
        loop {
            match receive(stream).await? {
                ServerMessage::Settled {
                    operation_ids,
                    rejections,
                    ..
                } => {
                    outcome.pushed += operation_ids.len();
                    if !operation_ids.is_empty() {
                        blocking(state, {
                            let vault_id = vault_id.to_string();
                            let root = root.to_path_buf();
                            move |state| acknowledge(state, &vault_id, &root, &operation_ids)
                        })
                        .await?;
                    }
                    if !rejections.is_empty() {
                        outcome.conflicts += blocking(state, {
                            let vault_id = vault_id.to_string();
                            let root = root.to_path_buf();
                            move |state| record_rejections(state, &vault_id, &root, &rejections)
                        })
                        .await?;
                    }
                    break;
                }
                ServerMessage::Ack { operation_ids, .. } => {
                    outcome.pushed += operation_ids.len();
                    blocking(state, {
                        let vault_id = vault_id.to_string();
                        let root = root.to_path_buf();
                        move |state| acknowledge(state, &vault_id, &root, &operation_ids)
                    })
                    .await?;
                    break;
                }
                ServerMessage::Rejected { rejections } => {
                    outcome.conflicts += blocking(state, {
                        let vault_id = vault_id.to_string();
                        let root = root.to_path_buf();
                        move |state| record_rejections(state, &vault_id, &root, &rejections)
                    })
                    .await?;
                    break;
                }
                ServerMessage::Notify { .. }
                | ServerMessage::Presence { .. }
                | ServerMessage::Pong { .. } => continue,
                ServerMessage::Error { code, message } => {
                    return Err(SyncFailure::new(status_for_code(&code), message))
                }
                other => {
                    return Err(SyncFailure::new(
                        SyncStatus::ProtocolMismatch,
                        format!("推送同步操作时收到了意外的消息：{}", other.name()),
                    ))
                }
            }
        }
        if count < PUSH_BATCH {
            return Ok(());
        }
    }
}

/// 按游标分页拉取远端变化并应用到真实文件。
async fn pull_changes(
    state: &Arc<AppState>,
    vault_id: &str,
    root: &Path,
    sink: &mut SocketSink,
    stream: &mut SocketStream,
    cursor: &mut i64,
    outcome: &mut PassOutcome,
) -> Result<(), SyncFailure> {
    loop {
        send(sink, &ClientMessage::Pull { since: *cursor }).await?;
        match receive(stream).await? {
            ServerMessage::Changes {
                operations,
                until,
                has_more,
                ..
            } => {
                let count = operations.len();
                if count > 0 {
                    let applied = blocking(state, {
                        let vault_id = vault_id.to_string();
                        let root = root.to_path_buf();
                        move |state| apply_batch(state, &vault_id, &root, &operations, until)
                    })
                    .await?;
                    outcome.pulled += count;
                    outcome.conflicts += applied.conflicts;
                }
                *cursor = until;
                if !has_more {
                    return Ok(());
                }
            }
            ServerMessage::Notify { .. }
            | ServerMessage::Presence { .. }
            | ServerMessage::Pong { .. } => continue,
            ServerMessage::Error { code, message } => {
                return Err(SyncFailure::new(status_for_code(&code), message))
            }
            other => {
                return Err(SyncFailure::new(
                    SyncStatus::ProtocolMismatch,
                    format!("拉取同步变化时收到了意外的消息：{}", other.name()),
                ))
            }
        }
    }
}

impl ServerMessage {
    fn name(&self) -> &'static str {
        match self {
            ServerMessage::Welcome { .. } => "welcome",
            ServerMessage::Error { .. } => "error",
            ServerMessage::Ack { .. } => "ack",
            ServerMessage::Rejected { .. } => "rejected",
            ServerMessage::Settled { .. } => "settled",
            ServerMessage::Changes { .. } => "changes",
            ServerMessage::Notify { .. } => "notify",
            ServerMessage::Pong { .. } => "pong",
            ServerMessage::Presence { .. } => "presence",
        }
    }
}

/// 常驻连接：等待服务器的变化通知、本地的新操作、协作状态与心跳。
async fn realtime_loop(
    state: &Arc<AppState>,
    vault_id: &str,
    root: &Path,
    sink: &mut SocketSink,
    stream: &mut SocketStream,
    cursor: &mut i64,
    outcome: &mut PassOutcome,
) -> Result<(), SyncFailure> {
    let mut wake = state.sync_wake.subscribe();
    let mut presence = state.presence_tx.subscribe();
    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut ping_id = 0;
    let mut pull_requested = false;
    let mut profile_version = state.sync_profile_version();
    loop {
        tokio::select! {
            message = stream.next() => {
                match message {
                    Some(Ok(Message::Text(text))) => match decode(text.as_str())? {
                        ServerMessage::Notify { .. } => pull_requested = true,
                        ServerMessage::Presence { update, device_id } => state.emit(CoreEvent::Presence(PresenceEvent {
                            vault_id: vault_id.to_string(),
                            source: device_id,
                            update,
                        })),
                        ServerMessage::Changes { operations, until, has_more, .. } => {
                            let count = operations.len();
                            if count > 0 {
                                let applied = blocking(state, {
                                    let vault_id = vault_id.to_string();
                                    let root = root.to_path_buf();
                                    move |state| apply_batch(state, &vault_id, &root, &operations, until)
                                }).await?;
                                outcome.pulled += count;
                                outcome.conflicts += applied.conflicts;
                            }
                            *cursor = until;
                            pull_requested = has_more;
                        }
                        ServerMessage::Error { code, message } => return Err(SyncFailure::new(status_for_code(&code), message)),
                        ServerMessage::Welcome { .. } | ServerMessage::Ack { .. } | ServerMessage::Rejected { .. } | ServerMessage::Settled { .. } | ServerMessage::Pong { .. } => {}
                    },
                    Some(Ok(Message::Close(_))) | None => return Err(SyncFailure::new(SyncStatus::OfflineWaiting, "同步连接已经关闭。")),
                    Some(Ok(_)) => {}
                    Some(Err(error)) => return Err(SyncFailure::new(SyncStatus::OfflineWaiting, format!("同步连接中断：{error}"))),
                }
            }
            _ = wake.changed() => {
                if !state.vault_is_active(vault_id) {
                    break;
                }
                if state.sync_profile_version() != profile_version {
                    // 用户修改了同步配置：关闭网络或暂停后结束常驻连接
                    let current = blocking(state, {
                        let vault_id = vault_id.to_string();
                        move |state| context_of(state, &vault_id, false).map(|(profile, _)| profile)
                    })
                    .await?;
                    if !current.network_enabled() || current.paused {
                        break;
                    }
                    profile_version = state.sync_profile_version();
                }
                push_pending(state, vault_id, root, sink, stream, outcome).await?;
                publish_synced(state, vault_id, outcome);
            }
            Ok(envelope) = presence.recv() => {
                if envelope.vault_id == vault_id {
                    send(sink, &ClientMessage::Presence { update: envelope.update }).await?;
                }
            }
            _ = ping.tick() => {
                ping_id += 1;
                send(sink, &ClientMessage::Ping { id: ping_id }).await?;
            }
        }
        if pull_requested {
            pull_requested = false;
            pull_changes(state, vault_id, root, sink, stream, cursor, outcome).await?;
            publish_synced(state, vault_id, outcome);
        }
    }
    let _ = sink.send(Message::Close(None)).await;
    // 连接因为仓库不再是活动仓库而正常结束：状态保持为最后一轮同步的结果，最近一次同步完成的时间不变。
    // 这里不能发布 Idle，它只表示仓库没有启用服务器同步
    Ok(())
}

fn publish_synced(state: &AppState, vault_id: &str, outcome: &PassOutcome) {
    let status = if outcome.conflicts > 0 {
        SyncStatus::Conflict
    } else {
        SyncStatus::Synced
    };
    publish(state, vault_id, status, None);
}

async fn sync_session(
    state: &Arc<AppState>,
    vault_id: &str,
    root: &Path,
    profile: &SyncProfile,
    realtime: bool,
) -> Result<PassOutcome, SyncFailure> {
    let connected =
        tokio::time::timeout(CONNECT_TIMEOUT, connect_async(profile.server_url.trim())).await;
    let (socket, _response) = match connected {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => {
            return Err(SyncFailure::new(
                SyncStatus::OfflineWaiting,
                format!("无法连接同步服务器：{error}"),
            ))
        }
        Err(_) => {
            return Err(SyncFailure::new(
                SyncStatus::OfflineWaiting,
                "连接同步服务器超时。",
            ))
        }
    };
    // 建立连接最长需要十几秒，期间窗口归属与同步配置都可能变化：连接之后重新核对，
    // 已经不需要这次同步时（活动仓库变成非活动仓库，或者同步配置被修改）直接关闭连接
    let id = vault_id.to_string();
    let profile_now = profile.clone();
    let wanted = blocking(state, move |state| {
        if realtime && !state.vault_is_active(&id) {
            return Ok(false);
        }
        let (current, _) = context_of(state, &id, false)?;
        Ok(current == profile_now)
    })
    .await?;
    if !wanted {
        let (mut sink, _stream) = socket.split();
        let _ = sink.send(Message::Close(None)).await;
        return Ok(PassOutcome::default());
    }
    let (mut sink, mut stream) = socket.split();
    send(
        &mut sink,
        &ClientMessage::Hello(Hello {
            protocol: SYNC_PROTOCOL_VERSION,
            vault_id: vault_id.to_string(),
            team_id: profile.team_id.clone(),
            device_id: profile.device_id.clone(),
            device_name: profile.device_name.clone(),
            token: profile.token.clone(),
        }),
    )
    .await?;
    match receive(&mut stream).await? {
        ServerMessage::Welcome { protocol, .. } => {
            if protocol != SYNC_PROTOCOL_VERSION {
                return Err(SyncFailure::new(
                    SyncStatus::ProtocolMismatch,
                    "服务器使用不同的同步协议版本。",
                ));
            }
        }
        ServerMessage::Error { code, message } => {
            return Err(SyncFailure::new(status_for_code(&code), message))
        }
        other => {
            return Err(SyncFailure::new(
                SyncStatus::ProtocolMismatch,
                format!("服务器没有返回同步握手结果：{}", other.name()),
            ))
        }
    }
    let cursor = blocking(state, {
        let vault_id = vault_id.to_string();
        let root = root.to_path_buf();
        move |state| {
            with_outbox(&vault_id, &root, state, |database| {
                Ok(read_cursor(database)?.unwrap_or(0))
            })
        }
    })
    .await?;
    let mut cursor = cursor;
    let mut outcome = PassOutcome::default();
    push_pending(state, vault_id, root, &mut sink, &mut stream, &mut outcome).await?;
    pull_changes(
        state,
        vault_id,
        root,
        &mut sink,
        &mut stream,
        &mut cursor,
        &mut outcome,
    )
    .await?;
    publish_synced(state, vault_id, &outcome);
    if !realtime {
        let _ = sink.send(Message::Close(None)).await;
        return Ok(outcome);
    }
    realtime_loop(
        state,
        vault_id,
        root,
        &mut sink,
        &mut stream,
        &mut cursor,
        &mut outcome,
    )
    .await?;
    Ok(outcome)
}

fn with_outbox<T>(
    vault_id: &str,
    root: &Path,
    state: &AppState,
    read: impl FnOnce(&Connection) -> CoreResult<T>,
) -> CoreResult<T> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let database = vault::connection(root)?;
    read(&database)
}

pub fn authorize_plugin_provider(
    state: &Arc<AppState>,
    vault_id: &str,
    plugin_id: &str,
) -> CoreResult<String> {
    let (profile, _) = context_of(state, vault_id, false)?;
    let expected = format!("plugin:{plugin_id}:");
    if profile.mode != SyncMode::Plugin || !profile.provider_id.starts_with(&expected) {
        return Err(CommandError::new(
            "sync-provider-scope",
            "这个 Vault 没有启用该插件的同步能力。",
        ));
    }
    crate::plugins::provider(state, &profile.provider_id)?;
    Ok(profile.provider_id)
}

pub fn complete_plugin_sync(
    state: &Arc<AppState>,
    vault_id: &str,
    plugin_id: &str,
    result: PluginSyncResult,
) -> CoreResult<()> {
    let (profile, _) = context_of(state, vault_id, false)?;
    if profile.mode != SyncMode::Plugin
        || !profile
            .provider_id
            .starts_with(&format!("plugin:{plugin_id}:"))
    {
        return Err(CommandError::new(
            "sync-provider-scope",
            "这个 Vault 没有启用该插件的同步能力。",
        ));
    }
    let mut requests = state
        .plugin_sync_requests
        .lock()
        .map_err(|_| "插件同步请求锁已失效。")?;
    let active = requests.remove(vault_id);
    if active.map(|request| request.request_id) != Some(result.request_id.clone()) {
        return Err(CommandError::new(
            "sync-provider-request",
            "插件同步请求已经结束或标识不匹配。",
        ));
    }
    drop(requests);
    if !matches!(
        result.status,
        SyncStatus::Synced | SyncStatus::OfflineWaiting | SyncStatus::Conflict
    ) {
        return Err(CommandError::new(
            "sync-provider-result",
            "插件同步结果状态无效。",
        ));
    }
    {
        let mut runtimes = state
            .sync_runtime
            .lock()
            .map_err(|_| "同步状态锁已失效。")?;
        let runtime = runtimes.entry(vault_id.to_string()).or_default();
        runtime.pending = result.pending;
        runtime.conflicts = result.conflicts;
    }
    let message = if result.status == SyncStatus::Synced {
        None
    } else {
        result
            .message
            .or_else(|| Some("同步插件需要处理当前状态。".into()))
    };
    publish(state, vault_id, result.status, message);
    Ok(())
}

pub fn pending_plugin_sync(state: &AppState) -> Vec<PluginSyncRequest> {
    state
        .plugin_sync_requests
        .lock()
        .map(|requests| requests.values().cloned().collect())
        .unwrap_or_default()
}

fn request_plugin_sync(
    state: &Arc<AppState>,
    vault_id: &str,
    provider_id: String,
) -> CoreResult<PassOutcome> {
    let mut requests = state
        .plugin_sync_requests
        .lock()
        .map_err(|_| "插件同步请求锁已失效。")?;
    if requests.contains_key(vault_id) {
        return Ok(PassOutcome::default());
    }
    let request = PluginSyncRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        vault_id: vault_id.to_string(),
        provider_id,
    };
    requests.insert(vault_id.to_string(), request.clone());
    drop(requests);
    publish(state, vault_id, SyncStatus::Syncing, None);
    state.emit(CoreEvent::PluginSyncRequested(request));
    Ok(PassOutcome::default())
}

/// 与服务器完成一轮同步：握手、推送待发送操作、拉取远端变化。
/// `realtime` 为 true 时保持连接，直到仓库不再是任何窗口的活动仓库或连接中断。
pub async fn run_connection(
    state: &Arc<AppState>,
    vault_id: &str,
    realtime: bool,
) -> Result<PassOutcome, SyncFailure> {
    let context = blocking(state, {
        let vault_id = vault_id.to_string();
        move |state| context_of(state, &vault_id, true)
    })
    .await;
    let (profile, root) = match context {
        Ok(value) => value,
        Err(error) => {
            publish(state, vault_id, error.status, Some(error.message.clone()));
            return Err(error);
        }
    };
    if !profile.network_enabled() || profile.paused {
        return Ok(PassOutcome::default());
    }
    if realtime && !state.vault_is_active(vault_id) {
        return Ok(PassOutcome::default());
    }
    publish(state, vault_id, SyncStatus::Syncing, None);
    let result = if profile.mode == SyncMode::Plugin {
        request_plugin_sync(state, vault_id, profile.provider_id.clone())
            .map_err(|error| SyncFailure::new(SyncStatus::OfflineWaiting, error.message))
    } else if profile.mode == SyncMode::WebDav {
        let id = vault_id.to_string();
        blocking(state, move |state| crate::webdav::run(state, &id)).await
    } else {
        sync_session(state, vault_id, &root, &profile, realtime).await
    };
    if let Err(error) = &result {
        publish(state, vault_id, error.status, Some(error.message.clone()));
    }
    result
}

#[derive(Clone)]
struct Context {
    record: VaultRecord,
    profile: SyncProfile,
}

/// 共享调度器：每个启用服务器同步的仓库最多只有一个同步核心。
/// 活动仓库使用常驻连接；非活动且启用后台同步的仓库按间隔执行延迟增量同步。
pub struct Scheduler {
    state: Arc<AppState>,
    interval: Duration,
    tasks: Mutex<HashMap<String, tokio::task::JoinHandle<()>>>,
    last_pass: Mutex<HashMap<String, Instant>>,
    profiles: tokio::sync::Mutex<CachedProfiles>,
}

impl Scheduler {
    pub fn new(state: Arc<AppState>, interval: Duration) -> Arc<Self> {
        Arc::new(Self {
            state,
            interval,
            tasks: Mutex::new(HashMap::new()),
            last_pass: Mutex::new(HashMap::new()),
            profiles: tokio::sync::Mutex::new(CachedProfiles {
                version: 0,
                contexts: Vec::new(),
            }),
        })
    }

    /// 等待前台报告当前仓库可编辑，然后持续调度。
    pub async fn run(self: Arc<Self>) {
        let mut start = self.state.sync_start.subscribe();
        if !*start.borrow() {
            let _ = start.changed().await;
        }
        let mut wake = self.state.sync_wake.subscribe();
        loop {
            self.evaluate().await;
            let sleep = tokio::time::sleep(self.interval);
            tokio::select! {
                _ = sleep => {}
                _ = wake.changed() => {}
                _ = start.changed() => {}
            }
            // 合并短时间内的连续触发
            tokio::time::sleep(WAKE_DEBOUNCE).await;
        }
    }

    /// 窗口归属或同步配置变化后立即评估一次。返回本次执行的后台同步数量。
    pub async fn evaluate(&self) -> usize {
        let session = match self.state.session() {
            Ok(value) => value,
            Err(_) => return 0,
        };
        let contexts = self.profiles(&session).await;
        for context in &contexts {
            if session.is_active(&context.record.id)
                && context.profile.network_enabled()
                && !context.profile.paused
            {
                self.ensure_task(&context.record.id);
            }
        }
        self.tasks
            .lock()
            .expect("同步任务表锁已失效")
            .retain(|_, task| !task.is_finished());
        let mut passes = 0;
        for context in &contexts {
            let id = context.record.id.as_str();
            if session.is_active(id)
                || !context.profile.network_enabled()
                || context.profile.paused
                || context.profile.policy != SyncPolicy::Background
                || context.record.availability != "available"
                || !self.due(id)
            {
                continue;
            }
            if let Err(error) = vault::start_watcher(&self.state, id, &context.record.root_path) {
                publish(
                    &self.state,
                    id,
                    SyncStatus::OfflineWaiting,
                    Some(error.message),
                );
                continue;
            }
            let scan_state = self.state.clone();
            let scan_id = id.to_string();
            match tokio::task::spawn_blocking(move || {
                vault::scan_and_emit(&scan_state, &scan_id, None)
            })
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => {
                    publish(
                        &self.state,
                        id,
                        SyncStatus::OfflineWaiting,
                        Some(error.message),
                    );
                    continue;
                }
                Err(error) => {
                    publish(
                        &self.state,
                        id,
                        SyncStatus::OfflineWaiting,
                        Some(format!("后台目录扫描异常结束：{error}")),
                    );
                    continue;
                }
            }
            passes += 1;
            self.last_pass
                .lock()
                .expect("同步间隔表锁已失效")
                .insert(id.to_string(), Instant::now());
            let _ = run_connection(&self.state, id, false).await;
        }
        passes
    }

    fn ensure_task(&self, vault_id: &str) {
        let mut tasks = self.tasks.lock().expect("同步任务表锁已失效");
        if tasks.contains_key(vault_id) {
            return;
        }
        let state = self.state.clone();
        let id = vault_id.to_string();
        let task = tokio::spawn(async move {
            let _ = run_connection(&state, &id, true).await;
        });
        tasks.insert(vault_id.to_string(), task);
    }

    /// 认证失效与协议版本不兼容在用户修改同步配置之前不重复尝试。
    fn due(&self, vault_id: &str) -> bool {
        let blocked = self
            .state
            .sync_runtime
            .lock()
            .ok()
            .and_then(|runtime| runtime.get(vault_id).map(|entry| entry.status))
            .flatten()
            .is_some_and(|status| {
                matches!(
                    status,
                    SyncStatus::AuthFailed | SyncStatus::ProtocolMismatch
                )
            });
        if blocked {
            return false;
        }
        match self
            .last_pass
            .lock()
            .expect("同步间隔表锁已失效")
            .get(vault_id)
        {
            Some(last) => last.elapsed() >= self.interval,
            None => true,
        }
    }

    async fn profiles(&self, session: &DeviceSession) -> Vec<Context> {
        let version = self.state.sync_profile_version();
        {
            let cache = self.profiles.lock().await;
            let unchanged = cache.version == version
                && cache.contexts.len() == session.recent_vaults.len()
                && cache.contexts.iter().all(|context| {
                    session
                        .record(&context.record.id)
                        .is_some_and(|record| record.root_path == context.record.root_path)
                });
            if unchanged {
                return cache.contexts.clone();
            }
        }
        let state = self.state.clone();
        let records = session.recent_vaults.clone();
        let contexts: Vec<Context> = tokio::task::spawn_blocking(move || {
            records
                .into_iter()
                .filter_map(|record| {
                    let root = PathBuf::from(&record.root_path);
                    match load_profile(&state, &root, &record, false) {
                        Ok(profile) => Some(Context { record, profile }),
                        Err(error) => {
                            publish(
                                &state,
                                &record.id,
                                SyncStatus::OfflineWaiting,
                                Some(format!("同步配置没有参与调度：{}", error.message)),
                            );
                            None
                        }
                    }
                })
                .collect()
        })
        .await
        .unwrap_or_else(|error| panic!("同步配置调度任务异常结束：{error}"));
        *self.profiles.lock().await = CachedProfiles {
            version,
            contexts: contexts.clone(),
        };
        contexts
    }
}

struct CachedProfiles {
    version: u64,
    contexts: Vec<Context>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn plugin_provider_requires_scope_and_completes_once() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join(".scratch")
            .join(format!("sync-provider-test-{}", uuid::Uuid::new_v4()));
        let state = Arc::new(AppState::new(root.join("config")).unwrap());
        let created = vault::create_vault(
            &state,
            "main",
            &root,
            "同步插件仓库",
            VaultType::Personal,
            false,
        )
        .unwrap();
        let manifest = serde_json::json!({
            "apiVersion": 1,
            "id": "sync-provider",
            "name": "同步提供者",
            "version": "1.0.0",
            "minAppVersion": "0.1.0",
            "description": "",
            "main": "main.js",
            "permissions": ["sync:manage"],
            "networkDomains": [],
            "themes": [],
            "commands": [],
            "views": [{ "id": "settings", "title": "同步设置", "slot": "syncSettings" }],
            "syncProviders": [{
                "id": "example",
                "label": "示例同步",
                "description": "",
                "settingsView": "settings"
            }],
            "events": []
        });
        crate::plugins::import_text(
            &state,
            BTreeMap::from([
                (
                    "manifest.json".into(),
                    serde_json::to_string(&manifest).unwrap(),
                ),
                (
                    "main.js".into(),
                    "moni.syncProvider('example', { sync: async () => ({ status: 'synced' }) });"
                        .into(),
                ),
            ]),
        )
        .unwrap();
        let provider_id = "plugin:sync-provider:example";
        let denied =
            authorize_plugin_provider(&state, &created.vault.id, "sync-provider").unwrap_err();
        assert_eq!(denied.code, "sync-provider-scope");
        let mut profile = SyncProfile::new(&created.vault.id);
        profile.mode = SyncMode::Plugin;
        profile.provider_id = provider_id.into();
        save_profile(&state, &created.vault.id, profile).unwrap();
        assert_eq!(
            authorize_plugin_provider(&state, &created.vault.id, "sync-provider").unwrap(),
            provider_id
        );
        assert_eq!(
            authorize_plugin_provider(&state, &created.vault.id, "other-plugin")
                .unwrap_err()
                .code,
            "sync-provider-scope"
        );

        let request = request_plugin_sync(&state, &created.vault.id, provider_id.into()).unwrap();
        assert_eq!(request.pushed, 0);
        let request_id = state
            .plugin_sync_requests
            .lock()
            .unwrap()
            .get(&created.vault.id)
            .unwrap()
            .request_id
            .clone();
        complete_plugin_sync(
            &state,
            &created.vault.id,
            "sync-provider",
            PluginSyncResult {
                request_id: request_id.clone(),
                status: SyncStatus::Synced,
                message: None,
                pending: 0,
                conflicts: 0,
            },
        )
        .unwrap();
        let (profile, _) = context_of(&state, &created.vault.id, false).unwrap();
        assert_eq!(
            state_for(
                &state,
                &created.vault.id,
                &profile,
                Path::new(&created.vault.root_path),
            )
            .unwrap()
            .status,
            SyncStatus::Synced
        );
        let duplicate = complete_plugin_sync(
            &state,
            &created.vault.id,
            "sync-provider",
            PluginSyncResult {
                request_id,
                status: SyncStatus::Synced,
                message: None,
                pending: 0,
                conflicts: 0,
            },
        )
        .unwrap_err();
        assert_eq!(duplicate.code, "sync-provider-request");
        vault::close_all(&state).unwrap();
    }
}
