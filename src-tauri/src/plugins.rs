use crate::model::{CommandError, CoreResult};
use crate::storage::{self, AppState};
use schemars::JsonSchema;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use zip::ZipArchive;

const MAX_PACKAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_FILES: usize = 100;
const PLUGIN_API_VERSION: u32 = 1;

pub fn manifest_schema() -> serde_json::Value {
    serde_json::to_value(schemars::schema_for!(PluginManifest))
        .expect("插件清单 JSON Schema 序列化失败")
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThemeContribution {
    pub id: String,
    pub label: String,
    pub tokens: BTreeMap<String, BTreeMap<String, String>>,
    /// 语义部件的造型声明，键是 `部件`、`部件:变体`、`部件:状态` 或 `部件:变体:状态`；语义校验在应用注册主题时执行。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slots: Option<BTreeMap<String, BTreeMap<String, String>>>,
    /// 是否允许改变盒尺寸的属性与令牌。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_box_size: Option<bool>,
    /// 主题申请的运行时光效；未声明的开关一律关闭。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<ThemeEffects>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThemeEffects {
    /// 指针光效：应用把指针位置写进玻璃表面，样式表据此绘制跟随指针的高光。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointer_light: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandContribution {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub default_binding: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewContribution {
    pub id: String,
    pub title: String,
    pub slot: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncProviderContribution {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
    pub settings_view: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginManifest {
    pub api_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub min_app_version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub main: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub network_domains: Vec<String>,
    #[serde(default)]
    pub themes: Vec<ThemeContribution>,
    #[serde(default)]
    pub commands: Vec<CommandContribution>,
    #[serde(default)]
    pub views: Vec<ViewContribution>,
    #[serde(default)]
    pub sync_providers: Vec<SyncProviderContribution>,
    #[serde(default)]
    pub events: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPlugin {
    pub manifest: PluginManifest,
    pub enabled: bool,
    pub installed_at: String,
}

#[derive(Default, Serialize, Deserialize)]
struct PluginRegistry {
    plugins: Vec<InstalledPlugin>,
}

fn invalid(message: impl Into<String>) -> CommandError {
    CommandError::new("plugin-invalid", message)
}

fn plugins_dir(state: &AppState) -> PathBuf {
    state.config_dir.join("plugins")
}

fn registry_path(state: &AppState) -> PathBuf {
    state.config_dir.join("plugins.json")
}

fn read_registry(state: &AppState) -> CoreResult<PluginRegistry> {
    let path = registry_path(state);
    if !path.exists() {
        return Ok(PluginRegistry::default());
    }
    storage::read_json(&path)
}

fn write_registry(state: &AppState, registry: &PluginRegistry) -> CoreResult<()> {
    storage::write_json(&registry_path(state), registry)?;
    let verified: PluginRegistry = storage::read_json(&registry_path(state))?;
    if verified.plugins.len() != registry.plugins.len() {
        return Err("插件注册表写入后的数量校验失败。".into());
    }
    Ok(())
}

fn valid_id(value: &str) -> bool {
    let mut chars = value.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
        })
}

fn validate_relative_path(value: &str) -> CoreResult<()> {
    if value.is_empty()
        || value.starts_with('/')
        || value.contains('\\')
        || value.contains(':')
        || value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(invalid(format!("插件资源路径无效：{value}")));
    }
    Ok(())
}

fn validate_manifest(
    manifest: &PluginManifest,
    files: &BTreeMap<String, Vec<u8>>,
) -> CoreResult<()> {
    if manifest.api_version != PLUGIN_API_VERSION {
        return Err(invalid(format!(
            "插件 API 版本 {} 不受支持。",
            manifest.api_version
        )));
    }
    if !valid_id(&manifest.id) {
        return Err(invalid(
            "插件标识必须使用小写字母、数字和连字符，并以小写字母开头。",
        ));
    }
    if manifest.name.trim().is_empty() {
        return Err(invalid("插件名称不能为空。"));
    }
    Version::parse(&manifest.version).map_err(|error| invalid(format!("插件版本无效：{error}")))?;
    let minimum = Version::parse(&manifest.min_app_version)
        .map_err(|error| invalid(format!("最低应用版本无效：{error}")))?;
    let current = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|error| error.to_string())?;
    if minimum > current {
        return Err(CommandError::new(
            "plugin-incompatible",
            format!("插件需要应用版本 {minimum}，当前版本为 {current}。"),
        ));
    }
    for permission in &manifest.permissions {
        if !matches!(
            permission.as_str(),
            "documents:read" | "documents:write" | "storage" | "sync:manage"
        ) {
            return Err(invalid(format!("未知插件权限：{permission}")));
        }
    }
    for domain in &manifest.network_domains {
        let parsed = url::Url::parse(&format!("https://{domain}"))
            .map_err(|error| invalid(format!("插件网络域名无效：{domain}：{error}")))?;
        if parsed.host_str() != Some(domain.as_str()) || domain.trim() != domain {
            return Err(invalid(format!("插件网络域名无效：{domain}")));
        }
    }
    for event in &manifest.events {
        if !matches!(event.as_str(), "document.changed" | "vault.changed") {
            return Err(invalid(format!("未知插件事件：{event}")));
        }
    }
    let mut contribution_ids = HashMap::<&str, Vec<&str>>::new();
    contribution_ids.insert(
        "theme",
        manifest
            .themes
            .iter()
            .map(|item| item.id.as_str())
            .collect(),
    );
    contribution_ids.insert(
        "command",
        manifest
            .commands
            .iter()
            .map(|item| item.id.as_str())
            .collect(),
    );
    contribution_ids.insert(
        "view",
        manifest.views.iter().map(|item| item.id.as_str()).collect(),
    );
    contribution_ids.insert(
        "sync provider",
        manifest
            .sync_providers
            .iter()
            .map(|item| item.id.as_str())
            .collect(),
    );
    for (kind, ids) in contribution_ids {
        let mut unique = ids.clone();
        unique.sort_unstable();
        unique.dedup();
        if unique.len() != ids.len() || ids.iter().any(|id| !valid_id(id)) {
            return Err(invalid(format!("插件的 {kind} 标识重复或格式无效。")));
        }
    }
    for theme in &manifest.themes {
        if !theme.tokens.contains_key("light") || !theme.tokens.contains_key("dark") {
            return Err(invalid(format!(
                "主题 {} 必须同时提供浅色和深色令牌。",
                theme.id
            )));
        }
    }
    for view in &manifest.views {
        if !matches!(view.slot.as_str(), "rightPanel" | "syncSettings") {
            return Err(invalid(format!(
                "视图 {} 使用了不支持的插槽 {}。",
                view.id, view.slot
            )));
        }
    }
    for provider in &manifest.sync_providers {
        if provider.label.trim().is_empty() {
            return Err(invalid("同步提供者名称不能为空。"));
        }
        let settings = manifest
            .views
            .iter()
            .find(|view| view.id == provider.settings_view)
            .ok_or_else(|| {
                invalid(format!(
                    "同步提供者设置视图不存在：{}",
                    provider.settings_view
                ))
            })?;
        if settings.slot != "syncSettings" {
            return Err(invalid(format!(
                "同步提供者设置视图 {} 必须使用 syncSettings 插槽。",
                settings.id
            )));
        }
    }
    if (!manifest.commands.is_empty()
        || !manifest.views.is_empty()
        || !manifest.events.is_empty()
        || !manifest.sync_providers.is_empty())
        && manifest.main.is_none()
    {
        return Err(invalid(
            "包含命令、视图、事件或同步提供者的插件必须声明 Worker 入口 main。",
        ));
    }
    if let Some(main) = &manifest.main {
        validate_relative_path(main)?;
        if !files.contains_key(main) {
            return Err(invalid(format!("插件 Worker 入口不存在：{main}")));
        }
    }
    Ok(())
}

