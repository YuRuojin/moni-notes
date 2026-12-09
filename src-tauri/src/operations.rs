use crate::model::*;
use crate::storage::{
    atomic_write, ensure_within, path_from_unix, path_to_unix, validate_name, AppState,
};
use crate::sync::SyncOperation;
use crate::vault::{
    all_nodes, check_tree_revision, commit_journal, complete_node_operation, connection, copy_tree,
    discard_journal, full_node, move_entry, node_by_id, operation_result, read_flat, vault_root,
    write_journal,
};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

fn join_relative(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn parent_path(path: &str) -> String {
    path.rfind('/')
        .map(|index| path[..index].to_string())
        .unwrap_or_default()
}

fn ensure_available(
    nodes: &[TreeNode],
    parent: &str,
    file_name: &str,
    excluded_id: Option<&str>,
) -> CoreResult<()> {
    if nodes.iter().any(|node| {
        parent_path(&node.path) == parent
            && Some(node.id.as_str()) != excluded_id
            && Path::new(&node.path)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .eq_ignore_ascii_case(file_name)
    }) {
        return Err(format!("同一目录中已经存在名为「{file_name}」的内容。").into());
    }
    Ok(())
}

fn unique_copy_name(nodes: &[TreeNode], parent: &str, source: &TreeNode) -> String {
    let (stem, extension) = if source.kind == NodeKind::Asset {
        let path = Path::new(&source.name);
        (
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            path.extension()
                .map(|value| format!(".{}", value.to_string_lossy()))
                .unwrap_or_default(),
        )
    } else {
        (source.name.clone(), String::new())
    };
    let base = format!("{stem} 副本");
    let candidate = |index: Option<usize>| {
        let base_with_index = if let Some(index) = index {
            format!("{base} {index}")
        } else {
            base.clone()
        };
        format!("{base_with_index}{extension}")
    };
    let exists = |name: &str| {
        let file_name = if source.kind == NodeKind::Note {
            format!("{name}.md")
        } else {
            name.to_string()
        };
        nodes.iter().any(|node| {
            parent_path(&node.path) == parent
                && Path::new(&node.path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&file_name)
        })
    };
    if !exists(&candidate(None)) {
        return candidate(None);
    }
    let mut index = 2;
    loop {
        let name = candidate(Some(index));
        if !exists(&name) {
            return name;
        }
        index += 1;
    }
}

fn note_name(name: &str) -> CoreResult<String> {
    let trimmed = name.trim();
    let without_extension = if trimmed.to_ascii_lowercase().ends_with(".md") {
        &trimmed[..trimmed.len() - 3]
    } else {
        trimmed
    };
    validate_name(without_extension)
}

fn target_path(root: &Path, relative: &str) -> CoreResult<PathBuf> {
    let target = path_from_unix(root, relative)?;
    ensure_within(root, &target)?;
    Ok(target)
}

fn prepare(
    state: &AppState,
    vault_id: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<(PathBuf, rusqlite::Connection, Option<NodeOperationResult>)> {
    let root = vault_root(state, vault_id)?;
    let database = connection(&root)?;
    if let Some(result) = operation_result(&database, operation_id)? {
        return Ok((root, database, Some(result)));
    }
    check_tree_revision(&database, base_tree_revision)?;
    Ok((root, database, None))
}

fn journal(
    operation_id: &str,
    kind: &str,
    source_path: Option<String>,
    target_path: Option<String>,
    identities: Vec<NodeIdentity>,
    trash_entry: Option<TrashEntry>,
) -> JournalRecord {
    JournalRecord {
        operation_id: operation_id.into(),
        kind: kind.into(),
        source_path,
        target_path,
        identities,
        trash_entry,
        document_changes: Vec::new(),
        phase: "prepared".into(),
    }
}

/// 事务日志保护下的文件操作：文件阶段失败时清理日志，成功后标记为已提交。
fn guarded_file_operation(
    root: &Path,
    record: &JournalRecord,
    action: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
    write_journal(root, record)?;
    match action() {
        Ok(()) => commit_journal(root, record),
        Err(error) => {
            let rollback = (|| -> CoreResult<()> {
                for change in record.document_changes.iter().rev() {
                    let path = target_path(root, &change.path)?;
                    atomic_write(&path, change.before.as_bytes())?;
                }
                if let (Some(source), Some(target)) = (&record.source_path, &record.target_path) {
                    let source = target_path(root, source)?;
                    let target = target_path(root, target)?;
                    if target.exists() && !source.exists() {
                        move_entry(&target, &source)?;
                    }
                }
                Ok(())
            })();
            if let Err(rollback_error) = rollback {
                return Err(format!("{error}；事务回滚失败：{rollback_error}").into());
            }
            discard_journal(root, &record.operation_id)?;
            Err(error)
        }
    }
}

fn note_ids(identities: &[NodeIdentity]) -> Vec<&str> {
    identities
        .iter()
        .filter(|identity| identity.kind == NodeKind::Note)
        .map(|identity| identity.id.as_str())
        .collect()
}

pub fn create_note(
    state: &AppState,
    vault_id: &str,
    parent_id: Option<&str>,
    name: &str,
    initial_content: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let name = note_name(name)?;
    let nodes = all_nodes(&database, vault_id)?;
    let parent = parent_id
        .map(|id| node_by_id(&database, vault_id, id))
        .transpose()?;
    if parent
        .as_ref()
        .is_some_and(|node| node.kind != NodeKind::Folder)
    {
        return Err("只能在目录中新建笔记。".into());
    }
    let parent_path = parent
        .as_ref()
        .map(|node| node.path.clone())
        .unwrap_or_default();
    let file_name = format!("{name}.md");
    ensure_available(&nodes, &parent_path, &file_name, None)?;
    let relative = join_relative(&parent_path, &file_name);
    let target = target_path(&root, &relative)?;
    let id = Uuid::new_v4().to_string();
    let record = journal(
        operation_id,
        "create",
        None,
        Some(relative),
        vec![NodeIdentity {
            id: id.clone(),
            path: target_path_relative(&root, &target)?,
            name,
            kind: NodeKind::Note,
        }],
        None,
    );
    guarded_file_operation(&root, &record, || {
        atomic_write(&target, initial_content.as_bytes())
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        Some(id.clone()),
        None,
        &[id.as_str()],
        Vec::new(),
    )
}

pub fn create_folder(
    state: &AppState,
    vault_id: &str,
    parent_id: Option<&str>,
    name: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let name = validate_name(name)?;
    let nodes = all_nodes(&database, vault_id)?;
    let parent = parent_id
        .map(|id| node_by_id(&database, vault_id, id))
        .transpose()?;
    if parent
        .as_ref()
        .is_some_and(|node| node.kind != NodeKind::Folder)
    {
        return Err("只能在目录中新建目录。".into());
    }
    let parent_path = parent
        .as_ref()
        .map(|node| node.path.clone())
        .unwrap_or_default();
    ensure_available(&nodes, &parent_path, &name, None)?;
    let relative = join_relative(&parent_path, &name);
    let target = target_path(&root, &relative)?;
    let id = Uuid::new_v4().to_string();
    let record = journal(
        operation_id,
        "create",
        None,
        Some(relative),
        vec![NodeIdentity {
            id: id.clone(),
            path: target_path_relative(&root, &target)?,
            name,
            kind: NodeKind::Folder,
        }],
        None,
    );
    guarded_file_operation(&root, &record, || {
        fs::create_dir(&target)
            .map_err(|error| format!("无法创建目录 {}：{error}", target.display()).into())
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        Some(id),
        None,
        &[],
        Vec::new(),
    )
}

fn target_path_relative(root: &Path, target: &Path) -> CoreResult<String> {
    path_to_unix(
        target
            .strip_prefix(root)
            .map_err(|error| error.to_string())?,
    )
}

fn moved_identities(
    nodes: &[TreeNode],
    source: &TreeNode,
    target: &str,
    target_name: &str,
) -> Vec<NodeIdentity> {
    nodes
        .iter()
        .filter(|node| {
            node.path == source.path || node.path.starts_with(&format!("{}/", source.path))
        })
        .map(|node| {
            let suffix = &node.path[source.path.len()..];
            NodeIdentity {
                id: node.id.clone(),
                path: format!("{target}{suffix}"),
                name: if node.id == source.id {
                    target_name.to_string()
                } else {
                    node.name.clone()
                },
                kind: node.kind,
            }
        })
        .collect()
}

pub fn rename_node(
    state: &AppState,
    vault_id: &str,
    node_id: &str,
    name: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    rename_node_internal(
        state,
        vault_id,
        node_id,
        name,
        base_tree_revision,
        operation_id,
        false,
    )
}

pub fn rename_node_and_links(
    state: &AppState,
    vault_id: &str,
    node_id: &str,
    name: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    rename_node_internal(
        state,
        vault_id,
        node_id,
        name,
        base_tree_revision,
        operation_id,
        true,
    )
}

fn rename_node_internal(
    state: &AppState,
    vault_id: &str,
    node_id: &str,
    name: &str,
    base_tree_revision: i64,
    operation_id: &str,
    update_links: bool,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let source = node_by_id(&database, vault_id, node_id)?;
    let name = if source.kind == NodeKind::Note {
        note_name(name)?
    } else {
        validate_name(name)?
    };
    let parent = parent_path(&source.path);
    let nodes = all_nodes(&database, vault_id)?;
    let file_name = if source.kind == NodeKind::Note {
        format!("{name}.md")
    } else {
        name.clone()
    };
    ensure_available(&nodes, &parent, &file_name, Some(node_id))?;
    let relative = join_relative(&parent, &file_name);
    if relative == source.path {
        return complete_node_operation(
            state,
            vault_id,
            operation_id,
            Some(node_id.into()),
            None,
            &[],
            Vec::new(),
        );
    }
    let source_path = target_path(&root, &source.path)?;
    let target = target_path(&root, &relative)?;
    let identities = moved_identities(&nodes, &source, &relative, &name);
    let mut document_changes = Vec::new();
    if update_links && source.kind == NodeKind::Note {
        for note in nodes.iter().filter(|node| node.kind == NodeKind::Note) {
            let path = target_path(&root, &note.path)?;
            let before = fs::read_to_string(&path)?;
            let (after, _) = crate::markdown::rename_wiki_links(&before, &source.name, &name)?;
            if after != before {
                document_changes.push(crate::model::DocumentContentChange {
                    path: if note.id == source.id {
                        relative.clone()
                    } else {
                        note.path.clone()
                    },
                    before,
                    after,
                });
            }
        }
    }
    let mut record = journal(
        operation_id,
        "rename",
        Some(source.path),
        Some(relative),
        identities,
        None,
    );
    record.document_changes = document_changes;
    let puts = note_ids(&record.identities);
    guarded_file_operation(&root, &record, || {
        move_entry(&source_path, &target).map_err(|error| {
            CommandError::from(format!("无法重命名 {}：{error}", source_path.display()))
        })?;
        for change in &record.document_changes {
            atomic_write(&target_path(&root, &change.path)?, change.after.as_bytes())?;
        }
        Ok::<(), CommandError>(())
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        Some(node_id.into()),
        None,
        &puts,
        Vec::new(),
    )
}

pub fn move_node(
    state: &AppState,
    vault_id: &str,
    node_id: &str,
    target_folder_id: Option<&str>,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let source = node_by_id(&database, vault_id, node_id)?;
    let nodes = all_nodes(&database, vault_id)?;
    let target_folder = target_folder_id
        .map(|id| node_by_id(&database, vault_id, id))
        .transpose()?;
    if target_folder
        .as_ref()
        .is_some_and(|node| node.kind != NodeKind::Folder)
    {
        return Err("目标位置不是目录。".into());
    }
    if target_folder.as_ref().is_some_and(|target| {
        target.id == source.id || target.path.starts_with(&format!("{}/", source.path))
    }) {
        return Err("目录不能移动到自身或自己的子目录中。".into());
    }
    let parent = target_folder
        .as_ref()
        .map(|node| node.path.clone())
        .unwrap_or_default();
    if parent == parent_path(&source.path) {
        return complete_node_operation(
            state,
            vault_id,
            operation_id,
            Some(node_id.into()),
            None,
            &[],
            Vec::new(),
        );
    }
    let file_name = Path::new(&source.path)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    ensure_available(&nodes, &parent, &file_name, Some(node_id))?;
    let relative = join_relative(&parent, &file_name);
    let source_path = target_path(&root, &source.path)?;
    let target = target_path(&root, &relative)?;
    let identities = moved_identities(&nodes, &source, &relative, &source.name);
    let record = journal(
        operation_id,
        "move",
        Some(source.path),
        Some(relative),
        identities,
        None,
    );
    let puts = note_ids(&record.identities);
    guarded_file_operation(&root, &record, || {
        move_entry(&source_path, &target)
            .map_err(|error| format!("无法移动 {}：{error}", source_path.display()).into())
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        Some(node_id.into()),
        None,
        &puts,
        Vec::new(),
    )
}

fn duplicate_identities(
    nodes: &[TreeNode],
    source: &TreeNode,
    target: &str,
    target_name: &str,
) -> Vec<NodeIdentity> {
    nodes
        .iter()
        .filter(|node| {
            node.path == source.path || node.path.starts_with(&format!("{}/", source.path))
        })
        .map(|node| {
            let suffix = &node.path[source.path.len()..];
            NodeIdentity {
                id: Uuid::new_v4().to_string(),
                path: format!("{target}{suffix}"),
                name: if node.id == source.id {
                    target_name.to_string()
                } else {
                    node.name.clone()
                },
                kind: node.kind,
            }
        })
        .collect()
}

pub fn duplicate_node(
    state: &AppState,
    vault_id: &str,
    node_id: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let source = node_by_id(&database, vault_id, node_id)?;
    let nodes = all_nodes(&database, vault_id)?;
    let parent = parent_path(&source.path);
    let name = unique_copy_name(&nodes, &parent, &source);
    let file_name = if source.kind == NodeKind::Note {
        format!("{name}.md")
    } else {
        name.clone()
    };
    let relative = join_relative(&parent, &file_name);
    let source_path = target_path(&root, &source.path)?;
    let target = target_path(&root, &relative)?;
    let identities = duplicate_identities(&nodes, &source, &relative, &name);
    let selected_id = identities.first().map(|node| node.id.clone());
    let record = journal(
        operation_id,
        "duplicate",
        Some(source.path),
        Some(relative),
        identities,
        None,
    );
    let puts = note_ids(&record.identities);
    let staging = crate::vault::internal_path(&root)
        .join("staging")
        .join(crate::storage::safe_file_name(operation_id));
    if staging.exists() {
        fs::remove_dir_all(&staging).map_err(|error| format!("无法清理复制暂存目录：{error}"))?;
    }
    copy_tree(&source_path, &staging)?;
    guarded_file_operation(&root, &record, || {
        move_entry(&staging, &target)
            .map_err(|error| format!("无法提交副本 {}：{error}", target.display()).into())
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        selected_id,
        None,
        &puts,
        Vec::new(),
    )
}

pub fn delete_node(
    state: &AppState,
    vault_id: &str,
    node_id: &str,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let source = node_by_id(&database, vault_id, node_id)?;
    let source_full = full_node(&read_flat(&database, vault_id)?, node_id)?;
    let source_path = target_path(&root, &source.path)?;
    let trash_id = Uuid::new_v4().to_string();
    let storage_path = format!("{}/trash/{trash_id}", crate::vault::INTERNAL_DIRECTORY);
    let target = target_path(&root, &storage_path)?;
    let entry = TrashEntry {
        id: trash_id,
        vault_id: vault_id.into(),
        original_path: source.path.clone(),
        deleted_at: chrono::Utc::now().to_rfc3339(),
        node: source_full.clone(),
        storage_path: storage_path.clone(),
    };
    let removes = SyncOperation::removes_for_node(&source_full, vault_id, operation_id);
    let record = journal(
        operation_id,
        "delete",
        Some(source.path),
        Some(storage_path),
        Vec::new(),
        Some(entry),
    );
    guarded_file_operation(&root, &record, || {
        move_entry(&source_path, &target)
            .map_err(|error| format!("无法移入回收站 {}：{error}", source_path.display()).into())
    })?;
    let trash_entry = record.trash_entry.clone();
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        None,
        trash_entry,
        &[],
        removes,
    )
}

pub fn restore_trash(
    state: &AppState,
    vault_id: &str,
    trash_entry_id: &str,
    target_folder_id: Option<&str>,
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let entry = crate::vault::list_trash(&root, vault_id)?
        .into_iter()
        .find(|entry| entry.id == trash_entry_id)
        .ok_or_else(|| "找不到回收站条目。".to_string())?;
    let nodes = all_nodes(&database, vault_id)?;
    let target_folder = target_folder_id
        .map(|id| node_by_id(&database, vault_id, id))
        .transpose()?;
    if target_folder
        .as_ref()
        .is_some_and(|node| node.kind != NodeKind::Folder)
    {
        return Err("恢复目标不是目录。".into());
    }
    let parent = target_folder
        .as_ref()
        .map(|node| node.path.clone())
        .unwrap_or_default();
    let file_name = Path::new(&entry.node.path)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    ensure_available(&nodes, &parent, &file_name, None)?;
    let relative = join_relative(&parent, &file_name);
    let source_path = target_path(&root, &entry.storage_path)?;
    let target = target_path(&root, &relative)?;
    let identities = nodes_for_restore(&entry.node, &relative, &entry.node.name);
    let selected_id = record_selected(&entry);
    let record = journal(
        operation_id,
        "restore",
        Some(entry.storage_path.clone()),
        Some(relative),
        identities,
        Some(entry),
    );
    let puts = note_ids(&record.identities);
    guarded_file_operation(&root, &record, || {
        move_entry(&source_path, &target)
            .map_err(|error| format!("无法恢复 {}：{error}", source_path.display()).into())
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        selected_id,
        None,
        &puts,
        Vec::new(),
    )
}

fn record_selected(entry: &TrashEntry) -> Option<String> {
    Some(entry.node.id.clone())
}

fn nodes_for_restore(node: &TreeNode, target: &str, target_name: &str) -> Vec<NodeIdentity> {
    let mut result = vec![NodeIdentity {
        id: node.id.clone(),
        path: target.into(),
        name: target_name.into(),
        kind: node.kind,
    }];
    if let Some(children) = &node.children {
        for child in children {
            let child_file_name = Path::new(&child.path)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            result.extend(nodes_for_restore(
                child,
                &join_relative(target, &child_file_name),
                &child.name,
            ));
        }
    }
    result
}

pub fn import_asset(
    state: &AppState,
    vault_id: &str,
    note_id: &str,
    original_name: &str,
    data: &[u8],
    base_tree_revision: i64,
    operation_id: &str,
) -> CoreResult<NodeOperationResult> {
    let lock = state.vault_lock(vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效".to_string())?;
    let (root, database, existing) = prepare(state, vault_id, base_tree_revision, operation_id)?;
    if let Some(result) = existing {
        return Ok(result);
    }
    let note = node_by_id(&database, vault_id, note_id)?;
    if note.kind != NodeKind::Note {
        return Err("附件必须关联 Markdown 笔记。".into());
    }
    let original = Path::new(original_name);
    let raw_stem = original
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let safe_stem: String = raw_stem
        .chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
                )
            {
                '-'
            } else {
                character
            }
        })
        .collect();
    let safe_stem =
        validate_name(safe_stem.trim_matches([' ', '.'])).unwrap_or_else(|_| "粘贴资源".into());
    let extension = original
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    let hash = &hex::encode(Sha256::digest(data))[..12];
    let file_name = format!(
        "{}-{}-{}{}",
        safe_stem,
        chrono::Utc::now().format("%Y%m%d%H%M%S"),
        hash,
        extension
    );
    let folder_name = format!("{}.assets", note.name);
    let parent = parent_path(&note.path);
    let folder_path = join_relative(&parent, &folder_name);
    let nodes = all_nodes(&database, vault_id)?;
    let mut identities = Vec::new();
    if !nodes.iter().any(|node| node.path == folder_path) {
        identities.push(NodeIdentity {
            id: Uuid::new_v4().to_string(),
            path: folder_path.clone(),
            name: folder_name,
            kind: NodeKind::Folder,
        });
    }
    ensure_available(&nodes, &folder_path, &file_name, None)?;
    let relative = join_relative(&folder_path, &file_name);
    let asset_id = Uuid::new_v4().to_string();
    identities.push(NodeIdentity {
        id: asset_id.clone(),
        path: relative.clone(),
        name: file_name,
        kind: NodeKind::Asset,
    });
    let target = target_path(&root, &relative)?;
    let record = journal(
        operation_id,
        "create",
        None,
        Some(relative),
        identities,
        None,
    );
    let folder = target_path(&root, &folder_path)?;
    guarded_file_operation(&root, &record, || {
        fs::create_dir_all(&folder).map_err(|error| {
            CommandError::from(format!("无法创建附件目录 {}：{error}", folder.display()))
        })?;
        atomic_write(&target, data)
    })?;
    complete_node_operation(
        state,
        vault_id,
        operation_id,
        Some(asset_id),
        None,
        &[],
        Vec::new(),
    )
}
