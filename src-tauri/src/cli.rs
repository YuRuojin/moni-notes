use crate::model::*;
use crate::storage::{atomic_write, normalize_root, AppState};
use crate::{operations, search, sync, sync_server, vault};
use atomicwrites::{AtomicFile, OverwriteBehavior};
use rusqlite::{params, Connection};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;
use walkdir::WalkDir;

fn copy_directory(source: &Path, target: &Path) -> Result<(), String> {
    for entry in WalkDir::new(source).follow_links(false) {
        let entry = entry.map_err(|error| format!("无法扫描移动内容：{error}"))?;
        let destination = target.join(
            entry
                .path()
                .strip_prefix(source)
                .map_err(|error| error.to_string())?,
        );
        if entry.file_type().is_dir() {
            fs::create_dir_all(&destination).map_err(|error| error.to_string())?;
            continue;
        }
        // SQLite 的 WAL 与共享内存文件在连接关闭时删除；列举之后才完成删除的文件不需要复制
        let name = entry.file_name().to_string_lossy();
        let transient = name.ends_with("-wal") || name.ends_with("-shm");
        match fs::copy(entry.path(), &destination) {
            Ok(_) => {}
            Err(error) if transient && error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!("无法复制 {}：{error}", entry.path().display()));
            }
        }
    }
    Ok(())
}

/// 复制一个刚刚关闭的仓库目录。文件监视器停止之后，正在进行的后台扫描可能仍然打开着数据库文件；
/// 复制期间持有这个仓库的操作锁：正在进行的扫描结束之后才开始复制，复制期间也不会开始新的扫描。
fn copy_closed_vault(
    state: &AppState,
    vault_id: &str,
    source: &Path,
    target: &Path,
) -> Result<(), String> {
    let lock = state.vault_lock(vault_id).map_err(|error| error.message)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    copy_directory(source, target)
}

fn selected(result: &NodeOperationResult) -> Result<String, String> {
    result
        .selected_id
        .clone()
        .ok_or_else(|| "操作目标节点缺失。".to_string())
}

fn verify(condition: bool, message: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.to_string())
    }
}

/// 目录中全部文件的路径、大小与修改时间，用于比较一次操作前后目录是否被修改。
fn directory_state(roots: &[PathBuf]) -> Result<Vec<(PathBuf, u64, Duration)>, String> {
    let mut entries = Vec::new();
    for root in roots {
        for entry in WalkDir::new(root).follow_links(false) {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.file_type().is_file() {
                continue;
            }
            let metadata = entry.metadata().map_err(|error| error.to_string())?;
            let modified = metadata
                .modified()
                .map_err(|error| error.to_string())?
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|error| error.to_string())?;
            entries.push((entry.path().to_path_buf(), metadata.len(), modified));
        }
    }
    entries.sort();
    Ok(entries)
}

/// 断言操作以指定的错误码失败，并返回错误供继续检查。
fn expect_code<T>(
    result: CoreResult<T>,
    code: &str,
    message: &str,
) -> Result<CommandError, String> {
    match result {
        Err(error) => {
            verify(error.code == code, message)?;
            Ok(error)
        }
        Ok(_) => Err(message.to_string()),
    }
}

fn folder(name: &str, id: &str, children: Vec<TreeNode>) -> TreeNode {
    TreeNode {
        id: id.into(),
        vault_id: String::new(),
        name: name.into(),
        kind: NodeKind::Folder,
        path: name.into(),
        created_at: "2026-12-01T00:00:00.000Z".into(),
        updated_at: "2026-12-01T00:00:00.000Z".into(),
        revision: 0,
        initial_content: None,
        media_type: None,
        size: None,
        children: Some(children),
    }
}

fn note(name: &str, id: &str, path: String) -> TreeNode {
    TreeNode {
        id: id.into(),
        vault_id: String::new(),
        name: name.into(),
        kind: NodeKind::Note,
        path,
        created_at: "2026-12-01T00:00:00.000Z".into(),
        updated_at: "2026-12-01T00:00:00.000Z".into(),
        revision: 2,
        initial_content: None,
        media_type: None,
        size: None,
        children: None,
    }
}

fn collect_notes(nodes: &[TreeNode], output: &mut Vec<TreeNode>) {
    for node in nodes {
        if node.kind == NodeKind::Note {
            output.push(node.clone());
        }
        if let Some(children) = &node.children {
            collect_notes(children, output);
        }
    }
}

fn has_path(nodes: &[TreeNode], prefix: &str) -> bool {
    fn visit(nodes: &[TreeNode], prefix: &str) -> bool {
        nodes.iter().any(|node| {
            node.path.starts_with(prefix)
                || node
                    .children
                    .as_ref()
                    .is_some_and(|children| visit(children, prefix))
        })
    }
    visit(nodes, prefix)
}

/// 版本 2 的多仓库工作区转换为最近列表与单仓库会话。
/// 全部仓库进入最近列表，最后使用的仓库成为活动仓库，磁盘文件与仓库身份保持不变。
fn verify_session_upgrade(run_dir: &Path) -> Result<(), String> {
    let real_root = run_dir.join("升级仓库");
    fs::create_dir_all(real_root.join(".moninote")).map_err(|error| error.to_string())?;
    fs::write(real_root.join("旧笔记.md"), "# 旧正文").map_err(|error| error.to_string())?;
    atomic_write(
        &real_root.join(".moninote").join("vault.json"),
        r#"{"version":1,"id":"vault-a","name":"升级仓库","type":"personal","createdAt":"2026-12-01T00:00:00.000Z"}"#.as_bytes(),
    )
    ?;
    vault::connection(&real_root).map_err(|error| error.message)?;
    let config = run_dir.join("config-v2");
    fs::create_dir_all(&config).map_err(|error| error.to_string())?;
    let legacy = serde_json::json!({
        "version": 2,
        "vaults": [
            {
                "id": "vault-a", "name": "升级仓库", "type": "personal", "description": "",
                "rootPath": real_root.to_string_lossy(), "mounted": true,
                "availability": "available", "treeRevision": 3, "scanErrors": [],
                "nodes": [ folder("目录一", "f1", vec![note("笔记", "n1", "目录一/笔记.md".into())]) ]
            },
            {
                "id": "vault-b", "name": "缺失仓库", "type": "team", "description": "",
                "rootPath": run_dir.join("missing-b").to_string_lossy(), "mounted": false,
                "availability": "missing", "treeRevision": 0, "scanErrors": [],
                "nodes": [ folder("目录二", "f2", vec![]) ]
            }
        ],
        "preferences": {
            "expandedIds": ["group:personal", "vault:vault-a", "f1", "f2"],
            "selectedId": "n1", "selectedVaultId": "vault-a", "openDocumentId": "n1",
            "sidebarVisible": false, "sortMode": "name-asc", "autoReveal": true
        }
    });
    atomic_write(
        &config.join("workspace.json"),
        serde_json::to_vec_pretty(&legacy).unwrap().as_slice(),
    )?;
    let state = AppState::new(config.clone())?;
    verify(
        state.boot_failures().is_empty(),
        "设备会话迁移报告了启动失败",
    )?;
    let session = state.session().map_err(|error| error.message)?;
    verify(session.version == SESSION_VERSION, "设备会话版本不正确")?;
    verify(
        session.recent_vaults.len() == 2,
        "迁移后最近列表没有保留全部仓库",
    )?;
    verify(
        session.last_active_vault_id.as_deref() == Some("vault-a"),
        "最后使用的仓库没有成为活动仓库",
    )?;
    verify(
        session
            .window_vaults
            .get("main")
            .and_then(|value| value.as_deref())
            == Some("vault-a"),
        "活动窗口没有指向活动仓库",
    )?;
    let active_ui = session
        .vault_sessions
        .get("vault-a")
        .ok_or("活动仓库缺少界面会话")?;
    verify(
        active_ui.expanded_ids == vec!["f1".to_string()],
        "活动仓库的目录展开状态没有按仓库拆分",
    )?;
    verify(
        active_ui.selected_id.as_deref() == Some("n1")
            && active_ui.open_document_id.as_deref() == Some("n1"),
        "活动仓库的打开文档没有保留",
    )?;
    verify(
        active_ui.open_tabs == vec!["n1".to_string()],
        "打开文档没有转换为标签页",
    )?;
    verify(
        !active_ui.sidebar_visible && active_ui.sort_mode == "name-asc",
        "窗口偏好没有保留",
    )?;
    let other_ui = session
        .vault_sessions
        .get("vault-b")
        .ok_or("其他仓库缺少独立界面会话")?;
    verify(
        other_ui.expanded_ids == vec!["f2".to_string()] && other_ui.open_document_id.is_none(),
        "其他仓库的界面状态被当前仓库状态污染",
    )?;
    verify(
        session
            .recent_vaults
            .iter()
            .any(|record| record.id == "vault-b"),
        "未挂载的仓库没有进入最近列表",
    )?;
    let backup: Vec<_> = fs::read_dir(&config)
        .map_err(|error| error.to_string())?
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("workspace.v2-")
        })
        .collect();
    verify(backup.len() == 1, "旧版工作区文件没有保留为备份")?;
    verify(
        config.join("session.json").exists() && !config.join("workspace.json").exists(),
        "设备会话没有写入新文件",
    )?;
    verify(
        fs::read_to_string(real_root.join("旧笔记.md")).map_err(|error| error.to_string())?
            == "# 旧正文",
        "升级改变了仓库文件",
    )?;
    let manifest: serde_json::Value =
        crate::storage::read_json(&real_root.join(".moninote").join("vault.json"))
            .map_err(|error| error.message)?;
    verify(manifest["id"] == "vault-a", "升级改变了仓库身份")?;
    let reopened = AppState::new(config)?;
    let session_again = reopened.session().map_err(|error| error.message)?;
    verify(
        session_again.recent_vaults.len() == 2
            && session_again.last_active_vault_id.as_deref() == Some("vault-a"),
        "重复启动没有稳定读取迁移后的会话",
    )?;
    let reopened = Arc::new(reopened);
    vault::scan_and_emit(&reopened, "vault-a", Some("upgrade-scan"))
        .map_err(|error| error.message)?;
    let active =
        vault::activate_vault(&reopened, "main", "vault-a").map_err(|error| error.message)?;
    let names: Vec<&str> = active
        .vault
        .nodes
        .iter()
        .map(|node| node.name.as_str())
        .collect();
    verify(
        names == ["旧笔记"],
        &format!("升级后的仓库不能从自己的快照恢复：{names:?}"),
    )?;
    Ok(())
}

