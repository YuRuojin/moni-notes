use crate::model::*;
use crate::storage::{self, AppState};
use crate::sync::PassOutcome;
use crate::{operations, sync, vault};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::header::{HeaderMap, IF_MATCH, IF_NONE_MATCH};
use reqwest::Method;
use roxmltree::Document;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use url::Url;
use walkdir::WalkDir;

const STATE_VERSION: u32 = 1;
const MAX_DEPTH: usize = 32;
const MAX_REMOTE_ENTRIES: usize = 100_000;

#[derive(Clone, Debug)]
struct RemoteFile {
    etag: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct FileBaseline {
    hash: String,
    etag: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ConflictRecord {
    path: String,
    copy_path: String,
    detected_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebDavState {
    version: u32,
    files: BTreeMap<String, FileBaseline>,
    #[serde(default)]
    conflicts: Vec<ConflictRecord>,
}

impl Default for WebDavState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            files: BTreeMap::new(),
            conflicts: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
struct LocalFile {
    hash: String,
}

struct DavClient {
    client: Client,
    base: Url,
    username: String,
    password: String,
}

impl DavClient {
    fn new(profile: &SyncProfile) -> CoreResult<Self> {
        let mut base = Url::parse(profile.server_url.trim())
            .map_err(|error| format!("WebDAV 地址无效：{error}"))?;
        let path = format!("{}/", base.path().trim_end_matches('/'));
        base.set_path(&path);
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| format!("无法创建 WebDAV 客户端：{error}"))?;
        Ok(Self {
            client,
            base,
            username: profile.username.clone(),
            password: profile.token.clone(),
        })
    }

    fn send(&self, request: RequestBuilder) -> CoreResult<Response> {
        let request = if self.username.is_empty() {
            request
        } else {
            request.basic_auth(&self.username, Some(&self.password))
        };
        let response = request.send().map_err(|error| {
            CommandError::new("webdav-network", format!("WebDAV 请求失败：{error}"))
        })?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let code = match status.as_u16() {
            401 => "unauthorized",
            403 => "forbidden",
            409 | 412 => "webdav-conflict",
            _ => "webdav-http",
        };
        Err(CommandError::new(
            code,
            format!("WebDAV 服务返回 HTTP {status}。"),
        ))
    }

    fn url(&self, path: &str) -> CoreResult<Url> {
        let encoded = path
            .split('/')
            .map(|part| utf8_percent_encode(part, NON_ALPHANUMERIC).to_string())
            .collect::<Vec<_>>()
            .join("/");
        self.base
            .join(&encoded)
            .map_err(|error| format!("WebDAV 资源地址无效：{error}").into())
    }

    fn propfind(&self, path: &str, depth: &str) -> CoreResult<String> {
        let response = self.send(
            self.client
                .request(Method::from_bytes(b"PROPFIND").expect("合法 WebDAV 方法"), self.url(path)?)
                .header("Depth", depth)
                .header("Content-Type", "application/xml; charset=utf-8")
                .body(
                    r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:resourcetype/></d:prop></d:propfind>"#,
                ),
        )?;
        response
            .text()
            .map_err(|error| format!("无法读取 WebDAV 目录响应：{error}").into())
    }

    fn decode_path(&self, href: &str) -> CoreResult<String> {
        let target = Url::parse(href)
            .or_else(|_| self.base.join(href))
            .map_err(|error| format!("WebDAV 返回了无效资源地址 {href}：{error}"))?;
        if target.origin() != self.base.origin() {
            return Err("WebDAV 目录响应包含其他来源的资源地址。".into());
        }
        let relative = target
            .path()
            .strip_prefix(self.base.path())
            .unwrap_or_default()
            .trim_end_matches('/');
        let decoded = percent_decode_str(relative)
            .decode_utf8()
            .map_err(|error| format!("WebDAV 路径不是有效 UTF-8：{error}"))?
            .to_string();
        validate_relative(&decoded)?;
        Ok(decoded)
    }

    fn parse_listing(&self, source: &str) -> CoreResult<Vec<(String, bool, Option<String>)>> {
        let document = Document::parse(source)
            .map_err(|error| format!("WebDAV 目录 XML 无法解析：{error}"))?;
        let mut entries = Vec::new();
        for response in document
            .descendants()
            .filter(|node| node.is_element() && node.tag_name().name() == "response")
        {
            let href = response
                .descendants()
                .find(|node| node.is_element() && node.tag_name().name() == "href")
                .and_then(|node| node.text())
                .ok_or("WebDAV 响应缺少 href。")?;
            let path = self.decode_path(href)?;
            let collection = response
                .descendants()
                .any(|node| node.is_element() && node.tag_name().name() == "collection");
            let etag = response
                .descendants()
                .find(|node| node.is_element() && node.tag_name().name() == "getetag")
                .and_then(|node| node.text())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            entries.push((path, collection, etag));
        }
        Ok(entries)
    }

    fn list(&self) -> CoreResult<BTreeMap<String, RemoteFile>> {
        let mut output = BTreeMap::new();
        let mut pending = vec![String::new()];
        let mut visited = BTreeSet::new();
        while let Some(directory) = pending.pop() {
            if !visited.insert(directory.clone()) {
                continue;
            }
            if visited.len() > MAX_REMOTE_ENTRIES {
                return Err("WebDAV 远端目录条目过多。".into());
            }
            let entries = self.parse_listing(&self.propfind(&directory, "1")?)?;
            for (path, collection, etag) in entries {
                if path == directory || path.is_empty() {
                    continue;
                }
                if collection {
                    if path.split('/').count() > MAX_DEPTH {
                        return Err("WebDAV 远端目录层级过深。".into());
                    }
                    pending.push(path);
                } else {
                    output.insert(
                        path.clone(),
                        RemoteFile {
                            etag: strong_etag(etag.as_deref(), &path)?,
                        },
                    );
                }
            }
        }
        Ok(output)
    }

    fn stat(&self, path: &str) -> CoreResult<RemoteFile> {
        let entries = self.parse_listing(&self.propfind(path, "0")?)?;
        let (_, collection, etag) = entries
            .into_iter()
            .find(|(entry, _, _)| entry == path)
            .ok_or_else(|| format!("WebDAV 写入后找不到资源 {path}。"))?;
        if collection {
            return Err(format!("WebDAV 资源不是文件：{path}。").into());
        }
        Ok(RemoteFile {
            etag: strong_etag(etag.as_deref(), path)?,
        })
    }

    fn download(&self, path: &str) -> CoreResult<(Vec<u8>, RemoteFile)> {
        let remote = self.stat(path)?;
        let bytes = self
            .send(self.client.get(self.url(path)?))?
            .bytes()
            .map_err(|error| format!("无法下载 WebDAV 文件：{error}"))?
            .to_vec();
        Ok((bytes, remote))
    }

    fn ensure_collection(&self, path: &str) -> CoreResult<()> {
        let mut current = String::new();
        for part in path.split('/').filter(|part| !part.is_empty()) {
            if !current.is_empty() {
                current.push('/');
            }
            current.push_str(part);
            let response = self.send(self.client.request(
                Method::from_bytes(b"MKCOL").expect("合法 WebDAV 方法"),
                self.url(&current)?,
            ));
            match response {
                Ok(_) => {}
                Err(error) if error.code == "webdav-http" => {
                    self.propfind(&current, "0")?;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn upload(
        &self,
        path: &str,
        bytes: Vec<u8>,
        baseline: Option<&FileBaseline>,
    ) -> CoreResult<RemoteFile> {
        if let Some(parent) = path.rsplit_once('/').map(|(parent, _)| parent) {
            self.ensure_collection(parent)?;
        }
        let mut headers = HeaderMap::new();
        let condition = match baseline {
            Some(base) => base.etag.as_str(),
            None => "*",
        };
        let name = if baseline.is_some() {
            IF_MATCH
        } else {
            IF_NONE_MATCH
        };
        headers.insert(
            name,
            condition
                .parse()
                .map_err(|error| format!("WebDAV ETag 无效：{error}"))?,
        );
        self.send(
            self.client
                .put(self.url(path)?)
                .headers(headers)
                .body(bytes),
        )?;
        self.stat(path)
    }

    fn delete(&self, path: &str, baseline: &FileBaseline) -> CoreResult<()> {
        self.send(
            self.client
                .delete(self.url(path)?)
                .header(IF_MATCH, &baseline.etag),
        )?;
        Ok(())
    }
}

fn validate_relative(path: &str) -> CoreResult<()> {
    if path.is_empty() {
        return Ok(());
    }
    if path.starts_with('/')
        || path.contains('\\')
        || path.contains(':')
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(format!("WebDAV 路径不安全：{path}").into());
    }
    Ok(())
}

fn strong_etag(value: Option<&str>, path: &str) -> CoreResult<String> {
    let value = value.unwrap_or_default().trim();
    if value.is_empty() || value.starts_with("W/") || value == "*" {
        return Err(CommandError::new(
            "webdav-etag-required",
            format!("WebDAV 服务没有为 {path} 提供强 ETag，已停止写入。"),
        ));
    }
    Ok(value.to_string())
}

fn state_path(root: &Path) -> PathBuf {
    vault::internal_path(root).join("webdav.json")
}

fn load_state(root: &Path) -> CoreResult<WebDavState> {
    let path = state_path(root);
    if !path.exists() {
        return Ok(WebDavState::default());
    }
    let state: WebDavState = storage::read_json(&path)?;
    if state.version != STATE_VERSION {
        return Err(format!("WebDAV 同步状态版本 {} 不受支持。", state.version).into());
    }
    Ok(state)
}

fn save_state(root: &Path, state: &WebDavState) -> CoreResult<()> {
    storage::write_json(&state_path(root), state)
}

fn content_hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn local_path(root: &Path, path: &str) -> CoreResult<PathBuf> {
    validate_relative(path)?;
    let target = storage::path_from_unix(root, path)?;
    storage::ensure_within(root, &target)?;
    Ok(target)
}

fn read_local(root: &Path, path: &str) -> CoreResult<Vec<u8>> {
    fs::read(local_path(root, path)?).map_err(Into::into)
}

fn local_files(root: &Path) -> CoreResult<BTreeMap<String, LocalFile>> {
    let mut output = BTreeMap::new();
    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if entry.depth() == 1 && matches!(name.as_ref(), ".moninote" | ".moni" | ".obsidian") {
                return false;
            }
            if entry.file_type().is_dir() && name.starts_with(".atomicwrite") {
                return false;
            }
            if entry.file_type().is_dir()
                && (entry.path().join(".moninote/vault.json").exists()
                    || entry.path().join(".moni/vault.json").exists())
            {
                return false;
            }
            true
        });
    for entry in walker {
        let entry = entry.map_err(|error| format!("无法扫描 WebDAV 本地文件：{error}"))?;
        if entry.file_type().is_dir() {
            continue;
        }
        if !entry.file_type().is_file() || entry.file_type().is_symlink() {
            return Err(format!("WebDAV 不支持特殊文件：{}", entry.path().display()).into());
        }
        let relative = storage::path_to_unix(
            entry
                .path()
                .strip_prefix(root)
                .map_err(|error| error.to_string())?,
        )?;
        validate_relative(&relative)?;
        let bytes = fs::read(entry.path())?;
        output.insert(
            relative,
            LocalFile {
                hash: content_hash(&bytes),
            },
        );
    }
    Ok(output)
}

fn write_local(
    root: &Path,
    path: &str,
    bytes: &[u8],
    expected_hash: Option<&str>,
) -> CoreResult<()> {
    let target = local_path(root, path)?;
    if let Some(expected) = expected_hash {
        if target.exists() && content_hash(&fs::read(&target)?) != expected {
            return Err(CommandError::new(
                "webdav-local-changed",
                format!("本地文件 {path} 在下载期间发生变化，将在下一轮重新同步。"),
            ));
        }
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    storage::atomic_write(&target, bytes)
}

fn delete_local(state: &Arc<AppState>, root: &Path, vault_id: &str, path: &str) -> CoreResult<()> {
    let database = vault::connection(root)?;
    let node = vault::read_flat(&database, vault_id)?
        .into_iter()
        .find(|entry| entry.node.path == path)
        .map(|entry| entry.node)
        .ok_or_else(|| format!("远端删除对应的本地节点不存在：{path}"))?;
    drop(database);
    let revision = vault::tree_revision(state, vault_id)?;
    operations::delete_node(
        state,
        vault_id,
        &node.id,
        revision,
        &format!("webdav:remote-delete:{}", uuid::Uuid::new_v4()),
    )?;
    Ok(())
}

fn conflict_path(path: &str, device_id: &str) -> String {
    let source = Path::new(path);
    let stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("文件");
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let suffix = if extension.is_empty() {
        String::new()
    } else {
        format!(".{extension}")
    };
    let device = device_id.chars().take(8).collect::<String>();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let id = id.chars().take(8).collect::<String>();
    let name = format!("{stem}.sync-conflict-{device}-{id}{suffix}");
    if let Some((parent, _)) = path.rsplit_once('/') {
        format!("{parent}/{name}")
    } else {
        name
    }
}

fn clear_conflict(state: &mut WebDavState, path: &str) {
    state.conflicts.retain(|conflict| conflict.path != path);
}

pub fn conflict_count(root: &Path) -> usize {
    load_state(root)
        .map(|state| state.conflicts.len())
        .unwrap_or(0)
}

pub fn test(profile: &SyncProfile) -> CoreResult<()> {
    DavClient::new(profile)?.list().map(|_| ())
}

pub fn run(state: &Arc<AppState>, vault_id: &str) -> CoreResult<PassOutcome> {
    let (profile, root) = sync::context_of(state, vault_id, true)?;
    vault::scan_and_emit(state, vault_id, Some("webdav-local-scan"))?;
    let client = DavClient::new(&profile)?;
    let remote = client.list()?;
    let local = local_files(&root)?;
    let mut saved = load_state(&root)?;
    let paths = local
        .keys()
        .chain(remote.keys())
        .chain(saved.files.keys())
        .cloned()
        .collect::<BTreeSet<_>>();
    let mut outcome = PassOutcome::default();

    for path in paths {
        let local_file = local.get(&path);
        let remote_file = remote.get(&path);
        let baseline = saved.files.get(&path).cloned();
        let local_changed = match (&local_file, &baseline) {
            (Some(file), Some(base)) => file.hash != base.hash,
            (Some(_), None) => true,
            (None, Some(_)) => true,
            (None, None) => false,
        };
        let remote_changed = match (&remote_file, &baseline) {
            (Some(file), Some(base)) => file.etag != base.etag,
            (Some(_), None) => true,
            (None, Some(_)) => true,
            (None, None) => false,
        };

        match (local_file, remote_file, baseline) {
            (Some(local_file), Some(_), _) if local_changed && remote_changed => {
                let local_bytes = read_local(&root, &path)?;
                let (remote_bytes, current_remote) = client.download(&path)?;
                if content_hash(&local_bytes) == content_hash(&remote_bytes) {
                    saved.files.insert(
                        path.clone(),
                        FileBaseline {
                            hash: local_file.hash.clone(),
                            etag: current_remote.etag,
                        },
                    );
                    clear_conflict(&mut saved, &path);
                } else {
                    let copy = conflict_path(&path, &profile.device_id);
                    write_local(&root, &copy, &local_bytes, None)?;
                    write_local(&root, &path, &remote_bytes, Some(&local_file.hash))?;
                    saved.files.insert(
                        path.clone(),
                        FileBaseline {
                            hash: content_hash(&remote_bytes),
                            etag: current_remote.etag,
                        },
                    );
                    saved.conflicts.push(ConflictRecord {
                        path: path.clone(),
                        copy_path: copy,
                        detected_at: storage::now(),
                    });
                    outcome.conflicts += 1;
                }
                save_state(&root, &saved)?;
            }
            (Some(local_file), Some(_), base) if local_changed => {
                let bytes = read_local(&root, &path)?;
                let remote = client.upload(&path, bytes, base.as_ref())?;
                saved.files.insert(
                    path.clone(),
                    FileBaseline {
                        hash: local_file.hash.clone(),
                        etag: remote.etag,
                    },
                );
                clear_conflict(&mut saved, &path);
                outcome.pushed += 1;
                save_state(&root, &saved)?;
            }
            (Some(local_file), Some(_), Some(_)) if remote_changed => {
                let (bytes, remote) = client.download(&path)?;
                write_local(&root, &path, &bytes, Some(&local_file.hash))?;
                saved.files.insert(
                    path.clone(),
                    FileBaseline {
                        hash: content_hash(&bytes),
                        etag: remote.etag,
                    },
                );
                clear_conflict(&mut saved, &path);
                outcome.pulled += 1;
                save_state(&root, &saved)?;
            }
            (Some(_), None, Some(_)) if !local_changed && remote_changed => {
                delete_local(state, &root, vault_id, &path)?;
                saved.files.remove(&path);
                clear_conflict(&mut saved, &path);
                outcome.pulled += 1;
                save_state(&root, &saved)?;
            }
            (None, Some(_), Some(base)) if local_changed && !remote_changed => {
                client.delete(&path, &base)?;
                saved.files.remove(&path);
                clear_conflict(&mut saved, &path);
                outcome.pushed += 1;
                save_state(&root, &saved)?;
            }
            (None, Some(_), Some(_)) if local_changed && remote_changed => {
                let (bytes, remote) = client.download(&path)?;
                write_local(&root, &path, &bytes, None)?;
                saved.conflicts.push(ConflictRecord {
                    path: path.clone(),
                    copy_path: path.clone(),
                    detected_at: storage::now(),
                });
                saved.files.insert(
                    path.clone(),
                    FileBaseline {
                        hash: content_hash(&bytes),
                        etag: remote.etag,
                    },
                );
                outcome.pulled += 1;
                outcome.conflicts += 1;
                save_state(&root, &saved)?;
            }
            (None, Some(_), None) => {
                let (bytes, remote) = client.download(&path)?;
                write_local(&root, &path, &bytes, None)?;
                saved.files.insert(
                    path.clone(),
                    FileBaseline {
                        hash: content_hash(&bytes),
                        etag: remote.etag,
                    },
                );
                outcome.pulled += 1;
                save_state(&root, &saved)?;
            }
            (Some(local_file), None, base) => {
                if base.is_some() {
                    saved.conflicts.push(ConflictRecord {
                        path: path.clone(),
                        copy_path: path.clone(),
                        detected_at: storage::now(),
                    });
                }
                let bytes = read_local(&root, &path)?;
                let remote = client.upload(&path, bytes, None)?;
                saved.files.insert(
                    path.clone(),
                    FileBaseline {
                        hash: local_file.hash.clone(),
                        etag: remote.etag,
                    },
                );
                clear_conflict(&mut saved, &path);
                outcome.pushed += 1;
                save_state(&root, &saved)?;
            }
            (None, None, Some(_)) => {
                saved.files.remove(&path);
                clear_conflict(&mut saved, &path);
                save_state(&root, &saved)?;
            }
            _ => {}
        }
    }
    outcome.conflicts = saved.conflicts.len();
    vault::scan_and_emit(state, vault_id, Some("webdav-remote-write"))?;
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Request;
    use axum::response::IntoResponse;
    use axum::routing::any;
    use axum::{Extension, Router};
    use dav_server::{fakels::FakeLs, localfs::LocalFs, DavHandler};

    async fn serve_dav(
        Extension(dav): Extension<DavHandler>,
        request: Request,
    ) -> impl IntoResponse {
        dav.handle(request).await
    }

    struct TestServer {
        url: String,
        shutdown: tokio::sync::watch::Sender<bool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            let _ = self.shutdown.send(true);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn serve(root: PathBuf) -> TestServer {
        fs::create_dir_all(&root).unwrap();
        let (address_tx, address_rx) = std::sync::mpsc::channel();
        let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);
        let thread = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                address_tx.send(listener.local_addr().unwrap()).unwrap();
                let dav = DavHandler::builder()
                    .filesystem(LocalFs::new(root, false, false, false))
                    .locksystem(FakeLs::new())
                    .strip_prefix("/dav")
                    .build_handler();
                let router = Router::new()
                    .route("/dav", any(serve_dav))
                    .route("/dav/", any(serve_dav))
                    .route("/dav/{*path}", any(serve_dav))
                    .layer(Extension(dav));
                axum::serve(listener, router)
                    .with_graceful_shutdown(async move {
                        let mut shutdown = shutdown_rx;
                        let _ = shutdown.changed().await;
                    })
                    .await
                    .unwrap();
            });
        });
        let address = address_rx.recv().unwrap();
        TestServer {
            url: format!("http://{address}/dav/"),
            shutdown,
            thread: Some(thread),
        }
    }