fn insert_file(
    files: &mut BTreeMap<String, Vec<u8>>,
    path: String,
    data: Vec<u8>,
) -> CoreResult<()> {
    validate_relative_path(&path)?;
    if data.len() > MAX_FILE_BYTES {
        return Err(invalid(format!("插件文件超过大小限制：{path}")));
    }
    let total = files.values().map(Vec::len).sum::<usize>() + data.len();
    if total > MAX_PACKAGE_BYTES {
        return Err(invalid("插件包总大小不能超过 20 MB。"));
    }
    if files.insert(path.clone(), data).is_some() {
        return Err(invalid(format!("插件包包含重复路径：{path}")));
    }
    Ok(())
}

fn read_directory(source: &Path) -> CoreResult<BTreeMap<String, Vec<u8>>> {
    if !source.is_dir() {
        return Err(invalid("插件目录不存在或不是目录。"));
    }
    let mut files = BTreeMap::new();
    for entry in WalkDir::new(source).follow_links(false) {
        let entry = entry.map_err(|error| invalid(format!("无法读取插件目录：{error}")))?;
        if entry.file_type().is_symlink() {
            return Err(invalid(format!(
                "插件包不能包含符号链接：{}",
                entry.path().display()
            )));
        }
        if !entry.file_type().is_file() {
            continue;
        }
        if files.len() >= MAX_FILES {
            return Err(invalid("插件包文件数量超过限制。"));
        }
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|error| error.to_string())?;
        let path = storage::path_to_unix(relative)?;
        insert_file(&mut files, path, fs::read(entry.path())?)?;
    }
    Ok(files)
}

