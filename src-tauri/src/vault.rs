use crate::documents;
use crate::model::*;
use crate::storage::{
    atomic_write, ensure_within, now, path_from_unix, path_identity_key, path_to_unix, read_json,
    root_conflict, stored_path_key, validate_name, write_json, AppState, CoreEvent,
};
use crate::sync::{self, DocumentPut, SyncOperation};
use chrono::{DateTime, Utc};
use notify::Watcher;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use walkdir::WalkDir;

/// 新建仓库时写入真实目录的新手内容。只属于这个个人仓库，不创建示例团队仓库。
const ONBOARDING: [(&str, &str); 5] = [
    ("欢迎来到苗圃.md", include_str!("onboarding/welcome.md")),
    (
        "阅读角落/阅读清单.md",
        include_str!("onboarding/reading.md"),
    ),
    ("阅读角落/每日一页.md", include_str!("onboarding/daily.md")),
    (
        "项目手记/Moni Notes.md",
        include_str!("onboarding/moni-notes.md"),
    ),
    (
        "项目手记/Markdown 小指南.md",
        include_str!("onboarding/markdown-guide.md"),
    ),
];

pub const INTERNAL_DIRECTORY: &str = ".moninote";
const LEGACY_INTERNAL_DIRECTORY: &str = ".moni";
const OBSIDIAN_DIRECTORY: &str = ".obsidian";

