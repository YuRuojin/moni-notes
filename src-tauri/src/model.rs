use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const SESSION_VERSION: u32 = 3;
pub const VAULT_SCHEMA_VERSION: u32 = 4;
pub const SYNC_PROTOCOL_VERSION: u32 = 2;
pub const SYNC_PROFILE_VERSION: u32 = 2;

pub type CoreResult<T> = Result<T, CommandError>;

/// 命令失败的统一结构。前端根据 `code` 选择恢复操作，`message` 直接展示给用户。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl CommandError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(code: &str, message: impl Into<String>, details: Value) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: Some(details),
        }
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::new("internal", message)
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self::new("internal", message)
    }
}

impl From<rusqlite::Error> for CommandError {
    fn from(error: rusqlite::Error) -> Self {
        Self::new("internal", format!("本地数据库操作失败：{error}"))
    }
}

impl From<std::io::Error> for CommandError {
    fn from(error: std::io::Error) -> Self {
        Self::new("internal", format!("文件操作失败：{error}"))
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}", self.message)
    }
}

/// 命令行验收程序使用字符串作为错误类型。
impl From<CommandError> for String {
    fn from(error: CommandError) -> String {
        format!("[{}] {}", error.code, error.message)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum VaultType {
    Personal,
    Team,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultManifest {
    pub version: u32,
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub vault_type: VaultType,
    pub created_at: String,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Note,
    Asset,
    Folder,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub id: String,
    pub vault_id: String,
    pub name: String,
    pub kind: NodeKind,
    pub path: String,
    pub created_at: String,
    pub updated_at: String,
    pub revision: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<TreeNode>>,
}

/// 当前窗口活动仓库的目录快照。Rust 不在内存中保存其他仓库的目录树。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Vault {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub vault_type: VaultType,
    pub description: String,
    pub root_path: String,
    pub availability: String,
    pub tree_revision: i64,
    pub scan_errors: Vec<String>,
    pub nodes: Vec<TreeNode>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    pub id: String,
    pub vault_id: String,
    pub original_path: String,
    pub deleted_at: String,
    pub node: TreeNode,
    pub storage_path: String,
}

/// 设备会话中的最近仓库记录。记录只表示设备知道这个仓库，不加载目录与正文。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultRecord {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub vault_type: VaultType,
    pub root_path: String,
    pub last_opened_at: String,
    pub availability: String,
    pub message: Option<String>,
}

/// 按 `vaultId` 保存的独立界面会话。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultUiSession {
    pub expanded_ids: Vec<String>,
    pub selected_id: Option<String>,
    pub open_tabs: Vec<String>,
    pub open_document_id: Option<String>,
    pub scroll_top: f64,
    pub sidebar_visible: bool,
    pub info_tab: String,
    pub view: String,
    pub search_query: String,
    pub sort_mode: String,
    pub auto_reveal: bool,
}

impl Default for VaultUiSession {
    fn default() -> Self {
        Self {
            expanded_ids: Vec::new(),
            selected_id: None,
            open_tabs: Vec::new(),
            open_document_id: None,
            scroll_top: 0.0,
            sidebar_visible: true,
            info_tab: "outline".into(),
            view: "tree".into(),
            search_query: String::new(),
            sort_mode: "manual".into(),
            auto_reveal: true,
        }
    }
}

/// 迁移报告的摘要：写入与跳过的文档数量、目标仓库中找不到文件的附件引用。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationSummary {
    pub written: usize,
    pub skipped: usize,
    pub unresolved_attachments: Vec<LegacyAttachmentReference>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyTarget {
    pub legacy_vault_id: String,
    pub vault_id: String,
    pub root_path: String,
    pub migrated_at: String,
    /// 最近一次迁移报告的摘要；向导重新打开之后继续显示文档数量与未能解析的附件引用
    #[serde(default)]
    pub report: Option<LegacyMigrationSummary>,
}