fn read_zip(source: &Path) -> CoreResult<BTreeMap<String, Vec<u8>>> {
    let mut archive = ZipArchive::new(Cursor::new(fs::read(source)?))
        .map_err(|error| invalid(format!("ZIP 插件包无法读取：{error}")))?;
    if archive.len() > MAX_FILES {
        return Err(invalid("插件包文件数量超过限制。"));
    }
    let mut files = BTreeMap::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| invalid(format!("ZIP 条目无法读取：{error}")))?;
        if entry.is_dir() {
            continue;
        }
        let path = entry
            .enclosed_name()
            .ok_or_else(|| invalid("ZIP 条目包含越过插件目录的路径。"))?
            .to_string_lossy()
            .replace('\\', "/");
        let mut data = Vec::new();
        entry.read_to_end(&mut data)?;
        insert_file(&mut files, path, data)?;
    }
    Ok(files)
}

fn normalize_root(mut files: BTreeMap<String, Vec<u8>>) -> CoreResult<BTreeMap<String, Vec<u8>>> {
    if files.contains_key("manifest.json") {
        return Ok(files);
    }
    let roots = files
        .keys()
        .filter(|path| path.ends_with("/manifest.json"))
        .map(|path| path.split('/').next().unwrap_or_default().to_string())
        .collect::<Vec<_>>();
    if roots.len() != 1 {
        return Err(invalid("插件包根目录缺少 manifest.json。"));
    }
    let prefix = format!("{}/", roots[0]);
    if !files.keys().all(|path| path.starts_with(&prefix)) {
        return Err(invalid("ZIP 插件包只能包含一个顶层目录。"));
    }
    files = files
        .into_iter()
        .map(|(path, data)| (path[prefix.len()..].to_string(), data))
        .collect();
    if !files.contains_key("manifest.json") {
        return Err(invalid("插件包根目录缺少 manifest.json。"));
    }
    Ok(files)
}

pub fn import(state: &AppState, source: &Path) -> CoreResult<InstalledPlugin> {
    let files = if source.is_dir() {
        read_directory(source)?
    } else {
        read_zip(source)?
    };
    install_files(state, files)
}

pub fn import_text(
    state: &AppState,
    input: BTreeMap<String, String>,
) -> CoreResult<InstalledPlugin> {
    if input.len() > MAX_FILES {
        return Err(invalid("插件包文件数量超过限制。"));
    }
    let mut files = BTreeMap::new();
    for (path, content) in input {
        insert_file(&mut files, path, content.into_bytes())?;
    }
    install_files(state, files)
}

fn install_files(
    state: &AppState,
    files: BTreeMap<String, Vec<u8>>,
) -> CoreResult<InstalledPlugin> {
    let files = normalize_root(files)?;
    let manifest: PluginManifest = serde_json::from_slice(
        files
            .get("manifest.json")
            .ok_or_else(|| invalid("插件缺少 manifest.json。"))?,
    )
    .map_err(|error| invalid(format!("插件清单无法解析：{error}")))?;
    validate_manifest(&manifest, &files)?;
    let root = plugins_dir(state);
    fs::create_dir_all(&root)?;
    let staging = root.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging)?;
    for (path, data) in &files {
        let target = staging.join(path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&target, data)?;
    }
    let final_dir = root.join(&manifest.id);
    let backup = root.join(format!(".backup-{}", uuid::Uuid::new_v4()));
    let had_existing = final_dir.exists();
    if had_existing {
        fs::rename(&final_dir, &backup)?;
    }
    fs::rename(&staging, &final_dir)?;
    let mut registry = read_registry(state)?;
    let enabled = registry
        .plugins
        .iter()
        .find(|plugin| plugin.manifest.id == manifest.id)
        .map(|plugin| plugin.enabled)
        .unwrap_or(true);
    let installed = InstalledPlugin {
        installed_at: registry
            .plugins
            .iter()
            .find(|plugin| plugin.manifest.id == manifest.id)
            .map(|plugin| plugin.installed_at.clone())
            .unwrap_or_else(storage::now),
        manifest,
        enabled,
    };
    registry
        .plugins
        .retain(|plugin| plugin.manifest.id != installed.manifest.id);
    registry.plugins.push(installed.clone());
    registry
        .plugins
        .sort_by(|left, right| left.manifest.name.cmp(&right.manifest.name));
    if let Err(error) = write_registry(state, &registry) {
        fs::remove_dir_all(&final_dir)?;
        if had_existing {
            fs::rename(&backup, &final_dir)?;
        }
        return Err(error);
    }
    if had_existing {
        fs::remove_dir_all(backup)?;
    }
    Ok(installed)
}