const CREATE_META: &str =
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);";
const CREATE_NODES: &str = "CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    media_type TEXT,
    size INTEGER,
    content_hash TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT -1,
    file_mtime INTEGER NOT NULL DEFAULT -1
);";
const CREATE_COMMON: &str = "CREATE TABLE IF NOT EXISTS history (
    document_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'app',
    PRIMARY KEY (document_id, revision),
    UNIQUE (document_id, operation_id)
);
CREATE TABLE IF NOT EXISTS operations (
    operation_id TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS trash (
    id TEXT PRIMARY KEY,
    original_path TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    node_json TEXT NOT NULL,
    storage_path TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    operation_id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL,
    kind TEXT NOT NULL,
    document_id TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_document ON outbox(document_id);
CREATE TABLE IF NOT EXISTS conflicts (
    operation_id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    local_revision INTEGER NOT NULL,
    remote_revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_states (
    document_id TEXT PRIMARY KEY,
    state BLOB NOT NULL,
    state_vector BLOB NOT NULL
);";
const UPGRADE_NODES: &str = "
ALTER TABLE nodes ADD COLUMN file_size INTEGER NOT NULL DEFAULT -1;
ALTER TABLE nodes ADD COLUMN file_mtime INTEGER NOT NULL DEFAULT -1;";
const NODE_COLUMNS: &str = "id, path, name, kind, created_at, updated_at, revision, media_type, size, content_hash, file_size, file_mtime";

#[derive(Clone)]
pub struct FlatNode {
    pub node: TreeNode,
    pub parent_path: String,
    pub content_hash: String,
    pub file_size: i64,
    pub file_mtime: i64,
    pub dirty: bool,
}

type ChangedDocument = (String, String, i64, String, bool);

struct ScanOutput {
    flat: Vec<FlatNode>,
    errors: Vec<String>,
    changed_documents: Vec<ChangedDocument>,
    nested_roots: Vec<PathBuf>,
}

pub struct ScanResult {
    pub vault: Vault,
    pub changes: Vec<TreeChange>,
}

fn kind_name(kind: &NodeKind) -> &'static str {
    match kind {
        NodeKind::Note => "note",
        NodeKind::Asset => "asset",
        NodeKind::Folder => "folder",
    }
}

fn kind_from(value: &str) -> CoreResult<NodeKind> {
    match value {
        "note" => Ok(NodeKind::Note),
        "asset" => Ok(NodeKind::Asset),
        "folder" => Ok(NodeKind::Folder),
        _ => Err(format!("未知节点类型：{value}").into()),
    }
}

fn system_time(value: std::io::Result<SystemTime>) -> String {
    value
        .ok()
        .map(DateTime::<Utc>::from)
        .map(|time| time.to_rfc3339())
        .unwrap_or_else(now)
}

fn modified_nanos(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_nanos() as i64)
        .unwrap_or(-1)
}

pub fn internal_path(root: &Path) -> PathBuf {
    root.join(INTERNAL_DIRECTORY)
}

fn legacy_internal_path(root: &Path) -> PathBuf {
    root.join(LEGACY_INTERNAL_DIRECTORY)
}

pub fn internal_path_for_read(root: &Path) -> PathBuf {
    let current = internal_path(root);
    let legacy = legacy_internal_path(root);
    if !current.exists() && legacy.exists() {
        legacy
    } else {
        current
    }
}

fn database_path(root: &Path) -> PathBuf {
    internal_path_for_read(root).join("core.sqlite")
}

fn manifest_path(root: &Path) -> PathBuf {
    internal_path_for_read(root).join("vault.json")
}

fn has_vault_manifest(root: &Path) -> bool {
    internal_path(root).join("vault.json").exists()
        || legacy_internal_path(root).join("vault.json").exists()
}

fn migrate_internal_directory(root: &Path) -> CoreResult<()> {
    let current = internal_path(root);
    let legacy = legacy_internal_path(root);
    if current.exists() && legacy.exists() {
        return Err(format!(
            "仓库同时包含 {} 与 {}，无法确定内部状态，请保留其中一份后再打开。",
            current.display(),
            legacy.display()
        )
        .into());
    }
    if legacy.exists() {
        fs::rename(&legacy, &current).map_err(|error| {
            format!(
                "无法把仓库内部目录 {} 迁移为 {}：{error}",
                legacy.display(),
                current.display()
            )
        })?;
    }
    Ok(())
}

fn has_table(database: &Connection, name: &str) -> CoreResult<bool> {
    let count: i64 = database.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn has_column(database: &Connection, table: &str, column: &str) -> CoreResult<bool> {
    let mut statement = database.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement.query_map([], |row| row.get::<_, String>(1))?;
    for name in names {
        if name? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn schema_version(database: &Connection) -> CoreResult<Option<u32>> {
    let value: Option<String> = database
        .query_row(
            "SELECT value FROM meta WHERE key = 'schemaVersion'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    value
        .map(|text| {
            text.parse()
                .map_err(|_| "仓库数据库结构版本无法解析。".into())
        })
        .transpose()
}

fn set_schema_version(database: &Connection, version: u32) -> CoreResult<()> {
    database.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schemaVersion', ?1)",
        params![version.to_string()],
    )?;
    Ok(())
}

fn node_count(database: &Connection) -> CoreResult<i64> {
    Ok(database.query_row("SELECT count(*) FROM nodes", [], |row| row.get(0))?)
}

/// 仓库数据库的结构版本必须等于当前客户端支持的版本；更高的版本来自更新版本的客户端。
fn check_schema_version(database: &Connection) -> CoreResult<()> {
    match schema_version(database)? {
        Some(version) if version > VAULT_SCHEMA_VERSION => Err(CommandError::new(
            "vault-incompatible",
            format!("仓库数据库结构版本 {version} 高于当前客户端支持的版本，请升级客户端。"),
        )),
        _ => Ok(()),
    }
}

fn backup_database(root: &Path, database: &Connection) -> CoreResult<()> {
    let backup = internal_path(root)
        .join("backups")
        .join(format!("core-before-v{VAULT_SCHEMA_VERSION}.sqlite"));
    let quoted = backup.to_string_lossy().replace('\'', "''");
    database.execute(&format!("VACUUM INTO '{quoted}'"), [])?;
    let copy = Connection::open(&backup)
        .map_err(|error| format!("无法打开 SQLite 备份 {}：{error}", backup.display()))?;
    if node_count(&copy)? != node_count(database)? {
        return Err("SQLite 备份校验失败：备份中的节点数量不一致。".into());
    }
    Ok(())
}

/// 旧结构升级：先备份并校验备份，再在单个事务中升级并校验节点数量。
fn upgrade_v1(root: &Path, database: &mut Connection) -> CoreResult<()> {
    let before = node_count(database)?;
    backup_database(root, database)?;
    let transaction = database.transaction()?;
    transaction.execute_batch(UPGRADE_NODES)?;
    transaction.execute_batch(CREATE_COMMON)?;
    set_schema_version(&transaction, VAULT_SCHEMA_VERSION)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交 SQLite 结构升级事务：{error}"))?;
    for column in ["file_size", "file_mtime"] {
        if !has_column(database, "nodes", column)? {
            return Err(format!("SQLite 结构升级后缺少列 {column}。").into());
        }
    }
    if node_count(database)? != before {
        return Err("SQLite 结构升级后的节点数量校验失败。".into());
    }
    Ok(())
}

fn upgrade_v2(root: &Path, database: &mut Connection) -> CoreResult<()> {
    backup_database(root, database)?;
    let transaction = database.transaction()?;
    transaction.execute_batch(CREATE_COMMON)?;
    transaction
        .execute_batch("ALTER TABLE history ADD COLUMN source TEXT NOT NULL DEFAULT 'app';")?;
    set_schema_version(&transaction, VAULT_SCHEMA_VERSION)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交 CRDT 状态表升级事务：{error}"))?;
    Ok(())
}

fn upgrade_v3(root: &Path, database: &mut Connection) -> CoreResult<()> {
    backup_database(root, database)?;
    let transaction = database.transaction()?;
    transaction
        .execute_batch("ALTER TABLE history ADD COLUMN source TEXT NOT NULL DEFAULT 'app';")?;
    set_schema_version(&transaction, VAULT_SCHEMA_VERSION)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交文档历史来源升级事务：{error}"))?;
    if !has_column(database, "history", "source")? {
        return Err("SQLite 结构升级后缺少 history.source。".into());
    }
    Ok(())
}

fn migrate_internal_reference(value: &mut String) -> bool {
    let Some(suffix) = value.strip_prefix(".moni/").map(str::to_string) else {
        return false;
    };
    *value = format!("{INTERNAL_DIRECTORY}/{suffix}");
    true
}

fn migrate_internal_references(root: &Path, database: &Connection) -> CoreResult<()> {
    database.execute(
        "UPDATE trash SET storage_path = '.moninote/' || substr(storage_path, 7) WHERE storage_path LIKE '.moni/%'",
        [],
    )?;
    let directory = internal_path(root).join("journals");
    if !directory.exists() {
        return Ok(());
    }
    for entry in
        fs::read_dir(&directory).map_err(|error| format!("无法读取事务日志目录：{error}"))?
    {
        let path = entry.map_err(|error| error.to_string())?.path();
        if path
            .extension()
            .map(|value| value != "json")
            .unwrap_or(true)
        {
            continue;
        }
        let mut journal: JournalRecord = read_json(&path)?;
        let mut changed = false;
        match journal.kind.as_str() {
            "delete" => {
                if let Some(target) = &mut journal.target_path {
                    changed |= migrate_internal_reference(target);
                }
            }
            "restore" => {
                if let Some(source) = &mut journal.source_path {
                    changed |= migrate_internal_reference(source);
                }
            }
            _ => {}
        }
        if let Some(entry) = &mut journal.trash_entry {
            changed |= migrate_internal_reference(&mut entry.storage_path);
        }
        if changed {
            write_json(&path, &journal)?;
        }
    }
    Ok(())
}

/// 打开仓库 SQLite。内部目录与结构迁移只在这里、也就是仓库实际被打开时执行。
pub fn connection(root: &Path) -> CoreResult<Connection> {
    migrate_internal_directory(root)?;
    let internal = internal_path(root);
    for directory in ["staging", "trash", "journals", "backups"] {
        fs::create_dir_all(internal.join(directory))
            .map_err(|error| format!("无法创建仓库内部目录 {directory}：{error}"))?;
    }
    let path = database_path(root);
    let fresh = !path.exists();
    let mut database = Connection::open(&path)
        .map_err(|error| format!("无法打开仓库数据库 {}：{error}", path.display()))?;
    database
        .execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;",
        )
        .map_err(|error| format!("无法配置仓库数据库：{error}"))?;
    if fresh || !has_table(&database, "nodes")? {
        let transaction = database.transaction()?;
        transaction.execute_batch(CREATE_META)?;
        transaction.execute_batch(CREATE_NODES)?;
        transaction.execute_batch(CREATE_COMMON)?;
        set_schema_version(&transaction, VAULT_SCHEMA_VERSION)?;
        transaction
            .commit()
            .map_err(|error| format!("无法初始化仓库数据库：{error}"))?;
    } else {
        match schema_version(&database)? {
            None => upgrade_v1(root, &mut database)?,
            Some(2) => upgrade_v2(root, &mut database)?,
            Some(3) => upgrade_v3(root, &mut database)?,
            Some(VAULT_SCHEMA_VERSION) => {}
            Some(version) if version > VAULT_SCHEMA_VERSION => check_schema_version(&database)?,
            Some(version) => {
                return Err(CommandError::new(
                    "vault-incompatible",
                    format!("仓库数据库结构版本 {version} 没有可用的升级路径。"),
                ));
            }
        }
    }
    // SQLite 在文件无法写入时会以只读方式打开；仓库必须可以保存修改，这里直接报告
    if database.is_readonly("main")? {
        return Err(CommandError::new(
            "vault-permission",
            format!("仓库数据库 {} 是只读的，无法保存修改。", path.display()),
        ));
    }
    migrate_internal_references(root, &database)?;
    // 全文索引是可以随时重建的派生数据，不属于结构版本，表在仓库打开时创建
    crate::search::ensure_index(&database)?;
    Ok(database)
}

fn node_from_row(row: &Row<'_>) -> rusqlite::Result<TreeNode> {
    let kind_text: String = row.get("kind")?;
    Ok(TreeNode {
        id: row.get("id")?,
        vault_id: String::new(),
        name: row.get("name")?,
        kind: kind_from(&kind_text).map_err(|_| rusqlite::Error::InvalidQuery)?,
        path: row.get("path")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        revision: row.get("revision")?,
        initial_content: None,
        media_type: row.get("media_type")?,
        size: row.get::<_, Option<i64>>("size")?.map(|value| value as u64),
        children: None,
    })
}

/// 持久化目录快照：仓库的全部节点来自它自己的 SQLite。
pub fn read_flat(database: &Connection, vault_id: &str) -> CoreResult<Vec<FlatNode>> {
    let mut statement =
        database.prepare(&format!("SELECT {NODE_COLUMNS} FROM nodes ORDER BY path"))?;
    let rows = statement.query_map([], |row| {
        let mut node = node_from_row(row)?;
        let content_hash: String = row.get("content_hash")?;
        let file_size: i64 = row.get("file_size")?;
        let file_mtime: i64 = row.get("file_mtime")?;
        let parent_path = node
            .path
            .rfind('/')
            .map(|index| node.path[..index].to_string())
            .unwrap_or_default();
        node.vault_id = vault_id.to_string();
        Ok(FlatNode {
            node,
            parent_path,
            content_hash,
            file_size,
            file_mtime,
            dirty: false,
        })
    })?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row?);
    }
    Ok(result)
}

pub fn read_tree_revision(database: &Connection) -> CoreResult<i64> {
    let value: Option<String> = database
        .query_row(
            "SELECT value FROM meta WHERE key = 'treeRevision'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    value
        .map(|text| text.parse().map_err(|_| "目录树修订无法解析。".into()))
        .transpose()
        .map(|revision| revision.unwrap_or(0))
}

pub fn build_tree(flat: &[FlatNode]) -> CoreResult<Vec<TreeNode>> {
    let mut by_parent: HashMap<&str, Vec<&FlatNode>> = HashMap::new();
    for item in flat {
        by_parent
            .entry(item.parent_path.as_str())
            .or_default()
            .push(item);
    }
    fn level<'a>(
        parent: &str,
        by_parent: &HashMap<&'a str, Vec<&'a FlatNode>>,
        visiting: &mut HashSet<String>,
    ) -> CoreResult<Vec<TreeNode>> {
        if !visiting.insert(parent.to_string()) {
            return Err(format!("目录关系出现循环：{parent}").into());
        }
        let mut nodes = Vec::new();
        if let Some(items) = by_parent.get(parent) {
            for item in items {
                let mut node = item.node.clone();
                if node.kind == NodeKind::Folder {
                    node.children = Some(level(&node.path, by_parent, visiting)?);
                }
                nodes.push(node);
            }
        }
        visiting.remove(parent);
        Ok(nodes)
    }
    level("", &by_parent, &mut HashSet::new())
}

fn flatten_index(
    nodes: &[TreeNode],
    parent_id: Option<String>,
    output: &mut HashMap<String, (TreeNode, Option<String>)>,
) {
    for node in nodes {
        output.insert(node.id.clone(), (node.clone(), parent_id.clone()));
        if let Some(children) = &node.children {
            flatten_index(children, Some(node.id.clone()), output);
        }
    }
}

fn public_differs(old: &TreeNode, new: &TreeNode) -> bool {
    old.id != new.id
        || old.name != new.name
        || old.kind != new.kind
        || old.revision != new.revision
        || old.updated_at != new.updated_at
        || old.media_type != new.media_type
        || old.size != new.size
}

/// 由前后两份平铺快照计算目录增量事件，界面据此增量更新节点。
fn compute_changes(
    previous: &HashMap<String, FlatNode>,
    next: &[FlatNode],
) -> CoreResult<Vec<TreeChange>> {
    let mut changes = Vec::new();
    let mut upsert_ids = Vec::new();
    for (path, old) in previous {
        match next.iter().find(|item| item.node.path == *path) {
            None => changes.push(TreeChange {
                kind: "remove".into(),
                node: None,
                parent_id: None,
                node_id: Some(old.node.id.clone()),
            }),
            Some(new) => {
                if public_differs(&old.node, &new.node) {
                    upsert_ids.push(new.node.id.clone());
                }
            }
        }
    }
    for item in next {
        if !previous.contains_key(&item.node.path) {
            upsert_ids.push(item.node.id.clone());
        }
    }
    if upsert_ids.is_empty() {
        return Ok(changes);
    }
    let tree = build_tree(next)?;
    let mut index = HashMap::new();
    flatten_index(&tree, None, &mut index);
    for id in upsert_ids {
        if let Some((node, parent_id)) = index.get(&id) {
            changes.push(TreeChange {
                kind: "upsert".into(),
                node: Some(node.clone()),
                parent_id: parent_id.clone(),
                node_id: Some(id.clone()),
            });
        }
    }
    Ok(changes)
}

/// 判断目录项是否为原子写入的临时目录。原子替换在目标目录中建立 `.atomicwrite` 开头的临时目录，
/// 写入完成后删除；它不属于用户内容，扫描与仓库复制都跳过它。
fn is_temporary_write_dir(entry: &walkdir::DirEntry) -> bool {
    entry.file_type().is_dir()
        && entry
            .file_name()
            .to_string_lossy()
            .starts_with(".atomicwrite")
}

fn is_vault_internal_dir_at_root(entry: &walkdir::DirEntry) -> bool {
    entry.depth() == 1
        && (entry.file_name() == INTERNAL_DIRECTORY
            || entry.file_name() == LEGACY_INTERNAL_DIRECTORY)
}

/// 元数据优先的增量扫描。大小与修改时间都没有变化的文件不读取正文；
/// 后代目录包含当前或旧版仓库清单时停止摄取该分支。
fn scan_flat(
    root: &Path,
    vault_id: &str,
    previous: &HashMap<String, FlatNode>,
) -> CoreResult<ScanOutput> {
    let nested_roots = Arc::new(Mutex::new(Vec::new()));
    let nested_collector = nested_roots.clone();
    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.depth() == 1
                && (entry.file_name() == INTERNAL_DIRECTORY
                    || entry.file_name() == OBSIDIAN_DIRECTORY)
            {
                return false;
            }
            if is_temporary_write_dir(entry) {
                return false;
            }
            if entry.file_type().is_dir() && has_vault_manifest(entry.path()) {
                nested_collector
                    .lock()
                    .expect("嵌套仓库记录锁已失效")
                    .push(entry.path().to_path_buf());
                return false;
            }
            true
        });
    let mut output = ScanOutput {
        flat: Vec::new(),
        errors: Vec::new(),
        changed_documents: Vec::new(),
        nested_roots: Vec::new(),
    };
    for entry in walker {
        let entry = match entry {
            Ok(value) => value,
            Err(error) => {
                output.errors.push(format!("目录扫描失败：{error}"));
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        if entry.file_type().is_symlink() {
            output.errors.push(format!(
                "已阻止符号链接进入仓库：{}",
                entry.path().display()
            ));
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|error| error.to_string())?;
        let path = path_to_unix(relative)?;
        let parent_path = relative
            .parent()
            .map(path_to_unix)
            .transpose()?
            .unwrap_or_default();
        let metadata = match entry.metadata() {
            Ok(value) => value,
            Err(error) => {
                output.errors.push(format!(
                    "无法读取 {} 的元数据：{error}",
                    entry.path().display()
                ));
                continue;
            }
        };
        let previous_node = previous.get(&path);
        let id = previous_node
            .map(|item| item.node.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let created_at = previous_node
            .map(|item| item.node.created_at.clone())
            .unwrap_or_else(|| system_time(metadata.created()));
        if metadata.is_dir() {
            let name = entry.file_name().to_string_lossy().to_string();
            let exists = previous_node.is_some();
            output.flat.push(FlatNode {
                node: TreeNode {
                    id,
                    vault_id: vault_id.into(),
                    name,
                    kind: NodeKind::Folder,
                    path,
                    created_at,
                    updated_at: previous_node
                        .map(|item| item.node.updated_at.clone())
                        .unwrap_or_else(now),
                    revision: 0,
                    initial_content: None,
                    media_type: None,
                    size: None,
                    children: Some(Vec::new()),
                },
                parent_path,
                content_hash: String::new(),
                file_size: -1,
                file_mtime: -1,
                dirty: !exists,
            });
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        let file_size = metadata.len() as i64;
        let file_mtime = modified_nanos(&metadata);
        if let Some(item) = previous_node.filter(|item| {
            item.file_mtime == file_mtime
                && item.file_size == file_size
                && !item.content_hash.is_empty()
        }) {
            let mut unchanged = item.clone();
            unchanged.parent_path = parent_path;
            unchanged.dirty = false;
            output.flat.push(unchanged);
            continue;
        }
        let bytes = match fs::read(entry.path()) {
            Ok(value) => value,
            Err(error) => {
                output
                    .errors
                    .push(format!("无法读取 {}：{error}", entry.path().display()));
                continue;
            }
        };
        let content_hash = hex::encode(Sha256::digest(&bytes));
        let is_note = entry
            .path()
            .extension()
            .map(|value| value.eq_ignore_ascii_case("md"))
            .unwrap_or(false);
        let kind = if is_note {
            NodeKind::Note
        } else {
            NodeKind::Asset
        };
        let name = if is_note {
            entry
                .path()
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string()
        } else {
            entry.file_name().to_string_lossy().to_string()
        };
        let file_updated_at = system_time(metadata.modified());
        // 首次索引只建立修订与历史基线；已有内容哈希的文件在哈希变化时才生成新修订
        let (changed, baseline) = match previous_node {
            None => (false, true),
            Some(item) if item.content_hash.is_empty() => (false, true),
            Some(item) => (item.content_hash != content_hash, false),
        };
        let revision = previous_node
            .map(|item| item.node.revision + i64::from(changed))
            .unwrap_or(0);
        let updated_at = if changed || previous_node.is_none() {
            file_updated_at.clone()
        } else {
            previous_node
                .map(|item| item.node.updated_at.clone())
                .unwrap_or_else(now)
        };
        if is_note && (changed || baseline) {
            match String::from_utf8(bytes.clone()) {
                Ok(content) => output.changed_documents.push((
                    id.clone(),
                    content,
                    revision,
                    updated_at.clone(),
                    changed,
                )),
                Err(error) => output.errors.push(format!(
                    "Markdown 文件不是有效 UTF-8：{}：{error}",
                    entry.path().display()
                )),
            }
        }
        output.flat.push(FlatNode {
            node: TreeNode {
                id,
                vault_id: vault_id.into(),
                name,
                kind,
                path,
                created_at,
                updated_at,
                revision,
                initial_content: None,
                media_type: if is_note {
                    None
                } else {
                    Some(
                        mime_guess::from_path(entry.path())
                            .first_or_octet_stream()
                            .to_string(),
                    )
                },
                size: if is_note { None } else { Some(metadata.len()) },
                children: None,
            },
            parent_path,
            content_hash,
            file_size,
            file_mtime,
            dirty: true,
        });
    }
    let mut nested = nested_roots.lock().expect("嵌套仓库记录锁已失效").clone();
    nested.sort();
    for nested_root in &nested {
        output.errors.push(format!(
            "检测到嵌套仓库：{} 包含 {}，已停止摄取该分支。",
            root.display(),
            nested_root.display()
        ));
    }
    output.nested_roots = nested;
    Ok(output)
}

/// 一次扫描需要写入数据库的全部内容。
struct ScanCommit<'a> {
    vault_id: &'a str,
    root: &'a Path,
    flat: &'a [FlatNode],
    removed: &'a [String],
    changed_documents: &'a [ChangedDocument],
    tree_revision: i64,
    operation_id: &'a str,
    network: bool,
}

/// 只写入发生变化的行。外部修改的笔记在同一个事务中生成新修订、历史与待发送操作。
fn persist_scan(database: &mut Connection, commit: ScanCommit<'_>) -> CoreResult<()> {
    let ScanCommit {
        vault_id,
        root,
        flat,
        removed,
        changed_documents,
        tree_revision,
        operation_id,
        network,
    } = commit;
    let transaction = database.transaction()?;
    for id in removed {
        transaction.execute("DELETE FROM nodes WHERE id = ?1", params![id])?;
    }
    for item in flat.iter().filter(|item| item.dirty) {
        let node = &item.node;
        transaction
            .execute(
                "INSERT OR REPLACE INTO nodes (id, path, name, kind, created_at, updated_at, revision, media_type, size, content_hash, file_size, file_mtime)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    node.id,
                    node.path,
                    node.name,
                    kind_name(&node.kind),
                    node.created_at,
                    node.updated_at,
                    node.revision,
                    node.media_type,
                    node.size.map(|value| value as i64),
                    item.content_hash,
                    item.file_size,
                    item.file_mtime
                ],
            )
            .map_err(|error| format!("无法保存节点 {}：{error}", node.path))?;
    }
    let mut operations = Vec::new();
    for (document_id, content, revision, updated_at, external) in changed_documents {
        let state = read_document_state(&transaction, document_id)?;
        let document = documents::replace_content(state.as_deref(), content, content)?;
        write_document_state(&transaction, document_id, &document)?;
        transaction
            .execute(
                "INSERT OR IGNORE INTO history (document_id, revision, content, updated_at, operation_id, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    document_id,
                    revision,
                    content,
                    updated_at,
                    if *external {
                        format!("{operation_id}:external:{document_id}")
                    } else {
                        format!("{operation_id}:baseline:{document_id}")
                    },
                    if *external { "external" } else { operation_source(operation_id) }
                ],
            )
            .map_err(|error| format!("无法保存文档历史：{error}"))?;
        // 外部编辑器修改转换为同一文档的增量更新；首次索引只建立 CRDT 基线
        if network && *external {
            let path = flat
                .iter()
                .find(|item| item.node.id == *document_id)
                .map(|item| item.node.path.as_str())
                .ok_or_else(|| format!("扫描结果缺少文档 {document_id} 的路径。"))?;
            operations.push(SyncOperation::update(
                &format!("{operation_id}:external:{document_id}"),
                vault_id,
                DocumentPut {
                    document_id,
                    base_revision: revision - 1,
                    revision: *revision,
                    path,
                    content,
                    updated_at,
                },
                document.update,
            ));
        }
    }
    if network {
        sync::enqueue_in_transaction(&transaction, &operations)?;
    }
    // 全文索引与节点在同一个事务中更新一段，这一段对应这一次扫描看到的正文；剩余部分在扫描之后由后台补齐
    crate::search::sync_index(&transaction, root, crate::search::INDEX_CHUNK)?;
    transaction.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('treeRevision', ?1)",
        params![tree_revision.to_string()],
    )?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交仓库扫描事务：{error}"))?;
    Ok(())
}

