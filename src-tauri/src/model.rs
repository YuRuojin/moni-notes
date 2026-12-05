use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Vault {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub vault_type: VaultType,
    pub description: String,
    pub root_path: String,
    pub mounted: bool,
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceData {
    pub version: u32,
    pub vaults: Vec<Vault>,
    pub trash: Vec<TrashEntry>,
}

impl Default for WorkspaceData {
    fn default() -> Self {
        Self {
            version: 2,
            vaults: Vec::new(),
            trash: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePreferences {
    pub expanded_ids: Vec<String>,
    pub selected_id: Option<String>,
    pub selected_vault_id: Option<String>,
    pub open_document_id: Option<String>,
    pub sidebar_visible: bool,
    pub sort_mode: String,
    pub auto_reveal: bool,
}

impl Default for WorkspacePreferences {
    fn default() -> Self {
        Self {
            expanded_ids: vec!["group:personal".into(), "group:team".into()],
            selected_id: None,
            selected_vault_id: None,
            open_document_id: None,
            sidebar_visible: true,
            sort_mode: "manual".into(),
            auto_reveal: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub workspace: WorkspaceData,
    pub preferences: WorkspacePreferences,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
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
    pub revision: i64,
    pub updated_at: String,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeIdentity {
    pub id: String,
    pub path: String,
    pub name: String,
    pub kind: NodeKind,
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