    #[test]
    fn synchronizes_real_files_and_preserves_conflicts() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join(".scratch")
            .join(format!("webdav-test-{}", uuid::Uuid::new_v4()));
        let remote = root.join("remote");
        let server = serve(remote.clone());
        let local_parent = root.join("local");
        fs::create_dir_all(&local_parent).unwrap();
        let state = Arc::new(AppState::new(root.join("config")).unwrap());
        let created = vault::create_vault(
            &state,
            "main",
            &local_parent,
            "WebDAV 仓库",
            VaultType::Personal,
            false,
        )
        .unwrap();
        let vault_id = created.vault.id.clone();
        let local_root = PathBuf::from(&created.vault.root_path);
        let note = operations::create_note(
            &state,
            &vault_id,
            None,
            "笔记",
            "# 本地正文",
            created.vault.tree_revision,
            "webdav:create-note",
        )
        .unwrap();
        let note_id = note.selected_id.clone().unwrap();
        fs::create_dir_all(local_root.join("目录")).unwrap();
        fs::write(local_root.join("目录/附件.bin"), [0, 1, 2, 255]).unwrap();
        let mut profile = SyncProfile::new(&vault_id);
        profile.mode = SyncMode::WebDav;
        profile.server_url = server.url.clone();
        profile.require_tls = false;
        sync::save_profile(&state, &vault_id, profile).unwrap();
        let (test_profile, _) = sync::context_of(&state, &vault_id, false).unwrap();
        test(&test_profile).unwrap();

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let first = runtime
            .block_on(sync::run_connection(&state, &vault_id, false))
            .unwrap();
        assert_eq!(first.pushed, 2);
        assert_eq!(
            fs::read(remote.join("笔记.md")).unwrap(),
            "# 本地正文".as_bytes()
        );
        assert_eq!(
            fs::read(remote.join("目录/附件.bin")).unwrap(),
            [0, 1, 2, 255]
        );