pub fn validate_vault(root: &Path) -> CoreResult<VaultManifest> {
    if internal_path(root).exists() && legacy_internal_path(root).exists() {
        return Err(
            "仓库同时包含 .moninote 与 .moni，无法确定内部状态，请保留其中一份后再打开。".into(),
        );
    }
    let path = manifest_path(root);
    if !path.exists() {
        return Err("仓库缺少 .moninote/vault.json。".into());
    }
    let manifest: VaultManifest = read_json(&path)?;
    if manifest.version != 1 {
        return Err(format!("仓库元数据版本 {} 不受当前客户端支持。", manifest.version).into());
    }
    if manifest.id.trim().is_empty() || manifest.name.trim().is_empty() {
        return Err("仓库元数据缺少身份或名称。".into());
    }
    if !database_path(root).exists() {
        return Err("仓库缺少 .moninote/core.sqlite，禁止重建为空数据库。".into());
    }
    Ok(manifest)
}

pub fn inspect_vault_folder(root: &Path) -> CoreResult<VaultInspection> {
    let root = crate::storage::normalize_root(root)?;
    let root_path = root.to_string_lossy().to_string();
    if internal_path(&root).exists() && legacy_internal_path(&root).exists() {
        return Ok(VaultInspection {
            name: root
                .file_name()
                .map(|name| name.to_string_lossy().to_string()),
            root_path,
            state: "invalid".into(),
            vault_id: None,
            vault_type: None,
            message: Some(
                "仓库同时包含 .moninote 与 .moni，无法确定内部状态，请保留其中一份后再打开。"
                    .into(),
            ),
        });
    }
    let path = manifest_path(&root);
    if !path.exists() {
        return Ok(VaultInspection {
            name: root
                .file_name()
                .map(|name| name.to_string_lossy().to_string()),
            root_path,
            state: "new".into(),
            vault_id: None,
            vault_type: None,
            message: None,
        });
    }
    match read_json::<VaultManifest>(&path) {
        Ok(manifest)
            if manifest.version == 1
                && !manifest.id.is_empty()
                && !manifest.name.is_empty()
                && database_path(&root).exists() =>
        {
            Ok(VaultInspection {
                root_path,
                state: "valid".into(),
                vault_id: Some(manifest.id),
                name: Some(manifest.name),
                vault_type: Some(manifest.vault_type),
                message: None,
            })
        }
        Ok(manifest)
            if manifest.version == 1 && !manifest.id.is_empty() && !manifest.name.is_empty() =>
        {
            Ok(VaultInspection {
                root_path,
                state: "invalid".into(),
                vault_id: Some(manifest.id),
                name: Some(manifest.name),
                vault_type: Some(manifest.vault_type),
                message: Some("仓库缺少 .moninote/core.sqlite，禁止重建为空数据库。".into()),
            })
        }
        Ok(manifest) => Ok(VaultInspection {
            root_path,
            state: "invalid".into(),
            vault_id: None,
            name: Some(manifest.name),
            vault_type: None,
            message: Some("仓库元数据版本或必填字段不受支持。".into()),
        }),
        Err(error) => Ok(VaultInspection {
            root_path,
            state: "invalid".into(),
            vault_id: None,
            name: None,
            vault_type: None,
            message: Some(error.message),
        }),
    }
}

/// 最近记录对应的路径身份。根目录仍存在时解析符号链接与重解析点，缺失时按保存的路径比较。
pub fn record_root_key(record: &VaultRecord) -> CoreResult<String> {
    let path = Path::new(&record.root_path);
    if path.exists() {
        path_identity_key(path)
    } else {
        Ok(stored_path_key(path))
    }
}

/// 统一的重复与嵌套检查。新建、打开、重新定位、复制与原型迁移的目标都经过这里。
pub fn check_root_conflicts(
    session: &DeviceSession,
    target: &Path,
    exclude_vault_id: Option<&str>,
) -> CoreResult<String> {
    let target_key = path_identity_key(target)?;
    for record in &session.recent_vaults {
        if Some(record.id.as_str()) == exclude_vault_id {
            continue;
        }
        let other_key = record_root_key(record)?;
        match root_conflict(&target_key, &other_key) {
            None => {}
            Some("duplicate") => {
                return Err(CommandError::with_details(
                    "vault-duplicate",
                    format!("目录已经属于仓库「{}」。", record.name),
                    serde_json::json!({
                        "vaultId": record.id,
                        "vaultName": record.name,
                        "rootPath": record.root_path,
                        "targetRoot": target.display().to_string(),
                    }),
                ))
            }
            Some(_) => {
                let target_inside =
                    target_key.starts_with(&format!("{other_key}{}", std::path::MAIN_SEPARATOR));
                return Err(CommandError::with_details(
                    "vault-nested",
                    format!(
                        "目标位置与仓库「{}」互相嵌套。仓库根目录：{}；目标位置：{}。",
                        record.name,
                        record.root_path,
                        target.display()
                    ),
                    serde_json::json!({
                        "vaultId": record.id,
                        "vaultName": record.name,
                        "rootPath": record.root_path,
                        "targetRoot": target.display().to_string(),
                        "targetInsideVault": target_inside,
                    }),
                ));
            }
        }
    }
    Ok(target_key)
}

/// SQLite 的 URI 文件名。百分号、问号与井号在 URI 中具有特殊含义，写成百分号编码。
fn sqlite_uri(path: &Path, query: &str) -> String {
    let mut uri = String::from("file:");
    for character in path.to_string_lossy().chars() {
        match character {
            '%' => uri.push_str("%25"),
            '?' => uri.push_str("%3F"),
            '#' => uri.push_str("%23"),
            _ => uri.push(character),
        }
    }
    uri.push('?');
    uri.push_str(query);
    uri
}

/// 探测用的只读读取：确认节点表可以读取，并且结构版本受支持。
///
/// SQLite 的常规连接在 WAL 模式下即使只读也会创建 `-wal` 与 `-shm`。预写日志不存在或者只有 32 字节的文件头时，
/// 全部内容都在主文件中，这时以 immutable 方式打开，这种连接不创建任何文件；预写日志中有未合并的页时
/// （仓库正在被使用，或者上次没有正常关闭）按常规只读方式打开，读取的结果才会包含这些页。
/// 读取在仓库操作锁之内执行，探测期间本进程没有写入这个数据库的操作。
fn probe_database(state: &AppState, vault_id: &str, root: &Path) -> Result<(), CommandError> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let database = database_path(root);
    let mut wal = database.clone().into_os_string();
    wal.push("-wal");
    let unmerged = match fs::metadata(&wal) {
        Ok(metadata) => metadata.len() > 32,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            return Err(CommandError::new(
                "vault-permission",
                format!("无法读取仓库元数据：{error}"),
            ));
        }
    };
    let opened = if unmerged {
        Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)
    } else {
        Connection::open_with_flags(
            sqlite_uri(&database, "immutable=1"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )
    };
    let connection = opened.map_err(|error| {
        CommandError::new("vault-permission", format!("无法读取仓库元数据：{error}"))
    })?;
    // EXISTS 对空表同样返回一行，只读取节点表的根页
    connection
        .query_row("SELECT EXISTS(SELECT 1 FROM nodes)", [], |_| Ok(()))
        .map_err(|error| {
            CommandError::new("vault-permission", format!("无法读取仓库元数据：{error}"))
        })?;
    check_schema_version(&connection)
}

/// 不修改任何文件的仓库目录探测：根目录、元数据与数据库的可读性。
pub fn probe_availability(
    state: &AppState,
    vault_id: &str,
    root: &Path,
) -> (String, Option<String>) {
    if !root.exists() || !root.is_dir() {
        return (
            "missing".into(),
            Some(format!("仓库根目录不存在：{}", root.display())),
        );
    }
    if let Err(error) = validate_vault(root) {
        return ("invalid".into(), Some(error.message));
    }
    match probe_database(state, vault_id, root) {
        Ok(()) => ("available".into(), None),
        Err(error) if error.code == "vault-incompatible" => ("invalid".into(), Some(error.message)),
        Err(error) => ("permissionRequired".into(), Some(error.message)),
    }
}

/// 一条最近记录的完整预检：与其他仓库的根目录冲突、目录探测、仓库身份与数据库的可写性。
/// 不修改任何文件。
fn probe_record(
    state: &AppState,
    session: &DeviceSession,
    record: &VaultRecord,
) -> (String, Option<String>) {
    // 旧版本留下的仓库记录可能没有目录位置：目录无法找到，需要用户重新定位
    if record.root_path.is_empty() {
        return (
            "missing".into(),
            Some("仓库记录没有保存目录位置，请重新定位。".into()),
        );
    }
    let root = PathBuf::from(&record.root_path);
    if let Some(error) = check_root_conflicts(session, &root, Some(&record.id)).err() {
        return ("invalid".into(), Some(error.message));
    }
    let (availability, message) = probe_availability(state, &record.id, &root);
    if availability != "available" {
        return (availability, message);
    }
    match read_json::<VaultManifest>(&manifest_path(&root)) {
        Ok(manifest) if manifest.id == record.id => {}
        Ok(_) => {
            return (
                "invalid".into(),
                Some("目录中的仓库身份与最近记录不一致，请检查 .moninote/vault.json。".into()),
            );
        }
        Err(error) => return ("invalid".into(), Some(error.message)),
    }
    let database = database_path(&root);
    // SQLite 在无法写入时会退化为只读连接，这里显式确认数据库可以写入
    if let Err(error) = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&database)
    {
        return (
            "permissionRequired".into(),
            Some(format!(
                "无法写入仓库数据库 {}: {error}",
                database.display()
            )),
        );
    }
    ("available".into(), None)
}

pub fn mark_availability(
    state: &AppState,
    vault_id: &str,
    availability: &str,
    message: Option<&str>,
) -> CoreResult<()> {
    state.update_session(|draft| {
        if let Some(record) = draft.record_mut(vault_id) {
            if record.availability != availability || record.message.as_deref() != message {
                record.availability = availability.into();
                record.message = message.map(str::to_string);
            }
        }
        Ok(())
    })?;
    Ok(())
}

fn availability_code(availability: &str) -> &'static str {
    match availability {
        "missing" => "vault-missing",
        "permissionRequired" => "vault-permission",
        _ => "vault-invalid",
    }
}

/// 切换前的目标预检：身份、路径与授权。失败时保留当前仓库。
pub fn precheck_vault(state: &AppState, vault_id: &str) -> CoreResult<VaultRecord> {
    let session = state.session()?;
    let record = session
        .record(vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "最近列表中没有这个仓库。"))?;
    let (availability, message) = probe_record(state, &session, &record);
    if availability != "available" {
        let text = message.unwrap_or_default();
        mark_availability(state, vault_id, &availability, Some(&text))?;
        return Err(CommandError::with_details(
            availability_code(&availability),
            text,
            serde_json::json!({ "vaultId": vault_id, "rootPath": record.root_path }),
        ));
    }
    mark_availability(state, vault_id, "available", None)?;
    Ok(record)
}