fn server_scalar(database: &Connection, sql: &str, vault_id: &str) -> Result<i64, String> {
    database
        .query_row(sql, rusqlite::params![vault_id], |row| row.get(0))
        .map_err(|error| error.to_string())
}

/// 两台设备通过真实 WebSocket 服务同步同一仓库；切换离开的仓库继续后台同步；
/// 认证失效、暂停与仅本地互不影响。
fn verify_sync(run_dir: &Path) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    runtime.block_on(async {
        let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);
        let (address, serve) = sync_server::bind(
            sync_server::ServerConfig {
                listen: "127.0.0.1:0".parse().unwrap(),
                data_dir: run_dir.join("server-data"),
                bootstrap_token: "pair-code".into(),
            },
            shutdown_rx,
        )
        .await
        .map_err(|error| error.message)?;
        let server = tokio::spawn(serve);
        let server_database = Connection::open(run_dir.join("server-data").join("sync.sqlite"))
            .map_err(|error| error.to_string())?;

        let state_a = Arc::new(AppState::new(run_dir.join("device-a-config"))?);
        let state_b = Arc::new(AppState::new(run_dir.join("device-b-config"))?);
        fs::create_dir_all(run_dir.join("设备A")).map_err(|error| error.to_string())?;
        fs::create_dir_all(run_dir.join("设备B")).map_err(|error| error.to_string())?;
        let vault_a = vault::create_vault(
            &state_a,
            "main",
            &run_dir.join("设备A"),
            "知识库",
            VaultType::Team,
            false,
        )
        .map_err(|error| error.message)?;
        let root_a = PathBuf::from(&vault_a.vault.root_path);
        let root_b = run_dir.join("设备B").join("知识库");
        fs::create_dir_all(root_b.join(".moninote")).map_err(|error| error.to_string())?;
        fs::copy(
            root_a.join(".moninote").join("vault.json"),
            root_b.join(".moninote").join("vault.json"),
        )
        .map_err(|error| error.to_string())?;
        vault::connection(&root_b).map_err(|error| error.message)?;
        let opened_b = vault::open_vault_folder(&state_b, "main", &root_b, None, false)
            .map_err(|error| error.message)?;
        let vault_id = vault_a.vault.id.clone();
        verify(
            opened_b.active.vault.id == vault_id,
            "两台设备没有打开同一个仓库身份",
        )?;

        let url = format!("ws://{address}/sync");
        let configure =
            |state: &Arc<AppState>, vault_id: &str, device: &str| -> Result<SyncState, String> {
                let session = state.session().map_err(|error| error.message)?;
                let record = session.record(vault_id).cloned().ok_or("找不到仓库记录")?;
                let root = vault::vault_root(state, vault_id).map_err(|error| error.message)?;
                let mut profile = sync::load_profile(state, &root, &record, true)
                    .map_err(|error| error.message)?;
                profile.mode = SyncMode::TeamServer;
                profile.server_url = url.clone();
                profile.require_tls = false;
                profile.team_id = "team-1".into();
                profile.token = "pair-code".into();
                profile.device_name = device.into();
                sync::save_profile(state, vault_id, profile).map_err(|error| error.message)
            };
        let created = operations::create_note(
            &state_a,
            &vault_id,
            None,
            "共享",
            "初稿",
            0,
            "create-shared",
        )
        .map_err(|error| error.message)?;
        let shared_id = selected(&created)?;
        let draft = operations::create_note(
            &state_a,
            &vault_id,
            None,
            "草稿",
            "草稿一",
            created.tree_revision,
            "create-draft",
        )
        .map_err(|error| error.message)?;
        let draft_id = selected(&draft)?;
        configure(&state_a, &vault_id, "设备A")?;
        configure(&state_b, &vault_id, "设备B")?;
        verify(
            server_scalar(
                &server_database,
                "SELECT count(*) FROM changes WHERE vault_id = ?1",
                &vault_id,
            )? == 0,
            "服务器在同步前就有数据",
        )?;

        sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(
            server_scalar(
                &server_database,
                "SELECT count(*) FROM changes WHERE vault_id = ?1",
                &vault_id,
            )? == 2,
            "设备A的基线没有送达服务器",
        )?;
        sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(
            fs::read_to_string(root_b.join("共享.md")).map_err(|error| error.to_string())?
                == "初稿",
            "设备B没有通过真实 WebSocket 收到文档",
        )?;

        let other = vault::create_vault(
            &state_a,
            "main",
            &run_dir.join("设备A"),
            "无权访问",
            VaultType::Team,
            false,
        )
        .map_err(|error| error.message)?;
        configure(&state_a, &other.vault.id, "设备A-越权")?;
        let other_root =
            vault::vault_root(&state_a, &other.vault.id).map_err(|error| error.message)?;
        let other_record = state_a
            .session()
            .map_err(|error| error.message)?
            .record(&other.vault.id)
            .cloned()
            .ok_or("找不到越权验收仓库")?;
        let mut other_profile = sync::load_profile(&state_a, &other_root, &other_record, false)
            .map_err(|error| error.message)?;
        let authorized_record = state_a
            .session()
            .map_err(|error| error.message)?
            .record(&vault_id)
            .cloned()
            .ok_or("找不到已授权仓库")?;
        let authorized_profile = sync::load_profile(&state_a, &root_a, &authorized_record, false)
            .map_err(|error| error.message)?;
        other_profile.device_id = authorized_profile.device_id;
        sync::save_profile(&state_a, &other.vault.id, other_profile)
            .map_err(|error| error.message)?;
        let cross_vault = sync::run_connection(&state_a, &other.vault.id, false)
            .await
            .expect_err("已配对设备可以访问其他仓库");
        verify(
            cross_vault.status == SyncStatus::AuthFailed,
            "跨仓库设备访问没有映射为认证拒绝",
        )?;
        vault::close_vault(&state_a, "main", &other.vault.id).map_err(|error| error.message)?;

        let snapshot =
            vault::read_document(&state_a, &vault_id, &shared_id).map_err(|error| error.message)?;
        vault::save_document(
            &state_a,
            &vault_id,
            &shared_id,
            "设备A的修改",
            snapshot.revision,
            "save-a1",
        )
        .map_err(|error| error.message)?;
        let pending_a = vault::connection(&root_a).map_err(|error| error.to_string())?;
        let pending_operations = sync::pending_operations(&pending_a, Some(&shared_id), 10)
            .map_err(|error| error.message)?;
        verify(
            pending_operations.len() == 1 && !pending_operations[0].updates.is_empty(),
            "正文保存没有生成待发送的 CRDT 增量更新",
        )?;
        drop(pending_a);
        sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        let server_content = server_database
            .query_row(
                "SELECT content FROM documents WHERE vault_id = ?1 AND document_id = ?2",
                params![&vault_id, &shared_id],
                |row| row.get::<_, String>(0),
            )
            .map_err(|error| error.to_string())?;
        verify(
            server_content == "设备A的修改",
            "服务器没有物化最新 CRDT 正文",
        )?;
        sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(
            fs::read_to_string(root_b.join("共享.md")).map_err(|error| error.to_string())?
                == "设备A的修改",
            "文档修改没有同步到设备B",
        )?;
        verify(
            vault::read_document(&state_b, &vault_id, &shared_id)
                .map_err(|error| error.message)?
                .revision
                == 1,
            "设备B的修订没有跟随服务器",
        )?;

        // 远端重命名与删除走真实的文件事务
        let renamed = operations::rename_node(
            &state_a,
            &vault_id,
            &shared_id,
            "共享新名",
            vault::tree_revision(&state_a, &vault_id).map_err(|error| error.message)?,
            "rename-shared",
        )
        .map_err(|error| error.message)?;
        verify(!renamed.changes.is_empty(), "重命名没有产生目录事件")?;
        sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(
            root_b.join("共享新名.md").exists() && !root_b.join("共享.md").exists(),
            "设备B没有应用远端重命名",
        )?;
        // 设备拉取到自己已经发送并被服务器确认的操作时直接跳过：较早的修订不会与本地较新的修订比较出冲突
        let database_a = vault::connection(&root_a).map_err(|error| error.message)?;
        verify(
            sync::conflict_count(&database_a)? == 0,
            "设备拉取到自己发送的操作时产生了冲突",
        )?;
        drop(database_a);

        // 并发正文修改：双方增量更新由服务器合并，设备收敛且不需要正文冲突
        let revision_a = vault::read_document(&state_a, &vault_id, &shared_id)
            .map_err(|error| error.message)?
            .revision;
        let revision_b = vault::read_document(&state_b, &vault_id, &shared_id)
            .map_err(|error| error.message)?
            .revision;
        vault::save_document(
            &state_a,
            &vault_id,
            &shared_id,
            "设备A的修改\nA离线增加",
            revision_a,
            "save-a2",
        )
        .map_err(|error| error.message)?;
        sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        vault::save_document(
            &state_b,
            &vault_id,
            &shared_id,
            "设备A的修改\nB离线增加",
            revision_b,
            "save-b2",
        )
        .map_err(|error| error.message)?;
        let outcome_b = sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        // 并发修改通过 CRDT 合并，两台设备最终得到相同正文
        verify(
            outcome_b.conflicts == 0 && outcome_b.pushed == 1,
            "并发正文更新没有正常送达服务器",
        )?;
        verify(
            fs::read_to_string(root_b.join("共享新名.md"))
                .map_err(|error| error.to_string())?
                .contains("B离线增加"),
            "CRDT 合并丢失了设备B的修改",
        )?;
        let database_b = vault::connection(&root_b).map_err(|error| error.message)?;
        verify(
            sync::conflict_count(&database_b)? == 0,
            "并发正文更新被错误记录为冲突",
        )?;
        drop(database_b);
        sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        let content_a =
            fs::read_to_string(root_a.join("共享新名.md")).map_err(|error| error.to_string())?;
        let content_b =
            fs::read_to_string(root_b.join("共享新名.md")).map_err(|error| error.to_string())?;
        verify(
            content_a == content_b
                && content_a.contains("A离线增加")
                && content_a.contains("B离线增加"),
            "两台设备的并发正文没有收敛，或设备A的修改丢失",
        )?;

        // 切换离开后，后台调度器继续推送外部修改
        vault::close_vault(&state_a, "main", &vault_id).map_err(|error| error.message)?;
        verify(
            !state_a
                .session()
                .map_err(|error| error.message)?
                .is_active(&vault_id),
            "关闭后仓库仍然是窗口的活动仓库",
        )?;
        atomic_write(&root_a.join("草稿.md"), "外部编辑器的内容".as_bytes())?;
        let scheduler = sync::Scheduler::new(state_a.clone(), Duration::from_millis(20));
        let passes = scheduler.evaluate().await;
        verify(passes == 1, "非活动仓库没有执行后台增量同步")?;
        sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(
            fs::read_to_string(root_b.join("草稿.md")).map_err(|error| error.to_string())?
                == "外部编辑器的内容",
            "切换后仓库的后台同步没有继续",
        )?;

        // 远端删除
        vault::activate_vault(&state_a, "main", &vault_id).map_err(|error| error.message)?;
        let deleted = operations::delete_node(
            &state_a,
            &vault_id,
            &draft_id,
            vault::tree_revision(&state_a, &vault_id).map_err(|error| error.message)?,
            "delete-draft",
        )
        .map_err(|error| error.message)?;
        verify(deleted.trash_entry.is_some(), "删除没有生成回收站记录")?;
        sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        sync::run_connection(&state_b, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(!root_b.join("草稿.md").exists(), "设备B没有应用远端删除")?;
        verify(
            vault::list_trash(&root_b, &vault_id)
                .map_err(|error| error.message)?
                .len()
                == 1,
            "远端删除没有进入设备B的回收站",
        )?;

        // 认证失效的仓库不阻塞其他仓库
        let revoked = vault::create_vault(
            &state_a,
            "main",
            &run_dir.join("设备A"),
            "被撤销的仓库",
            VaultType::Personal,
            false,
        )
        .map_err(|error| error.message)?;
        configure(&state_a, &revoked.vault.id, "设备A-撤销")?;
        sync::run_connection(&state_a, &revoked.vault.id, false)
            .await
            .map_err(|error| error.message)?;
        let session = state_a.session().map_err(|error| error.message)?;
        let record = session
            .record(&revoked.vault.id)
            .cloned()
            .ok_or("找不到仓库记录")?;
        let root = vault::vault_root(&state_a, &revoked.vault.id).map_err(|error| error.message)?;
        let profile =
            sync::load_profile(&state_a, &root, &record, false).map_err(|error| error.message)?;
        sync_server::revoke_device(&run_dir.join("server-data"), &profile.device_id)
            .map_err(|error| error.message)?;
        vault::close_vault(&state_a, "main", &revoked.vault.id).map_err(|error| error.message)?;
        vault::close_vault(&state_a, "main", &vault_id).map_err(|error| error.message)?;
        let failure = sync::run_connection(&state_a, &revoked.vault.id, false)
            .await
            .expect_err("被撤销的设备仍然可以同步");
        verify(
            failure.status == SyncStatus::AuthFailed,
            &format!(
                "认证失效没有映射为对应的同步状态：{:?}（{}）",
                failure.status, failure.message
            ),
        )?;
        vault::activate_vault(&state_a, "main", &vault_id).map_err(|error| error.message)?;
        let revision = vault::read_document(&state_a, &vault_id, &shared_id)
            .map_err(|error| error.message)?
            .revision;
        vault::save_document(
            &state_a,
            &vault_id,
            &shared_id,
            "设备A的修改\nB离线增加",
            revision,
            "resolve-conflict",
        )
        .map_err(|error| error.message)?;
        let outcome = sync::run_connection(&state_a, &vault_id, false)
            .await
            .map_err(|error| error.message)?;
        verify(outcome.pushed >= 1, "其他仓库认证失效阻塞了团队仓库的同步")?;
        let auth_state = sync::state_for(&state_a, &revoked.vault.id, &profile, &root)
            .map_err(|error| error.message)?;
        verify(
            auth_state.status == SyncStatus::AuthFailed,
            "认证失效状态没有发布给界面",
        )?;

        // 暂停同步：保留待发送内容，不建立连接
        let paused_profile = SyncProfile {
            paused: true,
            ..sync::load_profile(&state_a, &root, &record, false).map_err(|error| error.message)?
        };
        sync::save_profile(&state_a, &revoked.vault.id, paused_profile.clone())
            .map_err(|error| error.message)?;
        let paused_root =
            vault::vault_root(&state_a, &revoked.vault.id).map_err(|error| error.message)?;
        let paused_state =
            sync::state_for(&state_a, &revoked.vault.id, &paused_profile, &paused_root)
                .map_err(|error| error.message)?;
        verify(
            paused_state.status == SyncStatus::Paused,
            "暂停状态没有生效",
        )?;
        let paused_outcome = sync::run_connection(&state_a, &revoked.vault.id, false)
            .await
            .map_err(|error| error.message)?;
        verify(paused_outcome.pushed == 0, "暂停的仓库仍然发送了数据")?;

        // 仅本地的仓库不建立网络任务
        let local = vault::create_vault(
            &state_a,
            "main",
            &run_dir.join("设备A"),
            "仅本地",
            VaultType::Personal,
            false,
        )
        .map_err(|error| error.message)?;
        operations::create_note(
            &state_a,
            &local.vault.id,
            None,
            "本地笔记",
            "本地正文",
            0,
            "create-local",
        )
        .map_err(|error| error.message)?;
        let local_outcome = sync::run_connection(&state_a, &local.vault.id, false)
            .await
            .map_err(|error| error.message)?;
        verify(
            local_outcome.pushed == 0 && local_outcome.pulled == 0,
            "仅本地的仓库建立了网络任务",
        )?;
        verify(
            server_scalar(
                &server_database,
                "SELECT count(*) FROM changes WHERE vault_id = ?1",
                &local.vault.id,
            )? == 0,
            "服务器收到了仅本地仓库的数据",
        )?;
        let local_database =
            vault::connection(Path::new(&local.vault.root_path)).map_err(|error| error.message)?;
        verify(
            sync::pending_count(&local_database)? == 0,
            "仅本地的仓库写入了发送队列",
        )?;

        shutdown.send(true).map_err(|error| error.to_string())?;
        server.await.map_err(|error| error.to_string())?;
        drop(server_database);
        vault::close_all(&state_a)?;
        vault::close_all(&state_b)?;
        Ok(())
    })
}