        fs::write(remote.join("笔记.md"), "# 远端修改").unwrap();
        let downloaded = run(&state, &vault_id).unwrap();
        assert_eq!(downloaded.pulled, 1);
        assert_eq!(
            fs::read_to_string(local_root.join("笔记.md")).unwrap(),
            "# 远端修改"
        );

        fs::write(local_root.join("笔记.md"), "# 本地冲突").unwrap();
        fs::write(remote.join("笔记.md"), "# 远端冲突").unwrap();
        let conflict = run(&state, &vault_id).unwrap();
        assert_eq!(conflict.conflicts, 1);
        assert_eq!(
            fs::read_to_string(local_root.join("笔记.md")).unwrap(),
            "# 远端冲突"
        );
        let copies = fs::read_dir(&local_root)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.starts_with("笔记.sync-conflict-"))
            .collect::<Vec<_>>();
        assert_eq!(copies.len(), 1);
        assert_eq!(
            fs::read_to_string(local_root.join(&copies[0])).unwrap(),
            "# 本地冲突"
        );

        fs::write(local_root.join("笔记.md"), "# 已解决").unwrap();
        let resolved = run(&state, &vault_id).unwrap();
        assert_eq!(resolved.conflicts, 0);
        assert_eq!(
            fs::read_to_string(remote.join("笔记.md")).unwrap(),
            "# 已解决"
        );
        run(&state, &vault_id).unwrap();
        assert!(remote.join(&copies[0]).exists());

        operations::delete_node(
            &state,
            &vault_id,
            &note_id,
            vault::tree_revision(&state, &vault_id).unwrap(),
            "webdav:local-delete",
        )
        .unwrap();
        run(&state, &vault_id).unwrap();
        assert!(!remote.join("笔记.md").exists());

        let removed = operations::create_note(
            &state,
            &vault_id,
            None,
            "远端删除",
            "保留回收站",
            vault::tree_revision(&state, &vault_id).unwrap(),
            "webdav:create-remote-delete",
        )
        .unwrap();
        run(&state, &vault_id).unwrap();
        fs::remove_file(remote.join("远端删除.md")).unwrap();
        run(&state, &vault_id).unwrap();
        assert!(!local_root.join("远端删除.md").exists());
        assert!(vault::list_trash(&local_root, &vault_id)
            .unwrap()
            .iter()
            .any(|entry| entry.original_path == "远端删除.md"));
        assert!(!removed.selected_id.unwrap().is_empty());

        let conditional = operations::create_note(
            &state,
            &vault_id,
            None,
            "条件写入",
            "基线",
            vault::tree_revision(&state, &vault_id).unwrap(),
            "webdav:create-conditional",
        )
        .unwrap();
        assert!(!conditional.selected_id.unwrap().is_empty());
        run(&state, &vault_id).unwrap();
        let baseline = load_state(&local_root)
            .unwrap()
            .files
            .get("条件写入.md")
            .unwrap()
            .clone();
        fs::write(remote.join("条件写入.md"), "其他设备先修改").unwrap();
        let (current_profile, _) = sync::context_of(&state, &vault_id, false).unwrap();
        let error = DavClient::new(&current_profile)
            .unwrap()
            .upload(
                "条件写入.md",
                "过期覆盖".as_bytes().to_vec(),
                Some(&baseline),
            )
            .unwrap_err();
        assert_eq!(error.code, "webdav-conflict");
        assert_eq!(
            fs::read_to_string(remote.join("条件写入.md")).unwrap(),
            "其他设备先修改"
        );

        vault::close_all(&state).unwrap();
        drop(server);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while let Err(error) = fs::remove_dir_all(&root) {
            if std::time::Instant::now() >= deadline {
                panic!("无法清理 WebDAV 测试目录：{error}");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
