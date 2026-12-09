use crate::model::*;
use crate::{operations, plugins, search, storage, vault};
use axum::extract::{DefaultBodyLimit, State as AxumState};
use axum::http::HeaderMap;
use axum::response::Json;
use axum::routing::post;
use axum::Router;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use storage::{AppState, CoreEvent};

const MCP_CONFIG_VERSION: u32 = 1;
const MAX_MCP_BODY_BYTES: usize = 24 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpVaultGrant {
    #[serde(default)]
    pub read: bool,
    #[serde(default)]
    pub write: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfig {
    pub version: u32,
    pub enabled: bool,
    pub token: String,
    pub endpoint: String,
    pub vaults: BTreeMap<String, McpVaultGrant>,
    pub plugins: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpConfigInput {
    pub enabled: bool,
    pub vaults: BTreeMap<String, McpVaultGrant>,
    pub plugins: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RpcRequest {
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RpcResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<CommandError>,
}

impl RpcResponse {
    fn success(value: Value) -> Self {
        Self {
            result: Some(value),
            error: None,
        }
    }

    fn failure(error: CommandError) -> Self {
        Self {
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EmptyQuery {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultOnlyQuery {
    vault_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchQuery {
    vault_id: String,
    query: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentQuery {
    vault_id: String,
    document_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PatchQuery {
    vault_id: String,
    document_id: String,
    content: String,
    base_revision: i64,
    operation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChangesQuery {
    vault_id: String,
    document_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InstallPluginQuery {
    source: Option<String>,
    files: Option<BTreeMap<String, String>>,
    enabled: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginQuery {
    plugin_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginEnabledQuery {
    plugin_id: String,
    enabled: bool,
}

fn config_path(state: &AppState) -> PathBuf {
    state.config_dir.join("mcp.json")
}

fn new_config() -> McpConfig {
    McpConfig {
        version: MCP_CONFIG_VERSION,
        enabled: false,
        token: format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        ),
        endpoint: String::new(),
        vaults: BTreeMap::new(),
        plugins: false,
    }
}

fn validate_config(config: &McpConfig) -> CoreResult<()> {
    if config.version != MCP_CONFIG_VERSION {
        return Err(CommandError::new(
            "mcp-config-version",
            format!("外部 Agent 配置版本 {} 不受支持。", config.version),
        ));
    }
    if config.token.len() < 32 {
        return Err(CommandError::new(
            "mcp-config-invalid",
            "外部 Agent 访问令牌无效。",
        ));
    }
    Ok(())
}

fn load_or_create(state: &AppState) -> CoreResult<McpConfig> {
    let path = config_path(state);
    if path.exists() {
        let config: McpConfig = storage::read_json(&path)?;
        validate_config(&config)?;
        return Ok(config);
    }
    let config = new_config();
    storage::write_json(&path, &config)?;
    Ok(config)
}

pub fn get_config(state: &AppState) -> CoreResult<McpConfig> {
    load_or_create(state)
}

pub fn save_config(state: &AppState, input: McpConfigInput) -> CoreResult<McpConfig> {
    let mut config = load_or_create(state)?;
    let session = state.session()?;
    for vault_id in input.vaults.keys() {
        if session.record(vault_id).is_none() {
            return Err(CommandError::new(
                "vault-unknown",
                format!("不能授权未知仓库 {vault_id}。"),
            ));
        }
    }
    config.enabled = input.enabled;
    config.vaults = input.vaults;
    config.plugins = input.plugins;
    storage::write_json(&config_path(state), &config)?;
    Ok(config)
}

fn failure(code: &str, message: impl Into<String>) -> CommandError {
    CommandError::new(code, message)
}

fn authorize_read(config: &McpConfig, vault_id: &str) -> CoreResult<()> {
    if config.vaults.get(vault_id).is_some_and(|grant| grant.read) {
        Ok(())
    } else {
        Err(failure(
            "mcp-vault-read-denied",
            "外部 Agent 没有这个仓库的读取权限。",
        ))
    }
}

fn authorize_write(config: &McpConfig, vault_id: &str) -> CoreResult<()> {
    if config.vaults.get(vault_id).is_some_and(|grant| grant.write) {
        Ok(())
    } else {
        Err(failure(
            "mcp-vault-write-denied",
            "外部 Agent 没有这个仓库的写入权限。",
        ))
    }
}

fn authorize_plugins(config: &McpConfig) -> CoreResult<()> {
    if config.plugins {
        Ok(())
    } else {
        Err(failure(
            "mcp-plugins-denied",
            "外部 Agent 没有插件管理权限。",
        ))
    }
}

fn params<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value)
        .map_err(|error| failure("mcp-params-invalid", format!("调用参数无效：{error}")))
}

fn output<T: Serialize>(value: T) -> CoreResult<Value> {
    serde_json::to_value(value).map_err(|error| error.to_string().into())
}

fn check_operation_id(value: &str) -> CoreResult<()> {
    if value.starts_with("mcp:") && value.len() <= 200 && !value.chars().any(char::is_whitespace) {
        Ok(())
    } else {
        Err(failure(
            "mcp-operation-id-invalid",
            "外部 Agent 写入的 operationId 必须以 mcp: 开头，且不能包含空白字符。",
        ))
    }
}

fn dispatch(state: Arc<AppState>, token: &str, request: RpcRequest) -> CoreResult<Value> {
    let config = load_or_create(&state)?;
    if !config.enabled {
        return Err(failure("mcp-disabled", "外部 Agent 接口尚未启用。"));
    }
    if Sha256::digest(token.as_bytes()) != Sha256::digest(config.token.as_bytes()) {
        return Err(failure("mcp-unauthorized", "外部 Agent 访问令牌无效。"));
    }
    match request.method.as_str() {
        "list_vaults" => {
            params::<EmptyQuery>(request.params)?;
            let session = state.session()?;
            output(
                session
                    .recent_vaults
                    .into_iter()
                    .filter(|record| {
                        config
                            .vaults
                            .get(&record.id)
                            .is_some_and(|grant| grant.read || grant.write)
                    })
                    .collect::<Vec<_>>(),
            )
        }
        "get_vault" => {
            let query: VaultOnlyQuery = params(request.params)?;
            authorize_read(&config, &query.vault_id)?;
            let record = state
                .session()?
                .record(&query.vault_id)
                .cloned()
                .ok_or_else(|| failure("vault-unknown", "找不到目标仓库。"))?;
            let tree_revision = vault::tree_revision(&state, &query.vault_id)?;
            output(json!({
                "vault": record,
                "treeRevision": tree_revision,
            }))
        }
        "search_documents" => {
            let query: SearchQuery = params(request.params)?;
            authorize_read(&config, &query.vault_id)?;
            output(search::search(&state, &query.vault_id, &query.query)?)
        }
        "read_document" => {
            let query: DocumentQuery = params(request.params)?;
            authorize_read(&config, &query.vault_id)?;
            output(vault::read_document(
                &state,
                &query.vault_id,
                &query.document_id,
            )?)
        }
        "list_backlinks" => {
            let query: DocumentQuery = params(request.params)?;
            authorize_read(&config, &query.vault_id)?;
            output(search::backlinks(
                &state,
                &query.vault_id,
                &query.document_id,
            )?)
        }
        "get_revision" => {
            let query: DocumentQuery = params(request.params)?;
            authorize_read(&config, &query.vault_id)?;
            let snapshot = vault::read_document(&state, &query.vault_id, &query.document_id)?;
            output(json!({
                "vaultId": query.vault_id,
                "documentId": query.document_id,
                "revision": snapshot.revision,
                "updatedAt": snapshot.updated_at,
            }))
        }
        "list_changes" => {
            let query: ChangesQuery = params(request.params)?;
            authorize_read(&config, &query.vault_id)?;
            output(vault::list_changes(
                &state,
                &query.vault_id,
                query.document_id.as_deref(),
                query.limit.unwrap_or(50),
            )?)
        }
        "create_document" => {
            let query: CreateNoteRequest = params(request.params)?;
            authorize_write(&config, &query.vault_id)?;
            check_operation_id(&query.operation_id)?;
            output(operations::create_note(
                &state,
                &query.vault_id,
                query.parent_id.as_deref(),
                &query.name,
                &query.initial_content,
                query.base_tree_revision,
                &query.operation_id,
            )?)
        }
        "apply_document_patch" => {
            let query: PatchQuery = params(request.params)?;
            authorize_write(&config, &query.vault_id)?;
            check_operation_id(&query.operation_id)?;
            output(vault::save_document(
                &state,
                &query.vault_id,
                &query.document_id,
                &query.content,
                query.base_revision,
                &query.operation_id,
            )?)
        }
        "get_plugin_manifest_schema" => {
            authorize_plugins(&config)?;
            Ok(plugins::manifest_schema())
        }
        "list_plugins" => {
            authorize_plugins(&config)?;
            output(plugins::list(&state)?)
        }
        "install_plugin" => {
            authorize_plugins(&config)?;
            let query: InstallPluginQuery = params(request.params)?;
            let installed = match (query.source, query.files) {
                (Some(source), None) => plugins::import(&state, Path::new(&source))?,
                (None, Some(files)) => plugins::import_text(&state, files)?,
                _ => {
                    return Err(failure(
                        "mcp-params-invalid",
                        "install_plugin 必须且只能提供 source 或 files。",
                    ))
                }
            };
            let installed = if let Some(enabled) = query.enabled {
                plugins::set_enabled(&state, &installed.manifest.id, enabled)?
            } else {
                installed
            };
            state.emit(CoreEvent::PluginsChanged);
            output(installed)
        }
        "set_plugin_enabled" => {
            authorize_plugins(&config)?;
            let query: PluginEnabledQuery = params(request.params)?;
            let installed = plugins::set_enabled(&state, &query.plugin_id, query.enabled)?;
            state.emit(CoreEvent::PluginsChanged);
            output(installed)
        }
        "remove_plugin" => {
            authorize_plugins(&config)?;
            let query: PluginQuery = params(request.params)?;
            plugins::remove(&state, &query.plugin_id)?;
            state.emit(CoreEvent::PluginsChanged);
            Ok(Value::Null)
        }
        _ => Err(failure(
            "mcp-method-unknown",
            format!("未知外部 Agent 方法：{}", request.method),
        )),
    }
}

async fn handle_rpc(
    AxumState(state): AxumState<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<RpcRequest>,
) -> Json<RpcResponse> {
    let token = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default()
        .to_string();
    let result = tokio::task::spawn_blocking(move || dispatch(state, &token, request)).await;
    let response = match result {
        Ok(Ok(value)) => RpcResponse::success(value),
        Ok(Err(error)) => RpcResponse::failure(error),
        Err(error) => RpcResponse::failure(failure(
            "mcp-task-failed",
            format!("外部 Agent 调用无法完成：{error}"),
        )),
    };
    Json(response)
}

pub async fn start(state: Arc<AppState>) -> CoreResult<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("无法启动外部 Agent 本地接口：{error}"))?;
    let address = listener
        .local_addr()
        .map_err(|error| format!("无法读取外部 Agent 本地地址：{error}"))?;
    let mut config = load_or_create(&state)?;
    config.endpoint = format!("http://{address}");
    storage::write_json(&config_path(&state), &config)?;
    let application = Router::new()
        .route("/rpc", post(handle_rpc))
        .layer(DefaultBodyLimit::max(MAX_MCP_BODY_BYTES))
        .with_state(state);
    tokio::spawn(async move {
        axum::serve(listener, application)
            .await
            .expect("外部 Agent 本地接口意外停止");
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn state(name: &str) -> Arc<AppState> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join(".scratch")
            .join(format!("mcp-{name}-{}", uuid::Uuid::new_v4()));
        Arc::new(AppState::new(root).unwrap())
    }

    fn call(state: &Arc<AppState>, method: &str, params: Value) -> CoreResult<Value> {
        let token = get_config(state)?.token;
        dispatch(
            state.clone(),
            &token,
            RpcRequest {
                method: method.into(),
                params,
            },
        )
    }

    #[test]
    fn rejects_disabled_and_unauthorized_calls() {
        let state = state("authorization");
        let disabled = call(&state, "list_vaults", json!({})).unwrap_err();
        assert_eq!(disabled.code, "mcp-disabled");
        let mut config = get_config(&state).unwrap();
        config.enabled = true;
        storage::write_json(&config_path(&state), &config).unwrap();
        let denied = dispatch(
            state.clone(),
            "wrong-token",
            RpcRequest {
                method: "list_vaults".into(),
                params: json!({}),
            },
        )
        .unwrap_err();
        assert_eq!(denied.code, "mcp-unauthorized");
    }

    #[test]
    fn upgrades_v3_history_with_backup() {
        let state = state("migration");
        let created = vault::create_vault(
            &state,
            "main",
            &state.config_dir,
            "历史迁移",
            VaultType::Personal,
            false,
        )
        .unwrap();
        let note = operations::create_note(
            &state,
            &created.vault.id,
            None,
            "旧历史",
            "正文",
            created.vault.tree_revision,
            "app:create-history",
        )
        .unwrap();
        let document_id = note.selected_id.unwrap();
        let root = PathBuf::from(&created.vault.root_path);
        vault::close_all(&state).unwrap();
        let database = vault::connection(&root).unwrap();
        database
            .execute_batch(
                "ALTER TABLE history DROP COLUMN source;
                 INSERT OR REPLACE INTO meta (key, value) VALUES ('schemaVersion', '3');",
            )
            .unwrap();
        drop(database);

        let upgraded = vault::connection(&root).unwrap();
        let source: String = upgraded
            .query_row(
                "SELECT source FROM history WHERE document_id = ?1",
                params![document_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(source, "app");
        assert!(root
            .join(".moninote/backups/core-before-v4.sqlite")
            .exists());
    }

    #[test]
    fn executes_real_document_and_plugin_workflows() {
        let state = state("workflow");
        let created = vault::create_vault(
            &state,
            "main",
            &state.config_dir,
            "MCP 验收",
            VaultType::Personal,
            false,
        )
        .unwrap();
        let vault_id = created.vault.id;
        let mut config = get_config(&state).unwrap();
        config.enabled = true;
        config.vaults.insert(
            vault_id.clone(),
            McpVaultGrant {
                read: true,
                write: true,
            },
        );
        config.plugins = true;
        storage::write_json(&config_path(&state), &config).unwrap();

        let vault_state = call(&state, "get_vault", json!({ "vaultId": vault_id })).unwrap();
        assert_eq!(vault_state["treeRevision"], created.vault.tree_revision);
        let note = call(
            &state,
            "create_document",
            json!({
                "vaultId": vault_id,
                "parentId": null,
                "name": "Agent 笔记",
                "initialContent": "# 初始正文",
                "baseTreeRevision": created.vault.tree_revision,
                "operationId": "mcp:create-note"
            }),
        )
        .unwrap();
        let document_id = note["selectedId"].as_str().unwrap().to_string();
        let read = call(
            &state,
            "read_document",
            json!({ "vaultId": vault_id, "documentId": document_id }),
        )
        .unwrap();
        assert_eq!(read["content"], "# 初始正文");
        assert_eq!(read["revision"], 0);

        let saved = call(
            &state,
            "apply_document_patch",
            json!({
                "vaultId": vault_id,
                "documentId": document_id,
                "content": "# Agent 已修改",
                "baseRevision": 0,
                "operationId": "mcp:save-note"
            }),
        )
        .unwrap();
        assert_eq!(saved["revision"], 1);
        let repeated = call(
            &state,
            "apply_document_patch",
            json!({
                "vaultId": vault_id,
                "documentId": document_id,
                "content": "# Agent 已修改",
                "baseRevision": 0,
                "operationId": "mcp:save-note"
            }),
        )
        .unwrap();
        assert_eq!(repeated["revision"], 1);
        let stale = call(
            &state,
            "apply_document_patch",
            json!({
                "vaultId": vault_id,
                "documentId": document_id,
                "content": "过期写入",
                "baseRevision": 0,
                "operationId": "mcp:stale-note"
            }),
        )
        .unwrap_err();
        assert_eq!(stale.code, "document-revision");
        let changes = call(
            &state,
            "list_changes",
            json!({ "vaultId": vault_id, "documentId": document_id }),
        )
        .unwrap();
        assert_eq!(changes[0]["source"], "mcp");

        let plugin = call(
            &state,
            "install_plugin",
            json!({
                "enabled": true,
                "files": {
                    "manifest.json": serde_json::to_string(&json!({
                        "apiVersion": 1,
                        "id": "agent-created",
                        "name": "Agent 创建",
                        "version": "1.0.0",
                        "minAppVersion": "0.1.0",
                        "description": "外部 Agent 创建",
                        "permissions": [],
                        "networkDomains": [],
                        "themes": [],
                        "commands": [],
                        "views": [],
                        "events": []
                    })).unwrap(),
                    "README.txt": "由 MCP 提交"
                }
            }),
        )
        .unwrap();
        assert_eq!(plugin["manifest"]["id"], "agent-created");
        assert_eq!(plugin["enabled"], true);
        let disabled = call(
            &state,
            "set_plugin_enabled",
            json!({ "pluginId": "agent-created", "enabled": false }),
        )
        .unwrap();
        assert_eq!(disabled["enabled"], false);
        call(
            &state,
            "remove_plugin",
            json!({ "pluginId": "agent-created" }),
        )
        .unwrap();
        assert_eq!(call(&state, "list_plugins", json!({})).unwrap(), json!([]));

        config.plugins = false;
        config.vaults.get_mut(&vault_id).unwrap().write = false;
        storage::write_json(&config_path(&state), &config).unwrap();
        assert_eq!(
            call(&state, "list_plugins", json!({})).unwrap_err().code,
            "mcp-plugins-denied"
        );
        assert_eq!(
            call(
                &state,
                "apply_document_patch",
                json!({
                    "vaultId": vault_id,
                    "documentId": document_id,
                    "content": "越权写入",
                    "baseRevision": 1,
                    "operationId": "mcp:denied"
                })
            )
            .unwrap_err()
            .code,
            "mcp-vault-write-denied"
        );
        vault::close_all(&state).unwrap();
    }
}