fn verify_onboarding_and_open(run_dir: &Path, state: &Arc<AppState>) -> Result<(), String> {
    let guided = vault::create_vault(
        state,
        "main",
        run_dir,
        "新手仓库",
        VaultType::Personal,
        true,
    )
    .map_err(|error| error.message)?;
    let root = PathBuf::from(&guided.vault.root_path);
    let expected = [
        "欢迎来到苗圃.md",
        "阅读角落/阅读清单.md",
        "阅读角落/每日一页.md",
        "项目手记/Moni Notes.md",
        "项目手记/Markdown 小指南.md",
    ];
    let mut notes = Vec::new();
    collect_notes(&guided.vault.nodes, &mut notes);
    verify(notes.len() == expected.len(), "新手内容的文档数量不正确")?;
    for path in expected {
        verify(root.join(path).is_file(), "新手内容没有写入真实目录")?;
        let source = ONBOARDING_SOURCE
            .iter()
            .find(|(relative, _)| *relative == path)
            .ok_or("新手内容清单不一致")?
            .1;
        verify(
            fs::read_to_string(root.join(path)).map_err(|error| error.to_string())? == source,
            "新手内容与写入校验的结果不一致",
        )?;
    }
    for item in &notes {
        verify(Uuid::parse_str(&item.id).is_ok(), "新手文档没有真实 UUID")?;
        verify(
            vault::find_node(
                &vault::connection(&root).map_err(|error| error.message)?,
                &guided.vault.id,
                &item.id,
            )
            .map_err(|error| error.message)?
            .is_some(),
            "新手文档没有进入 .moninote 元数据",
        )?;
    }
    verify(
        root.join(".moninote").join("core.sqlite").is_file(),
        "新手仓库没有 .moninote 元数据",
    )?;

    let plain = run_dir.join("普通文件夹");
    fs::create_dir_all(plain.join("附件目录")).map_err(|error| error.to_string())?;
    fs::create_dir_all(plain.join(".obsidian")).map_err(|error| error.to_string())?;
    fs::write(plain.join(".obsidian").join("workspace.json"), "{}")
        .map_err(|error| error.to_string())?;
    fs::write(plain.join("已有笔记.md"), "# 已有正文").map_err(|error| error.to_string())?;
    fs::write(plain.join("附件目录").join("图片.txt"), "附件")
        .map_err(|error| error.to_string())?;
    let cancelled = vault::open_vault_folder(state, "main", &plain, None, false);
    expect_code(
        cancelled,
        "vault-needs-confirmation",
        "未经确认就初始化了普通文件夹",
    )?;
    verify(
        !plain.join(".moninote").exists(),
        "取消初始化后仍然写入了磁盘",
    )?;
    let opened = vault::open_vault_folder(state, "main", &plain, None, true)
        .map_err(|error| error.message)?;
    verify(
        plain.join(".moninote").join("vault.json").is_file(),
        "确认后没有初始化 .moninote",
    )?;
    verify(
        fs::read_to_string(plain.join("已有笔记.md")).map_err(|error| error.to_string())?
            == "# 已有正文",
        "打开普通文件夹改写了已有正文",
    )?;
    verify(
        fs::read_to_string(plain.join("附件目录").join("图片.txt"))
            .map_err(|error| error.to_string())?
            == "附件",
        "打开普通文件夹改写了已有附件",
    )?;
    let scanned = vault::scan_and_emit(state, &opened.active.vault.id, Some("scan-plain"))
        .map_err(|error| error.message)?;
    let mut plain_notes = Vec::new();
    collect_notes(&scanned.nodes, &mut plain_notes);
    verify(
        plain_notes.len() == 1 && plain_notes[0].name == "已有笔记",
        "普通文件夹的已有笔记没有出现在目录中",
    )?;
    verify(
        !has_path(&scanned.nodes, ".obsidian"),
        "Obsidian 配置目录进入了目录树",
    )?;
    verify(
        plain.join(".obsidian").join("workspace.json").is_file(),
        "扫描修改了 Obsidian 配置文件",
    )?;
    verify(
        !plain.join("欢迎来到苗圃.md").exists(),
        "打开普通文件夹时自动写入了新手内容",
    )?;
    // 可用状态探测只读取文件：探测前后仓库目录中全部文件的路径、大小与修改时间完全一致，
    // 也不会留下预写日志或共享内存文件
    let roots = [root.clone(), plain.clone()];
    let before = directory_state(&roots)?;
    vault::refresh_availability(state);
    vault::precheck_vault(state, &guided.vault.id).map_err(|error| error.message)?;
    vault::precheck_vault(state, &opened.active.vault.id).map_err(|error| error.message)?;
    verify(
        directory_state(&roots)? == before,
        "可用状态探测修改了仓库目录中的文件",
    )?;
    verify(
        !roots.iter().any(|item| {
            item.join(".moninote").join("core.sqlite-wal").exists()
                || item.join(".moninote").join("core.sqlite-shm").exists()
        }),
        "可用状态探测在仓库目录中留下了预写日志或共享内存文件",
    )?;
    // 预写日志中有未合并的页时（这里保持一个写入过的连接不关闭），探测按常规只读方式打开，同样得到可用状态
    let held = vault::connection(&root).map_err(|error| error.message)?;
    let original: String = held
        .query_row(
            "SELECT value FROM meta WHERE key = 'schemaVersion'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    // 一个把结构版本改成别的值再改回来的事务：提交之后内容与之前完全相同，预写日志中留下未合并的页
    held.execute_batch("BEGIN IMMEDIATE")
        .map_err(|error| error.to_string())?;
    held.execute(
        "UPDATE meta SET value = 'probe' WHERE key = 'schemaVersion'",
        [],
    )
    .map_err(|error| error.to_string())?;
    held.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'schemaVersion'",
        [&original],
    )
    .map_err(|error| error.to_string())?;
    held.execute_batch("COMMIT")
        .map_err(|error| error.to_string())?;
    let wal_size = fs::metadata(root.join(".moninote").join("core.sqlite-wal"))
        .map_err(|error| error.to_string())?
        .len();
    verify(wal_size > 32, "写入之后预写日志中没有未合并的页")?;
    verify(
        vault::precheck_vault(state, &guided.vault.id)
            .map_err(|error| error.message)?
            .availability
            == "available",
        "存在未合并页的仓库被判定为不可用",
    )?;
    drop(held);
    let session = state.session().map_err(|error| error.message)?;
    verify(
        session
            .recent_vaults
            .iter()
            .all(|record| record.vault_type == VaultType::Personal),
        "自动创建了示例团队仓库",
    )?;
    Ok(())
}

