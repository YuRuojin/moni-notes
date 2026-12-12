mod agent;
mod cli;
mod documents;
mod markdown;
mod model;
mod operations;
mod plugins;
mod search;
mod startup;
mod storage;
mod sync;
pub mod sync_server;
mod vault;
mod webdav;

use model::*;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use storage::{AppState, CoreEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// 同步调度器所在的 Tokio 运行时，供手动同步命令提交任务。
struct SyncRuntime(tokio::runtime::Handle);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    platform: String,
    app_name: String,
    version: String,
}

#[tauri::command]
fn get_native_info() -> NativeInfo {
    NativeInfo {
        platform: std::env::consts::OS.to_string(),
        app_name: "Moni Notes".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[tauri::command]
fn mobile_workspace_home(app: AppHandle) -> Result<String, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let root = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(if cfg!(target_os = "android") {
                "files"
            } else {
                ""
            })
            .join("workspaces");
        std::fs::create_dir_all(&root)?;
        return Ok(root.to_string_lossy().to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = app;
        Err(CommandError::new(
            "unsupported-platform",
            "当前平台没有移动端工作区。",
        ))
    }
}

#[tauri::command]
fn mobile_import_target(app: AppHandle) -> Result<String, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let home = mobile_workspace_home(app)?;
        return Ok(PathBuf::from(home)
            .join(format!("import-{}", uuid::Uuid::new_v4().simple()))
            .to_string_lossy()
            .to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = app;
        Err(CommandError::new(
            "unsupported-platform",
            "当前平台没有移动端导入目录。",
        ))
    }
}

#[tauri::command(async)]
fn mobile_prepare_import(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return vault::prepare_external_import(&state_arc(&state), &vault_id);
    }
    Err(CommandError::new(
        "unsupported-platform",
        "当前平台没有移动端导入目录。",
    ))
}

#[tauri::command(async)]
fn mobile_complete_import(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        let state = state_arc(&state);
        let root = vault::vault_root(&state, &vault_id)?;
        return vault::start_watcher(&state, &vault_id, &root.to_string_lossy());
    }
    Err(CommandError::new(
        "unsupported-platform",
        "当前平台没有移动端导入目录。",
    ))
}

#[tauri::command(async)]
fn mobile_export_snapshot(
    vault_id: String,
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<String, CommandError> {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        let directory = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(if cfg!(target_os = "android") {
                "files"
            } else {
                ""
            })
            .join("external-snapshots");
        let path = vault::export_external_snapshot(&state_arc(&state), &vault_id, &directory)?;
        return Ok(path.to_string_lossy().to_string());
    }
    Err(CommandError::new(
        "unsupported-platform",
        "当前平台没有移动端外部目录。",
    ))
}

fn window_label(webview: &WebviewWindow) -> String {
    webview.label().to_string()
}

fn state_arc(state: &State<'_, Arc<AppState>>) -> Arc<AppState> {
    state.inner().clone()
}

/// 内容操作只对当前窗口的活动仓库开放。
fn ensure_window_vault(state: &AppState, label: &str, vault_id: &str) -> CoreResult<()> {
    let session = state.session()?;
    let active = session
        .window_vaults
        .get(label)
        .and_then(|vault| vault.as_deref());
    if active == Some(vault_id) {
        Ok(())
    } else {
        Err(CommandError::new(
            "vault-not-active",
            "这个仓库没有在当前窗口打开。",
        ))
    }
}