/// 设备会话：最近仓库、最后活动仓库、各窗口活动仓库与各仓库独立的界面会话。
/// 不保存正文、附件、目录快照或账号凭据。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSession {
    pub version: u32,
    pub recent_vaults: Vec<VaultRecord>,
    pub last_active_vault_id: Option<String>,
    pub window_vaults: BTreeMap<String, Option<String>>,
    pub vault_sessions: BTreeMap<String, VaultUiSession>,
    pub legacy_targets: BTreeMap<String, LegacyTarget>,
}

impl Default for DeviceSession {
    fn default() -> Self {
        Self {
            version: SESSION_VERSION,
            recent_vaults: Vec::new(),
            last_active_vault_id: None,
            window_vaults: BTreeMap::new(),
            vault_sessions: BTreeMap::new(),
            legacy_targets: BTreeMap::new(),
        }
    }
}

impl DeviceSession {
    pub fn record(&self, vault_id: &str) -> Option<&VaultRecord> {
        self.recent_vaults.iter().find(|vault| vault.id == vault_id)
    }

    pub fn record_mut(&mut self, vault_id: &str) -> Option<&mut VaultRecord> {
        self.recent_vaults
            .iter_mut()
            .find(|vault| vault.id == vault_id)
    }

    pub fn windows_of(&self, vault_id: &str) -> Vec<String> {
        self.window_vaults
            .iter()
            .filter(|(_, active)| active.as_deref() == Some(vault_id))
            .map(|(label, _)| label.clone())
            .collect()
    }