const ONBOARDING_SOURCE: [(&str, &str); 5] = [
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

fn verify_internal_directory_migration(run_dir: &Path) -> Result<(), String> {
    let state = Arc::new(AppState::new(run_dir.join("config-internal-migration"))?);
    let active = vault::create_vault(
        &state,
        "main",
        run_dir,
        "旧内部目录",
        VaultType::Personal,
        false,
    )
    .map_err(|error| error.message)?;
    let root = PathBuf::from(&active.vault.root_path);
    let created = operations::create_note(
        &state,
        &active.vault.id,
        None,
        "待恢复笔记",
        "# 保留正文",
        0,
        "create-before-internal-migration",
    )
    .map_err(|error| error.message)?;
    let note_id = selected(&created)?;
    let deleted = operations::delete_node(
        &state,
        &active.vault.id,
        &note_id,
        created.tree_revision,
        "delete-before-internal-migration",
    )
    .map_err(|error| error.message)?;
    let trash_id = deleted
        .trash_entry
        .map(|entry| entry.id)
        .ok_or("删除操作没有返回回收站条目")?;
    vault::close_vault(&state, "main", &active.vault.id).map_err(|error| error.message)?;
    let database = vault::connection(&root).map_err(|error| error.message)?;
    database
        .execute(
            "UPDATE trash SET storage_path = replace(storage_path, '.moninote/', '.moni/')",
            [],
        )
        .map_err(|error| error.to_string())?;
    drop(database);
    fs::rename(root.join(".moninote"), root.join(".moni")).map_err(|error| error.to_string())?;

    let reopened =
        vault::activate_vault(&state, "main", &active.vault.id).map_err(|error| error.message)?;
    verify(
        root.join(".moninote").join("vault.json").is_file()
            && root.join(".moninote").join("core.sqlite").is_file()
            && !root.join(".moni").exists(),
        "旧内部目录没有完整迁移为新目录",
    )?;
    let trash = vault::trash_entries(&state, &active.vault.id).map_err(|error| error.message)?;
    verify(
        trash.len() == 1
            && trash[0].storage_path.starts_with(".moninote/trash/")
            && root.join(&trash[0].storage_path).exists(),
        "旧回收站条目的内部路径没有迁移",
    )?;
    let restored = operations::restore_trash(
        &state,
        &active.vault.id,
        &trash_id,
        None,
        reopened.vault.tree_revision,
        "restore-after-internal-migration",
    )
    .map_err(|error| error.message)?;
    let restored_id = selected(&restored)?;
    let document = vault::read_document(&state, &active.vault.id, &restored_id)
        .map_err(|error| error.message)?;
    verify(
        restored_id == note_id && document.content == "# 保留正文",
        "内部目录迁移后不能恢复原笔记与正文",
    )?;
    vault::close_vault(&state, "main", &active.vault.id).map_err(|error| error.message)?;
    Ok(())
}

fn verify_nesting(run_dir: &Path, state: &Arc<AppState>) -> Result<(), String> {
    let outer = vault::create_vault(state, "main", run_dir, "仓库2", VaultType::Personal, false)
        .map_err(|error| error.message)?;
    let outer_root = PathBuf::from(&outer.vault.root_path);
    let inside = vault::create_vault(
        state,
        "main",
        &outer_root,
        "仓库1",
        VaultType::Personal,
        false,
    );
    let error = expect_code(inside, "vault-nested", "在仓库内部新建仓库没有被拒绝")?;
    let details = error.details.ok_or("嵌套错误没有提供位置信息")?;
    verify(
        details["rootPath"].as_str() == Some(outer.vault.root_path.as_str()),
        "嵌套提示没有显示当前仓库根目录",
    )?;
    verify(
        details["targetRoot"]
            .as_str()
            .is_some_and(|value| value.contains("仓库1")),
        "嵌套提示没有显示目标位置",
    )?;
    verify(
        !outer_root.join("仓库1").exists(),
        "嵌套校验失败后留下了目录",
    )?;

    fs::create_dir_all(outer_root.join("子目录")).map_err(|error| error.to_string())?;
    expect_code(
        vault::open_vault_folder(state, "main", &outer_root.join("子目录"), None, true),
        "vault-nested",
        "打开仓库内部的目录没有被拒绝",
    )?;
    verify(
        !outer_root.join("子目录").join(".moninote").exists(),
        "被拒绝的嵌套打开仍然写入了 .moninote",
    )?;

    let inner = vault::create_vault(state, "main", run_dir, "仓库1", VaultType::Personal, false)
        .map_err(|error| error.message)?;
    let inner_root = PathBuf::from(&inner.vault.root_path);
    let note = operations::create_note(
        state,
        &inner.vault.id,
        None,
        "内部笔记",
        "# 内部",
        0,
        "create-inner",
    )
    .map_err(|error| error.message)?;
    let note_id = selected(&note)?;
    expect_code(
        vault::open_vault_folder(state, "main", run_dir, None, true),
        "vault-nested",
        "打开包含已有仓库的父目录没有被拒绝",
    )?;
    expect_code(
        vault::copy_vault(state, &outer_root, "仓库1副本", &inner.vault.id),
        "vault-nested",
        "复制到其他仓库内部没有被拒绝",
    )?;
    verify(
        !outer_root.join("仓库1副本").exists(),
        "被拒绝的复制留下了目录",
    )?;

    // 外部移动形成嵌套：停止摄取并显示冲突，两个仓库的文件不被重复索引。
    // 跨磁盘移动在文件系统上等同于复制到新位置后删除原目录，这里用同样的方式构造现场。
    vault::close_vault(state, "main", &inner.vault.id).map_err(|error| error.message)?;
    verify(
        state
            .watchers
            .lock()
            .map_err(|error| error.to_string())?
            .is_empty(),
        "全部窗口离开后文件监视器仍然存在",
    )?;
    copy_closed_vault(
        state,
        &inner.vault.id,
        &inner_root,
        &outer_root.join("仓库1"),
    )?;
    fs::remove_dir_all(&inner_root).map_err(|error| error.to_string())?;
    let scanned = vault::scan_and_emit(state, &outer.vault.id, Some("scan-nested"))
        .map_err(|error| error.message)?;
    verify(
        scanned.scan_errors.iter().any(|message| {
            message.contains("检测到嵌套仓库") && message.contains(outer.vault.root_path.as_str())
        }),
        "扫描没有报告嵌套仓库与两个根目录",
    )?;
    verify(
        !has_path(&scanned.nodes, "仓库1/"),
        "父仓库索引了嵌套仓库的文件",
    )?;
    let precheck = vault::precheck_vault(state, &inner.vault.id);
    expect_code(precheck, "vault-missing", "被移动的仓库没有显示为缺失")?;

    // 重新定位到嵌套位置被拒绝
    let nested_copy = outer_root.join("迁移位置");
    copy_directory(&outer_root.join("仓库1"), &nested_copy)?;
    expect_code(
        vault::relocate_vault(state, "main", &inner.vault.id, &nested_copy),
        "vault-nested",
        "重新定位到其他仓库内部没有被拒绝",
    )?;
    fs::remove_dir_all(&nested_copy).map_err(|error| error.to_string())?;

    // 用户把仓库移动到非嵌套位置后可以重新打开
    copy_directory(&outer_root.join("仓库1"), &inner_root)?;
    fs::remove_dir_all(outer_root.join("仓库1")).map_err(|error| error.to_string())?;
    let restored = vault::scan_and_emit(state, &outer.vault.id, Some("scan-unnested"))
        .map_err(|error| error.message)?;
    verify(
        !restored
            .scan_errors
            .iter()
            .any(|message| message.contains("嵌套")),
        "移动出去后仍然报告嵌套",
    )?;
    verify(
        !has_path(&restored.nodes, "仓库1/"),
        "移动出去后父仓库仍然保留嵌套分支的节点",
    )?;
    let reopened =
        vault::activate_vault(state, "main", &inner.vault.id).map_err(|error| error.message)?;
    verify(
        reopened.vault.nodes.len() == 1,
        "移动回去的仓库不能重新打开",
    )?;

    // 复制生成新的仓库身份与文档身份
    let copy = vault::copy_vault(state, run_dir, "仓库1副本", &inner.vault.id)
        .map_err(|error| error.message)?;
    verify(copy.id != inner.vault.id, "仓库副本沿用了源仓库身份")?;
    let copy_active =
        vault::activate_vault(state, "vault-copy", &copy.id).map_err(|error| error.message)?;
    let mut copy_notes = Vec::new();
    collect_notes(&copy_active.vault.nodes, &mut copy_notes);
    verify(
        copy_notes.len() == 1 && copy_notes[0].id != note_id,
        "仓库副本沿用了源文档身份",
    )?;
    let copy_root = PathBuf::from(&copy.root_path);
    verify(
        fs::read_to_string(copy_root.join("内部笔记.md")).map_err(|error| error.to_string())?
            == "# 内部",
        "仓库副本的正文不一致",
    )?;
    verify(
        vault::connection(&copy_root)
            .and_then(|database| sync::pending_count(&database))
            .map_err(|error| error.message)?
            == 0,
        "仓库副本带入了同步队列",
    )?;
    vault::close_vault(state, "vault-copy", &copy.id).map_err(|error| error.message)?;
    Ok(())
}

fn verify_snapshot_and_scan(run_dir: &Path, state: &Arc<AppState>) -> Result<ActiveVault, String> {
    let created = vault::create_vault(
        state,
        "main",
        run_dir,
        "快照仓库",
        VaultType::Personal,
        false,
    )
    .map_err(|error| error.message)?;
    let root = PathBuf::from(&created.vault.root_path);
    let note = operations::create_note(
        state,
        &created.vault.id,
        None,
        "首页",
        "# 首页\n\n初始正文",
        0,
        "create-home",
    )
    .map_err(|error| error.message)?;
    let home_id = selected(&note)?;
    verify(
        vault::read_document(state, &created.vault.id, &home_id)
            .map_err(|error| error.message)?
            .content
            == "# 首页\n\n初始正文",
        "新建笔记读取结果不正确",
    )?;
    let snapshot =
        vault::read_document(state, &created.vault.id, &home_id).map_err(|error| error.message)?;
    let saved = vault::save_document(
        state,
        &created.vault.id,
        &home_id,
        "# 首页\n\n已经保存",
        snapshot.revision,
        "save-home",
    )
    .map_err(|error| error.message)?;
    verify(saved.revision == snapshot.revision + 1, "文档修订号未递增")?;
    verify(
        fs::read_to_string(root.join("首页.md")).map_err(|error| error.to_string())?
            == "# 首页\n\n已经保存",
        "Markdown 文件未保存",
    )?;

    // 目录快照来自持久化数据：外部新增的文件在扫描之前不出现在快照中。
    // 先关闭仓库再写入外部文件，避免后台文件监视在读取快照之前完成扫描。
    vault::close_vault(state, "main", &created.vault.id).map_err(|error| error.message)?;
    fs::write(root.join("未扫描.md"), "# 尚未扫描").map_err(|error| error.to_string())?;
    let cached =
        vault::activate_vault(state, "main", &created.vault.id).map_err(|error| error.message)?;
    verify(
        cached.vault.nodes.len() == 1 && !has_path(&cached.vault.nodes, "未扫描.md"),
        "快照恢复包含了尚未扫描的文件",
    )?;
    let scanned = vault::scan_and_emit(state, &created.vault.id, Some("scan-new-file"))
        .map_err(|error| error.message)?;
    verify(scanned.nodes.len() == 2, "扫描后新文件没有进入目录")?;
    let revision_after_scan = scanned.tree_revision;

    // 元数据没有变化的扫描不产生修订与事件
    let idle = vault::scan_and_emit(state, &created.vault.id, Some("scan-idle"))
        .map_err(|error| error.message)?;
    verify(
        idle.tree_revision == revision_after_scan,
        "无变化的扫描改变了目录树修订",
    )?;
    verify(idle.scan_errors.is_empty(), "空闲扫描报告了错误")?;

    // 外部修改生成新修订，仍然使用文档身份与修订号。
    // 原子写入进行期间，目标目录中存在临时写入目录；此刻的扫描不摄取它，也不推进修订
    let mut during_write: Option<CoreResult<Vault>> = None;
    AtomicFile::new(root.join("首页.md"), OverwriteBehavior::AllowOverwrite)
        .write(|target| {
            target.write_all("# 首页\n\n外部编辑".as_bytes())?;
            target.sync_all()?;
            during_write = Some(vault::scan_and_emit(
                state,
                &created.vault.id,
                Some("scan-during-write"),
            ));
            Ok::<(), std::io::Error>(())
        })
        .map_err(|error| format!("无法原子写入首页.md：{error}"))?;
    let during = during_write
        .ok_or("原子写入进行期间没有执行扫描。")?
        .map_err(|error| error.message)?;
    let mut visible: Vec<&str> = during.nodes.iter().map(|node| node.name.as_str()).collect();
    visible.sort_unstable();
    verify(
        during.tree_revision == revision_after_scan && visible.join(",") == "未扫描,首页",
        &format!(
            "原子写入进行期间的扫描摄取了临时写入文件或推进了目录树修订：修订 {}，节点 {:?}",
            during.tree_revision, visible
        ),
    )?;
    let scanned = vault::scan_and_emit(state, &created.vault.id, Some("external-edit"))
        .map_err(|error| error.message)?;
    verify(
        scanned.tree_revision == revision_after_scan + 1,
        &format!(
            "外部修改没有推进目录树修订：修改后 {}，修改前 {}",
            scanned.tree_revision, revision_after_scan
        ),
    )?;
    let external =
        vault::read_document(state, &created.vault.id, &home_id).map_err(|error| error.message)?;
    verify(
        external.content == "# 首页\n\n外部编辑" && external.revision == saved.revision + 1,
        "外部修改没有生成新修订",
    )?;

    // 同内容重写不产生修订
    atomic_write(&root.join("首页.md"), "# 首页\n\n外部编辑".as_bytes())?;
    let untouched = vault::scan_and_emit(state, &created.vault.id, Some("external-same"))
        .map_err(|error| error.message)?;
    verify(
        untouched.tree_revision == scanned.tree_revision,
        "内容相同的重写改变了目录树修订",
    )?;
    Ok(ActiveVault {
        vault: scanned,
        ..created
    })
}

fn verify_file_operations(
    run_dir: &Path,
    state: &Arc<AppState>,
    active: &ActiveVault,
) -> Result<(), String> {
    let vault_id = active.vault.id.clone();
    let root = PathBuf::from(&active.vault.root_path);
    let home_id = {
        let database = vault::connection(&root).map_err(|error| error.message)?;
        let flat = vault::read_flat(&database, vault_id.as_str()).map_err(|error| error.message)?;
        flat.iter()
            .find(|item| item.node.name == "首页")
            .map(|item| item.node.id.clone())
            .ok_or("找不到首页文档")?
    };
    let mut tree_revision = active.vault.tree_revision;

    let duplicate =
        operations::duplicate_node(state, &vault_id, &home_id, tree_revision, "duplicate-home")
            .map_err(|error| error.message)?;
    let duplicate_id = selected(&duplicate)?;
    verify(duplicate_id != home_id, "副本沿用了源文档 UUID")?;
    let repeated =
        operations::duplicate_node(state, &vault_id, &home_id, tree_revision, "duplicate-home")
            .map_err(|error| error.message)?;
    verify(
        repeated.tree_revision == duplicate.tree_revision,
        "重复 operationId 生成了额外副本",
    )?;
    tree_revision = duplicate.tree_revision;

    let stale =
        operations::create_note(state, &vault_id, None, "过期写入", "", 1, "stale-operation");
    expect_code(stale, "tree-revision", "过期目录树修订未被拒绝")?;

    let linked = operations::create_note(
        state,
        &vault_id,
        None,
        "链接来源",
        "# 来源\n\n[[首页#标题|显示名称]]\n\n```md\n[[首页]]\n```",
        tree_revision,
        "create-linked",
    )
    .map_err(|error| error.message)?;
    tree_revision = linked.tree_revision;
    let renamed = operations::rename_node_and_links(
        state,
        &vault_id,
        &home_id,
        "新首页",
        tree_revision,
        "rename-home",
    )
    .map_err(|error| error.message)?;
    verify(
        renamed
            .changes
            .iter()
            .any(|change| change.node.as_ref().is_some_and(|node| node.id == home_id)),
        "重命名改变了文档身份",
    )?;
    verify(
        root.join("新首页.md").exists() && !root.join("首页.md").exists(),
        "重命名未应用到真实文件",
    )?;
    let linked_content =
        fs::read_to_string(root.join("链接来源.md")).map_err(|error| error.to_string())?;
    verify(
        linked_content.contains("[[新首页#标题|显示名称]]")
            && linked_content.contains("```md\n[[首页]]\n```"),
        "重命名事务没有正确更新 AST 中的链接，或改写了代码块",
    )?;
    tree_revision = renamed.tree_revision;

    let folder = operations::create_folder(
        state,
        &vault_id,
        None,
        "归档",
        tree_revision,
        "create-folder",
    )
    .map_err(|error| error.message)?;
    let folder_id = selected(&folder)?;
    let moved = operations::move_node(
        state,
        &vault_id,
        &home_id,
        Some(&folder_id),
        folder.tree_revision,
        "move-home",
    )
    .map_err(|error| error.message)?;
    verify(
        root.join("归档").join("新首页.md").exists(),
        "移动未应用到真实文件",
    )?;
    tree_revision = moved.tree_revision;

    let deleted = operations::delete_node(state, &vault_id, &home_id, tree_revision, "delete-home")
        .map_err(|error| error.message)?;
    verify(
        !root.join("归档").join("新首页.md").exists(),
        "删除后源文件仍然存在",
    )?;
    verify(deleted.trash_entry.is_some(), "删除未生成回收站记录")?;
    let trash = vault::list_trash(&root, &vault_id).map_err(|error| error.message)?;
    verify(trash.len() == 1, "回收站条目数量不正确")?;
    let restored = operations::restore_trash(
        state,
        &vault_id,
        &trash[0].id,
        Some(&folder_id),
        deleted.tree_revision,
        "restore-home",
    )
    .map_err(|error| error.message)?;
    verify(
        root.join("归档").join("新首页.md").exists(),
        "回收站恢复失败",
    )?;
    verify(selected(&restored)? == home_id, "恢复改变了文档身份")?;
    verify(
        vault::read_document(state, &vault_id, &home_id)
            .map_err(|error| error.message)?
            .revision
            == 2,
        "恢复后文档修订没有保留",
    )?;
    tree_revision = restored.tree_revision;

    let imported = operations::import_asset(
        state,
        &vault_id,
        &home_id,
        "图片.png",
        &[0, 1, 2, 3],
        tree_revision,
        "import-image",
    )
    .map_err(|error| error.message)?;
    let asset_id = selected(&imported)?;
    let asset = imported
        .changes
        .iter()
        .find_map(|change| change.node.as_ref().filter(|node| node.id == asset_id))
        .ok_or("附件结果缺少节点")?;
    verify(root.join(&asset.path).exists(), "附件未写入真实目录")?;

    let journal = JournalRecord {
        operation_id: "interrupted-rename".into(),
        kind: "rename".into(),
        source_path: Some("归档/新首页.md".into()),
        target_path: Some("归档/中断恢复.md".into()),
        identities: vec![NodeIdentity {
            id: home_id.clone(),
            path: "归档/中断恢复.md".into(),
            name: "中断恢复".into(),
            kind: NodeKind::Note,
        }],
        trash_entry: None,
        document_changes: Vec::new(),
        phase: "prepared".into(),
    };
    // 文件事务的文件阶段在仓库锁内完成；这里在同样的约束下构造“文件已经改名、日志尚未提交”的现场
    {
        let lock = state.vault_lock(&vault_id).map_err(|error| error.message)?;
        let _guard = lock.lock().map_err(|error| error.to_string())?;
        vault::write_journal(&root, &journal).map_err(|error| error.message)?;
        fs::rename(
            root.join("归档").join("新首页.md"),
            root.join("归档").join("中断恢复.md"),
        )
        .map_err(|error| format!("无法模拟进程中断：{error}"))?;
    }
    let recovered = vault::scan_and_emit(state, &vault_id, Some("recover-interrupted"))
        .map_err(|error| error.message)?;
    verify(
        root.join("归档").join("中断恢复.md").exists(),
        "中断事务未恢复文件",
    )?;
    verify(
        vault::read_document(state, &vault_id, &home_id)
            .map_err(|error| error.message)?
            .note
            .path
            == "归档/中断恢复.md",
        "中断恢复改变了文档身份",
    )?;
    verify(
        vault::read_document(state, &vault_id, &home_id)
            .map_err(|error| error.message)?
            .revision
            == 2,
        "中断恢复改变了文档修订",
    )?;
    verify(
        vault::read_document(state, &vault_id, &duplicate_id)
            .map_err(|error| error.message)?
            .content
            == "# 首页\n\n外部编辑",
        "副本正文与源修订不一致",
    )?;
    tree_revision = recovered.tree_revision;

    let team = vault::set_team(state, &vault_id).map_err(|error| error.message)?;
    verify(team.vault_type == VaultType::Team, "团队身份未写入仓库记录")?;
    vault::close_vault(state, "main", &vault_id).map_err(|error| error.message)?;
    let session = state.session().map_err(|error| error.message)?;
    verify(
        session
            .window_vaults
            .get("main")
            .and_then(|value| value.as_ref())
            .is_none(),
        "关闭后窗口仍然显示该仓库",
    )?;
    let reopened =
        vault::activate_vault(state, "main", &vault_id).map_err(|error| error.message)?;
    verify(
        reopened.vault.vault_type == VaultType::Team,
        "重新打开后团队身份丢失",
    )?;
    verify(
        reopened.vault.tree_revision == tree_revision,
        "重新打开后目录树修订不一致",
    )?;
    verify(
        vault::read_document(state, &vault_id, &home_id)
            .map_err(|error| error.message)?
            .content
            == "# 首页\n\n外部编辑",
        "重新打开后正文不一致",
    )?;

    // 移动仓库后重新定位，原目录仍可用时拒绝重复身份
    vault::close_vault(state, "main", &vault_id)?;
    let moved_root = run_dir.join("移动后的仓库");
    copy_closed_vault(state, &vault_id, &root, &moved_root)?;
    let identity_conflict = vault::open_vault_folder(state, "main", &moved_root, None, false);
    expect_code(
        identity_conflict,
        "vault-duplicate-identity",
        "原目录可用时没有拒绝重复身份",
    )?;
    fs::remove_dir_all(&root).map_err(|error| format!("无法完成仓库移动：{error}"))?;
    let relocated = vault::relocate_vault(state, "main", &vault_id, &moved_root)
        .map_err(|error| error.message)?;
    verify(
        Path::new(&relocated.vault.root_path)
            == normalize_root(&moved_root)
                .map_err(|error| error.message)?
                .as_path(),
        "仓库重新定位失败",
    )?;
    verify(
        vault::read_document(state, &vault_id, &home_id)
            .map_err(|error| error.message)?
            .content
            == "# 首页\n\n外部编辑",
        "重新定位后正文不一致",
    )?;

    let unopened = vault::copy_vault(state, &moved_root, "嵌套副本", &vault_id);
    expect_code(unopened, "vault-nested", "复制到源仓库内部没有被拒绝")?;
    verify(
        !moved_root.join("嵌套副本").exists(),
        "被拒绝的复制留下了目录",
    )?;
    vault::close_vault(state, "main", &vault_id)?;

    // 原型迁移：真实写入、重新读取校验、报告与重复执行
    let records_before = state
        .session()
        .map_err(|error| error.message)?
        .recent_vaults
        .len();
    let legacy = LegacyMigrationVault {
        id: "legacy-vault".into(),
        name: "迁移仓库".into(),
        vault_type: VaultType::Personal,
        documents: vec![
            LegacyMigrationDocument {
                id: "legacy-note".into(),
                name: "旧笔记".into(),
                path: vec!["旧目录".into(), "旧笔记".into()],
                content: "# 旧正文".into(),
            },
            LegacyMigrationDocument {
                id: "legacy-image".into(),
                name: "带附件".into(),
                path: vec!["带附件".into()],
                content: "# 附件\n\n![图](图片.png)".into(),
            },
        ],
    };
    let attachments = vec![LegacyAttachment {
        legacy_document_id: "legacy-image".into(),
        target: "图片.png".into(),
    }];
    let report = vault::migrate_legacy_vault(state, run_dir, &legacy, &attachments)
        .map_err(|error| error.message)?;
    verify(
        report.status == "completed" && report.documents.len() == 2,
        "原型迁移没有完成全部文档",
    )?;
    verify(
        report
            .documents
            .iter()
            .all(|document| document.status == "written"),
        "原型迁移的文档状态不正确",
    )?;
    verify(
        report.attachment_references.len() == 1 && !report.attachment_references[0].resolved,
        "附件引用校验结果不正确",
    )?;
    verify(
        fs::read_to_string(run_dir.join("迁移仓库").join("旧目录").join("旧笔记.md"))
            .map_err(|error| error.to_string())?
            == "# 旧正文",
        "原型正文迁移失败",
    )?;
    let session = state.session().map_err(|error| error.message)?;
    let target = session
        .legacy_targets
        .get("legacy-vault")
        .ok_or("迁移结果没有记录对应目标")?;
    verify(
        target.vault_id == report.vault_id.clone().unwrap_or_default(),
        "迁移目标记录不一致",
    )?;
    // 迁移报告的摘要随迁移标记保存：向导重新打开之后继续显示文档数量与未能解析的附件引用
    let summary = target.report.as_ref().ok_or("迁移目标没有保存报告摘要")?;
    verify(
        summary.written == 2 && summary.skipped == 0 && summary.unresolved_attachments.len() == 1,
        "迁移目标的报告摘要不正确",
    )?;
    let migrated_root = run_dir.join("迁移仓库");
    let identities: Vec<String> = vault::read_flat(
        &vault::connection(&migrated_root).map_err(|error| error.message)?,
        &target.vault_id,
    )
    .map_err(|error| error.message)?
    .into_iter()
    .filter(|item| item.node.kind == NodeKind::Note)
    .map(|item| item.node.id)
    .collect();
    verify(identities.len() == 2, "迁移文档没有获得真实文档 UUID")?;
    let again = vault::migrate_legacy_vault(state, run_dir, &legacy, &attachments)
        .map_err(|error| error.message)?;
    verify(
        again.status == "completed"
            && again
                .documents
                .iter()
                .all(|document| document.status == "skipped"),
        "重复执行迁移生成了重复文档或改变了结果",
    )?;
    let summary_again = state
        .session()
        .map_err(|error| error.message)?
        .legacy_targets
        .get("legacy-vault")
        .and_then(|target| target.report.clone())
        .ok_or("重复迁移之后迁移目标没有保存报告摘要")?;
    verify(
        summary_again.written == 0
            && summary_again.skipped == 2
            && summary_again.unresolved_attachments.len() == 1,
        "重复迁移之后的报告摘要不正确",
    )?;
    let identities_after: Vec<String> = vault::read_flat(
        &vault::connection(&migrated_root).map_err(|error| error.message)?,
        &target.vault_id,
    )
    .map_err(|error| error.message)?
    .into_iter()
    .filter(|item| item.node.kind == NodeKind::Note)
    .map(|item| item.node.id)
    .collect();
    verify(identities == identities_after, "重复执行迁移改变了文档身份")?;
    let records = state
        .session()
        .map_err(|error| error.message)?
        .recent_vaults
        .len();
    verify(
        records == records_before + 1,
        "迁移的仓库记录数量不正确，或重复执行生成了重复仓库",
    )?;
    Ok(())
}

fn verify_settings(state: &Arc<AppState>) -> Result<(), String> {
    let settings = serde_json::json!({
        "version": 2,
        "shortcuts": { "bindings": { "node.duplicate": ["Ctrl+Shift+D"] }, "updatedAt": null }
    });
    state
        .save_settings(settings)
        .map_err(|error| error.message)?;
    let loaded = state.settings().map_err(|error| error.message)?;
    verify(
        loaded["shortcuts"]["bindings"]["node.duplicate"][0] == "Ctrl+Shift+D",
        "快捷键设置未持久保存",
    )?;
    Ok(())
}

/// 全文搜索使用 Rust 后台的 FTS5 索引：路径、名称与正文都按不区分大小写的子串匹配，包含两个字符的中文查询；
/// 保存、重命名与删除之后索引立即跟随，外部修改在下一次扫描之后进入索引。
fn verify_search(run_dir: &Path, state: &Arc<AppState>) -> Result<(), String> {
    let window = "verify-search";
    let created = vault::create_vault(
        state,
        window,
        run_dir,
        "搜索仓库",
        VaultType::Personal,
        false,
    )
    .map_err(|error| error.message)?;
    let vault_id = created.vault.id.clone();
    let root = PathBuf::from(&created.vault.root_path);
    let search =
        |query: &str| search::search(state, &vault_id, query).map_err(|error| error.message);
    // 匹配的笔记名称（排序后）与匹配总数
    let names = |query: &str| -> Result<(Vec<String>, usize), String> {
        let results = search(query)?;
        let mut names: Vec<String> = results
            .hits
            .iter()
            .map(|hit| hit.note.name.clone())
            .collect();
        names.sort();
        Ok((names, results.total))
    };
    let revision = || vault::tree_revision(state, &vault_id).map_err(|error| error.message);

    let folder = operations::create_folder(
        state,
        &vault_id,
        None,
        "项目手记",
        revision()?,
        "create-search-folder",
    )
    .map_err(|error| error.message)?;
    let folder_id = selected(&folder)?;
    operations::create_note(
        state,
        &vault_id,
        Some(&folder_id),
        "阅读清单",
        "# 阅读清单\n\n本周阅读《城市与记忆》，\n\n笔记保存在本地。The Quick Fox jumps.",
        revision()?,
        "create-search-reading",
    )
    .map_err(|error| error.message)?;
    operations::create_note(
        state,
        &vault_id,
        None,
        "会议记录",
        "# 会议记录\n\n讨论性能测量的输入延迟。",
        revision()?,
        "create-search-meeting",
    )
    .map_err(|error| error.message)?;
    operations::create_note(
        state,
        &vault_id,
        None,
        "Travel Plan",
        "# Travel Plan\n\nQUICK notes for the weekend.",
        revision()?,
        "create-search-travel",
    )
    .map_err(|error| error.message)?;

    // 名称、目录、正文、大小写与片段
    verify(
        names("阅读清单")? == (vec!["阅读清单".to_string()], 1),
        "按名称搜索的结果不正确",
    )?;
    let reading = search("阅读清单")?;
    verify(
        reading.hits[0].path == "项目手记 / 阅读清单"
            && reading.hits[0].snippet.contains("本周阅读"),
        "搜索结果中的位置或正文片段不正确",
    )?;
    verify(
        names("手记")? == (vec!["阅读清单".to_string()], 1)
            && search("手记")?.hits[0].snippet == "标题或路径包含当前关键词。",
        "两个字符的目录名称查询没有按路径匹配",
    )?;
    verify(
        names("性能")? == (vec!["会议记录".to_string()], 1)
            && search("性能")?.hits[0]
                .snippet
                .contains("性能测量的输入延迟"),
        "两个字符的正文查询没有命中",
    )?;
    let quick = vec!["Travel Plan".to_string(), "阅读清单".to_string()];
    verify(
        names("quick")? == (quick.clone(), 2),
        "正文搜索没有做到不区分大小写",
    )?;
    verify(
        names("QUICK")? == (quick, 2),
        "大写关键词的正文搜索结果不正确",
    )?;
    verify(search("   ")?.total == 0, "空白关键词返回了结果")?;
    verify(
        search(&"长".repeat(201)).is_err(),
        "超过长度上限的关键词没有被拒绝",
    )?;

    // 反向链接来自派生索引：链接目标按名称匹配，代码块中的链接不参与，同一小标题只返回一条
    operations::create_note(
        state,
        &vault_id,
        None,
        "链接来源",
        "# 参考\n\n参见 [[会议记录]] 与 [[会议记录#议程|议程]]。\n\n```\n[[会议记录]]\n```\n\n## 详细说明\n\n再次参见 [[会议记录]]。",
        revision()?,
        "create-search-links",
    )
    .map_err(|error| error.message)?;
    let meeting_id = vault::read_flat(
        &vault::connection(&root).map_err(|error| error.message)?,
        &vault_id,
    )
    .map_err(|error| error.message)?
    .into_iter()
    .find(|item| item.node.name == "会议记录")
    .map(|item| item.node.id)
    .ok_or("找不到会议记录")?;
    let incoming =
        search::backlinks(state, &vault_id, &meeting_id).map_err(|error| error.message)?;
    verify(
        incoming.len() == 2
            && incoming.iter().all(|link| link.note.name == "链接来源")
            && incoming
                .first()
                .is_some_and(|link| link.section.as_deref() == Some("参考"))
            && incoming
                .last()
                .is_some_and(|link| link.section.as_deref() == Some("详细说明")),
        &format!("反向链接不正确：{incoming:?}"),
    )?;
    // 链接所在正文被外部编辑器删除：扫描之后反向链接随之消失
    atomic_write(
        &root.join("链接来源.md"),
        "# 参考\n\n没有链接的正文。".as_bytes(),
    )?;
    vault::scan_and_emit(state, &vault_id, Some("backlink-remove"))
        .map_err(|error| error.message)?;
    verify(
        search::backlinks(state, &vault_id, &meeting_id)
            .map_err(|error| error.message)?
            .is_empty(),
        "删除正文中的链接之后反向链接没有消失",
    )?;

    // 结果数量有上限，匹配总数仍然完整
    let extra = search::RESULT_LIMIT + 5;
    for index in 1..=extra {
        operations::create_note(
            state,
            &vault_id,
            None,
            &format!("批量-{index:03}"),
            &format!("# 批量-{index:03}\n\n批量生成的正文。"),
            revision()?,
            &format!("create-search-batch-{index}"),
        )
        .map_err(|error| error.message)?;
    }
    // 旧版本建立的仓库：索引表的列与当前版本不同，并且没有索引内容。重新打开仓库时表按照当前结构重建，
    // 索引按照分段补齐，每一段的数量有上限
    vault::close_vault(state, window, &vault_id).map_err(|error| error.message)?;
    let old = vault::connection(&root).map_err(|error| error.message)?;
    old.execute_batch(
        "DROP TABLE note_search;
         CREATE VIRTUAL TABLE note_search USING fts5(note_id UNINDEXED, path, title, body, content_hash UNINDEXED, tokenize = 'trigram');
         DELETE FROM note_search_state;",
    )
    .map_err(|error| error.to_string())?;
    drop(old);
    let mut database = vault::connection(&root).map_err(|error| error.message)?;
    let columns: Vec<String> = database
        .prepare("SELECT name FROM pragma_table_info('note_search')")
        .map_err(|error| error.to_string())?
        .query_map([], |row| row.get(0))
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())?;
    verify(
        columns == ["note_id", "path", "title", "body"],
        "全文索引表没有按照当前的结构重建",
    )?;
    let chunk = search::INDEX_CHUNK;
    let first =
        search::refresh_index(&mut database, &root, chunk).map_err(|error| error.message)?;
    let second =
        search::refresh_index(&mut database, &root, chunk).map_err(|error| error.message)?;
    let third =
        search::refresh_index(&mut database, &root, chunk).map_err(|error| error.message)?;
    verify(
        (first.indexed, second.indexed, third.indexed, first.removed)
            == (chunk, extra + 4 - chunk, 0, 0),
        &format!(
            "全文索引没有按照分段补齐：第一段 {}，第二段 {}，第三段 {}，删除 {}；期望 {}，{}，0，0",
            first.indexed,
            second.indexed,
            third.indexed,
            first.removed,
            chunk,
            extra + 4 - chunk
        ),
    )?;
    drop(database);
    vault::activate_vault(state, window, &vault_id).map_err(|error| error.message)?;
    let batch: Vec<String> = (1..=search::RESULT_LIMIT)
        .map(|index| format!("批量-{index:03}"))
        .collect();
    verify(
        names("批量生成的正文")? == (batch, extra),
        "搜索结果的数量上限或匹配总数不正确",
    )?;

    // 保存之后索引立即跟随
    let reading_id = reading.hits[0].note.id.clone();
    let travel_id = search("QUICK")?
        .hits
        .iter()
        .find(|hit| hit.note.name == "Travel Plan")
        .map(|hit| hit.note.id.clone())
        .ok_or_else(|| "搜索结果中没有 Travel Plan。".to_string())?;
    let snapshot =
        vault::read_document(state, &vault_id, &reading_id).map_err(|error| error.message)?;
    vault::save_document(
        state,
        &vault_id,
        &reading_id,
        "# 阅读清单\n\n更新后的正文关于索引。",
        snapshot.revision,
        "save-search-reading",
    )
    .map_err(|error| error.message)?;
    verify(
        names("更新后的正文")? == (vec!["阅读清单".to_string()], 1),
        "保存后的正文没有进入搜索索引",
    )?;
    verify(names("城市与记忆")?.1 == 0, "保存前的旧正文仍然可以搜索到")?;
    verify(
        names("QUICK")? == (vec!["Travel Plan".to_string()], 1),
        "保存后不再包含关键词的笔记仍然可以搜索到",
    )?;

    // 重命名之后名称与位置跟随
    operations::rename_node(
        state,
        &vault_id,
        &travel_id,
        "旅行计划",
        revision()?,
        "rename-search-travel",
    )
    .map_err(|error| error.message)?;
    verify(
        names("旅行")? == (vec!["旅行计划".to_string()], 1),
        "重命名后的名称没有进入搜索索引",
    )?;
    verify(
        search("旅行计划")?.hits[0].path == "旅行计划",
        "重命名后搜索结果中的位置没有更新",
    )?;

    // 删除之后不再出现
    operations::delete_node(
        state,
        &vault_id,
        &travel_id,
        revision()?,
        "delete-search-travel",
    )
    .map_err(|error| error.message)?;
    verify(names("QUICK")?.1 == 0, "删除的笔记仍然可以搜索到")?;

    // 外部修改在下一次扫描之后进入索引；无效 UTF-8 的正文留空，名称仍然可以搜索
    vault::close_vault(state, window, &vault_id).map_err(|error| error.message)?;
    atomic_write(
        &root.join("会议记录.md"),
        "# 会议记录\n\n外部写入的内容。\n".as_bytes(),
    )?;
    fs::write(root.join("坏文件.md"), [b'#', 0xFF, 0xFE, b'\n'])
        .map_err(|error| error.to_string())?;
    vault::activate_vault(state, window, &vault_id).map_err(|error| error.message)?;
    verify(names("外部写入")?.1 == 0, "扫描之前索引就包含了外部修改")?;
    vault::scan_and_emit(state, &vault_id, Some("scan-search-external"))
        .map_err(|error| error.message)?;
    verify(
        names("外部写入")? == (vec!["会议记录".to_string()], 1),
        "扫描之后外部修改没有进入搜索索引",
    )?;
    verify(
        names("输入延迟")?.1 == 0,
        "外部修改之前的旧正文仍然可以搜索到",
    )?;
    verify(
        names("坏文件")? == (vec!["坏文件".to_string()], 1)
            && search("坏文件")?.hits[0].snippet == "标题或路径包含当前关键词。",
        "无效 UTF-8 的笔记没有按照名称进入搜索索引",
    )?;
    vault::close_vault(state, window, &vault_id).map_err(|error| error.message)?;
    Ok(())
}

