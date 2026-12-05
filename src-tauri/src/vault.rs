use crate::model::*;
use crate::storage::{
    atomic_write, ensure_within, normalize_root, path_from_unix, path_to_unix, read_json,
    validate_name, write_json, AppState,
};
use chrono::{DateTime, Utc};
use notify::{RecursiveMode, Watcher};
use rusqlite::{params, Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;
use walkdir::WalkDir;

pub const VAULT_EVENT: &str = "vault-tree-changed";

#[derive(Clone)]
struct FlatNode {
    node: TreeNode,
    parent_path: String,
    content_hash: String,
}

type ChangedDocuments = Vec<(String, String, i64, String)>;
type ScanOutcome = Result<(Vec<FlatNode>, Vec<String>, ChangedDocuments), String>;

fn now() -> String {
    Utc::now().to_rfc3339()
}

fn system_time(value: Result<SystemTime, std::io::Error>) -> String {
    value
        .ok()
        .map(DateTime::<Utc>::from)
        .map(|time| time.to_rfc3339())
        .unwrap_or_else(now)
}

fn kind_name(kind: &NodeKind) -> &'static str {
    match kind {
        NodeKind::Note => "note",
        NodeKind::Asset => "asset",
        NodeKind::Folder => "folder",
    }
}

fn kind_from(value: &str) -> Result<NodeKind, String> {
    match value {
        "note" => Ok(NodeKind::Note),
        "asset" => Ok(NodeKind::Asset),
        "folder" => Ok(NodeKind::Folder),
        _ => Err(format!("未知节点类型：{value}")),
    }
}

pub fn connection(root: &Path) -> Result<Connection, String> {
    let internal = root.join(".moni");
    fs::create_dir_all(internal.join("staging"))
        .map_err(|error| format!("无法创建 Vault 内部目录：{error}"))?;
    fs::create_dir_all(internal.join("trash"))
        .map_err(|error| format!("无法创建 Vault 回收站：{error}"))?;
    fs::create_dir_all(internal.join("journals"))
        .map_err(|error| format!("无法创建 Vault 事务目录：{error}"))?;
    let database = Connection::open(internal.join("core.sqlite"))
        .map_err(|error| format!("无法打开 Vault SQLite：{error}"))?;
    database
        .execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;",
        )
        .map_err(|error| format!("无法配置 Vault SQLite：{error}"))?;
    database
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS nodes (
                 id TEXT PRIMARY KEY,
                 path TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 created_at TEXT NOT NULL,
                 updated_at TEXT NOT NULL,
                 revision INTEGER NOT NULL DEFAULT 0,
                 media_type TEXT,
                 size INTEGER,
                 content_hash TEXT NOT NULL DEFAULT ''
             );
             CREATE TABLE IF NOT EXISTS history (
                 document_id TEXT NOT NULL,
                 revision INTEGER NOT NULL,
                 content TEXT NOT NULL,
                 updated_at TEXT NOT NULL,
                 operation_id TEXT NOT NULL,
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
             );",
        )
        .map_err(|error| format!("无法初始化 Vault SQLite：{error}"))?;
    Ok(database)
}

fn node_from_row(row: &Row<'_>) -> Result<TreeNode, rusqlite::Error> {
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

fn read_nodes(database: &Connection, vault_id: &str) -> Result<Vec<FlatNode>, String> {
    let mut statement = database
        .prepare("SELECT * FROM nodes ORDER BY path")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            let node = node_from_row(row)?;
            let content_hash: String = row.get("content_hash")?;
            Ok((node, content_hash))
        })
        .map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for row in rows {
        let (mut node, content_hash) = row.map_err(|error| error.to_string())?;
        node.vault_id = vault_id.to_string();
        let parent_path = Path::new(&node.path)
            .parent()
            .map(path_to_unix)
            .transpose()?
            .unwrap_or_default();
        result.push(FlatNode {
            node,
            parent_path,
            content_hash,
        });
    }
    Ok(result)
}