    pub fn is_active(&self, vault_id: &str) -> bool {
        !self.windows_of(vault_id).is_empty()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveVault {
    pub vault: Vault,
    pub ui: VaultUiSession,
    pub sync: SyncState,
}

/// 打开仓库的结果。`fresh` 表示仓库没有可用的目录快照，目录需要由后台扫描建立。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedVault {
    pub active: ActiveVault,
    pub fresh: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProfileView {
    pub profile: SyncProfile,
    pub state: SyncState,
}

/// 最后活动仓库无法恢复时交给启动器显示的具体原因。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LauncherNotice {
    pub vault_id: Option<String>,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootSnapshot {
    pub window_label: String,
    pub session: DeviceSession,
    pub settings: Value,
    pub active: Option<ActiveVault>,
    pub launcher: Option<LauncherNotice>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultInspection {
    pub root_path: String,
    pub state: String,
    pub vault_id: Option<String>,
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub vault_type: Option<VaultType>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TreeChange {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<TreeNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultChangeEvent {
    pub vault_id: String,
    pub changes: Vec<TreeChange>,
    pub tree_revision: i64,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeOperationResult {
    pub vault_id: String,
    pub changes: Vec<TreeChange>,
    pub tree_revision: i64,
    pub operation_id: String,
    pub selected_id: Option<String>,
    pub trash_entry: Option<TrashEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSnapshot {
    pub note: TreeNode,
    pub content: String,
    pub state: Vec<u8>,
    pub state_vector: Vec<u8>,
    pub revision: i64,
    pub updated_at: String,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentChange {
    pub document_id: String,
    pub revision: i64,
    pub updated_at: String,
    pub operation_id: String,
    pub source: String,
}

/// 全文搜索的一条结果：笔记节点、所在位置与正文片段。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub note: TreeNode,
    pub path: String,
    pub snippet: String,
}

/// 全文搜索的结果：`hits` 最多包含一定数量的结果，`total` 是匹配的笔记总数。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    pub hits: Vec<SearchHit>,
    pub total: usize,
}

/// 一条反向链接：来源笔记、来源在目录中的位置与链接所在的小标题。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub note: TreeNode,
    pub path: String,
    pub section: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeIdentity {
    pub id: String,
    pub path: String,
    pub name: String,
    pub kind: NodeKind,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentContentChange {
    pub path: String,
    pub before: String,
    pub after: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalRecord {
    pub operation_id: String,
    pub kind: String,
    pub source_path: Option<String>,
    pub target_path: Option<String>,
    pub identities: Vec<NodeIdentity>,
    pub trash_entry: Option<TrashEntry>,
    #[serde(default)]
    pub document_changes: Vec<DocumentContentChange>,
    pub phase: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteRequest {
    pub vault_id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub initial_content: String,
    pub base_tree_revision: i64,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameNodeRequest {
    pub vault_id: String,
    pub node_id: String,
    pub name: String,
    pub base_tree_revision: i64,
    pub operation_id: String,
    #[serde(default)]
    pub update_links: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAssetRequest {
    pub vault_id: String,
    pub note_id: String,
    pub original_name: String,
    pub data: Vec<u8>,
    pub base_tree_revision: i64,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationDocument {
    pub id: String,
    pub name: String,
    pub path: Vec<String>,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationVault {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub vault_type: VaultType,
    pub documents: Vec<LegacyMigrationDocument>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyAttachment {
    pub legacy_document_id: String,
    pub target: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyAttachmentReference {
    pub legacy_document_id: String,
    pub target: String,
    pub resolved: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyDocumentReport {
    pub legacy_document_id: String,
    pub path: String,
    pub status: String,
    pub message: Option<String>,
}

/// 原型迁移结果：重新读取目标目录后逐项列出写入、跳过与失败。
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationReport {
    pub legacy_vault_id: String,
    pub vault_id: Option<String>,
    pub root_path: Option<String>,
    pub status: String,
    pub message: Option<String>,
    pub documents: Vec<LegacyDocumentReport>,
    pub attachment_references: Vec<LegacyAttachmentReference>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SyncMode {
    #[default]
    LocalOnly,
    PersonalServer,
    TeamServer,
    WebDav,
    Plugin,
}

/// `Background`：非活动时由 Rust 调度器执行延迟增量同步；`WhenOpen`：只在仓库活动时同步。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SyncPolicy {
    #[default]
    Background,
    WhenOpen,
}

/// 每个 Vault 独立持有的同步配置，保存在仓库自己的 `.moninote/sync.json`。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncProfile {
    pub version: u32,
    pub vault_id: String,
    pub mode: SyncMode,
    pub server_url: String,
    pub device_id: String,
    pub device_name: String,
    pub require_tls: bool,
    pub team_id: String,
    pub token: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub provider_id: String,
    pub policy: SyncPolicy,
    pub paused: bool,
}

impl SyncProfile {
    pub fn new(vault_id: &str) -> Self {
        Self {
            version: SYNC_PROFILE_VERSION,
            vault_id: vault_id.into(),
            mode: SyncMode::LocalOnly,
            server_url: String::new(),
            device_id: uuid::Uuid::new_v4().to_string(),
            device_name: "我的设备".into(),
            require_tls: true,
            team_id: String::new(),
            token: String::new(),
            username: String::new(),
            provider_id: String::new(),
            policy: SyncPolicy::Background,
            paused: false,
        }
    }

    /// 服务器同步仓库默认启用后台同步；仅本地的仓库不建立网络任务。
    pub fn network_enabled(&self) -> bool {
        self.mode != SyncMode::LocalOnly
    }

    pub fn uses_operation_queue(&self) -> bool {
        matches!(self.mode, SyncMode::PersonalServer | SyncMode::TeamServer)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SyncStatus {
    Idle,
    Syncing,
    Synced,
    OfflineWaiting,
    AuthFailed,
    ProtocolMismatch,
    Paused,
    Conflict,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    pub vault_id: String,
    pub status: SyncStatus,
    pub policy: SyncPolicy,
    pub mode: SyncMode,
    pub paused: bool,
    pub pending: usize,
    pub conflicts: usize,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanStateEvent {
    pub vault_id: String,
    pub state: String,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceEvent {
    pub vault_id: String,
    pub source: String,
    pub update: Vec<u8>,
}

/// 窗口发布的协作状态，由同步核心转发给同一仓库的其他窗口与设备。
#[derive(Clone, Debug)]
pub struct PresenceEnvelope {
    pub vault_id: String,
    pub source: String,
    pub update: Vec<u8>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSyncRequest {
    pub request_id: String,
    pub vault_id: String,
    pub provider_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginSyncResult {
    pub request_id: String,
    pub status: SyncStatus,
    pub message: Option<String>,
    pub pending: usize,
    pub conflicts: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupStage {
    pub run_id: String,
    pub stage: String,
    pub at_ms: f64,
    pub build: String,
    pub origin: String,
    pub detail: Option<Value>,
}