pub fn verify_local_vault(base: &Path) -> Result<(), String> {
    fs::create_dir_all(base).map_err(|error| format!("无法创建验收目录：{error}"))?;
    let run_dir = base.join(format!("run-{}", Uuid::new_v4()));
    fs::create_dir(&run_dir).map_err(|error| format!("无法创建独立验收目录：{error}"))?;
    let result = run_checks(&run_dir);
    if result.is_err() {
        eprintln!("验收现场保留在 {}", run_dir.display());
        return result;
    }
    // 文件监视器停止之后，操作系统释放目录句柄是异步的；在一段时间内重试清理
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while let Err(error) = fs::remove_dir_all(&run_dir) {
        if std::time::Instant::now() >= deadline {
            println!("验收现场保留在 {}（{error}）", run_dir.display());
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    result
}

/// 给验收阶段附加上下文，失败时直接报告出错的阶段。
fn stage<T>(name: &str, check: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    check().map_err(|error| format!("{name}：{error}"))
}

fn run_checks(run_dir: &Path) -> Result<(), String> {
    stage("设备会话升级", || verify_session_upgrade(run_dir))?;
    let state = Arc::new(AppState::new(run_dir.join("config"))?);
    stage("首次启动", || {
        verify(state.boot_failures().is_empty(), "首次启动报告了启动失败")
    })?;
    stage(
        "新手内容、Obsidian 过滤与打开普通目录",
        || verify_onboarding_and_open(run_dir, &state),
    )?;
    stage("内部目录与回收站迁移", || {
        verify_internal_directory_migration(run_dir)
    })?;
    stage("嵌套防护", || verify_nesting(run_dir, &state))?;
    let active = stage("快照恢复与元数据扫描", || {
        verify_snapshot_and_scan(run_dir, &state)
    })?;
    stage("文件事务", || {
        verify_file_operations(run_dir, &state, &active)
    })?;
    stage("设置持久化", || verify_settings(&state))?;
    stage("全文搜索", || verify_search(run_dir, &state))?;
    let session = state.session().map_err(|error| error.message)?;
    stage("设备会话版本", || {
        verify(session.version == SESSION_VERSION, "设备会话版本不正确")
    })?;
    stage("真实 WebSocket 同步", || verify_sync(run_dir))?;
    vault::close_all(&state)?;
    println!("真实仓库验收通过：设备会话升级、新手内容、Obsidian 过滤、内部目录与回收站迁移、嵌套防护、快照恢复、元数据扫描、文件事务、附件、中断恢复、迁移、重新定位、幂等、设置持久化、全文搜索与真实 WebSocket 同步均正常。");
    Ok(())
}

pub fn run_from_args() -> Option<Result<(), String>> {
    let mut arguments = std::env::args();
    let _program = arguments.next();
    let command = arguments.next()?;
    if command != "--verify-local-vault" {
        return Some(Err(format!("未知命令：{command}")));
    }
    let base = match arguments.next() {
        Some(path) => PathBuf::from(path),
        None => match std::env::current_dir() {
            Ok(directory) => directory.join(".scratch"),
            Err(error) => return Some(Err(format!("无法确定当前目录：{error}"))),
        },
    };
    Some(verify_local_vault(&base))
}