fn build_tree(flat: &[FlatNode]) -> Result<Vec<TreeNode>, String> {
    let mut by_parent: HashMap<String, Vec<&FlatNode>> = HashMap::new();
    for item in flat {
        by_parent
            .entry(item.parent_path.clone())
            .or_default()
            .push(item);
    }
    fn level(
        parent: &str,
        by_parent: &HashMap<String, Vec<&FlatNode>>,
        visiting: &mut HashSet<String>,
    ) -> Result<Vec<TreeNode>, String> {
        if !visiting.insert(parent.to_string()) {
            return Err(format!("目录关系出现循环：{parent}"));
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

fn flatten(
    nodes: &[TreeNode],
    parent_id: Option<String>,
    output: &mut HashMap<String, (TreeNode, Option<String>)>,
) {
    for node in nodes {
        output.insert(node.id.clone(), (node.clone(), parent_id.clone()));
        if let Some(children) = &node.children {
            flatten(children, Some(node.id.clone()), output);
        }
    }
}

fn tree_changes(old_nodes: &[TreeNode], new_nodes: &[TreeNode]) -> Vec<TreeChange> {
    let mut old = HashMap::new();
    let mut new = HashMap::new();
    flatten(old_nodes, None, &mut old);
    flatten(new_nodes, None, &mut new);
    let mut changes = Vec::new();
    for id in old.keys().filter(|id| !new.contains_key(*id)) {
        changes.push(TreeChange {
            kind: "remove".into(),
            node: None,
            parent_id: None,
            node_id: Some(id.clone()),
        });
    }
    for (id, (node, parent_id)) in &new {
        let changed = old
            .get(id)
            .map(|(old_node, old_parent)| old_node != node || old_parent != parent_id)
            .unwrap_or(true);
        if changed {
            changes.push(TreeChange {
                kind: "upsert".into(),
                node: Some(node.clone()),
                parent_id: parent_id.clone(),
                node_id: Some(id.clone()),
            });
        }
    }
    changes
}

fn scan_flat(root: &Path, vault_id: &str, existing: &HashMap<String, FlatNode>) -> ScanOutcome {
    let mut flat = Vec::new();
    let mut errors = Vec::new();
    let mut changed_documents = Vec::new();
    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| !(entry.depth() == 1 && entry.file_name() == ".moni"));
    for entry in walker {
        let entry = match entry {
            Ok(value) => value,
            Err(error) => {
                errors.push(format!("目录扫描失败：{error}"));
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        if entry.file_type().is_symlink() {
            errors.push(format!(
                "已阻止符号链接进入 Vault：{}",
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
                errors.push(format!(
                    "无法读取 {} 的元数据：{error}",
                    entry.path().display()
                ));
                continue;
            }
        };
        let previous = existing.get(&path);
        let id = previous
            .map(|item| item.node.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let created_at = previous
            .map(|item| item.node.created_at.clone())
            .unwrap_or_else(|| system_time(metadata.created()));
        let file_updated_at = system_time(metadata.modified());
        if metadata.is_dir() {
            flat.push(FlatNode {
                node: TreeNode {
                    id,
                    vault_id: vault_id.into(),
                    name: entry.file_name().to_string_lossy().to_string(),
                    kind: NodeKind::Folder,
                    path,
                    created_at,
                    updated_at: file_updated_at,
                    revision: 0,
                    initial_content: None,
                    media_type: None,
                    size: None,
                    children: Some(Vec::new()),
                },
                parent_path,
                content_hash: String::new(),
            });
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        let bytes = match fs::read(entry.path()) {
            Ok(value) => value,
            Err(error) => {
                errors.push(format!("无法读取 {}：{error}", entry.path().display()));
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
        let changed = previous
            .map(|item| item.content_hash != content_hash)
            .unwrap_or(true);
        let revision = previous
            .map(|item| item.node.revision + i64::from(changed))
            .unwrap_or(0);
        let updated_at = if changed {
            file_updated_at
        } else {
            previous
                .map(|item| item.node.updated_at.clone())
                .unwrap_or_else(now)
        };
        if is_note {
            match String::from_utf8(bytes.clone()) {
                Ok(content) => {
                    if changed {
                        changed_documents.push((id.clone(), content, revision, updated_at.clone()));
                    }
                }
                Err(error) => errors.push(format!(
                    "Markdown 文件不是有效 UTF-8：{}：{error}",
                    entry.path().display()
                )),
            }
        }
        flat.push(FlatNode {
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
        });
    }
    Ok((flat, errors, changed_documents))
}

fn persist_scan(
    database: &mut Connection,
    flat: &[FlatNode],
    changed_documents: &[(String, String, i64, String)],
    tree_revision: i64,
    operation_id: &str,
) -> Result<(), String> {
    let transaction = database.transaction().map_err(|error| error.to_string())?;
    transaction
        .execute("DELETE FROM nodes", [])
        .map_err(|error| error.to_string())?;
    for item in flat {
        let node = &item.node;
        transaction
            .execute(
                "INSERT INTO nodes (id, path, name, kind, created_at, updated_at, revision, media_type, size, content_hash)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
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
                    item.content_hash
                ],
            )
            .map_err(|error| format!("无法保存节点 {}：{error}", node.path))?;
    }
    for (document_id, content, revision, updated_at) in changed_documents {
        transaction
            .execute(
                "INSERT OR IGNORE INTO history (document_id, revision, content, updated_at, operation_id) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![document_id, revision, content, updated_at, operation_id],
            )
            .map_err(|error| format!("无法保存文档历史：{error}"))?;
    }
    transaction
        .execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('treeRevision', ?1)",
            params![tree_revision.to_string()],
        )
        .map_err(|error| error.to_string())?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交 Vault 扫描事务：{error}"))
}

pub fn scan_vault_unlocked(
    state: &AppState,
    vault_id: &str,
    operation_id: &str,
) -> Result<(Vault, Vec<TreeChange>), String> {
    let previous = {
        let workspace = state
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?;
        workspace
            .vaults
            .iter()
            .find(|vault| vault.id == vault_id)
            .cloned()
            .ok_or_else(|| "找不到目标 Vault。".to_string())?
    };
    let root = PathBuf::from(&previous.root_path);
    ensure_within(&root, &root)?;
    let validation =
        read_json::<VaultManifest>(&root.join(".moni").join("vault.json")).and_then(|manifest| {
            if !root.join(".moni/core.sqlite").exists() {
                return Err("Vault 缺少 SQLite 数据库，已停止扫描。".into());
            }
            if manifest.id != previous.id || manifest.version != 1 {
                return Err("Vault 身份或元数据版本已经变化，请检查 .moni/vault.json。".into());
            }
            Ok(())
        });
    if let Err(error) = validation {
        {
            let mut workspace = state
                .workspace
                .lock()
                .map_err(|_| "工作区锁已失效。".to_string())?;
            if let Some(vault) = workspace
                .vaults
                .iter_mut()
                .find(|vault| vault.id == vault_id)
            {
                vault.availability = "invalid".into();
                vault.scan_errors = vec![error.clone()];
            }
        }
        state.save_workspace()?;
        return Err(error);
    }
    recover_journals(&root)?;
    let mut database = connection(&root)?;
    let existing_flat = read_nodes(&database, vault_id)?;
    let existing: HashMap<String, FlatNode> = existing_flat
        .into_iter()
        .map(|item| (item.node.path.clone(), item))
        .collect();
    let (flat, scan_errors, changed_documents) = scan_flat(&root, vault_id, &existing)?;
    let nodes = build_tree(&flat)?;
    let changed = previous.nodes != nodes || previous.scan_errors != scan_errors;
    let tree_revision = previous.tree_revision + i64::from(changed);
    persist_scan(
        &mut database,
        &flat,
        &changed_documents,
        tree_revision,
        operation_id,
    )?;
    let changes = if changed {
        tree_changes(&previous.nodes, &nodes)
    } else {
        Vec::new()
    };
    let vault = Vault {
        tree_revision,
        availability: if scan_errors.is_empty() {
            "available".into()
        } else {
            "invalid".into()
        },
        scan_errors,
        nodes,
        ..previous
    };
    {
        let mut workspace = state
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?;
        if let Some(target) = workspace.vaults.iter_mut().find(|item| item.id == vault_id) {
            *target = vault.clone();
        }
    }
    state.save_workspace()?;
    database
        .close()
        .map_err(|(_, error)| format!("无法关闭 Vault SQLite：{error}"))?;
    Ok((vault, changes))
}

pub fn scan_and_emit(
    app: &AppHandle,
    vault_id: &str,
    operation_id: Option<String>,
) -> Result<Vault, String> {
    let state = app.state::<AppState>();
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock
        .lock()
        .map_err(|_| "Vault 操作锁已失效。".to_string())?;
    let operation_id = operation_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let (vault, changes) = scan_vault_unlocked(&state, vault_id, &operation_id)?;
    if !changes.is_empty() {
        app.emit(
            VAULT_EVENT,
            VaultChangeEvent {
                vault_id: vault.id.clone(),
                changes,
                tree_revision: vault.tree_revision,
                operation_id,
            },
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(vault)
}

fn watcher_event_is_relevant(
    result: &Result<notify::Event, notify::Error>,
    internal: &Path,
) -> bool {
    match result {
        Ok(event) => event.paths.iter().any(|path| !path.starts_with(internal)),
        Err(_) => true,
    }
}

pub fn start_watcher(app: &AppHandle, vault: &Vault) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut watchers = state
        .watchers
        .lock()
        .map_err(|_| "文件监视器锁已失效。".to_string())?;
    if watchers.contains_key(&vault.id) {
        return Ok(());
    }
    let (sender, receiver) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |result| {
        let _ = sender.send(result);
    })
    .map_err(|error| format!("无法创建文件监视器：{error}"))?;
    watcher
        .watch(Path::new(&vault.root_path), RecursiveMode::Recursive)
        .map_err(|error| format!("无法监视 Vault：{error}"))?;
    watchers.insert(vault.id.clone(), watcher);
    drop(watchers);
    let app_handle = app.clone();
    let vault_id = vault.id.clone();
    let root_path = vault.root_path.clone();
    thread::spawn(move || {
        let internal = Path::new(&root_path).join(".moni");
        while let Ok(first) = receiver.recv() {
            let mut relevant = watcher_event_is_relevant(&first, &internal);
            while let Ok(result) = receiver.recv_timeout(Duration::from_millis(160)) {
                relevant |= watcher_event_is_relevant(&result, &internal);
            }
            if !relevant {
                continue;
            }
            let app_state = app_handle.state::<AppState>();
            let mounted = app_state
                .workspace
                .lock()
                .ok()
                .and_then(|workspace| {
                    workspace
                        .vaults
                        .iter()
                        .find(|item| item.id == vault_id)
                        .map(|item| item.mounted)
                })
                .unwrap_or(false);
            if !mounted {
                break;
            }
            if let Err(error) = scan_and_emit(&app_handle, &vault_id, None) {
                let _ = app_handle.emit(
                    "vault-error",
                    serde_json::json!({ "vaultId": vault_id, "message": error }),
                );
            }
        }
    });
    Ok(())
}

pub fn inspect_vault_folder(root: &Path) -> Result<VaultInspection, String> {
    let root = normalize_root(root)?;
    let root_path = root.to_string_lossy().to_string();
    let manifest_path = root.join(".moni").join("vault.json");
    if !manifest_path.exists() {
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
    match read_json::<VaultManifest>(&manifest_path) {
        Ok(manifest)
            if manifest.version == 1
                && !manifest.id.is_empty()
                && !manifest.name.is_empty()
                && root.join(".moni/core.sqlite").exists() =>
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
                message: Some("Vault 缺少 .moni/core.sqlite，禁止重建为空数据库。".into()),
            })
        }
        Ok(manifest) => Ok(VaultInspection {
            root_path,
            state: "invalid".into(),
            vault_id: None,
            name: Some(manifest.name),
            vault_type: None,
            message: Some("Vault 元数据版本或必填字段不受支持。".into()),
        }),
        Err(error) => Ok(VaultInspection {
            root_path,
            state: "invalid".into(),
            vault_id: None,
            name: None,
            vault_type: None,
            message: Some(error),
        }),
    }
}

fn validate_mount_path(state: &AppState, root: &Path) -> Result<(), String> {
    let workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    for vault in &workspace.vaults {
        let other = PathBuf::from(&vault.root_path);
        if other == root {
            return Err(format!("目录已经挂载为「{}」。", vault.name));
        }
        if root.starts_with(&other) || other.starts_with(root) {
            return Err(format!(
                "目录与「{}」的根目录互相嵌套：{}",
                vault.name,
                other.display()
            ));
        }
    }
    Ok(())
}

pub fn open_vault_folder(
    state: &AppState,
    root: &Path,
    requested_type: Option<VaultType>,
    confirm_initialize: bool,
) -> Result<Vault, String> {
    let inspection = inspect_vault_folder(root)?;
    if inspection.state == "invalid" {
        return Err(inspection
            .message
            .unwrap_or_else(|| "Vault 元数据无效。".into()));
    }
    let root = PathBuf::from(&inspection.root_path);
    let reopening = {
        let mut workspace = state
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?;
        if let Some(existing) = workspace
            .vaults
            .iter_mut()
            .find(|vault| Path::new(&vault.root_path) == root)
        {
            if existing.mounted {
                return Ok(existing.clone());
            }
            existing.mounted = true;
            true
        } else {
            false
        }
    };
    if reopening {
        state.save_workspace()?;
        let vault_id = inspection
            .vault_id
            .ok_or_else(|| "重新挂载的 Vault 缺少身份。".to_string())?;
        let lock = state.vault_lock(&vault_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| "Vault 操作锁已失效。".to_string())?;
        return scan_vault_unlocked(state, &vault_id, &Uuid::new_v4().to_string())
            .map(|(vault, _)| vault);
    }
    validate_mount_path(state, &root)?;
    let manifest = if inspection.state == "new" {
        if !confirm_initialize {
            return Err("该文件夹需要经过确认才能初始化为 Vault。".into());
        }
        let name = inspection
            .name
            .ok_or_else(|| "无法确定 Vault 名称。".to_string())?;
        let manifest = VaultManifest {
            version: 1,
            id: Uuid::new_v4().to_string(),
            name,
            vault_type: requested_type.unwrap_or(VaultType::Personal),
            created_at: now(),
        };
        let internal = root.join(".moni");
        fs::create_dir_all(&internal).map_err(|error| format!("无法创建 .moni：{error}"))?;
        write_json(&internal.join("vault.json"), &manifest)?;
        connection(&root)?;
        manifest
    } else {
        read_json(&root.join(".moni").join("vault.json"))?
    };
    if let Some(existing) = {
        let workspace = state
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?;
        workspace
            .vaults
            .iter()
            .find(|vault| vault.id == manifest.id)
            .cloned()
    } {
        if Path::new(&existing.root_path) != root {
            if Path::new(&existing.root_path).exists() {
                return Err(format!("Vault 身份已经挂载在 {}。", existing.root_path));
            }
            return Err("Vault 根目录已经移动，请使用重新定位命令确认新位置。".into());
        }
    }
    let vault = Vault {
        id: manifest.id,
        name: manifest.name,
        vault_type: manifest.vault_type,
        description: root.to_string_lossy().to_string(),
        root_path: root.to_string_lossy().to_string(),
        mounted: true,
        availability: "busy".into(),
        tree_revision: 0,
        scan_errors: Vec::new(),
        nodes: Vec::new(),
    };
    {
        let mut workspace = state
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?;
        workspace.vaults.retain(|item| item.id != vault.id);
        workspace.vaults.push(vault.clone());
    }
    state.save_workspace()?;
    let lock = state.vault_lock(&vault.id)?;
    let _guard = lock
        .lock()
        .map_err(|_| "Vault 操作锁已失效。".to_string())?;
    scan_vault_unlocked(state, &vault.id, &Uuid::new_v4().to_string()).map(|(vault, _)| vault)
}

pub fn create_vault(
    state: &AppState,
    parent: &Path,
    name: &str,
    vault_type: VaultType,
) -> Result<Vault, String> {
    let parent = normalize_root(parent)?;
    let name = validate_name(name)?;
    let target = parent.join(&name);
    validate_mount_path(state, &target)?;
    if target.exists() {
        let mut entries =
            fs::read_dir(&target).map_err(|error| format!("无法读取目标目录：{error}"))?;
        if entries.next().is_some() {
            return Err("目标文件夹已经存在且不为空，请使用打开本地文件夹。".into());
        }
    } else {
        fs::create_dir(&target).map_err(|error| format!("无法创建 Vault 目录：{error}"))?;
    }
    open_vault_folder(state, &target, Some(vault_type), true)
}

pub fn set_team(state: &AppState, vault_id: &str) -> Result<Vault, String> {
    let root = vault_root(state, vault_id)?;
    let manifest_path = root.join(".moni").join("vault.json");
    let mut manifest: VaultManifest = read_json(&manifest_path)?;
    manifest.vault_type = VaultType::Team;
    write_json(&manifest_path, &manifest)?;
    let mut workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    let vault = workspace
        .vaults
        .iter_mut()
        .find(|vault| vault.id == vault_id)
        .ok_or_else(|| "找不到目标 Vault。".to_string())?;
    vault.vault_type = VaultType::Team;
    let result = vault.clone();
    drop(workspace);
    state.save_workspace()?;
    Ok(result)
}

pub fn close_vault(state: &AppState, vault_id: &str) -> Result<(), String> {
    state
        .watchers
        .lock()
        .map_err(|_| "文件监视器锁已失效。".to_string())?
        .remove(vault_id);
    let mut workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    let vault = workspace
        .vaults
        .iter_mut()
        .find(|vault| vault.id == vault_id)
        .ok_or_else(|| "找不到目标 Vault。".to_string())?;
    vault.mounted = false;
    drop(workspace);
    state.save_workspace()
}

pub fn remove_vault_mount(state: &AppState, vault_id: &str) -> Result<(), String> {
    let mut workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    let vault = workspace
        .vaults
        .iter()
        .find(|vault| vault.id == vault_id)
        .ok_or_else(|| "找不到目标 Vault。".to_string())?;
    if vault.mounted {
        return Err("请先关闭仓库，再移除挂载记录。".into());
    }
    workspace.vaults.retain(|vault| vault.id != vault_id);
    drop(workspace);
    state.save_workspace()
}

pub fn relocate_vault(state: &AppState, vault_id: &str, new_root: &Path) -> Result<Vault, String> {
    let inspection = inspect_vault_folder(new_root)?;
    if inspection.state != "valid" || inspection.vault_id.as_deref() != Some(vault_id) {
        return Err("新目录不属于同一个 Vault 身份。".into());
    }
    validate_mount_path(state, new_root)?;
    let mut workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    let vault = workspace
        .vaults
        .iter_mut()
        .find(|vault| vault.id == vault_id)
        .ok_or_else(|| "找不到目标 Vault。".to_string())?;
    if Path::new(&vault.root_path).exists() {
        return Err("原 Vault 根目录仍然可用，不能挂载重复身份。".into());
    }
    vault.root_path = inspection.root_path;
    vault.description = vault.root_path.clone();
    vault.mounted = true;
    vault.nodes.clear();
    vault.tree_revision = 0;
    drop(workspace);
    state.save_workspace()?;
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock
        .lock()
        .map_err(|_| "Vault 操作锁已失效。".to_string())?;
    scan_vault_unlocked(state, vault_id, &Uuid::new_v4().to_string()).map(|(vault, _)| vault)
}

pub fn vault_root(state: &AppState, vault_id: &str) -> Result<PathBuf, String> {
    let workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    let vault = workspace
        .vaults
        .iter()
        .find(|vault| vault.id == vault_id)
        .ok_or_else(|| "找不到目标 Vault。".to_string())?;
    if !vault.mounted {
        return Err("目标 Vault 尚未挂载。".into());
    }
    normalize_root(Path::new(&vault.root_path))
}

pub fn all_nodes(database: &Connection, vault_id: &str) -> Result<Vec<TreeNode>, String> {
    Ok(read_nodes(database, vault_id)?
        .into_iter()
        .map(|item| item.node)
        .collect())
}

pub fn node_by_id(
    database: &Connection,
    vault_id: &str,
    node_id: &str,
) -> Result<TreeNode, String> {
    let mut node = database
        .query_row(
            "SELECT * FROM nodes WHERE id = ?1",
            params![node_id],
            node_from_row,
        )
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "找不到要操作的文件或目录。".to_string())?;
    node.vault_id = vault_id.to_string();
    Ok(node)
}

pub fn operation_result(
    database: &Connection,
    operation_id: &str,
) -> Result<Option<NodeOperationResult>, String> {
    let source = database
        .query_row(
            "SELECT result_json FROM operations WHERE operation_id = ?1",
            params![operation_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    source
        .map(|value| {
            serde_json::from_str(&value).map_err(|error| format!("无法读取幂等操作结果：{error}"))
        })
        .transpose()
}

pub fn save_operation_result(
    database: &Connection,
    result: &NodeOperationResult,
) -> Result<(), String> {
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

pub fn check_tree_revision(
    state: &AppState,
    vault_id: &str,
    base_tree_revision: i64,
) -> Result<(), String> {
    let workspace = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?;
    let vault = workspace
        .vaults
        .iter()
        .find(|vault| vault.id == vault_id)
        .ok_or_else(|| "找不到目标 Vault。".to_string())?;
    if vault.tree_revision != base_tree_revision {
        return Err(format!(
            "目录树已经变化：期望修订 {base_tree_revision}，当前修订 {}。",
            vault.tree_revision
        ));
    }
    Ok(())
}

fn journal_path(root: &Path, operation_id: &str) -> PathBuf {
    root.join(".moni")
        .join("journals")
        .join(format!("{operation_id}.json"))
}

pub fn write_journal(root: &Path, journal: &JournalRecord) -> Result<(), String> {
    write_json(&journal_path(root, &journal.operation_id), journal)
}

fn apply_journal(
    database: &mut Connection,
    root: &Path,
    journal: &JournalRecord,
) -> Result<(), String> {
    let transaction = database.transaction().map_err(|error| error.to_string())?;
    match journal.kind.as_str() {
        "delete" => {
            let source = journal
                .source_path
                .as_ref()
                .ok_or_else(|| "删除事务缺少源路径。".to_string())?;
            transaction
                .execute(
                    "DELETE FROM nodes WHERE path = ?1 OR path LIKE ?2",
                    params![source, format!("{source}/%")],
                )
                .map_err(|error| error.to_string())?;
            if let Some(entry) = &journal.trash_entry {
                transaction
                    .execute(
                        "INSERT OR REPLACE INTO trash (id, original_path, deleted_at, node_json, storage_path) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![
                            entry.id,
                            entry.original_path,
                            entry.deleted_at,
                            serde_json::to_string(&entry.node).map_err(|error| error.to_string())?,
                            entry.storage_path
                        ],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        "rename" | "move" => {
            for identity in &journal.identities {
                transaction
                    .execute(
                        "UPDATE nodes SET path = ?1, name = ?2 WHERE id = ?3",
                        params![identity.path, identity.name, identity.id],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        "create" | "duplicate" | "restore" | "migrate" => {
            for identity in &journal.identities {
                transaction
                    .execute(
                        "INSERT OR IGNORE INTO nodes (id, path, name, kind, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![
                            identity.id,
                            identity.path,
                            identity.name,
                            kind_name(&identity.kind),
                            now(),
                            now()
                        ],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        _ => return Err(format!("未知事务类型：{}", journal.kind)),
    }
    if journal.kind == "restore" {
        if let Some(entry) = &journal.trash_entry {
            transaction
                .execute("DELETE FROM trash WHERE id = ?1", params![entry.id])
                .map_err(|error| error.to_string())?;
        }
    }
    transaction
        .commit()
        .map_err(|error| format!("无法恢复 Vault 事务：{error}"))?;
    fs::remove_file(journal_path(root, &journal.operation_id))
        .map_err(|error| format!("无法清理事务日志：{error}"))?;
    Ok(())
}

pub fn recover_journals(root: &Path) -> Result<(), String> {
    let directory = root.join(".moni").join("journals");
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
            if journal.phase == "prepared" {
                let file_committed = match journal.kind.as_str() {
                    "rename" | "move" | "delete" => !source_exists && target_exists,
                    _ => target_exists,
                };
                if !file_committed {
                    fs::remove_file(&path)
                        .map_err(|error| format!("无法清理未执行的事务日志：{error}"))?;
                    continue;
                }
            }
            let mut database = connection(root)?;
            apply_journal(&mut database, root, &journal)?;
        }
    }
    Ok(())
}

pub fn list_trash(root: &Path, vault_id: &str) -> Result<Vec<TrashEntry>, String> {
    let database = connection(root)?;
    let mut statement = database
        .prepare(
            "SELECT id, original_path, deleted_at, node_json, storage_path FROM trash ORDER BY deleted_at DESC",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut result = Vec::new();
    for row in rows {
        let (id, original_path, deleted_at, node_json, storage_path) =
            row.map_err(|error| error.to_string())?;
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

pub fn refresh_trash(state: &AppState) -> Result<(), String> {
    let vaults = state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?
        .vaults
        .clone();
    let mut entries = Vec::new();
    for vault in vaults {
        if Path::new(&vault.root_path)
            .join(".moni")
            .join("vault.json")
            .exists()
            && Path::new(&vault.root_path)
                .join(".moni/core.sqlite")
                .exists()
        {
            entries.extend(list_trash(Path::new(&vault.root_path), &vault.id)?);
        }
    }
    state
        .workspace
        .lock()
        .map_err(|_| "工作区锁已失效。".to_string())?
        .trash = entries;
    Ok(())
}

pub fn read_document(
    state: &AppState,
    vault_id: &str,
    document_id: &str,
) -> Result<DocumentSnapshot, String> {
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    let note = node_by_id(&database, vault_id, document_id)?;
    if note.kind != NodeKind::Note {
        return Err("目标不是 Markdown 笔记。".into());
    }
    let path = path_from_unix(&root, &note.path)?;
    ensure_within(&root, &path)?;
    let content = fs::read_to_string(&path)
        .map_err(|error| format!("无法读取笔记 {}：{error}", path.display()))?;
    Ok(DocumentSnapshot {
        updated_at: note.updated_at.clone(),
        revision: note.revision,
        note,
        content,
        operation_id: String::new(),
    })
}

pub fn save_document(
    state: &AppState,
    vault_id: &str,
    document_id: &str,
    content: &str,
    base_revision: i64,
    operation_id: &str,
) -> Result<DocumentSnapshot, String> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock
        .lock()
        .map_err(|_| "Vault 操作锁已失效。".to_string())?;
    let root = vault_root(state, vault_id)?;
    let mut database = connection(&root)?;
    let note = node_by_id(&database, vault_id, document_id)?;
    if let Some(existing) = database
        .query_row(
            "SELECT content FROM history WHERE document_id = ?1 AND operation_id = ?2",
            params![document_id, operation_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
    {
        let mut snapshot = read_document(state, vault_id, document_id)?;
        snapshot.content = existing;
        snapshot.operation_id = operation_id.into();
        return Ok(snapshot);
    }
    if note.kind != NodeKind::Note {
        return Err("目标不是 Markdown 笔记。".into());
    }
    if note.revision != base_revision {
        return Err(format!(
            "文档已经变化：期望修订 {base_revision}，当前修订 {}。",
            note.revision
        ));
    }
    let path = path_from_unix(&root, &note.path)?;
    ensure_within(&root, &path)?;
    let updated_at = now();
    atomic_write(&path, content.as_bytes())?;
    let revision = base_revision + 1;
    let hash = hex::encode(Sha256::digest(content.as_bytes()));
    let transaction = database.transaction().map_err(|error| error.to_string())?;
    transaction
        .execute(
            "UPDATE nodes SET revision = ?1, updated_at = ?2, content_hash = ?3 WHERE id = ?4",
            params![revision, updated_at, hash, document_id],
        )
        .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "INSERT INTO history (document_id, revision, content, updated_at, operation_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![document_id, revision, content, updated_at, operation_id],
        )
        .map_err(|error| error.to_string())?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交文档保存事务：{error}"))?;
    scan_vault_unlocked(state, vault_id, operation_id)?;
    read_document(state, vault_id, document_id).map(|mut snapshot| {
        snapshot.operation_id = operation_id.into();
        snapshot
    })
}

pub fn complete_node_operation(
    state: &AppState,
    vault_id: &str,
    operation_id: &str,
    selected_id: Option<String>,
    trash_entry: Option<TrashEntry>,
) -> Result<NodeOperationResult, String> {
    let (vault, changes) = scan_vault_unlocked(state, vault_id, operation_id)?;
    let result = NodeOperationResult {
        vault_id: vault_id.into(),
        changes,
        tree_revision: vault.tree_revision,
        operation_id: operation_id.into(),
        selected_id,
        trash_entry,
    };
    let database = connection(&vault_root(state, vault_id)?)?;
    save_operation_result(&database, &result)?;
    refresh_trash(state)?;
    Ok(result)
}

pub fn migrate_legacy_vault(
    state: &AppState,
    parent: &Path,
    legacy: LegacyMigrationVault,
) -> Result<Vault, String> {
    let parent = normalize_root(parent)?;
    let name = validate_name(&legacy.name)?;
    let target = parent.join(&name);
    let vault = if target.join(".moni").join("vault.json").exists() {
        let inspection = inspect_vault_folder(&target)?;
        if inspection.state != "valid" || inspection.name.as_deref() != Some(name.as_str()) {
            return Err("迁移目标已经包含另一个 Vault。".into());
        }
        open_vault_folder(state, &target, Some(legacy.vault_type.clone()), false)?
    } else {
        create_vault(state, &parent, &name, legacy.vault_type.clone())?
    };
    let root = PathBuf::from(&vault.root_path);
    for document in legacy.documents {
        let name = validate_name(&document.name)?;
        let mut relative = PathBuf::new();
        for part in &document.path {
            let part = validate_name(part)?;
            if part == ".moni" {
                return Err("迁移路径不能使用内部目录 .moni。".into());
            }
            relative.push(part);
        }
        if relative
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            != Some(name.clone())
        {
            relative.push(name);
        }
        let relative = format!("{}.md", path_to_unix(&relative)?);
        let target = path_from_unix(&root, &relative)?;
        ensure_within(&root, &target)?;
        if target.exists() {
            let existing = fs::read_to_string(&target)
                .map_err(|error| format!("无法验证迁移目标 {}：{error}", target.display()))?;
            if existing != document.content {
                return Err(format!("迁移目标已经存在且内容不同：{}", target.display()));
            }
            continue;
        }
        atomic_write(&target, document.content.as_bytes())?;
    }
    let lock = state.vault_lock(&vault.id)?;
    let _guard = lock
        .lock()
        .map_err(|_| "Vault 操作锁已失效。".to_string())?;
    scan_vault_unlocked(state, &vault.id, &Uuid::new_v4().to_string()).map(|(vault, _)| vault)
}