pub fn provider(state: &AppState, provider_id: &str) -> CoreResult<InstalledPlugin> {
    let rest = provider_id
        .strip_prefix("plugin:")
        .and_then(|value| value.split_once(':'))
        .ok_or_else(|| CommandError::new("sync-provider-invalid", "同步提供者标识无效。"))?;
    let (plugin_id, contribution_id) = rest;
    let plugin = read_registry(state)?
        .plugins
        .into_iter()
        .find(|plugin| plugin.manifest.id == plugin_id && plugin.enabled)
        .ok_or_else(|| CommandError::new("sync-provider-disabled", "同步插件尚未安装或启用。"))?;
    if !plugin
        .manifest
        .permissions
        .iter()
        .any(|permission| permission == "sync:manage")
    {
        return Err(CommandError::new(
            "sync-provider-permission",
            "插件没有声明 sync:manage 权限。",
        ));
    }
    if !plugin
        .manifest
        .sync_providers
        .iter()
        .any(|provider| provider.id == contribution_id)
    {
        return Err(CommandError::new(
            "sync-provider-unknown",
            "插件没有声明这个同步提供者。",
        ));
    }
    Ok(plugin)
}

pub fn list(state: &AppState) -> CoreResult<Vec<InstalledPlugin>> {
    Ok(read_registry(state)?.plugins)
}

pub fn set_enabled(
    state: &AppState,
    plugin_id: &str,
    enabled: bool,
) -> CoreResult<InstalledPlugin> {
    let mut registry = read_registry(state)?;
    let plugin = registry
        .plugins
        .iter_mut()
        .find(|plugin| plugin.manifest.id == plugin_id)
        .ok_or_else(|| CommandError::new("plugin-unknown", "找不到这个插件。"))?;
    plugin.enabled = enabled;
    let result = plugin.clone();
    write_registry(state, &registry)?;
    Ok(result)
}

pub fn remove(state: &AppState, plugin_id: &str) -> CoreResult<()> {
    let mut registry = read_registry(state)?;
    let previous = registry.plugins.len();
    registry
        .plugins
        .retain(|plugin| plugin.manifest.id != plugin_id);
    if registry.plugins.len() == previous {
        return Err(CommandError::new("plugin-unknown", "找不到这个插件。"));
    }
    write_registry(state, &registry)?;
    let path = plugins_dir(state).join(plugin_id);
    if path.exists() {
        fs::remove_dir_all(path)?;
    }
    let storage = plugins_dir(state).join(format!(".storage-{plugin_id}.json"));
    if storage.exists() {
        fs::remove_file(storage)?;
    }
    Ok(())
}

pub fn read_resource(state: &AppState, plugin_id: &str, path: &str) -> CoreResult<Vec<u8>> {
    if !valid_id(plugin_id) {
        return Err(invalid("插件标识无效。"));
    }
    if !read_registry(state)?
        .plugins
        .iter()
        .any(|plugin| plugin.manifest.id == plugin_id)
    {
        return Err(CommandError::new("plugin-unknown", "插件尚未安装。"));
    }
    validate_relative_path(path)?;
    let root = plugins_dir(state).join(plugin_id);
    let target = root.join(path);
    storage::ensure_within(&root, &target)?;
    fs::read(&target)
        .map_err(|error| format!("无法读取插件资源 {}：{error}", target.display()).into())
}