/// 刷新最近列表的可用状态。逐个探测在设备会话锁之外执行，结果有变化时才写回会话。
pub fn refresh_availability(state: &Arc<AppState>) {
    let session = match state.session() {
        Ok(value) => value,
        Err(_) => return,
    };
    let mut probed: Vec<(String, String, Option<String>)> = Vec::new();
    for record in &session.recent_vaults {
        let (availability, message) = probe_record(state, &session, record);
        probed.push((record.id.clone(), availability, message));
    }
    let changed = session.recent_vaults.iter().any(|record| {
        probed.iter().any(|(id, availability, message)| {
            id == &record.id && (&record.availability != availability || record.message != *message)
        })
    });
    if !changed {
        return;
    }
    let _ = state.update_session(|draft| {
        for record in &mut draft.recent_vaults {
            if let Some((_, availability, message)) =
                probed.iter().find(|(id, _, _)| id == &record.id)
            {
                record.availability = availability.clone();
                record.message = message.clone();
            }
        }
        Ok(())
    });
}

fn record_for_manifest(manifest: &VaultManifest, root: &Path) -> VaultRecord {
    VaultRecord {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        vault_type: manifest.vault_type,
        root_path: root.to_string_lossy().to_string(),
        last_opened_at: now(),
        availability: "available".into(),
        message: None,
    }
}

fn snapshot(
    record: &VaultRecord,
    manifest: &VaultManifest,
    flat: &[FlatNode],
    tree_revision: i64,
) -> CoreResult<Vault> {
    Ok(Vault {
        id: record.id.clone(),
        name: manifest.name.clone(),
        vault_type: manifest.vault_type,
        description: record.root_path.clone(),
        root_path: record.root_path.clone(),
        availability: "available".into(),
        tree_revision,
        scan_errors: Vec::new(),
        nodes: build_tree(flat)?,
    })
}

/// 把仓库设为窗口的活动仓库并读取持久化目录快照。
/// 不等待扫描、文件监视、索引或同步，这些任务由调用方在首屏之后启动。
pub fn activate_vault(
    state: &Arc<AppState>,
    window: &str,
    vault_id: &str,
) -> CoreResult<ActiveVault> {
    let record = precheck_vault(state, vault_id)?;
    let root = PathBuf::from(&record.root_path);
    let manifest = match validate_vault(&root) {
        Ok(value) => value,
        Err(error) => {
            mark_availability(state, vault_id, "invalid", Some(&error.message))?;
            return Err(CommandError::new("vault-invalid", error.message));
        }
    };
    if manifest.id != vault_id {
        let message = "目录中的仓库身份与最近记录不一致，请检查 .moninote/vault.json。";
        mark_availability(state, vault_id, "invalid", Some(message))?;
        return Err(CommandError::new("vault-invalid", message));
    }
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let database = match connection(&root) {
        Ok(value) => value,
        Err(error) => {
            drop(_guard);
            drop(lock);
            // 结构版本不兼容属于仓库本身的问题；其余打开失败来自目录或文件的访问权限
            let incompatible = error.code == "vault-incompatible";
            mark_availability(
                state,
                vault_id,
                if incompatible {
                    "invalid"
                } else {
                    "permissionRequired"
                },
                Some(&error.message),
            )?;
            return Err(CommandError::with_details(
                if incompatible {
                    "vault-invalid"
                } else {
                    "vault-permission"
                },
                error.message,
                serde_json::json!({ "rootPath": record.root_path }),
            ));
        }
    };
    let profile = sync::load_profile(state, &root, &record, false)?;
    let flat = read_flat(&database, vault_id)?;
    let tree_revision = read_tree_revision(&database)?;
    let sync_state = sync::state_for(state, vault_id, &profile, &root)?;
    drop(database);
    let ui = state
        .session()?
        .vault_sessions
        .get(vault_id)
        .cloned()
        .unwrap_or_default();
    let previous = state
        .session()?
        .window_vaults
        .get(window)
        .cloned()
        .flatten();
    state.update_session(|draft| {
        let record = draft
            .record_mut(vault_id)
            .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
        record.last_opened_at = now();
        record.availability = "available".into();
        record.message = None;
        record.name = manifest.name.clone();
        record.vault_type = manifest.vault_type;
        draft
            .recent_vaults
            .sort_by(|left, right| right.last_opened_at.cmp(&left.last_opened_at));
        draft
            .window_vaults
            .insert(window.to_string(), Some(vault_id.to_string()));
        draft.last_active_vault_id = Some(vault_id.to_string());
        draft
            .vault_sessions
            .entry(vault_id.to_string())
            .or_default();
        Ok(())
    })?;
    {
        let mut open = state
            .open
            .lock()
            .map_err(|_| "打开仓库表锁已失效。".to_string())?;
        let entry = open.entry(vault_id.to_string()).or_default();
        if !entry.windows.iter().any(|label| label == window) {
            entry.windows.push(window.to_string());
        }
    }
    // 同一个窗口切换到新仓库时，释放它原来持有的仓库
    if let Some(previous) = previous.filter(|id| id != vault_id) {
        detach_window(state, &previous, window)?;
    }
    start_watcher(state, vault_id, &record.root_path)?;
    drop(_guard);
    let vault = snapshot(&record, &manifest, &flat, tree_revision)?;
    let active = ActiveVault {
        vault,
        ui,
        sync: sync_state.clone(),
    };
    state.emit(CoreEvent::SessionChanged);
    state.emit(CoreEvent::SyncChanged(sync_state));
    state.wake_sync();
    Ok(active)
}

fn scan_vault_unlocked(
    state: &AppState,
    vault_id: &str,
    operation_id: &str,
) -> CoreResult<ScanResult> {
    let record = state
        .session()?
        .record(vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
    let root = PathBuf::from(&record.root_path);
    if !root.exists() {
        let error = CommandError::with_details(
            "vault-missing",
            format!("仓库根目录不存在：{}", root.display()),
            serde_json::json!({ "rootPath": record.root_path }),
        );
        mark_availability(state, vault_id, "missing", Some(&error.message))?;
        return Err(error);
    }
    let manifest = match validate_vault(&root) {
        Ok(value) => value,
        Err(error) => {
            mark_availability(state, vault_id, "invalid", Some(&error.message))?;
            return Err(CommandError::new("vault-invalid", error.message));
        }
    };
    if manifest.id != vault_id {
        let message = "目录中的仓库身份与最近记录不一致，请检查 .moninote/vault.json。";
        mark_availability(state, vault_id, "invalid", Some(message))?;
        return Err(CommandError::new("vault-invalid", message));
    }
    let mut database = match connection(&root) {
        Ok(value) => value,
        Err(error) => {
            mark_availability(state, vault_id, "permissionRequired", Some(&error.message))?;
            return Err(CommandError::new("vault-permission", error.message));
        }
    };
    let profile = sync::load_profile(state, &root, &record, false)?;
    // 界面当前看到的目录先于事务日志应用读取，目录事件与目录树修订都按它计算
    let known: HashMap<String, FlatNode> = read_flat(&database, vault_id)?
        .into_iter()
        .map(|item| (item.node.path.clone(), item))
        .collect();
    recover_journals(&root)?;
    // 事务日志应用后的目录为扫描提供文档身份与修订号
    let previous: HashMap<String, FlatNode> = read_flat(&database, vault_id)?
        .into_iter()
        .map(|item| (item.node.path.clone(), item))
        .collect();
    let scanned = scan_flat(&root, vault_id, &previous)?;
    let next_paths: HashSet<&str> = scanned
        .flat
        .iter()
        .map(|item| item.node.path.as_str())
        .collect();
    let removed: Vec<String> = previous
        .values()
        .filter(|item| !next_paths.contains(item.node.path.as_str()))
        .map(|item| item.node.id.clone())
        .collect();
    // 只有界面可见的字段变化才推进目录树修订；修改时间等内部元数据更新只写回数据库
    let tree_changed = known.keys().any(|path| !next_paths.contains(path.as_str()))
        || scanned.flat.iter().any(|item| {
            known
                .get(&item.node.path)
                .is_none_or(|old| public_differs(&old.node, &item.node))
        });
    let tree_revision = read_tree_revision(&database)? + i64::from(tree_changed);
    persist_scan(
        &mut database,
        ScanCommit {
            vault_id,
            root: &root,
            flat: &scanned.flat,
            removed: &removed,
            changed_documents: &scanned.changed_documents,
            tree_revision,
            operation_id,
            network: profile.uses_operation_queue(),
        },
    )?;
    let nodes = build_tree(&scanned.flat)?;
    let changes = if tree_changed {
        compute_changes(&known, &scanned.flat)?
    } else {
        Vec::new()
    };
    let mut errors = scanned.errors;
    errors.sort();
    errors.dedup();
    {
        let mut open = state
            .open
            .lock()
            .map_err(|_| "打开仓库表锁已失效。".to_string())?;
        if let Some(entry) = open.get_mut(vault_id) {
            entry.nested_roots = scanned.nested_roots.clone();
        }
    }
    if record.name != manifest.name || record.vault_type != manifest.vault_type {
        state.update_session(|draft| {
            if let Some(target) = draft.record_mut(vault_id) {
                target.name = manifest.name.clone();
                target.vault_type = manifest.vault_type;
            }
            Ok(())
        })?;
    }
    if !scanned.changed_documents.is_empty() {
        state.wake_sync();
    }
    drop(database);
    Ok(ScanResult {
        vault: Vault {
            id: vault_id.to_string(),
            name: manifest.name,
            vault_type: manifest.vault_type,
            description: record.root_path.clone(),
            root_path: record.root_path,
            availability: "available".into(),
            tree_revision,
            scan_errors: errors,
            nodes,
        },
        changes,
    })
}

pub fn scan_and_emit(
    state: &AppState,
    vault_id: &str,
    operation_id: Option<&str>,
) -> CoreResult<Vault> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let operation_id = operation_id
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let result = scan_vault_unlocked(state, vault_id, &operation_id)?;
    if !result.changes.is_empty() {
        state.emit(CoreEvent::VaultChanged(VaultChangeEvent {
            vault_id: vault_id.to_string(),
            changes: result.changes.clone(),
            tree_revision: result.vault.tree_revision,
            operation_id: operation_id.clone(),
        }));
    }
    state.emit(CoreEvent::VaultScan(ScanStateEvent {
        vault_id: vault_id.to_string(),
        state: "done".into(),
        errors: result.vault.scan_errors.clone(),
    }));
    Ok(result.vault)
}

/// 在后台线程执行一次扫描。`startup` 表示这是启动后的首次校验，需要记录阶段耗时。
pub fn start_background_scan(
    state: &Arc<AppState>,
    vault_id: &str,
    startup: bool,
) -> CoreResult<()> {
    let vault_id = vault_id.to_string();
    let worker = state.clone();
    state.emit(CoreEvent::VaultScan(ScanStateEvent {
        vault_id: vault_id.clone(),
        state: "started".into(),
        errors: Vec::new(),
    }));
    thread::spawn(move || match scan_and_emit(&worker, &vault_id, None) {
        Ok(vault) => {
            if startup {
                // 与网页端记录使用同一时间基准（系统时间的毫秒数）
                let at_ms = chrono::Utc::now().timestamp_millis() as f64;
                let _ = worker.record_stage(
                    "background-verified",
                    at_ms,
                    "rust",
                    Some(serde_json::json!({
                        "vaultId": vault_id,
                        "treeRevision": vault.tree_revision,
                        "nodes": vault.nodes.len(),
                        "scanErrors": vault.scan_errors.len(),
                    })),
                );
            }
            crate::search::build_index(worker.clone(), vault_id.clone());
        }
        Err(error) => worker.emit(CoreEvent::VaultError {
            vault_id,
            message: error.message,
        }),
    });
    Ok(())
}

fn vault_is_open(state: &AppState, vault_id: &str) -> bool {
    state
        .open
        .lock()
        .map(|open| {
            open.get(vault_id)
                .is_some_and(|entry| !entry.windows.is_empty())
        })
        .unwrap_or(false)
}

/// 判断监视事件是否需要触发扫描。内部目录、Obsidian 配置与嵌套仓库分支内部的事件不参与；
/// 嵌套仓库根目录自身的事件（它被移入或移走）必须触发扫描，冲突状态才会随之出现或消失。
fn watcher_event_is_relevant(
    result: &Result<notify::Event, notify::Error>,
    internal: &Path,
    obsidian: &Path,
    nested: &[PathBuf],
) -> bool {
    let inside_nested = |path: &Path| {
        nested
            .iter()
            .any(|root| path.starts_with(root) && path != root)
    };
    match result {
        Ok(event) => event.paths.iter().any(|path| {
            !path.starts_with(internal) && !path.starts_with(obsidian) && !inside_nested(path)
        }),
        Err(_) => true,
    }
}