/// 窗口创建后的第一条命令：读取设备会话、设置与当前仓库的持久化目录快照。
/// 读取失败时返回具体阶段，界面据此停止开屏动画并显示恢复操作。
#[tauri::command(async)]
fn session_boot(
    requested_vault: Option<String>,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<BootSnapshot, CommandError> {
    let state = state_arc(&state);
    let label = window_label(&webview);
    if let Some(error) = state.boot_failures().first() {
        return Err(error.clone());
    }
    let mut session = state.session()?;
    let target = requested_vault
        .or_else(|| session.window_vaults.get(&label).cloned().flatten())
        .or_else(|| session.last_active_vault_id.clone());
    let mut launcher = None;
    let mut active = None;
    if let Some(vault_id) = target {
        match vault::activate_vault(&state, &label, &vault_id) {
            Ok(value) => active = Some(value),
            Err(error) => {
                launcher = Some(LauncherNotice {
                    vault_id: Some(vault_id),
                    code: error.code,
                    message: error.message,
                });
            }
        }
    }
    // 上次运行的窗口归属不再有效，只保留进程启动后第一个窗口；运行期间新建的窗口不清理其他窗口
    if state.claim_boot() {
        state.update_session(|draft| {
            draft.window_vaults.retain(|window, _| window == &label);
            Ok(())
        })?;
    }
    if active.is_none() {
        state.update_session(|draft| {
            draft.window_vaults.insert(label.clone(), None);
            Ok(())
        })?;
    }
    session = state.session()?;
    Ok(BootSnapshot {
        window_label: label,
        session,
        settings: state.settings()?,
        active,
        launcher,
    })
}

/// 重新探测最近列表中全部仓库的可用状态；结果写回设备会话之后才返回，界面通过会话变化收到结果。
#[tauri::command(async)]
fn vault_refresh_availability(state: State<'_, Arc<AppState>>) -> Result<(), CommandError> {
    vault::refresh_availability(&state_arc(&state));
    Ok(())
}

#[tauri::command(async)]
fn session_list(state: State<'_, Arc<AppState>>) -> Result<DeviceSession, CommandError> {
    state_arc(&state).session()
}

/// 开屏界面上重试之前调用：重新从磁盘读取设备会话与设置。
#[tauri::command(async)]
fn session_retry_boot(state: State<'_, Arc<AppState>>) -> Result<(), CommandError> {
    state_arc(&state).retry_boot();
    Ok(())
}

#[tauri::command(async)]
fn session_save_ui(
    vault_id: String,
    ui: VaultUiSession,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    if !matches!(
        ui.sort_mode.as_str(),
        "manual" | "name-asc" | "name-desc" | "modified" | "created"
    ) {
        return Err("目录排序方式无效。".into());
    }
    if !matches!(ui.view.as_str(), "tree" | "search") {
        return Err("侧栏视图无效。".into());
    }
    state_arc(&state).update_session(|draft| {
        draft.vault_sessions.insert(vault_id.clone(), ui.clone());
        Ok(())
    })
}

/// 把损坏的设备会话改名保留后从空的最近列表开始。返回保留的文件路径。
#[tauri::command(async)]
fn session_reset_after_backup(state: State<'_, Arc<AppState>>) -> Result<String, CommandError> {
    Ok(state_arc(&state)
        .reset_session_after_backup()?
        .to_string_lossy()
        .to_string())
}

#[tauri::command(async)]
fn settings_save(settings: Value, state: State<'_, Arc<AppState>>) -> Result<(), CommandError> {
    state_arc(&state).save_settings(settings)
}

#[tauri::command(async)]
fn settings_reset_after_backup(
    settings: Value,
    state: State<'_, Arc<AppState>>,
) -> Result<String, CommandError> {
    Ok(state_arc(&state)
        .reset_settings_after_backup(settings)?
        .to_string_lossy()
        .to_string())
}

/// 分阶段性能标记：静态界面可见、设备会话恢复、目录可浏览、上次文档可编辑、后台校验完成。
#[tauri::command(async)]
fn startup_stage(
    stage: String,
    at_ms: f64,
    origin: String,
    detail: Option<Value>,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    state_arc(&state).record_stage(&stage, at_ms, &origin, detail)
}

/// 查看文件夹的仓库状态，并对它执行重复与嵌套检查；存在冲突时按无效目标返回具体原因。
#[tauri::command(async)]
fn vault_inspect(
    root_path: String,
    state: State<'_, Arc<AppState>>,
) -> Result<VaultInspection, CommandError> {
    let mut inspection = vault::inspect_vault_folder(Path::new(&root_path))?;
    if inspection.state != "invalid" {
        let session = state_arc(&state).session()?;
        if let Err(error) = vault::check_root_conflicts(
            &session,
            Path::new(&inspection.root_path),
            inspection.vault_id.as_deref(),
        ) {
            inspection.state = "invalid".into();
            inspection.message = Some(error.message);
        }
    }
    Ok(inspection)
}

#[tauri::command(async)]
fn vault_precheck(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<VaultRecord, CommandError> {
    vault::precheck_vault(&state_arc(&state), &vault_id)
}

/// 切换当前窗口的活动仓库。目录来自持久化快照；后台校验由界面在挂载仓库之后启动，
/// 每次激活只执行一次扫描。
#[tauri::command(async)]
fn vault_switch(
    vault_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<ActiveVault, CommandError> {
    let state = state_arc(&state);
    vault::activate_vault(&state, &window_label(&webview), &vault_id)
}

/// 打开本地目录。没有缓存快照的新仓库先返回空的目录与 `fresh` 标记，
/// 首次扫描同样由界面在挂载之后启动。
#[tauri::command(async)]
fn vault_open(
    root_path: String,
    vault_type: Option<VaultType>,
    confirm_initialize: bool,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<OpenedVault, CommandError> {
    let state = state_arc(&state);
    vault::open_vault_folder(
        &state,
        &window_label(&webview),
        Path::new(&root_path),
        vault_type,
        confirm_initialize,
    )
}

/// 新建仓库或原型迁移目标的位置预检，不写入任何文件。返回目标的完整路径。
#[tauri::command(async)]
fn vault_check_create(
    parent_path: String,
    name: String,
    state: State<'_, Arc<AppState>>,
) -> Result<String, CommandError> {
    vault::check_create_target(&state_arc(&state), Path::new(&parent_path), &name)
        .map(|target| target.to_string_lossy().to_string())
}

#[tauri::command(async)]
fn vault_create(
    parent_path: String,
    name: String,
    vault_type: VaultType,
    create_guide: bool,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<ActiveVault, CommandError> {
    vault::create_vault(
        &state_arc(&state),
        &window_label(&webview),
        Path::new(&parent_path),
        &name,
        vault_type,
        create_guide,
    )
}

#[tauri::command(async)]
fn vault_set_team(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<VaultRecord, CommandError> {
    vault::set_team(&state_arc(&state), &vault_id)
}

#[tauri::command(async)]
fn vault_close(
    vault_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    vault::close_vault(&state_arc(&state), &window_label(&webview), &vault_id)
}

#[tauri::command(async)]
fn vault_remove_recent(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    vault::remove_recent(&state_arc(&state), &vault_id)
}

#[tauri::command(async)]
fn vault_relocate(
    vault_id: String,
    root_path: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<ActiveVault, CommandError> {
    vault::relocate_vault(
        &state_arc(&state),
        &window_label(&webview),
        &vault_id,
        Path::new(&root_path),
    )
}

#[tauri::command(async)]
fn vault_copy(
    parent_path: String,
    name: String,
    source_vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<VaultRecord, CommandError> {
    vault::copy_vault(
        &state_arc(&state),
        Path::new(&parent_path),
        &name,
        &source_vault_id,
    )
}

#[tauri::command(async)]
fn vault_rescan(vault_id: String, state: State<'_, Arc<AppState>>) -> Result<Vault, CommandError> {
    vault::scan_and_emit(&state_arc(&state), &vault_id, None)
}

/// 启动或打开仓库后在后台执行增量扫描，不等待结果。
#[tauri::command(async)]
fn vault_start_scan(
    vault_id: String,
    startup: bool,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    vault::start_background_scan(&state_arc(&state), &vault_id, startup)
}

/// 在窗口的当前仓库中搜索笔记的路径、名称与正文。索引的核对与查询都在后台线程完成。
#[tauri::command(async)]
fn vault_search(
    vault_id: String,
    query: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<SearchResults, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    search::search(&state, &vault_id, &query)
}

/// 链接到指定笔记的全部笔记。链接保存在派生索引中，不需要打开其他笔记。
#[tauri::command(async)]
fn vault_backlinks(
    vault_id: String,
    note_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<Backlink>, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    search::backlinks(&state, &vault_id, &note_id)
}

/// 在新窗口中打开仓库；不带仓库时新窗口显示启动器。返回新窗口的标签。
#[tauri::command(async)]
fn window_open_vault(
    vault_id: Option<String>,
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<String, CommandError> {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return Err(CommandError::new(
            "unsupported-platform",
            "移动端使用单窗口工作区。",
        ));
    }
    if let Some(id) = &vault_id {
        vault::precheck_vault(&state_arc(&state), id)?;
    }
    let existing = app.webview_windows();
    let label = (1..)
        .map(|index| format!("vault-{index}"))
        .find(|label| !existing.contains_key(label))
        .unwrap_or_else(|| format!("vault-{}", uuid::Uuid::new_v4().simple()));
    let preferences = startup::read_boot_preferences(&state_arc(&state).config_dir);
    startup::create_window(&app, &label, vault_id.as_deref(), &preferences)
        .map_err(|error| error.to_string())?;
    Ok(label)
}

#[tauri::command(async)]
fn legacy_migrate(
    parent_path: String,
    legacy: LegacyMigrationVault,
    attachments: Vec<LegacyAttachment>,
    state: State<'_, Arc<AppState>>,
) -> Result<LegacyMigrationReport, CommandError> {
    vault::migrate_legacy_vault(
        &state_arc(&state),
        Path::new(&parent_path),
        &legacy,
        &attachments,
    )
}

/// 用户确认清除原型数据后，移除仓库与原型的对应记录。
#[tauri::command(async)]
fn legacy_forget(
    vault_ids: Vec<String>,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    state_arc(&state).update_session(|draft| {
        for vault_id in &vault_ids {
            draft.legacy_targets.remove(vault_id);
        }
        Ok(())
    })
}

#[tauri::command(async)]
fn sync_profile_get(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<SyncProfileView, CommandError> {
    let state = state_arc(&state);
    let record = vault::precheck_vault(&state, &vault_id)?;
    let root = vault::vault_root(&state, &vault_id)?;
    let mut profile = sync::load_profile(&state, &root, &record, true)?;
    let state_view = sync::state_for(&state, &vault_id, &profile, &root)?;
    profile.token = String::new();
    Ok(SyncProfileView {
        state: state_view,
        profile,
    })
}

/// 启动器使用的同步概览：不打开仓库数据库，也不写入任何配置文件。
#[tauri::command(async)]
fn sync_overview(state: State<'_, Arc<AppState>>) -> Result<Vec<SyncState>, CommandError> {
    Ok(sync::overview(&state_arc(&state)))
}

#[tauri::command(async)]
fn sync_profile_save(
    vault_id: String,
    profile: SyncProfile,
    state: State<'_, Arc<AppState>>,
) -> Result<SyncState, CommandError> {
    sync::save_profile(&state_arc(&state), &vault_id, profile)
}

/// 当前仓库可编辑或启动器就绪后调用：非活动仓库的后台同步从这一刻开始。
#[tauri::command(async)]
fn sync_scheduler_start(state: State<'_, Arc<AppState>>) -> Result<(), CommandError> {
    let state = state_arc(&state);
    state.sync_start.send_modify(|started| *started = true);
    state.wake_sync();
    Ok(())
}

#[tauri::command]
async fn sync_run_now(
    vault_id: String,
    runtime: State<'_, SyncRuntime>,
    state: State<'_, Arc<AppState>>,
) -> Result<SyncState, CommandError> {
    let state = state_arc(&state);
    let task_state = state.clone();
    let task_vault = vault_id.clone();
    let outcome = runtime
        .0
        .spawn(async move { sync::run_connection(&task_state, &task_vault, false).await })
        .await
        .map_err(|error| format!("同步任务异常结束：{error}"))?;
    if let Err(failure) = outcome {
        return Err(CommandError::new("sync-failed", failure.message));
    }
    let record = vault::precheck_vault(&state, &vault_id)?;
    let root = vault::vault_root(&state, &vault_id)?;
    let profile = sync::load_profile(&state, &root, &record, true)?;
    sync::state_for(&state, &vault_id, &profile, &root)
}

#[tauri::command(async)]
fn presence_publish(
    vault_id: String,
    update: Vec<u8>,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    let state = state_arc(&state);
    let label = window_label(&webview);
    ensure_window_vault(&state, &label, &vault_id)?;
    sync::forward_presence(
        &state,
        PresenceEnvelope {
            vault_id,
            source: label,
            update,
        },
    );
    Ok(())
}

#[tauri::command(async)]
fn note_create(
    request: CreateNoteRequest,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &request.vault_id)?;
    operations::create_note(
        &state,
        &request.vault_id,
        request.parent_id.as_deref(),
        &request.name,
        &request.initial_content,
        request.base_tree_revision,
        &request.operation_id,
    )
}

#[tauri::command(async)]
fn folder_create(
    vault_id: String,
    parent_id: Option<String>,
    name: String,
    base_tree_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    operations::create_folder(
        &state,
        &vault_id,
        parent_id.as_deref(),
        &name,
        base_tree_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn node_rename(
    request: RenameNodeRequest,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &request.vault_id)?;
    if request.update_links {
        return operations::rename_node_and_links(
            &state,
            &request.vault_id,
            &request.node_id,
            &request.name,
            request.base_tree_revision,
            &request.operation_id,
        );
    }
    operations::rename_node(
        &state,
        &request.vault_id,
        &request.node_id,
        &request.name,
        request.base_tree_revision,
        &request.operation_id,
    )
}

#[tauri::command(async)]
fn node_move(
    vault_id: String,
    node_id: String,
    target_folder_id: Option<String>,
    base_tree_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    operations::move_node(
        &state,
        &vault_id,
        &node_id,
        target_folder_id.as_deref(),
        base_tree_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn node_duplicate(
    vault_id: String,
    node_id: String,
    base_tree_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    operations::duplicate_node(
        &state,
        &vault_id,
        &node_id,
        base_tree_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn node_delete(
    vault_id: String,
    node_id: String,
    base_tree_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    operations::delete_node(
        &state,
        &vault_id,
        &node_id,
        base_tree_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn trash_restore(
    vault_id: String,
    trash_entry_id: String,
    target_folder_id: Option<String>,
    base_tree_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    operations::restore_trash(
        &state,
        &vault_id,
        &trash_entry_id,
        target_folder_id.as_deref(),
        base_tree_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn asset_import(
    request: ImportAssetRequest,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &request.vault_id)?;
    operations::import_asset(
        &state,
        &request.vault_id,
        &request.note_id,
        &request.original_name,
        &request.data,
        request.base_tree_revision,
        &request.operation_id,
    )
}

#[tauri::command(async)]
fn document_read(
    vault_id: String,
    document_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<DocumentSnapshot, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    vault::read_document(&state, &vault_id, &document_id)
}

#[tauri::command(async)]
fn document_apply(
    vault_id: String,
    document_id: String,
    updates: Vec<Vec<u8>>,
    base_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<DocumentSnapshot, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    vault::apply_document(
        &state,
        &vault_id,
        &document_id,
        &updates,
        base_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn document_save(
    vault_id: String,
    document_id: String,
    content: String,
    base_revision: i64,
    operation_id: String,
    webview: WebviewWindow,
    state: State<'_, Arc<AppState>>,
) -> Result<DocumentSnapshot, CommandError> {
    let state = state_arc(&state);
    ensure_window_vault(&state, &window_label(&webview), &vault_id)?;
    vault::save_document(
        &state,
        &vault_id,
        &document_id,
        &content,
        base_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn mcp_config_get(state: State<'_, Arc<AppState>>) -> Result<agent::McpConfig, CommandError> {
    agent::get_config(&state_arc(&state))
}

#[tauri::command(async)]
fn mcp_config_save(
    request: agent::McpConfigInput,
    state: State<'_, Arc<AppState>>,
) -> Result<agent::McpConfig, CommandError> {
    agent::save_config(&state_arc(&state), request)
}

#[tauri::command(async)]
fn plugin_manifest_schema() -> Value {
    plugins::manifest_schema()
}

#[tauri::command(async)]
fn plugin_import(
    source: String,
    state: State<'_, Arc<AppState>>,
) -> Result<plugins::InstalledPlugin, CommandError> {
    let state = state_arc(&state);
    let installed = plugins::import(&state, Path::new(&source))?;
    state.emit(CoreEvent::PluginsChanged);
    Ok(installed)
}

#[tauri::command(async)]
fn plugin_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<plugins::InstalledPlugin>, CommandError> {
    plugins::list(&state_arc(&state))
}

#[tauri::command(async)]
fn plugin_set_enabled(
    plugin_id: String,
    enabled: bool,
    state: State<'_, Arc<AppState>>,
) -> Result<plugins::InstalledPlugin, CommandError> {
    let state = state_arc(&state);
    let installed = plugins::set_enabled(&state, &plugin_id, enabled)?;
    state.emit(CoreEvent::PluginsChanged);
    Ok(installed)
}

#[tauri::command(async)]
fn plugin_remove(plugin_id: String, state: State<'_, Arc<AppState>>) -> Result<(), CommandError> {
    let state = state_arc(&state);
    plugins::remove(&state, &plugin_id)?;
    state.emit(CoreEvent::PluginsChanged);
    Ok(())
}

#[tauri::command(async)]
fn plugin_read_resource(
    plugin_id: String,
    path: String,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<u8>, CommandError> {
    plugins::read_resource(&state_arc(&state), &plugin_id, &path)
}

#[tauri::command(async)]
fn plugin_storage_get(
    plugin_id: String,
    key: String,
    state: State<'_, Arc<AppState>>,
) -> Result<Value, CommandError> {
    plugins::storage_get(&state_arc(&state), &plugin_id, &key)
}

#[tauri::command(async)]
fn plugin_storage_set(
    plugin_id: String,
    key: String,
    value: Value,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    plugins::storage_set(&state_arc(&state), &plugin_id, &key, value)
}

#[tauri::command(async)]
fn plugin_sync_vault(
    plugin_id: String,
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<Vault, CommandError> {
    let state = state_arc(&state);
    sync::authorize_plugin_provider(&state, &vault_id, &plugin_id)?;
    vault::scan_and_emit(&state, &vault_id, Some("plugin-sync-scan"))
}

#[tauri::command(async)]
fn plugin_sync_document_read(
    plugin_id: String,
    vault_id: String,
    document_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<DocumentSnapshot, CommandError> {
    let state = state_arc(&state);
    sync::authorize_plugin_provider(&state, &vault_id, &plugin_id)?;
    vault::read_document(&state, &vault_id, &document_id)
}

#[tauri::command(async)]
fn plugin_sync_document_save(
    plugin_id: String,
    vault_id: String,
    document_id: String,
    content: String,
    base_revision: i64,
    operation_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<DocumentSnapshot, CommandError> {
    let state = state_arc(&state);
    sync::authorize_plugin_provider(&state, &vault_id, &plugin_id)?;
    vault::save_document(
        &state,
        &vault_id,
        &document_id,
        &content,
        base_revision,
        &operation_id,
    )
}

#[tauri::command(async)]
fn plugin_sync_asset_read(
    plugin_id: String,
    vault_id: String,
    asset_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<u8>, CommandError> {
    let state = state_arc(&state);
    sync::authorize_plugin_provider(&state, &vault_id, &plugin_id)?;
    vault::read_asset(&state, &vault_id, &asset_id)
}

#[tauri::command(async)]
fn plugin_sync_asset_import(
    plugin_id: String,
    request: ImportAssetRequest,
    state: State<'_, Arc<AppState>>,
) -> Result<NodeOperationResult, CommandError> {
    let state = state_arc(&state);
    sync::authorize_plugin_provider(&state, &request.vault_id, &plugin_id)?;
    operations::import_asset(
        &state,
        &request.vault_id,
        &request.note_id,
        &request.original_name,
        &request.data,
        request.base_tree_revision,
        &request.operation_id,
    )
}

#[tauri::command(async)]
fn plugin_sync_complete(
    plugin_id: String,
    vault_id: String,
    result: PluginSyncResult,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    sync::complete_plugin_sync(&state_arc(&state), &vault_id, &plugin_id, result)
}

#[tauri::command]
async fn sync_test_connection(
    vault_id: String,
    mut profile: SyncProfile,
    state: State<'_, Arc<AppState>>,
) -> Result<(), CommandError> {
    let state = state_arc(&state);
    let (current, _) = sync::context_of(&state, &vault_id, false)?;
    if profile.token.is_empty() {
        profile.token = current.token;
    }
    sync::validate_server_url(&profile)?;
    if profile.mode != SyncMode::WebDav {
        return Err(CommandError::new(
            "sync-test-unsupported",
            "这个同步方式由对应客户端执行连接测试。",
        ));
    }
    // WebDAV 使用阻塞客户端，必须放到阻塞线程执行：在异步上下文里创建或丢弃它的运行时会 panic
    tauri::async_runtime::spawn_blocking(move || webdav::test(&profile))
        .await
        .map_err(|error| CommandError::new("sync-test-failed", format!("连接测试异常结束：{error}")))?
}

#[tauri::command(async)]
fn plugin_sync_pending(
    webview: WebviewWindow,
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Vec<PluginSyncRequest> {
    sync::pending_plugin_sync(&state_arc(&state))
        .into_iter()
        .filter(|request| {
            let mut windows = active_windows(&app, &request.vault_id);
            if windows.is_empty() {
                windows = app.webview_windows().into_keys().collect();
            }
            windows.sort();
            windows.first().map(String::as_str) == Some(webview.label())
        })
        .collect()
}

#[tauri::command(async)]
fn trash_list(
    vault_id: String,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<TrashEntry>, CommandError> {
    vault::trash_entries(&state_arc(&state), &vault_id)
}

fn active_windows(app: &AppHandle, vault_id: &str) -> Vec<String> {
    app.state::<Arc<AppState>>()
        .session()
        .map(|session| session.windows_of(vault_id))
        .unwrap_or_default()
}

/// 核心信号只送到把该仓库作为活动仓库的窗口；同一仓库的其他窗口不受影响。
fn install_events(app: &AppHandle, state: &Arc<AppState>) {
    let app = app.clone();
    state.subscribe(Box::new(move |event| match event {
        CoreEvent::VaultChanged(change) => {
            let windows = active_windows(&app, &change.vault_id);
            for window in windows {
                let _ = app.emit_to(window, "vault-tree-changed", change);
            }
        }
        CoreEvent::VaultError { vault_id, message } => {
            let windows = active_windows(&app, vault_id);
            for window in windows {
                let _ = app.emit_to(
                    window,
                    "vault-error",
                    serde_json::json!({ "vaultId": vault_id, "message": message }),
                );
            }
        }
        CoreEvent::VaultScan(scan) => {
            let windows = active_windows(&app, &scan.vault_id);
            for window in windows {
                let _ = app.emit_to(window, "vault-scan", scan);
            }
        }
        CoreEvent::SessionChanged => {
            let _ = app.emit("session-changed", ());
        }
        CoreEvent::SyncChanged(sync_state) => {
            let _ = app.emit("vault-sync-changed", sync_state);
        }
        CoreEvent::PluginsChanged => {
            let _ = app.emit("plugins-changed", ());
        }
        CoreEvent::PluginSyncRequested(request) => {
            let mut windows = active_windows(&app, &request.vault_id);
            if windows.is_empty() {
                windows = app.webview_windows().into_keys().collect();
            }
            windows.sort();
            if let Some(window) = windows.first() {
                let _ = app.emit_to(window, "plugin-sync-requested", request);
            }
        }
        CoreEvent::Presence(presence) => {
            let windows = active_windows(&app, &presence.vault_id);
            for window in windows
                .into_iter()
                .filter(|window| window != &presence.source)
            {
                let _ = app.emit_to(window, "vault-presence", &presence);
            }
        }
    }));
}

/// 第二次启动应用时不再创建第二个进程，而是激活已有窗口或新建窗口，
/// 避免两个进程同时写设备会话与仓库数据库。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn focus_existing_window(app: &AppHandle) {
    let windows = app.webview_windows();
    let target = windows
        .get("main")
        .cloned()
        .or_else(|| windows.values().next().cloned());
    match target {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        None => {
            let state = app.state::<Arc<AppState>>();
            let preferences = startup::read_boot_preferences(&state.config_dir);
            if let Err(error) = startup::create_window(app, "main", None, &preferences) {
                eprintln!("无法创建主窗口：{error}");
            }
        }
    }
}

pub fn run_cli() -> Option<Result<(), String>> {
    cli::run_from_args()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 进程进入应用代码的时刻是全部启动阶段的时间基准
    let entered_ms = storage::epoch_ms(std::time::SystemTime::now());
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_vnidrop_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_existing_window(app);
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all())
                .build(),
        );
    builder
        .setup(move |app| {
            // 配置目录默认位于系统的应用数据目录；设置 MONI_NOTES_CONFIG_DIR 时使用指定目录，让验收运行与真实用户数据相互隔离
            let config_dir = match std::env::var_os("MONI_NOTES_CONFIG_DIR") {
                Some(path) => {
                    let path = PathBuf::from(path);
                    if !path.is_absolute() {
                        return Err("MONI_NOTES_CONFIG_DIR 必须是绝对路径。".into());
                    }
                    path
                }
                None => app
                    .path()
                    .app_config_dir()
                    .map_err(|error| error.to_string())?,
            };
            let state = Arc::new(AppState::new(config_dir).map_err(|error| error.to_string())?);
            let preferences = startup::read_boot_preferences(&state.config_dir);
            let _ = state.record_stage("process-start", entered_ms, "rust", None);
            install_events(app.handle(), &state);
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .map_err(|error| format!("无法创建同步运行时：{error}"))?;
            runtime
                .block_on(agent::start(state.clone()))
                .map_err(|error| error.message)?;
            app.manage(SyncRuntime(runtime.handle().clone()));
            app.manage(state.clone());
            let scheduler = sync::Scheduler::new(state.clone(), sync::BACKGROUND_INTERVAL);
            std::thread::spawn(move || runtime.block_on(scheduler.run()));
            startup::create_window(app.handle(), "main", None, &preferences)
                .map_err(|error| format!("无法创建主窗口：{error}"))?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<Arc<AppState>>();
                if let Err(error) = vault::window_closed(&state, window.label()) {
                    eprintln!("窗口关闭时无法保存仓库归属：{}", error.message);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_native_info,
            mobile_workspace_home,
            mobile_import_target,
            mobile_prepare_import,
            mobile_complete_import,
            mobile_export_snapshot,
            session_boot,
            session_list,
            session_retry_boot,
            session_save_ui,
            session_reset_after_backup,
            settings_save,
            settings_reset_after_backup,
            startup_stage,
            vault_inspect,
            vault_precheck,
            vault_refresh_availability,
            vault_check_create,
            vault_switch,
            vault_open,
            vault_create,
            vault_set_team,
            vault_close,
            vault_remove_recent,
            vault_relocate,
            vault_copy,
            vault_rescan,
            vault_start_scan,
            vault_search,
            vault_backlinks,
            window_open_vault,
            legacy_migrate,
            legacy_forget,
            sync_profile_get,
            sync_profile_save,
            sync_overview,
            sync_scheduler_start,
            sync_run_now,
            presence_publish,
            note_create,
            folder_create,
            node_rename,
            node_move,
            node_duplicate,
            node_delete,
            trash_restore,
            trash_list,
            asset_import,
            document_read,
            document_apply,
            document_save,
            mcp_config_get,
            mcp_config_save,
            plugin_manifest_schema,
            plugin_import,
            plugin_list,
            plugin_set_enabled,
            plugin_remove,
            plugin_read_resource,
            plugin_storage_get,
            plugin_storage_set,
            plugin_sync_vault,
            plugin_sync_document_read,
            plugin_sync_document_save,
            plugin_sync_asset_read,
            plugin_sync_asset_import,
            plugin_sync_complete,
            sync_test_connection,
            plugin_sync_pending,
        ])
        .run(tauri::generate_context!())
        .expect("Moni Notes 客户端启动失败");
}