fn storage_path(state: &AppState, plugin_id: &str) -> PathBuf {
    plugins_dir(state).join(format!(".storage-{plugin_id}.json"))
}

pub fn storage_get(state: &AppState, plugin_id: &str, key: &str) -> CoreResult<serde_json::Value> {
    if key.trim().is_empty() {
        return Err(invalid("插件存储键不能为空。"));
    }
    let path = storage_path(state, plugin_id);
    let values: serde_json::Value = if path.exists() {
        storage::read_json(&path)?
    } else {
        serde_json::json!({})
    };
    Ok(values.get(key).cloned().unwrap_or(serde_json::Value::Null))
}

pub fn storage_set(
    state: &AppState,
    plugin_id: &str,
    key: &str,
    value: serde_json::Value,
) -> CoreResult<()> {
    if key.trim().is_empty() || key.len() > 200 {
        return Err(invalid("插件存储键为空或超过长度限制。"));
    }
    if !read_registry(state)?
        .plugins
        .iter()
        .any(|plugin| plugin.manifest.id == plugin_id)
    {
        return Err(CommandError::new("plugin-unknown", "插件尚未安装。"));
    }
    let path = storage_path(state, plugin_id);
    let mut values: serde_json::Value = if path.exists() {
        storage::read_json(&path)?
    } else {
        serde_json::json!({})
    };
    values
        .as_object_mut()
        .ok_or_else(|| invalid("插件存储文件格式无效。"))?
        .insert(key.to_string(), value);
    storage::write_json(&path, &values)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn test_root(name: &str) -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("项目根目录")
            .join(".scratch")
            .join(format!("plugin-test-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn manifest(id: &str, with_worker: bool) -> String {
        serde_json::json!({
            "apiVersion": 1,
            "id": id,
            "name": format!("测试插件 {id}"),
            "version": "1.0.0",
            "minAppVersion": "0.1.0",
            "description": "真实本地插件验收",
            "main": if with_worker { Some("main.js") } else { None },
            "permissions": ["storage"],
            "themes": [],
            "commands": [],
            "views": [],
            "events": []
        })
        .to_string()
    }

    #[test]
    fn imports_directory_and_zip_and_persists_management_state() {
        let root = test_root("packages");
        let state = AppState::new(root.join("config")).unwrap();
        let directory = root.join("directory-plugin");
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join("manifest.json"),
            manifest("directory-plugin", true),
        )
        .unwrap();
        fs::write(directory.join("main.js"), "// Worker 入口").unwrap();
        let installed = import(&state, &directory).unwrap();
        assert!(installed.enabled);
        assert_eq!(
            read_resource(&state, "directory-plugin", "main.js").unwrap(),
            "// Worker 入口".as_bytes()
        );
        storage_set(
            &state,
            "directory-plugin",
            "enabled-count",
            serde_json::json!(1),
        )
        .unwrap();
        assert_eq!(
            storage_get(&state, "directory-plugin", "enabled-count").unwrap(),
            1
        );
        assert!(
            !set_enabled(&state, "directory-plugin", false)
                .unwrap()
                .enabled
        );
        assert!(!list(&state).unwrap()[0].enabled);

        let zip_path = root.join("theme.zip");
        let file = fs::File::create(&zip_path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        writer
            .start_file(
                "theme-plugin/manifest.json",
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
            )
            .unwrap();
        writer
            .write_all(manifest("theme-plugin", false).as_bytes())
            .unwrap();
        writer.finish().unwrap();
        import(&state, &zip_path).unwrap();
        assert_eq!(list(&state).unwrap().len(), 2);

        remove(&state, "directory-plugin").unwrap();
        assert_eq!(list(&state).unwrap().len(), 1);
        assert!(read_resource(&state, "directory-plugin", "main.js").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_unknown_permissions_and_missing_worker() {
        let root = test_root("invalid");
        let state = AppState::new(root.join("config")).unwrap();
        let directory = root.join("invalid-plugin");
        fs::create_dir_all(&directory).unwrap();
        let mut value: serde_json::Value =
            serde_json::from_str(&manifest("invalid-plugin", false)).unwrap();
        value["permissions"] = serde_json::json!(["documents:administrator"]);
        fs::write(directory.join("manifest.json"), value.to_string()).unwrap();
        assert_eq!(
            import(&state, &directory).unwrap_err().code,
            "plugin-invalid"
        );
        assert!(list(&state).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
}