fn vault_should_watch(state: &AppState, vault_id: &str) -> bool {
    if vault_is_open(state, vault_id) {
        return true;
    }
    let Some(record) = state
        .session()
        .ok()
        .and_then(|session| session.record(vault_id).cloned())
    else {
        return false;
    };
    sync::load_profile(state, Path::new(&record.root_path), &record, false).is_ok_and(|profile| {
        profile.network_enabled() && !profile.paused && profile.policy == SyncPolicy::Background
    })
}

/// 为活动仓库或启用后台同步的仓库启动文件监视器。事件到达后执行增量扫描，嵌套仓库分支不参与。
pub fn start_watcher(state: &Arc<AppState>, vault_id: &str, root_path: &str) -> CoreResult<()> {
    let mut watchers = state
        .watchers
        .lock()
        .map_err(|_| "文件监视器锁已失效。".to_string())?;
    if watchers.contains_key(vault_id) {
        return Ok(());
    }
    let (sender, receiver) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |result| {
        let _ = sender.send(result);
    })
    .map_err(|error| format!("无法创建文件监视器：{error}"))?;
    watcher
        .watch(Path::new(root_path), notify::RecursiveMode::Recursive)
        .map_err(|error| format!("无法监视仓库目录：{error}"))?;
    watchers.insert(
        vault_id.to_string(),
        crate::storage::WatcherHandle::new(watcher),
    );
    drop(watchers);
    let worker = state.clone();
    let vault_id = vault_id.to_string();
    let root_path = root_path.to_string();
    thread::spawn(move || {
        let internal = internal_path(Path::new(&root_path));
        let obsidian = Path::new(&root_path).join(OBSIDIAN_DIRECTORY);
        while let Ok(first) = receiver.recv() {
            let nested = worker
                .open
                .lock()
                .ok()
                .and_then(|open| open.get(&vault_id).map(|entry| entry.nested_roots.clone()))
                .unwrap_or_default();
            let mut relevant = watcher_event_is_relevant(&first, &internal, &obsidian, &nested);
            while let Ok(result) = receiver.recv_timeout(Duration::from_millis(160)) {
                relevant |= watcher_event_is_relevant(&result, &internal, &obsidian, &nested);
            }
            if !relevant {
                continue;
            }
            if !vault_should_watch(&worker, &vault_id) {
                break;
            }
            if let Err(error) = scan_and_emit(&worker, &vault_id, None) {
                worker.emit(CoreEvent::VaultError {
                    vault_id: vault_id.clone(),
                    message: error.message.clone(),
                });
                if matches!(
                    error.code.as_str(),
                    "vault-missing" | "vault-invalid" | "vault-permission"
                ) {
                    break;
                }
            }
        }
    });
    Ok(())
}

pub fn stop_watcher(state: &AppState, vault_id: &str) -> CoreResult<()> {
    state
        .watchers
        .lock()
        .map_err(|_| "文件监视器锁已失效。".to_string())?
        .remove(vault_id);
    Ok(())
}

fn new_manifest(name: &str, vault_type: VaultType) -> VaultManifest {
    VaultManifest {
        version: 1,
        id: Uuid::new_v4().to_string(),
        name: name.into(),
        vault_type,
        created_at: now(),
    }
}

fn initialize_vault(target: &Path, name: &str, vault_type: VaultType) -> CoreResult<VaultManifest> {
    let manifest = new_manifest(name, vault_type);
    let internal = internal_path(target);
    fs::create_dir_all(&internal)
        .map_err(|error| format!("无法创建 {}：{error}", internal.display()))?;
    write_json(&manifest_path(target), &manifest)?;
    connection(target)?;
    let verified: VaultManifest = read_json(&manifest_path(target))?;
    if verified.id != manifest.id {
        return Err("仓库元数据写入后的重新读取校验失败。".into());
    }
    Ok(manifest)
}

/// 写入新手内容并重新读取校验。任何文件失败都报告具体路径，已写入的内容保留给用户检查。
fn write_onboarding(target: &Path) -> CoreResult<()> {
    for (relative, content) in ONBOARDING {
        let path = path_from_unix(target, relative)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
        }
        atomic_write(&path, content.as_bytes())
            .map_err(|error| format!("无法写入新手内容 {relative}：{error}"))?;
        let verified = fs::read_to_string(&path)
            .map_err(|error| format!("无法重新读取新手内容 {}：{error}", path.display()))?;
        if verified != content {
            return Err(format!("新手内容重新读取校验失败：{}", path.display()).into());
        }
    }
    Ok(())
}

fn ensure_target_empty(target: &Path) -> CoreResult<()> {
    if !target.exists() {
        return Ok(());
    }
    let mut entries = fs::read_dir(target).map_err(|error| format!("无法读取目标目录：{error}"))?;
    if entries.next().is_some() {
        return Err(CommandError::with_details(
            "vault-target-not-empty",
            format!("目标文件夹已经存在且不为空：{}", target.display()),
            serde_json::json!({ "targetRoot": target.display().to_string() }),
        ));
    }
    Ok(())
}

fn register_record(state: &AppState, record: VaultRecord) -> CoreResult<()> {
    state.update_session(|draft| {
        draft.recent_vaults.retain(|item| item.id != record.id);
        draft.recent_vaults.insert(0, record.clone());
        Ok(())
    })
}

/// 全新或首次打开的仓库文件较少时立即扫描，使目录可以直接浏览并为文档分配 UUID。
fn scan_in_place(state: &AppState, active: &mut ActiveVault) -> CoreResult<()> {
    let lock = state.vault_lock(&active.vault.id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let result = scan_vault_unlocked(state, &active.vault.id, &Uuid::new_v4().to_string())?;
    active.vault = result.vault;
    Ok(())
}

/// 新建仓库与原型迁移共用的位置预检：名称、重复与嵌套、目标必须不存在或为空。返回目标的完整路径。
pub fn check_create_target(state: &AppState, parent: &Path, name: &str) -> CoreResult<PathBuf> {
    let parent = crate::storage::normalize_root(parent)?;
    let name = validate_name(name)?;
    let target = parent.join(&name);
    check_root_conflicts(&state.session()?, &target, None)?;
    ensure_target_empty(&target)?;
    Ok(target)
}

pub fn create_vault(
    state: &Arc<AppState>,
    window: &str,
    parent: &Path,
    name: &str,
    vault_type: VaultType,
    guide: bool,
) -> CoreResult<ActiveVault> {
    let target = check_create_target(state, parent, name)?;
    if !target.exists() {
        fs::create_dir(&target)
            .map_err(|error| format!("无法创建仓库目录 {}：{error}", target.display()))?;
    }
    let manifest = initialize_vault(&target, name, vault_type)?;
    if guide {
        write_onboarding(&target)?;
    }
    register_record(state, record_for_manifest(&manifest, &target))?;
    let mut active = activate_vault(state, window, &manifest.id)?;
    scan_in_place(state, &mut active)?;
    state.emit(CoreEvent::VaultChanged(VaultChangeEvent {
        vault_id: active.vault.id.clone(),
        changes: Vec::new(),
        tree_revision: active.vault.tree_revision,
        operation_id: Uuid::new_v4().to_string(),
    }));
    Ok(active)
}

pub fn open_vault_folder(
    state: &Arc<AppState>,
    window: &str,
    root: &Path,
    requested_type: Option<VaultType>,
    confirm_initialize: bool,
) -> CoreResult<OpenedVault> {
    let inspection = inspect_vault_folder(root)?;
    if inspection.state == "invalid" {
        return Err(CommandError::with_details(
            "vault-invalid",
            inspection
                .message
                .clone()
                .unwrap_or_else(|| "仓库元数据无效。".into()),
            serde_json::json!({ "rootPath": inspection.root_path }),
        ));
    }
    let root = PathBuf::from(&inspection.root_path);
    let key = path_identity_key(&root)?;
    let session = state.session()?;
    let existing = {
        let mut found = None;
        for record in &session.recent_vaults {
            if record_root_key(record)? == key {
                found = Some(record.clone());
                break;
            }
        }
        found
    };
    if let Some(record) = existing {
        if inspection
            .vault_id
            .as_deref()
            .is_some_and(|id| id != record.id)
        {
            return Err(CommandError::with_details(
                "vault-invalid",
                format!("目录中的仓库身份与最近记录不一致：{}", root.display()),
                serde_json::json!({ "rootPath": root.display().to_string(), "vaultId": record.id }),
            ));
        }
        return Ok(OpenedVault {
            active: activate_vault(state, window, &record.id)?,
            fresh: false,
        });
    }
    check_root_conflicts(&session, &root, None)?;
    let manifest = if inspection.state == "new" {
        if !confirm_initialize {
            return Err(CommandError::new(
                "vault-needs-confirmation",
                "该文件夹需要经过确认才能初始化为仓库。",
            ));
        }
        let name = inspection
            .name
            .clone()
            .unwrap_or_else(|| root.to_string_lossy().to_string());
        initialize_vault(&root, &name, requested_type.unwrap_or(VaultType::Personal))?
    } else {
        validate_vault(&root)?
    };
    if let Some(same_identity) = session
        .recent_vaults
        .iter()
        .find(|record| record.id == manifest.id)
    {
        let old_root = Path::new(&same_identity.root_path);
        let error = if old_root.exists() {
            CommandError::with_details(
                "vault-duplicate-identity",
                format!(
                    "这个仓库已经位于 {}。独立副本请使用“复制仓库”。",
                    same_identity.root_path
                ),
                serde_json::json!({ "rootPath": same_identity.root_path }),
            )
        } else {
            CommandError::with_details(
                "vault-moved",
                format!(
                    "仓库位置发生了变化：原位置 {}，新位置 {}。请对最近列表中的记录使用“重新定位”。",
                    same_identity.root_path,
                    root.display()
                ),
                serde_json::json!({ "oldRoot": same_identity.root_path, "rootPath": root.display().to_string() }),
            )
        };
        return Err(error);
    }
    register_record(state, record_for_manifest(&manifest, &root))?;
    let active = activate_vault(state, window, &manifest.id)?;
    // 没有缓存快照的新仓库由调用方在后台执行首次扫描，这里不等待
    Ok(OpenedVault {
        fresh: active.vault.nodes.is_empty(),
        active,
    })
}

/// 复制仓库：新的 `vaultId` 与文档身份，目标位置接受嵌套检查，不带入团队关联与同步配置。
/// 副本直接写入目标位置；中途失败时只清理这次写入的内容。
pub fn copy_vault(
    state: &Arc<AppState>,
    parent: &Path,
    name: &str,
    source_id: &str,
) -> CoreResult<VaultRecord> {
    let parent = crate::storage::normalize_root(parent)?;
    let name = validate_name(name)?;
    let target = parent.join(&name);
    check_root_conflicts(&state.session()?, &target, None)?;
    ensure_target_empty(&target)?;
    let source = state
        .session()?
        .record(source_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到要复制的仓库。"))?;
    let source_root = PathBuf::from(&source.root_path);
    validate_vault(&source_root).map_err(|error| {
        CommandError::new(
            "vault-invalid",
            format!("要复制的仓库当前不可用：{}", error.message),
        )
    })?;
    check_copy_source(&source_root)?;
    let created_target = !target.exists();
    let built = copy_user_tree(&source_root, &target)
        .and_then(|()| initialize_vault(&target, &name, VaultType::Personal));
    let manifest = match built {
        Ok(value) => value,
        Err(error) => {
            remove_written_entries(&target, created_target);
            return Err(error);
        }
    };
    let operation_id = Uuid::new_v4().to_string();
    let record = record_for_manifest(&manifest, &target);
    register_record(state, record.clone())?;
    let lock = state.vault_lock(&record.id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    scan_vault_unlocked(state, &record.id, &operation_id)?;
    Ok(record)
}

/// 复制失败后的清理：目标目录是这次创建时整个删除，用户事先建好的空目录只清空内容。
fn remove_written_entries(target: &Path, created_target: bool) {
    if created_target {
        if target.is_dir() {
            let _ = fs::remove_dir_all(target);
        } else if target.exists() {
            let _ = fs::remove_file(target);
        }
        return;
    }
    let Ok(entries) = fs::read_dir(target) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/// 复制之前检查源仓库：包含符号链接或嵌套仓库时不能整体复制。
fn check_copy_source(source: &Path) -> CoreResult<()> {
    for entry in WalkDir::new(source)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            !is_vault_internal_dir_at_root(entry) && !is_temporary_write_dir(entry)
        })
    {
        let entry = entry.map_err(|error| format!("复制仓库时扫描失败：{error}"))?;
        if entry.file_type().is_symlink() {
            return Err(format!("仓库包含符号链接，无法复制：{}", entry.path().display()).into());
        }
        if entry.file_type().is_dir() && entry.depth() > 0 && has_vault_manifest(entry.path()) {
            return Err(CommandError::with_details(
                "vault-nested",
                format!(
                    "要复制的仓库包含嵌套仓库，请先把它移动到其他位置。仓库根目录：{}；嵌套仓库：{}",
                    source.display(),
                    entry.path().display()
                ),
                serde_json::json!({ "rootPath": source.display().to_string(), "targetRoot": entry.path().display().to_string() }),
            ));
        }
    }
    Ok(())
}

/// 复制用户文件。副本不包含 `.moninote` 内部状态与原子写入的临时目录，源仓库事先经过 `check_copy_source`。
fn copy_user_tree(source: &Path, target: &Path) -> CoreResult<()> {
    for entry in WalkDir::new(source)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            !is_vault_internal_dir_at_root(entry) && !is_temporary_write_dir(entry)
        })
    {
        let entry = entry.map_err(|error| format!("复制仓库时扫描失败：{error}"))?;
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|error| error.to_string())?;
        let destination = target.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir_all(&destination)
                .map_err(|error| format!("无法创建 {}：{error}", destination.display()))?;
        } else if entry.file_type().is_file() {
            fs::copy(entry.path(), &destination)
                .map_err(|error| format!("无法复制 {}：{error}", entry.path().display()))?;
        }
    }
    Ok(())
}

