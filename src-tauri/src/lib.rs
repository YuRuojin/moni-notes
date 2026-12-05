mod cli;
mod model;
mod operations;
mod storage;
mod vault;

use model::*;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use storage::AppState;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    platform: String,
    app_name: String,
}

#[tauri::command]
fn get_native_info() -> NativeInfo {
    NativeInfo {
        platform: std::env::consts::OS.to_string(),
        app_name: "Moni Notes".to_string(),
    }
}

#[tauri::command(async)]
fn workspace_load(state: State<'_, AppState>) -> Result<WorkspaceSnapshot, String> {
    vault::refresh_trash(&state)?;
    state.snapshot()
}

#[tauri::command(async)]
fn workspace_save_preferences(
    preferences: WorkspacePreferences,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if !matches!(
        preferences.sort_mode.as_str(),
        "manual" | "name-asc" | "name-desc" | "modified" | "created"
    ) {
        return Err("目录排序方式无效。".into());
    }
    *state
        .preferences
        .lock()
        .map_err(|_| "工作区偏好锁已失效。".to_string())? = preferences;
    state.save_workspace()
}

#[tauri::command(async)]
fn settings_load(legacy: Option<String>, state: State<'_, AppState>) -> Result<Value, String> {
    state.load_settings(legacy)
}

#[tauri::command(async)]
fn settings_save(settings: Value, state: State<'_, AppState>) -> Result<(), String> {
    state.save_settings(settings)
}

#[tauri::command(async)]
fn vault_inspect(root_path: String) -> Result<VaultInspection, String> {
    vault::inspect_vault_folder(Path::new(&root_path))
}