/// 递归复制文件或目录树，遇到符号链接时报错。目标目录必须尚不存在。
pub fn copy_tree(source: &Path, target: &Path) -> std::io::Result<()> {
    if !source.is_dir() {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        return fs::copy(source, target).map(|_| ());
    }
    fs::create_dir(target)?;
    for entry in WalkDir::new(source).follow_links(false).min_depth(1) {
        let entry = entry?;
        if entry.file_type().is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("移动内容包含符号链接：{}", entry.path().display()),
            ));
        }
        let relative = entry.path().strip_prefix(source).map_err(|error| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, error.to_string())
        })?;
        let destination = target.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir(&destination)?;
        } else if entry.file_type().is_file() {
            fs::copy(entry.path(), &destination)?;
        }
    }
    Ok(())
}

/// 移动文件或目录。目录正被其他进程的文件监视占用时 Windows 拒绝重命名，
/// 这时改为复制到目标位置后删除源。任何一步失败都撤销已经复制的目标，文件始终只有一份。
pub fn move_entry(source: &Path, target: &Path) -> std::io::Result<()> {
    let error = match fs::rename(source, target) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if error.kind() != std::io::ErrorKind::PermissionDenied {
        return Err(error);
    }
    if let Err(copy_error) = copy_tree(source, target) {
        if target.is_dir() {
            let _ = fs::remove_dir_all(target);
        } else if target.exists() {
            let _ = fs::remove_file(target);
        }
        return Err(copy_error);
    }
    let removed = if source.is_dir() {
        fs::remove_dir_all(source)
    } else {
        fs::remove_file(source)
    };
    if let Err(error) = removed {
        if target.is_dir() {
            let _ = fs::remove_dir_all(target);
        } else {
            let _ = fs::remove_file(target);
        }
        return Err(error);
    }
    Ok(())
}

pub fn relocate_vault(
    state: &Arc<AppState>,
    window: &str,
    vault_id: &str,
    new_root: &Path,
) -> CoreResult<ActiveVault> {
    let inspection = inspect_vault_folder(new_root)?;
    if inspection.state != "valid" || inspection.vault_id.as_deref() != Some(vault_id) {
        return Err(CommandError::new(
            "vault-identity",
            "新目录不属于同一个仓库身份，请选择移动后的仓库根目录。",
        ));
    }
    if vault_is_open(state, vault_id) {
        return Err(CommandError::new(
            "vault-active",
            "仓库正在窗口中打开，关闭后才能重新定位。",
        ));
    }
    let root = PathBuf::from(&inspection.root_path);
    check_root_conflicts(&state.session()?, &root, Some(vault_id))?;
    state.update_session(|draft| {
        let record = draft
            .record_mut(vault_id)
            .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
        if Path::new(&record.root_path).exists()
            && stored_path_key(Path::new(&record.root_path)) != stored_path_key(&root)
        {
            return Err("原仓库根目录仍然可用，不能登记新的位置。".into());
        }
        record.root_path = root.to_string_lossy().to_string();
        record.availability = "available".into();
        record.message = None;
        Ok(())
    })?;
    activate_vault(state, window, vault_id)
}

pub fn remove_recent(state: &AppState, vault_id: &str) -> CoreResult<()> {
    let session = state.session()?;
    if !session.windows_of(vault_id).is_empty() {
        return Err(CommandError::new(
            "vault-active",
            "仓库正在窗口中打开，关闭后才能移除最近记录。",
        ));
    }
    state.update_session(|draft| {
        draft.recent_vaults.retain(|record| record.id != vault_id);
        draft.vault_sessions.remove(vault_id);
        draft
            .legacy_targets
            .retain(|_, target| target.vault_id != vault_id);
        if draft.last_active_vault_id.as_deref() == Some(vault_id) {
            draft.last_active_vault_id =
                draft.recent_vaults.first().map(|record| record.id.clone());
        }
        Ok(())
    })
}

/// 把窗口从仓库的持有列表中移除。仓库不再被任何窗口使用时停止文件监视，返回这种情况。
fn detach_window(state: &AppState, vault_id: &str, window: &str) -> CoreResult<bool> {
    let emptied = {
        let mut open = state
            .open
            .lock()
            .map_err(|_| "打开仓库表锁已失效。".to_string())?;
        match open.get_mut(vault_id) {
            Some(entry) => {
                entry.windows.retain(|label| label != window);
                if entry.windows.is_empty() {
                    open.remove(vault_id);
                    true
                } else {
                    false
                }
            }
            None => true,
        }
    };
    if emptied {
        let record = state.session()?.record(vault_id).cloned();
        let keep_watching = match record {
            Some(record) => {
                let root = PathBuf::from(&record.root_path);
                sync::load_profile(state, &root, &record, false).is_ok_and(|profile| {
                    profile.network_enabled()
                        && !profile.paused
                        && profile.policy == SyncPolicy::Background
                })
            }
            None => false,
        };
        if !keep_watching {
            stop_watcher(state, vault_id)?;
        }
    }
    Ok(emptied)
}

/// 关闭当前窗口中的仓库：只释放窗口归属与文件监视，后台同步继续遵循仓库的同步配置。
/// 同步状态保持为最后一轮同步的结果；Idle 只表示仓库没有启用服务器同步。
pub fn close_vault(state: &AppState, window: &str, vault_id: &str) -> CoreResult<()> {
    detach_window(state, vault_id, window)?;
    state.update_session(|draft| {
        let detached = draft
            .window_vaults
            .get(window)
            .and_then(|value| value.as_deref())
            == Some(vault_id);
        if detached {
            draft.window_vaults.insert(window.to_string(), None);
        }
        Ok(())
    })?;
    state.wake_sync();
    Ok(())
}

/// 窗口关闭时调用：移除窗口归属，仓库不再被任何窗口使用时停止监视。
pub fn window_closed(state: &AppState, window: &str) -> CoreResult<()> {
    let session = state.session()?;
    let vault_id = match session.window_vaults.get(window) {
        Some(Some(id)) => id.clone(),
        _ => return Ok(()),
    };
    close_vault(state, window, &vault_id)
}

/// 关闭全部窗口中的仓库并释放文件监视。进程退出与验收结束时调用。
pub fn close_all(state: &AppState) -> CoreResult<()> {
    let windows: Vec<String> = state.session()?.window_vaults.keys().cloned().collect();
    for window in windows {
        window_closed(state, &window)?;
    }
    state
        .watchers
        .lock()
        .map_err(|_| "文件监视器锁已失效。".to_string())?
        .clear();
    Ok(())
}

pub fn prepare_external_import(state: &Arc<AppState>, vault_id: &str) -> CoreResult<()> {
    let root = vault_root(state, vault_id)?;
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    stop_watcher(state, vault_id)?;
    let database = database_path(&root);
    for suffix in ["-wal", "-shm"] {
        let mut path = database.clone().into_os_string();
        path.push(suffix);
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub fn export_external_snapshot(
    state: &Arc<AppState>,
    vault_id: &str,
    directory: &Path,
) -> CoreResult<PathBuf> {
    let root = vault_root(state, vault_id)?;
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    fs::create_dir_all(directory)?;
    let target = directory.join(format!("{}.sqlite", uuid::Uuid::new_v4().simple()));
    let database = connection(&root)?;
    let quoted = target.to_string_lossy().replace('\'', "''");
    database.execute(&format!("VACUUM INTO '{quoted}'"), [])?;
    Ok(target)
}

pub fn set_team(state: &AppState, vault_id: &str) -> CoreResult<VaultRecord> {
    let session = state.session()?;
    let record = session
        .record(vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
    let root = PathBuf::from(&record.root_path);
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let mut manifest: VaultManifest = read_json(&manifest_path(&root))?;
    manifest.vault_type = VaultType::Team;
    write_json(&manifest_path(&root), &manifest)?;
    let mut record = record;
    record.vault_type = VaultType::Team;
    let result = record.clone();
    drop(_guard);
    drop(lock);
    state.update_session(|draft| {
        if let Some(target) = draft.record_mut(vault_id) {
            target.vault_type = VaultType::Team;
        }
        Ok(())
    })?;
    Ok(result)
}

pub fn vault_root(state: &AppState, vault_id: &str) -> CoreResult<PathBuf> {
    let session = state.session()?;
    let record = session
        .record(vault_id)
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
    crate::storage::normalize_root(Path::new(&record.root_path))
}

pub fn all_nodes(database: &Connection, vault_id: &str) -> CoreResult<Vec<TreeNode>> {
    Ok(read_flat(database, vault_id)?
        .into_iter()
        .map(|item| item.node)
        .collect())
}

pub fn node_by_id(database: &Connection, vault_id: &str, node_id: &str) -> CoreResult<TreeNode> {
    find_node(database, vault_id, node_id)?
        .ok_or_else(|| CommandError::from("找不到要操作的文件或目录。"))
}

pub fn find_node(
    database: &Connection,
    vault_id: &str,
    node_id: &str,
) -> CoreResult<Option<TreeNode>> {
    let node = database
        .query_row(
            &format!("SELECT {NODE_COLUMNS} FROM nodes WHERE id = ?1"),
            params![node_id],
            node_from_row,
        )
        .optional()?
        .map(|mut node| {
            node.vault_id = vault_id.to_string();
            node
        });
    Ok(node)
}

/// 从平铺快照还原节点及其全部后代。
pub fn full_node(flat: &[FlatNode], node_id: &str) -> CoreResult<TreeNode> {
    let node = flat
        .iter()
        .find(|item| item.node.id == node_id)
        .map(|item| item.node.clone())
        .ok_or_else(|| "目录树目标已经变化，请刷新后重试。".to_string())?;
    fn attach(node: TreeNode, flat: &[FlatNode]) -> TreeNode {
        if node.kind != NodeKind::Folder {
            return node;
        }
        let children = flat
            .iter()
            .filter(|item| item.parent_path == node.path)
            .map(|item| attach(item.node.clone(), flat))
            .collect();
        TreeNode {
            children: Some(children),
            ..node
        }
    }
    Ok(attach(node, flat))
}

pub fn operation_result(
    database: &Connection,
    operation_id: &str,
) -> CoreResult<Option<NodeOperationResult>> {
    let source = database
        .query_row(
            "SELECT result_json FROM operations WHERE operation_id = ?1",
            params![operation_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    source
        .map(|value| {
            serde_json::from_str(&value)
                .map_err(|error| format!("无法读取幂等操作结果：{error}").into())
        })
        .transpose()
}

pub fn save_operation_result(
    database: &Connection,
    result: &NodeOperationResult,
) -> CoreResult<()> {
    database
        .execute(
            "INSERT INTO operations (operation_id, result_json, created_at) VALUES (?1, ?2, ?3)",
            params![
                result.operation_id,
                serde_json::to_string(result).map_err(|error| error.to_string())?,
                now()
            ],
        )
        .map_err(|error| format!("无法保存幂等操作结果：{error}"))?;
    Ok(())
}

pub fn check_tree_revision(database: &Connection, base_tree_revision: i64) -> CoreResult<()> {
    let current = read_tree_revision(database)?;
    if current != base_tree_revision {
        return Err(CommandError::with_details(
            "tree-revision",
            format!("目录树已经变化：期望修订 {base_tree_revision}，当前修订 {current}。"),
            serde_json::json!({ "expected": base_tree_revision, "current": current }),
        ));
    }
    Ok(())
}

/// 仓库当前的目录树修订，来自仓库自己的 SQLite。
pub fn tree_revision(state: &AppState, vault_id: &str) -> CoreResult<i64> {
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    read_tree_revision(&database)
}

fn journal_path(root: &Path, operation_id: &str) -> PathBuf {
    internal_path(root).join("journals").join(format!(
        "{}.json",
        crate::storage::safe_file_name(operation_id)
    ))
}

pub fn write_journal(root: &Path, journal: &JournalRecord) -> CoreResult<()> {
    write_json(&journal_path(root, &journal.operation_id), journal)
}

/// 文件操作完成后标记事务日志，进程中断后的恢复据此判断文件阶段已经提交。
pub fn commit_journal(root: &Path, journal: &JournalRecord) -> CoreResult<()> {
    let mut committed = journal.clone();
    committed.phase = "fileCommitted".into();
    write_journal(root, &committed)
}

pub fn discard_journal(root: &Path, operation_id: &str) -> CoreResult<()> {
    let path = journal_path(root, operation_id);
    if path.exists() {
        fs::remove_file(&path)
            .map_err(|error| format!("无法清理事务日志 {}：{error}", path.display()))?;
    }
    Ok(())
}

fn apply_journal(
    database: &mut Connection,
    root: &Path,
    journal: &JournalRecord,
) -> CoreResult<()> {
    let transaction = database.transaction()?;
    apply_journal_in(&transaction, root, journal)?;
    transaction
        .commit()
        .map_err(|error| format!("无法恢复仓库操作事务：{error}"))?;
    Ok(())
}

/// 在调用方的事务内应用事务日志的数据库部分，并清理日志文件。
pub fn apply_journal_in(
    database: &Connection,
    root: &Path,
    journal: &JournalRecord,
) -> CoreResult<()> {
    let transaction = database;
    match journal.kind.as_str() {
        "delete" => {
            let source = journal
                .source_path
                .as_ref()
                .ok_or_else(|| "删除事务缺少源路径。".to_string())?;
            transaction.execute(
                "DELETE FROM nodes WHERE path = ?1 OR path LIKE ?2",
                params![source, format!("{source}/%")],
            )?;
            if let Some(entry) = &journal.trash_entry {
                transaction.execute(
                    "INSERT OR REPLACE INTO trash (id, original_path, deleted_at, node_json, storage_path) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        entry.id,
                        entry.original_path,
                        entry.deleted_at,
                        serde_json::to_string(&entry.node).map_err(|error| error.to_string())?,
                        entry.storage_path
                    ],
                )?;
            }
        }
        "rename" | "move" => {
            for identity in &journal.identities {
                transaction.execute(
                    "UPDATE nodes SET path = ?1, name = ?2, file_mtime = -1 WHERE id = ?3",
                    params![identity.path, identity.name, identity.id],
                )?;
            }
        }
        "create" | "duplicate" | "restore" | "migrate" => {
            for identity in &journal.identities {
                transaction.execute(
                    "INSERT OR IGNORE INTO nodes (id, path, name, kind, created_at, updated_at, file_mtime) VALUES (?1, ?2, ?3, ?4, ?5, ?6, -1)",
                    params![
                        identity.id,
                        identity.path,
                        identity.name,
                        kind_name(&identity.kind),
                        now(),
                        now()
                    ],
                )?;
            }
        }
        _ => return Err(format!("未知事务类型：{}", journal.kind).into()),
    }
    if journal.kind == "restore" {
        if let Some(entry) = &journal.trash_entry {
            fn restore_revisions(database: &Connection, node: &TreeNode) -> CoreResult<()> {
                database.execute(
                    "UPDATE nodes SET revision = ?1, created_at = ?2, updated_at = ?3 WHERE id = ?4",
                    params![node.revision, node.created_at, node.updated_at, node.id],
                )?;
                if let Some(children) = &node.children {
                    for child in children {
                        restore_revisions(database, child)?;
                    }
                }
                Ok(())
            }
            restore_revisions(transaction, &entry.node)?;
            transaction.execute("DELETE FROM trash WHERE id = ?1", params![entry.id])?;
        }
    }
    discard_journal(root, &journal.operation_id)
}

pub fn recover_journals(root: &Path) -> CoreResult<()> {
    let directory = internal_path(root).join("journals");
    if !directory.exists() {
        return Ok(());
    }
    for entry in
        fs::read_dir(&directory).map_err(|error| format!("无法读取事务日志目录：{error}"))?
    {
        let path = entry.map_err(|error| error.to_string())?.path();
        if path
            .extension()
            .map(|value| value == "json")
            .unwrap_or(false)
        {
            let journal: JournalRecord = read_json(&path)?;
            let source_exists = journal
                .source_path
                .as_ref()
                .map(|value| path_from_unix(root, value))
                .transpose()?
                .map(|path| path.exists())
                .unwrap_or(false);
            let target_exists = journal
                .target_path
                .as_ref()
                .map(|value| path_from_unix(root, value))
                .transpose()?
                .map(|path| path.exists())
                .unwrap_or(false);
            let mut file_committed = journal.phase == "fileCommitted";
            if journal.phase == "prepared" {
                file_committed = match journal.kind.as_str() {
                    "rename" | "move" | "delete" => !source_exists && target_exists,
                    _ => target_exists,
                };
                if !file_committed {
                    fs::remove_file(&path)
                        .map_err(|error| format!("无法清理未执行的事务日志：{error}"))?;
                    continue;
                }
            }
            if file_committed {
                for change in &journal.document_changes {
                    let target = path_from_unix(root, &change.path)?;
                    atomic_write(&target, change.after.as_bytes())?;
                }
            }
            let mut database = connection(root)?;
            apply_journal(&mut database, root, &journal)?;
        }
    }
    Ok(())
}

pub fn list_trash(root: &Path, vault_id: &str) -> CoreResult<Vec<TrashEntry>> {
    let database = connection(root)?;
    let mut statement = database.prepare(
        "SELECT id, original_path, deleted_at, node_json, storage_path FROM trash ORDER BY deleted_at DESC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut result = Vec::new();
    for row in rows {
        let (id, original_path, deleted_at, node_json, storage_path) = row?;
        result.push(TrashEntry {
            id,
            vault_id: vault_id.into(),
            original_path,
            deleted_at,
            node: serde_json::from_str(&node_json).map_err(|error| error.to_string())?,
            storage_path,
        });
    }
    Ok(result)
}

fn read_document_state(database: &Connection, document_id: &str) -> CoreResult<Option<Vec<u8>>> {
    database
        .query_row(
            "SELECT state FROM document_states WHERE document_id = ?1",
            params![document_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
}

pub fn document_state(database: &Connection, document_id: &str) -> CoreResult<Option<Vec<u8>>> {
    read_document_state(database, document_id)
}

pub fn write_document_state(
    database: &Connection,
    document_id: &str,
    document: &documents::MaterializedDocument,
) -> CoreResult<()> {
    database.execute(
        "INSERT OR REPLACE INTO document_states (document_id, state, state_vector) VALUES (?1, ?2, ?3)",
        params![document_id, document.state, document.state_vector],
    )?;
    Ok(())
}

fn materialize_document(
    database: &mut Connection,
    document_id: &str,
    baseline: &str,
) -> CoreResult<documents::MaterializedDocument> {
    let state = read_document_state(database, document_id)?;
    let document = documents::apply_updates(state.as_deref(), baseline, &[])?;
    if state.is_none() {
        write_document_state(database, document_id, &document)?;
    }
    Ok(document)
}

pub fn read_asset(state: &AppState, vault_id: &str, asset_id: &str) -> CoreResult<Vec<u8>> {
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    let node = node_by_id(&database, vault_id, asset_id)?;
    if node.kind != NodeKind::Asset {
        return Err("目标不是附件。".into());
    }
    let path = path_from_unix(&root, &node.path)?;
    ensure_within(&root, &path)?;
    fs::read(&path).map_err(Into::into)
}

pub fn read_document(
    state: &AppState,
    vault_id: &str,
    document_id: &str,
) -> CoreResult<DocumentSnapshot> {
    let root = vault_root(state, vault_id)?;
    let mut database = connection(&root)?;
    let note = node_by_id(&database, vault_id, document_id)?;
    if note.kind != NodeKind::Note {
        return Err("目标不是 Markdown 笔记。".into());
    }
    let path = path_from_unix(&root, &note.path)?;
    ensure_within(&root, &path)?;
    let baseline = fs::read_to_string(&path)
        .map_err(|error| format!("无法读取笔记 {}：{error}", path.display()))?;
    let document = materialize_document(&mut database, document_id, &baseline)?;
    Ok(DocumentSnapshot {
        updated_at: note.updated_at.clone(),
        revision: note.revision,
        note,
        content: document.content,
        state: document.state,
        state_vector: document.state_vector,
        operation_id: String::new(),
    })
}

/// 把已提交的正文写入持久化发送队列，由同步调度器在网络可用时送达。
pub fn document_put_operations(
    root: &Path,
    database: &Connection,
    vault_id: &str,
    ids: &[&str],
    prefix: &str,
) -> CoreResult<Vec<SyncOperation>> {
    let mut operations = Vec::new();
    for id in ids {
        let note = node_by_id(database, vault_id, id)?;
        if note.kind != NodeKind::Note {
            continue;
        }
        let path = path_from_unix(root, &note.path)?;
        let content = fs::read_to_string(&path)
            .map_err(|error| format!("无法读取笔记 {}：{error}", path.display()))?;
        let state = read_document_state(database, id)?;
        let document = documents::replace_content(state.as_deref(), &content, &content)?;
        operations.push(
            SyncOperation::put(
                &format!("{prefix}:{id}"),
                vault_id,
                DocumentPut {
                    document_id: id,
                    base_revision: note.revision,
                    revision: note.revision,
                    path: &note.path,
                    content: &content,
                    updated_at: &note.updated_at,
                },
            )
            .with_state(document.state),
        );
    }
    Ok(operations)
}

pub fn operation_source(operation_id: &str) -> &'static str {
    if operation_id.starts_with("mcp:") {
        "mcp"
    } else if operation_id.starts_with("plugin:") {
        "plugin"
    } else {
        "app"
    }
}

fn committed_document(
    database: &Connection,
    document_id: &str,
    operation_id: &str,
) -> CoreResult<bool> {
    let found = database
        .query_row(
            "SELECT 1 FROM history WHERE document_id = ?1 AND operation_id = ?2",
            params![document_id, operation_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn commit_document(
    state: &AppState,
    vault_id: &str,
    document_id: &str,
    base_revision: i64,
    operation_id: &str,
    document: documents::MaterializedDocument,
) -> CoreResult<DocumentSnapshot> {
    let root = vault_root(state, vault_id)?;
    let mut database = connection(&root)?;
    let note = node_by_id(&database, vault_id, document_id)?;
    if note.kind != NodeKind::Note {
        return Err("目标不是 Markdown 笔记。".into());
    }
    if committed_document(&database, document_id, operation_id)? {
        let mut snapshot = read_document(state, vault_id, document_id)?;
        snapshot.operation_id = operation_id.into();
        return Ok(snapshot);
    }
    let path = path_from_unix(&root, &note.path)?;
    ensure_within(&root, &path)?;
    let updated_at = now();
    atomic_write(&path, document.content.as_bytes())?;
    let revision = note.revision + 1;
    let hash = hex::encode(Sha256::digest(document.content.as_bytes()));
    let metadata = fs::metadata(&path)
        .map_err(|error| format!("无法读取 {} 的元数据：{error}", path.display()))?;
    let record = state
        .session()?
        .record(vault_id)
        .cloned()
        .ok_or_else(|| "找不到目标仓库。".to_string())?;
    let profile = sync::load_profile(state, &root, &record, false)?;
    let transaction = database.transaction()?;
    transaction.execute(
        "UPDATE nodes SET revision = ?1, updated_at = ?2, content_hash = ?3, file_size = ?4, file_mtime = ?5 WHERE id = ?6",
        params![revision, updated_at, hash, metadata.len() as i64, modified_nanos(&metadata), document_id],
    )?;
    transaction.execute(
        "INSERT INTO history (document_id, revision, content, updated_at, operation_id, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![document_id, revision, document.content, updated_at, operation_id, operation_source(operation_id)],
    )?;
    write_document_state(&transaction, document_id, &document)?;
    if profile.uses_operation_queue() {
        sync::enqueue_in_transaction(
            &transaction,
            &[SyncOperation::update(
                operation_id,
                vault_id,
                DocumentPut {
                    document_id,
                    base_revision,
                    revision,
                    path: &note.path,
                    content: &document.content,
                    updated_at: &updated_at,
                },
                document.update.clone(),
            )],
        )?;
    }
    let tree_revision = read_tree_revision(&transaction)?;
    let parent_path = note
        .path
        .rfind('/')
        .map(|index| note.path[..index].to_string());
    let parent_id = match parent_path {
        Some(parent) => transaction
            .query_row(
                "SELECT id FROM nodes WHERE path = ?1",
                params![parent],
                |row| row.get::<_, String>(0),
            )
            .optional()?,
        None => None,
    };
    transaction
        .commit()
        .map_err(|error| format!("无法提交文档保存事务：{error}"))?;
    let committed_note = TreeNode {
        updated_at: updated_at.clone(),
        revision,
        ..note
    };
    drop(database);
    state.emit(CoreEvent::VaultChanged(VaultChangeEvent {
        vault_id: vault_id.to_string(),
        changes: vec![TreeChange {
            kind: "upsert".into(),
            node: Some(committed_note.clone()),
            parent_id,
            node_id: Some(document_id.to_string()),
        }],
        tree_revision,
        operation_id: operation_id.to_string(),
    }));
    if profile.network_enabled() {
        state.wake_sync();
    }
    Ok(DocumentSnapshot {
        updated_at,
        revision,
        note: committed_note,
        content: document.content,
        state: document.state,
        state_vector: document.state_vector,
        operation_id: operation_id.to_string(),
    })
}

pub fn save_document(
    state: &AppState,
    vault_id: &str,
    document_id: &str,
    content: &str,
    base_revision: i64,
    operation_id: &str,
) -> CoreResult<DocumentSnapshot> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    let note = node_by_id(&database, vault_id, document_id)?;
    if committed_document(&database, document_id, operation_id)? {
        drop(database);
        let mut snapshot = read_document(state, vault_id, document_id)?;
        snapshot.operation_id = operation_id.into();
        return Ok(snapshot);
    }
    if note.revision != base_revision {
        return Err(CommandError::with_details(
            "document-revision",
            format!(
                "文档已经变化：期望修订 {base_revision}，当前修订 {}。",
                note.revision
            ),
            serde_json::json!({ "expected": base_revision, "current": note.revision }),
        ));
    }
    let path = path_from_unix(&root, &note.path)?;
    let baseline = fs::read_to_string(&path)
        .map_err(|error| format!("无法读取笔记 {}：{error}", path.display()))?;
    let state_data = read_document_state(&database, document_id)?;
    let document = documents::replace_content(state_data.as_deref(), &baseline, content)?;
    drop(database);
    commit_document(
        state,
        vault_id,
        document_id,
        base_revision,
        operation_id,
        document,
    )
}

pub fn apply_document(
    state: &AppState,
    vault_id: &str,
    document_id: &str,
    updates: &[Vec<u8>],
    base_revision: i64,
    operation_id: &str,
) -> CoreResult<DocumentSnapshot> {
    if updates.is_empty() {
        return Err(CommandError::new(
            "document-update-empty",
            "文档提交没有包含增量更新。",
        ));
    }
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    let note = node_by_id(&database, vault_id, document_id)?;
    let path = path_from_unix(&root, &note.path)?;
    let baseline = fs::read_to_string(&path)
        .map_err(|error| format!("无法读取笔记 {}：{error}", path.display()))?;
    let state_data = read_document_state(&database, document_id)?;
    let document = documents::apply_updates(state_data.as_deref(), &baseline, updates)?;
    drop(database);
    commit_document(
        state,
        vault_id,
        document_id,
        base_revision,
        operation_id,
        document,
    )
}

pub fn list_changes(
    state: &AppState,
    vault_id: &str,
    document_id: Option<&str>,
    limit: usize,
) -> CoreResult<Vec<DocumentChange>> {
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    let limit = limit.clamp(1, 200) as i64;
    let map = |row: &rusqlite::Row<'_>| {
        Ok(DocumentChange {
            document_id: row.get("document_id")?,
            revision: row.get("revision")?,
            updated_at: row.get("updated_at")?,
            operation_id: row.get("operation_id")?,
            source: row.get("source")?,
        })
    };
    let mut changes = Vec::new();
    if let Some(document_id) = document_id {
        let mut statement = database.prepare(
            "SELECT document_id, revision, updated_at, operation_id, source FROM history WHERE document_id = ?1 ORDER BY revision DESC LIMIT ?2",
        )?;
        let rows = statement.query_map(params![document_id, limit], map)?;
        for row in rows {
            changes.push(row?);
        }
    } else {
        let mut statement = database.prepare(
            "SELECT document_id, revision, updated_at, operation_id, source FROM history ORDER BY updated_at DESC, revision DESC LIMIT ?1",
        )?;
        let rows = statement.query_map(params![limit], map)?;
        for row in rows {
            changes.push(row?);
        }
    }
    Ok(changes)
}

pub fn trash_entries(state: &AppState, vault_id: &str) -> CoreResult<Vec<TrashEntry>> {
    let root = vault_root(state, vault_id)?;
    list_trash(&root, vault_id)
}

/// 节点操作完成后的收尾：提交扫描结果与幂等结果，并把涉及的文档写入持久化发送队列。
pub fn complete_node_operation(
    state: &AppState,
    vault_id: &str,
    operation_id: &str,
    selected_id: Option<String>,
    trash_entry: Option<TrashEntry>,
    put_ids: &[&str],
    removes: Vec<SyncOperation>,
) -> CoreResult<NodeOperationResult> {
    let scanned = scan_vault_unlocked(state, vault_id, operation_id)?;
    let root = vault_root(state, vault_id)?;
    let record = state
        .session()?
        .record(vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到目标仓库。"))?;
    let profile = sync::load_profile(state, &root, &record, false)?;
    let mut database = connection(&root)?;
    let result = NodeOperationResult {
        vault_id: vault_id.to_string(),
        changes: scanned.changes,
        tree_revision: scanned.vault.tree_revision,
        operation_id: operation_id.to_string(),
        selected_id,
        trash_entry,
    };
    let transaction = database.transaction()?;
    save_operation_result(&transaction, &result)?;
    if profile.uses_operation_queue() {
        let mut operations =
            document_put_operations(&root, &transaction, vault_id, put_ids, operation_id)?;
        operations.extend(removes);
        sync::enqueue_in_transaction(&transaction, &operations)?;
    }
    transaction
        .commit()
        .map_err(|error| format!("无法提交节点操作事务：{error}"))?;
    if profile.network_enabled() {
        state.wake_sync();
    }
    Ok(result)
}

enum LegacyWrite {
    Written(String),
    Skipped(String),
}

/// 写入一篇原型文档。目标已经存在且内容相同时跳过，内容不同则报告失败，不覆盖。
fn write_legacy_document(
    root: &Path,
    document: &LegacyMigrationDocument,
) -> CoreResult<LegacyWrite> {
    let name = validate_name(&document.name)?;
    let mut relative = PathBuf::new();
    for part in &document.path {
        let part = validate_name(part)?;
        if part == ".moninote" {
            return Err("迁移路径不能使用内部目录 .moninote。".into());
        }
        relative.push(part);
    }
    if relative.file_name().map(|value| value.to_string_lossy()) != Some(name.clone().into()) {
        relative.push(&name);
    }
    let relative = format!("{}.md", path_to_unix(&relative)?);
    let target = path_from_unix(root, &relative)?;
    ensure_within(root, &target)?;
    if target.exists() {
        let existing = fs::read_to_string(&target)
            .map_err(|error| format!("无法验证迁移目标 {}：{error}", target.display()))?;
        if existing != document.content {
            return Err(format!("迁移目标已经存在且内容不同：{}", target.display()).into());
        }
        return Ok(LegacyWrite::Skipped(relative));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
    }
    atomic_write(&target, document.content.as_bytes())
        .map_err(|error| format!("无法写入迁移目标 {}：{error}", target.display()))?;
    Ok(LegacyWrite::Written(relative))
}

/// 原型内容迁移：目标通过重复与嵌套检查后写入真实 Markdown 与 `.moninote` 元数据，
/// 完成后重新读取校验文档数量、路径、正文与附件引用并生成报告。重复执行不会产生重复仓库或文档。
pub fn migrate_legacy_vault(
    state: &Arc<AppState>,
    parent: &Path,
    legacy: &LegacyMigrationVault,
    attachments: &[LegacyAttachment],
) -> CoreResult<LegacyMigrationReport> {
    let parent = crate::storage::normalize_root(parent)?;
    let name = validate_name(&legacy.name)?;
    let target = parent.join(&name);
    let mut report = LegacyMigrationReport {
        legacy_vault_id: legacy.id.clone(),
        ..Default::default()
    };
    // 重复执行时目标已经是一次迁移建立的仓库，冲突检查排除它自身
    let (vault_id, root) = if manifest_path(&target).exists() {
        let inspection = inspect_vault_folder(&target)?;
        if inspection.state != "valid" || inspection.name.as_deref() != Some(name.as_str()) {
            return Err(CommandError::with_details(
                "vault-migration-target",
                format!("迁移目标已经包含另一个仓库或目录：{}", target.display()),
                serde_json::json!({ "targetRoot": target.display().to_string() }),
            ));
        }
        let vault_id = inspection.vault_id.clone().unwrap_or_default();
        check_root_conflicts(&state.session()?, &target, Some(&vault_id))?;
        (vault_id, PathBuf::from(&inspection.root_path))
    } else {
        check_root_conflicts(&state.session()?, &target, None)?;
        ensure_target_empty(&target)?;
        if !target.exists() {
            fs::create_dir(&target)
                .map_err(|error| format!("无法创建仓库目录 {}：{error}", target.display()))?;
        }
        let manifest = initialize_vault(&target, &name, legacy.vault_type)?;
        (manifest.id, target.clone())
    };
    if state.session()?.record(&vault_id).is_none() {
        let manifest = validate_vault(&root)?;
        register_record(state, record_for_manifest(&manifest, &root))?;
    }
    let record = state
        .session()?
        .record(&vault_id)
        .cloned()
        .ok_or_else(|| CommandError::new("vault-unknown", "找不到迁移目标仓库。"))?;
    let lock = state.vault_lock(&vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let mut pending = Vec::new();
    for document in &legacy.documents {
        match write_legacy_document(&root, document) {
            Ok(LegacyWrite::Written(relative)) => pending.push((document.clone(), relative, true)),
            Ok(LegacyWrite::Skipped(relative)) => pending.push((document.clone(), relative, false)),
            Err(error) => report.documents.push(LegacyDocumentReport {
                legacy_document_id: document.id.clone(),
                path: document.path.join("/"),
                status: "failed".into(),
                message: Some(error.message),
            }),
        }
    }
    scan_vault_unlocked(state, &vault_id, &Uuid::new_v4().to_string())?;
    for (document, relative, written) in &pending {
        let path = path_from_unix(&root, relative)?;
        let verified = fs::read_to_string(&path)
            .map_err(|error| format!("无法重新读取迁移结果 {}：{error}", path.display()));
        let (status, message) = match verified {
            // 这次写入并且重新读取一致的文档记为写入；目标中已经有相同内容的文档记为跳过
            Ok(content) if content == document.content => {
                (if *written { "written" } else { "skipped" }, None)
            }
            Ok(_) => (
                "failed",
                Some(format!("重新读取的内容与原型不一致：{}", path.display())),
            ),
            Err(error) => ("failed", Some(error)),
        };
        report.documents.push(LegacyDocumentReport {
            legacy_document_id: document.id.clone(),
            path: relative.clone(),
            status: status.into(),
            message,
        });
    }
    for attachment in attachments {
        let directory = pending
            .iter()
            .find(|(document, _, _)| document.id == attachment.legacy_document_id)
            .map(|(_, relative, _)| {
                Path::new(relative)
                    .parent()
                    .map(|value| value.to_path_buf())
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        let target_path =
            path_from_unix(&root, &path_to_unix(&directory.join(&attachment.target))?)?;
        report
            .attachment_references
            .push(LegacyAttachmentReference {
                legacy_document_id: attachment.legacy_document_id.clone(),
                target: attachment.target.clone(),
                resolved: ensure_within(&root, &target_path).is_ok() && target_path.exists(),
            });
    }
    drop(_guard);
    drop(lock);
    let failed = report
        .documents
        .iter()
        .any(|document| document.status == "failed")
        || report.documents.len() != legacy.documents.len();
    report.status = if failed { "partial" } else { "completed" }.into();
    report.vault_id = Some(vault_id.clone());
    report.root_path = Some(record.root_path.clone());
    if !failed {
        state.update_session(|draft| {
            draft.legacy_targets.insert(
                legacy.id.clone(),
                LegacyTarget {
                    legacy_vault_id: legacy.id.clone(),
                    vault_id: vault_id.clone(),
                    root_path: record.root_path.clone(),
                    migrated_at: now(),
                    report: Some(LegacyMigrationSummary {
                        written: report
                            .documents
                            .iter()
                            .filter(|document| document.status == "written")
                            .count(),
                        skipped: report
                            .documents
                            .iter()
                            .filter(|document| document.status == "skipped")
                            .count(),
                        unresolved_attachments: report
                            .attachment_references
                            .iter()
                            .filter(|reference| !reference.resolved)
                            .cloned()
                            .collect(),
                    }),
                },
            );
            Ok(())
        })?;
    }
    Ok(report)
}

#[cfg(test)]
mod external_storage_tests {
    use super::*;

    #[test]
    fn external_snapshot_contains_committed_wal_changes() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("项目根目录")
            .join(".scratch")
            .join(format!(
                "external-snapshot-{}",
                uuid::Uuid::new_v4().simple()
            ));
        fs::create_dir_all(&root).unwrap();
        let state = Arc::new(AppState::new(root.join("config")).unwrap());
        let active = create_vault(
            &state,
            "main",
            &root,
            "外部快照",
            VaultType::Personal,
            false,
        )
        .unwrap();
        let vault_id = active.vault.id;
        let database = connection(&root.join("外部快照")).unwrap();
        database
            .execute(
                "INSERT INTO meta (key, value) VALUES ('snapshot-test', '已提交')",
                [],
            )
            .unwrap();
        drop(database);
        let snapshot = export_external_snapshot(&state, &vault_id, &root.join("exports")).unwrap();
        let copy = Connection::open(&snapshot).unwrap();
        let value: String = copy
            .query_row(
                "SELECT value FROM meta WHERE key = 'snapshot-test'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(value, "已提交");
        drop(copy);
        close_all(&state).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