#[tauri::command(async)]
fn vault_open(
    root_path: String,
    vault_type: Option<VaultType>,
    confirm_initialize: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vault, String> {
    let vault = vault::open_vault_folder(
        &state,
        Path::new(&root_path),
        vault_type,
        confirm_initialize,
    )?;
    vault::start_watcher(&app, &vault)?;
    vault::refresh_trash(&state)?;
    Ok(vault)
}

#[tauri::command(async)]
fn vault_create(
    parent_path: String,
    name: String,
    vault_type: VaultType,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vault, String> {
    let vault = vault::create_vault(&state, Path::new(&parent_path), &name, vault_type)?;
    vault::start_watcher(&app, &vault)?;
    Ok(vault)
}

#[tauri::command(async)]
fn vault_set_team(vault_id: String, state: State<'_, AppState>) -> Result<Vault, String> {
    vault::set_team(&state, &vault_id)
}

#[tauri::command(async)]
fn vault_close(vault_id: String, state: State<'_, AppState>) -> Result<(), String> {
    vault::close_vault(&state, &vault_id)
}

#[tauri::command(async)]
fn vault_remove_mount(vault_id: String, state: State<'_, AppState>) -> Result<(), String> {
    vault::remove_vault_mount(&state, &vault_id)
}

#[tauri::command(async)]
fn vault_relocate(
    vault_id: String,
    root_path: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vault, String> {
    let vault = vault::relocate_vault(&state, &vault_id, Path::new(&root_path))?;
    vault::start_watcher(&app, &vault)?;
    Ok(vault)
}

#[tauri::command(async)]
fn vault_rescan(vault_id: String, app: AppHandle) -> Result<Vault, String> {
    vault::scan_and_emit(&app, &vault_id, Some(Uuid::new_v4().to_string()))
}

fn emit_node_result(app: &AppHandle, result: &NodeOperationResult) -> Result<(), String> {
    app.emit(
        vault::VAULT_EVENT,
        VaultChangeEvent {
            vault_id: result.vault_id.clone(),
            changes: result.changes.clone(),
            tree_revision: result.tree_revision,
            operation_id: result.operation_id.clone(),
        },
    )
    .map_err(|error| error.to_string())
}

#[tauri::command(async)]
fn note_create(
    request: CreateNoteRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::create_note(
        &state,
        &request.vault_id,
        request.parent_id.as_deref(),
        &request.name,
        &request.initial_content,
        request.base_tree_revision,
        &request.operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn folder_create(
    vault_id: String,
    parent_id: Option<String>,
    name: String,
    base_tree_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::create_folder(
        &state,
        &vault_id,
        parent_id.as_deref(),
        &name,
        base_tree_revision,
        &operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn node_rename(
    vault_id: String,
    node_id: String,
    name: String,
    base_tree_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::rename_node(
        &state,
        &vault_id,
        &node_id,
        &name,
        base_tree_revision,
        &operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn node_move(
    vault_id: String,
    node_id: String,
    target_folder_id: Option<String>,
    base_tree_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::move_node(
        &state,
        &vault_id,
        &node_id,
        target_folder_id.as_deref(),
        base_tree_revision,
        &operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn node_duplicate(
    vault_id: String,
    node_id: String,
    base_tree_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::duplicate_node(
        &state,
        &vault_id,
        &node_id,
        base_tree_revision,
        &operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn node_delete(
    vault_id: String,
    node_id: String,
    base_tree_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::delete_node(
        &state,
        &vault_id,
        &node_id,
        base_tree_revision,
        &operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn trash_restore(
    vault_id: String,
    trash_entry_id: String,
    target_folder_id: Option<String>,
    base_tree_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::restore_trash(
        &state,
        &vault_id,
        &trash_entry_id,
        target_folder_id.as_deref(),
        base_tree_revision,
        &operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn asset_import(
    request: ImportAssetRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<NodeOperationResult, String> {
    let result = operations::import_asset(
        &state,
        &request.vault_id,
        &request.note_id,
        &request.original_name,
        &request.data,
        request.base_tree_revision,
        &request.operation_id,
    )?;
    emit_node_result(&app, &result)?;
    Ok(result)
}

#[tauri::command(async)]
fn document_read(
    vault_id: String,
    document_id: String,
    state: State<'_, AppState>,
) -> Result<DocumentSnapshot, String> {
    vault::read_document(&state, &vault_id, &document_id)
}

#[tauri::command(async)]
fn document_save(
    vault_id: String,
    document_id: String,
    content: String,
    base_revision: i64,
    operation_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DocumentSnapshot, String> {
    let snapshot = vault::save_document(
        &state,
        &vault_id,
        &document_id,
        &content,
        base_revision,
        &operation_id,
    )?;
    let (tree_revision, parent_id) = {
        let workspace = state
            .workspace
            .lock()
            .map_err(|_| "工作区锁已失效。".to_string())?;
        let vault = workspace
            .vaults
            .iter()
            .find(|vault| vault.id == vault_id)
            .ok_or_else(|| "找不到目标 Vault。".to_string())?;
        fn find_parent(nodes: &[TreeNode], id: &str, parent: Option<String>) -> Option<String> {
            for node in nodes {
                if node.id == id {
                    return parent;
                }
                if let Some(children) = &node.children {
                    if let Some(found) = find_parent(children, id, Some(node.id.clone())) {
                        return Some(found);
                    }
                }
            }
            None
        }
        (
            vault.tree_revision,
            find_parent(&vault.nodes, &snapshot.note.id, None),
        )
    };
    app.emit(
        vault::VAULT_EVENT,
        VaultChangeEvent {
            vault_id,
            changes: vec![TreeChange {
                kind: "upsert".into(),
                node: Some(snapshot.note.clone()),
                parent_id,
                node_id: Some(snapshot.note.id.clone()),
            }],
            tree_revision,
            operation_id,
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(snapshot)
}

#[tauri::command(async)]
fn legacy_vault_migrate(
    parent_path: String,
    legacy: LegacyMigrationVault,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vault, String> {
    let vault = vault::migrate_legacy_vault(&state, Path::new(&parent_path), legacy)?;
    vault::start_watcher(&app, &vault)?;
    Ok(vault)
}

pub fn run_cli() -> Option<Result<(), String>> {
    cli::run_from_args()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let config_dir = app
                .path()
                .app_config_dir()
                .map_err(|error| error.to_string())?;
            app.manage(AppState::new(config_dir)?);
            let vaults = app
                .state::<AppState>()
                .workspace
                .lock()
                .map_err(|_| "工作区锁已失效。".to_string())?
                .vaults
                .clone();
            for vault in vaults.into_iter().filter(|vault| vault.mounted) {
                if !PathBuf::from(&vault.root_path).exists() {
                    let state = app.state::<AppState>();
                    let mut workspace = state
                        .workspace
                        .lock()
                        .map_err(|_| "工作区锁已失效。".to_string())?;
                    if let Some(target) =
                        workspace.vaults.iter_mut().find(|item| item.id == vault.id)
                    {
                        target.availability = "missing".into();
                    }
                    drop(workspace);
                    state.save_workspace()?;
                    continue;
                }
                vault::scan_and_emit(app.handle(), &vault.id, Some(Uuid::new_v4().to_string()))?;
                vault::start_watcher(app.handle(), &vault)?;
            }
            let state = app.state::<AppState>();
            vault::refresh_trash(&state)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_native_info,
            workspace_load,
            workspace_save_preferences,
            settings_load,
            settings_save,
            vault_inspect,
            vault_open,
            vault_create,
            vault_set_team,
            vault_close,
            vault_remove_mount,
            vault_relocate,
            vault_rescan,
            note_create,
            folder_create,
            node_rename,
            node_move,
            node_duplicate,
            node_delete,
            trash_restore,
            asset_import,
            document_read,
            document_save,
            legacy_vault_migrate,
        ])
        .run(tauri::generate_context!())
        .expect("Moni Notes 客户端启动失败");
}
