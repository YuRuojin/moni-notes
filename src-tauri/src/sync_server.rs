use crate::documents;
use crate::model::{CommandError, CoreResult, SYNC_PROTOCOL_VERSION};
use crate::sync::{ClientMessage, Hello, Rejection, ServerMessage, SyncOperation};
use futures_util::{SinkExt, StreamExt};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const PAGE: usize = 200;

pub struct ServerConfig {
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    pub bootstrap_token: String,
}

struct Broadcast {
    sender: u64,
    message: ServerMessage,
}

type Hub = Arc<Mutex<HashMap<String, broadcast::Sender<Arc<Broadcast>>>>>;

fn token_hash(device_id: &str, token: &str) -> String {
    hex::encode(Sha256::digest(format!("{device_id}:{token}").as_bytes()))
}

fn text_message(message: &ServerMessage) -> Message {
    Message::Text(
        serde_json::to_string(message)
            .unwrap_or_else(|_| "{\"type\":\"error\"}".into())
            .into(),
    )
}

/// 把服务端错误原样送达客户端：错误码决定客户端展示的同步状态。
fn error_message(error: CommandError) -> Message {
    text_message(&ServerMessage::Error {
        code: error.code,
        message: error.message,
    })
}

/// SQLite 访问都在阻塞线程执行，错误保留错误码。
async fn store_call<T: Send + 'static>(
    task: impl FnOnce() -> CoreResult<T> + Send + 'static,
) -> Result<T, CommandError> {
    match tokio::task::spawn_blocking(task).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(error),
        Err(error) => Err(CommandError::new(
            "internal",
            format!("服务端任务异常结束：{error}"),
        )),
    }
}

struct Store {
    connection: Mutex<Connection>,
    bootstrap_token: String,
}

impl Store {
    fn open(data_dir: &Path, bootstrap_token: &str) -> CoreResult<Self> {
        fs::create_dir_all(data_dir).map_err(|error| format!("无法创建服务端数据目录：{error}"))?;
        let connection = Connection::open(data_dir.join("sync.sqlite"))
            .map_err(|error| format!("无法打开服务端 SQLite：{error}"))?;
        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
                 CREATE TABLE IF NOT EXISTS vaults (
                     vault_id TEXT PRIMARY KEY,
                     team_id TEXT NOT NULL,
                     created_at TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS devices (
                     device_id TEXT PRIMARY KEY,
                     vault_id TEXT NOT NULL,
                     name TEXT NOT NULL,
                     token_hash TEXT NOT NULL,
                     revoked INTEGER NOT NULL DEFAULT 0,
                     created_at TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS documents (
                     vault_id TEXT NOT NULL,
                     document_id TEXT NOT NULL,
                     path TEXT NOT NULL,
                     content TEXT NOT NULL,
                     revision INTEGER NOT NULL,
                     updated_at TEXT NOT NULL,
                     PRIMARY KEY (vault_id, document_id)
                 );
                 CREATE TABLE IF NOT EXISTS changes (
                     seq INTEGER PRIMARY KEY AUTOINCREMENT,
                     vault_id TEXT NOT NULL,
                     operation_id TEXT NOT NULL UNIQUE,
                     kind TEXT NOT NULL,
                     document_id TEXT NOT NULL,
                     base_revision INTEGER NOT NULL,
                     revision INTEGER NOT NULL,
                     path TEXT NOT NULL,
                     content TEXT,
                     updates_json TEXT NOT NULL DEFAULT '[]',
                     updated_at TEXT NOT NULL,
                     device_id TEXT NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS changes_vault_seq ON changes(vault_id, seq);
                 CREATE TABLE IF NOT EXISTS document_states (
                     vault_id TEXT NOT NULL,
                     document_id TEXT NOT NULL,
                     state BLOB NOT NULL,
                     state_vector BLOB NOT NULL,
                     PRIMARY KEY (vault_id, document_id)
                 );",
            )
            .map_err(|error| format!("无法初始化服务端 SQLite：{error}"))?;
        let mut statement = connection.prepare("PRAGMA table_info(changes)")?;
        let has_updates = statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?
            .iter()
            .any(|name| name == "updates_json");
        drop(statement);
        if !has_updates {
            connection.execute(
                "ALTER TABLE changes ADD COLUMN updates_json TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        Ok(Self {
            connection: Mutex::new(connection),
            bootstrap_token: bootstrap_token.to_string(),
        })
    }

    /// 校验协议版本、仓库与团队绑定、设备凭据。未知设备只能用配对码完成登记。
    fn authenticate(&self, hello: &Hello) -> CoreResult<(String, String)> {
        let rejected = |code: &str, message: String| {
            CommandError::with_details(code, message, serde_json::Value::Null)
        };
        if hello.protocol != SYNC_PROTOCOL_VERSION {
            return Err(rejected(
                "protocolMismatch",
                format!("服务器使用同步协议版本 {SYNC_PROTOCOL_VERSION}。"),
            ));
        }
        if hello.vault_id.trim().is_empty() || hello.device_id.trim().is_empty() {
            return Err(rejected("invalid", "握手缺少仓库或设备标识。".into()));
        }
        let mut connection = self
            .connection
            .lock()
            .map_err(|_| rejected("internal", "服务端数据库锁已失效。".into()))?;
        let transaction = connection.transaction()?;
        let bound_team: Option<String> = transaction
            .query_row(
                "SELECT team_id FROM vaults WHERE vault_id = ?1",
                params![hello.vault_id],
                |row| row.get(0),
            )
            .optional()?;
        match bound_team {
            Some(team) if team != hello.team_id => {
                return Err(rejected("forbidden", "仓库已经绑定了其他团队。".into()));
            }
            Some(_) => {}
            None => {
                transaction.execute(
                    "INSERT INTO vaults (vault_id, team_id, created_at) VALUES (?1, ?2, ?3)",
                    params![
                        hello.vault_id,
                        hello.team_id,
                        chrono::Utc::now().to_rfc3339()
                    ],
                )?;
            }
        }
        let device: Option<(String, String, i64)> = transaction
            .query_row(
                "SELECT vault_id, token_hash, revoked FROM devices WHERE device_id = ?1",
                params![hello.device_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        match device {
            Some((_, _, 1)) => return Err(rejected("unauthorized", "设备已经被撤销。".into())),
            Some((device_vault, stored, _)) => {
                if device_vault != hello.vault_id {
                    return Err(rejected("forbidden", "设备没有访问这个仓库的权限。".into()));
                }
                if stored != token_hash(&hello.device_id, &hello.token) {
                    return Err(rejected("unauthorized", "设备凭据无效。".into()));
                }
            }
            None => {
                if self.bootstrap_token.is_empty() || hello.token != self.bootstrap_token {
                    return Err(rejected(
                        "unauthorized",
                        "设备尚未配对，请使用服务器配对码。".into(),
                    ));
                }
                transaction.execute(
                    "INSERT INTO devices (device_id, vault_id, name, token_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        hello.device_id,
                        hello.vault_id,
                        hello.device_name,
                        token_hash(&hello.device_id, &hello.token),
                        chrono::Utc::now().to_rfc3339()
                    ],
                )?;
            }
        }
        transaction.commit()?;
        Ok((hello.vault_id.clone(), hello.device_id.clone()))
    }

    fn cursor(&self, vault_id: &str) -> i64 {
        self.connection
            .lock()
            .ok()
            .and_then(|connection| {
                connection
                    .query_row(
                        "SELECT COALESCE(MAX(seq), 0) FROM changes WHERE vault_id = ?1",
                        params![vault_id],
                        |row| row.get(0),
                    )
                    .ok()
            })
            .unwrap_or(0)
    }

    /// 在单个 SQLite 事务内结算一批操作。正文更新通过 CRDT 合并，删除仍检查结构修订。
    fn push(
        &self,
        vault_id: &str,
        device_id: &str,
        operations: &[SyncOperation],
    ) -> CoreResult<(Vec<String>, Vec<Rejection>)> {
        let mut connection = self
            .connection
            .lock()
            .map_err(|_| "服务端数据库锁已失效。".to_string())?;
        let transaction = connection.transaction()?;
        let mut acks = Vec::new();
        let mut rejections = Vec::new();
        for operation in operations {
            let reject = |code: &str, message: String| Rejection {
                operation_id: operation.operation_id.clone(),
                code: code.into(),
                message,
            };
            let invalid_path = operation.path.is_empty()
                || operation.path.starts_with('/')
                || operation.path.contains('\\')
                || operation.path.contains(':')
                || operation
                    .path
                    .split('/')
                    .any(|part| part.is_empty() || part == ".." || part == ".");
            if operation.vault_id != vault_id {
                rejections.push(reject("forbidden", "操作不属于当前仓库。".into()));
                continue;
            }
            if operation.operation_id.trim().is_empty()
                || operation.document_id.trim().is_empty()
                || invalid_path
            {
                rejections.push(reject("invalid", "操作的文档标识或路径无效。".into()));
                continue;
            }
            let seen: Option<i64> = transaction
                .query_row(
                    "SELECT 1 FROM changes WHERE vault_id = ?1 AND operation_id = ?2",
                    params![vault_id, operation.operation_id],
                    |row| row.get(0),
                )
                .optional()?;
            if seen.is_some() {
                acks.push(operation.operation_id.clone());
                continue;
            }
            let current: Option<(i64, String)> = transaction
                .query_row(
                    "SELECT revision, content FROM documents WHERE vault_id = ?1 AND document_id = ?2",
                    params![vault_id, operation.document_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let mut stored = operation.clone();
            match operation.kind.as_str() {
                "put" => {
                    if current.is_none()
                        && operation.content.is_none()
                        && operation.updates.is_empty()
                    {
                        rejections.push(reject("invalid", "新文档缺少正文或增量更新。".into()));
                        continue;
                    }
                    let state: Option<Vec<u8>> = transaction
                        .query_row(
                            "SELECT state FROM document_states WHERE vault_id = ?1 AND document_id = ?2",
                            params![vault_id, operation.document_id],
                            |row| row.get(0),
                        )
                        .optional()?;
                    let baseline = current
                        .as_ref()
                        .map(|(_, content)| content.as_str())
                        .or(operation.content.as_deref())
                        .unwrap_or_default();
                    let document =
                        documents::apply_updates(state.as_deref(), baseline, &operation.updates)?;
                    let revision = current.map_or(operation.revision, |(revision, _)| revision + 1);
                    stored.revision = revision;
                    transaction.execute(
                        "INSERT OR REPLACE INTO documents (vault_id, document_id, path, content, revision, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![vault_id, operation.document_id, operation.path, document.content, revision, operation.updated_at],
                    )?;
                    transaction.execute(
                        "INSERT OR REPLACE INTO document_states (vault_id, document_id, state, state_vector) VALUES (?1, ?2, ?3, ?4)",
                        params![vault_id, operation.document_id, document.state, document.state_vector],
                    )?;
                }
                "remove" => {
                    if let Some((revision, _)) = current {
                        if operation.base_revision != revision {
                            rejections.push(reject(
                                "conflict",
                                format!(
                                    "服务器上的修订为 {revision}，与删除所基于的修订 {} 不一致。",
                                    operation.base_revision
                                ),
                            ));
                            continue;
                        }
                        transaction.execute(
                            "DELETE FROM documents WHERE vault_id = ?1 AND document_id = ?2",
                            params![vault_id, operation.document_id],
                        )?;
                        transaction.execute(
                            "DELETE FROM document_states WHERE vault_id = ?1 AND document_id = ?2",
                            params![vault_id, operation.document_id],
                        )?;
                    }
                }
                other => {
                    rejections.push(reject("invalid", format!("未知的同步操作类型：{other}。")));
                    continue;
                }
            }
            transaction.execute(
                "INSERT INTO changes (vault_id, operation_id, kind, document_id, base_revision, revision, path, content, updates_json, updated_at, device_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    vault_id,
                    stored.operation_id,
                    stored.kind,
                    stored.document_id,
                    stored.base_revision,
                    stored.revision,
                    stored.path,
                    stored.content,
                    serde_json::to_string(&stored.updates).map_err(|error| error.to_string())?,
                    stored.updated_at,
                    device_id
                ],
            )?;
            acks.push(operation.operation_id.clone());
        }
        transaction.commit()?;
        Ok((acks, rejections))
    }

    fn pull(&self, vault_id: &str, since: i64) -> CoreResult<(Vec<SyncOperation>, i64, bool)> {
        let connection = self
            .connection
            .lock()
            .map_err(|_| "服务端数据库锁已失效。".to_string())?;
        let mut statement = connection.prepare(
            "SELECT operation_id, kind, document_id, base_revision, revision, path, content, updates_json, updated_at, seq
             FROM changes WHERE vault_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
        )?;
        let vault = vault_id.to_string();
        let rows =
            statement.query_map(params![vault_id, since, (PAGE + 1) as i64], move |row| {
                let kind: String = row.get(1)?;
                let content: Option<String> = row.get(6)?;
                let updates_text: String = row.get(7)?;
                let updates = serde_json::from_str(&updates_text)
                    .map_err(|_| rusqlite::Error::InvalidQuery)?;
                Ok((
                    SyncOperation {
                        operation_id: row.get(0)?,
                        vault_id: vault.clone(),
                        kind,
                        document_id: row.get(2)?,
                        base_revision: row.get(3)?,
                        revision: row.get(4)?,
                        path: row.get(5)?,
                        content,
                        updates,
                        updated_at: row.get(8)?,
                    },
                    row.get::<_, i64>(9)?,
                ))
            })?;
        let mut page = Vec::new();
        for row in rows {
            page.push(row?);
        }
        let has_more = page.len() > PAGE;
        page.truncate(PAGE);
        let until = page.last().map(|(_, seq)| *seq).unwrap_or(since);
        Ok((
            page.into_iter().map(|(operation, _)| operation).collect(),
            until,
            has_more,
        ))
    }
}

#[derive(Debug, PartialEq)]
pub struct BackupReport {
    pub documents: i64,
    pub changes: i64,
    pub devices: i64,
}

fn store_counts(connection: &Connection) -> CoreResult<BackupReport> {
    Ok(BackupReport {
        documents: connection.query_row("SELECT count(*) FROM documents", [], |row| row.get(0))?,
        changes: connection.query_row("SELECT count(*) FROM changes", [], |row| row.get(0))?,
        devices: connection.query_row("SELECT count(*) FROM devices", [], |row| row.get(0))?,
    })
}

pub fn backup(data_dir: &Path, target: &Path) -> CoreResult<BackupReport> {
    let source_path = data_dir.join("sync.sqlite");
    let source = Connection::open(&source_path)?;
    let report = store_counts(&source)?;
    if target.exists() {
        return Err(format!("备份目标已经存在：{}", target.display()).into());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let quoted = target.to_string_lossy().replace('\'', "''");
    source.execute(&format!("VACUUM INTO '{quoted}'"), [])?;
    let copy = Connection::open(target)?;
    if store_counts(&copy)? != report {
        return Err("服务器备份后的记录数量校验失败。".into());
    }
    Ok(report)
}

pub fn restore(data_dir: &Path, source: &Path) -> CoreResult<BackupReport> {
    let expected = store_counts(&Connection::open(source)?)?;
    let integrity: String =
        Connection::open(source)?.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(format!("服务器备份完整性检查失败：{integrity}").into());
    }
    fs::create_dir_all(data_dir)?;
    let staging = data_dir.join(format!(".restore-{}.sqlite", uuid::Uuid::new_v4()));
    fs::copy(source, &staging)?;
    let target = data_dir.join("sync.sqlite");
    let suffix = chrono::Utc::now().format("%Y%m%d%H%M%S");
    if target.exists() {
        let current = Connection::open(&target)?;
        current.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        drop(current);
        fs::rename(
            &target,
            data_dir.join(format!("sync.before-restore-{suffix}.sqlite")),
        )?;
        for extension in ["wal", "shm"] {
            let transient = data_dir.join(format!("sync.sqlite-{extension}"));
            if transient.exists() {
                fs::rename(
                    &transient,
                    data_dir.join(format!("sync.before-restore-{suffix}.sqlite-{extension}")),
                )?;
            }
        }
    }
    fs::rename(&staging, &target)?;
    let restored = Connection::open(&target)?;
    let actual = store_counts(&restored)?;
    if actual != expected {
        return Err("服务器恢复后的记录数量与备份不一致。".into());
    }
    Ok(actual)
}

/// 撤销设备。撤销后服务器拒绝该设备的新连接与更新。
pub fn revoke_device(data_dir: &Path, device_id: &str) -> CoreResult<()> {
    let connection = Connection::open(data_dir.join("sync.sqlite"))
        .map_err(|error| format!("无法打开服务端 SQLite：{error}"))?;
    let changed = connection.execute(
        "UPDATE devices SET revoked = 1 WHERE device_id = ?1",
        params![device_id],
    )?;
    if changed == 0 {
        return Err(format!("服务端没有登记设备 {device_id}。").into());
    }
    Ok(())
}

fn subscribe(hub: &Hub, vault_id: &str) -> broadcast::Sender<Arc<Broadcast>> {
    hub.lock()
        .expect("房间表锁已失效")
        .entry(vault_id.to_string())
        .or_insert_with(|| broadcast::channel(256).0)
        .clone()
}

fn broadcast(room: &broadcast::Sender<Arc<Broadcast>>, message: ServerMessage, sender: u64) {
    let _ = room.send(Arc::new(Broadcast { sender, message }));
}

enum Input {
    Socket(Option<Result<Message, tokio_tungstenite::tungstenite::Error>>),
    Event(Arc<Broadcast>),
}

async fn handle(
    socket: WebSocketStream<TcpStream>,
    store: Arc<Store>,
    hub: Hub,
    connection_id: u64,
) {
    let (mut sink, mut stream) = socket.split();
    let hello = match stream.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str::<ClientMessage>(text.as_str()).ok(),
        _ => None,
    };
    let hello = match hello {
        Some(ClientMessage::Hello(hello)) => hello,
        _ => {
            let _ = sink
                .send(text_message(&ServerMessage::Error {
                    code: "invalid".into(),
                    message: "握手必须是 hello 消息。".into(),
                }))
                .await;
            return;
        }
    };
    let worker = store.clone();
    let authenticated = store_call(move || worker.authenticate(&hello)).await;
    let (vault_id, device_id) = match authenticated {
        Ok(value) => value,
        Err(error) => {
            let _ = sink.send(error_message(error)).await;
            let _ = sink.send(Message::Close(None)).await;
            return;
        }
    };
    let room = subscribe(&hub, &vault_id);
    let mut events = room.subscribe();
    if sink
        .send(text_message(&ServerMessage::Welcome {
            protocol: SYNC_PROTOCOL_VERSION,
            cursor: store.cursor(&vault_id),
        }))
        .await
        .is_err()
    {
        return;
    }
    loop {
        let pending = events.recv();
        let input = tokio::select! {
            message = stream.next() => Input::Socket(message),
            event = pending => match event {
                Ok(event) => Input::Event(event),
                Err(_) => Input::Event(Arc::new(Broadcast {
                    sender: 0,
                    message: ServerMessage::Notify { cursor: store.cursor(&vault_id) },
                })),
            },
        };
        let reply = match input {
            Input::Event(event) => {
                if event.sender == connection_id {
                    continue;
                }
                text_message(&event.message)
            }
            Input::Socket(Some(Ok(Message::Text(text)))) => {
                match serde_json::from_str::<ClientMessage>(text.as_str()) {
                    Err(error) => error_message(CommandError::new(
                        "invalid",
                        format!("无法解析客户端消息：{error}"),
                    )),
                    Ok(ClientMessage::Hello(_)) => continue,
                    Ok(ClientMessage::Ping { id }) => text_message(&ServerMessage::Pong { id }),
                    Ok(ClientMessage::Presence { update }) => {
                        broadcast(
                            &room,
                            ServerMessage::Presence {
                                update,
                                device_id: device_id.clone(),
                            },
                            connection_id,
                        );
                        continue;
                    }
                    Ok(ClientMessage::Pull { since }) => {
                        let worker = store.clone();
                        let vault = vault_id.clone();
                        match store_call(move || worker.pull(&vault, since)).await {
                            Ok((operations, until, has_more)) => {
                                text_message(&ServerMessage::Changes {
                                    operations,
                                    from: since,
                                    until,
                                    has_more,
                                })
                            }
                            Err(error) => error_message(error),
                        }
                    }
                    Ok(ClientMessage::Push { operations }) => {
                        let worker = store.clone();
                        let vault = vault_id.clone();
                        let device = device_id.clone();
                        let pushed =
                            store_call(move || worker.push(&vault, &device, &operations)).await;
                        match pushed {
                            Ok((acks, rejections)) => {
                                let cursor = store.cursor(&vault_id);
                                if !acks.is_empty() {
                                    broadcast(
                                        &room,
                                        ServerMessage::Notify { cursor },
                                        connection_id,
                                    );
                                }
                                text_message(&ServerMessage::Settled {
                                    operation_ids: acks,
                                    rejections,
                                    cursor,
                                })
                            }
                            Err(error) => error_message(error),
                        }
                    }
                }
            }
            Input::Socket(Some(Ok(_))) => continue,
            Input::Socket(_) => break,
        };
        if sink.send(reply).await.is_err() {
            break;
        }
    }
}

/// 绑定监听端口并返回实际地址。返回的 future 在 `shutdown` 变为 true 时结束。
pub async fn bind(
    config: ServerConfig,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> CoreResult<(SocketAddr, impl std::future::Future<Output = ()> + Send)> {
    let listener = TcpListener::bind(config.listen)
        .await
        .map_err(|error| format!("无法监听 {}：{error}", config.listen))?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let store = Arc::new(Store::open(&config.data_dir, &config.bootstrap_token)?);
    let hub: Hub = Arc::new(Mutex::new(HashMap::new()));
    let connections = Arc::new(AtomicU64::new(0));
    let serve = async move {
        let mut shutdown = shutdown;
        loop {
            let accepted = tokio::select! {
                accepted = listener.accept() => accepted,
                _ = shutdown.changed() => break,
            };
            let Ok((stream, _peer)) = accepted else {
                continue;
            };
            let store = store.clone();
            let hub = hub.clone();
            let connection_id = connections.fetch_add(1, Ordering::SeqCst) + 1;
            tokio::spawn(async move {
                let socket = match tokio_tungstenite::accept_async(stream).await {
                    Ok(socket) => socket,
                    Err(_) => return,
                };
                handle(socket, store, hub, connection_id).await;
            });
        }
    };
    Ok((address, serve))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::DocumentPut;

    fn root(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("项目根目录")
            .join(".scratch")
            .join(format!("sync-server-test-{name}-{}", uuid::Uuid::new_v4()))
    }

    fn hello(vault_id: &str, device_id: &str) -> Hello {
        Hello {
            protocol: SYNC_PROTOCOL_VERSION,
            vault_id: vault_id.into(),
            team_id: "team".into(),
            device_id: device_id.into(),
            device_name: "测试设备".into(),
            token: "pair-code".into(),
        }
    }

    #[test]
    fn device_identity_is_scoped_to_its_vault() {
        let root = root("authorization");
        let store = Store::open(&root, "pair-code").unwrap();
        store.authenticate(&hello("vault-a", "device-a")).unwrap();
        let error = store
            .authenticate(&hello("vault-b", "device-a"))
            .unwrap_err();
        assert_eq!(error.code, "forbidden");
        drop(store);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incremental_update_changes_materialized_server_content() {
        let root = root("incremental");
        let store = Store::open(&root, "pair-code").unwrap();
        store.authenticate(&hello("vault-a", "device-a")).unwrap();
        let baseline = SyncOperation::put(
            "create",
            "vault-a",
            DocumentPut {
                document_id: "document",
                base_revision: 0,
                revision: 1,
                path: "笔记.md",
                content: "初稿",
                updated_at: "2026-12-09T00:00:00Z",
            },
        );
        store.push("vault-a", "device-a", &[baseline]).unwrap();
        let state: Vec<u8> = store
            .connection
            .lock()
            .unwrap()
            .query_row(
                "SELECT state FROM document_states WHERE vault_id = 'vault-a' AND document_id = 'document'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let changed = documents::replace_content(Some(&state), "初稿", "修改后").unwrap();
        let update = SyncOperation::update(
            "update",
            "vault-a",
            DocumentPut {
                document_id: "document",
                base_revision: 1,
                revision: 2,
                path: "笔记.md",
                content: "修改后",
                updated_at: "2026-12-09T00:00:01Z",
            },
            changed.update,
        );
        store.push("vault-a", "device-a", &[update]).unwrap();
        let content: String = store
            .connection
            .lock()
            .unwrap()
            .query_row(
                "SELECT content FROM documents WHERE vault_id = 'vault-a' AND document_id = 'document'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(content, "修改后");
        drop(store);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backup_and_restore_preserve_server_records() {
        let root = root("backup");
        let store = Store::open(&root, "pair-code").unwrap();
        store.authenticate(&hello("vault-a", "device-a")).unwrap();
        store
            .push(
                "vault-a",
                "device-a",
                &[SyncOperation::put(
                    "create",
                    "vault-a",
                    DocumentPut {
                        document_id: "document",
                        base_revision: 0,
                        revision: 1,
                        path: "笔记.md",
                        content: "正文",
                        updated_at: "2026-12-09T00:00:00Z",
                    },
                )],
            )
            .unwrap();
        drop(store);
        let snapshot = root.join("backup.sqlite");
        let report = backup(&root, &snapshot).unwrap();
        assert_eq!(report.documents, 1);

        let store = Store::open(&root, "pair-code").unwrap();
        store
            .push(
                "vault-a",
                "device-a",
                &[SyncOperation::put(
                    "create-extra",
                    "vault-a",
                    DocumentPut {
                        document_id: "extra",
                        base_revision: 0,
                        revision: 1,
                        path: "新增.md",
                        content: "备份之后",
                        updated_at: "2026-12-09T00:00:01Z",
                    },
                )],
            )
            .unwrap();
        drop(store);
        restore(&root, &snapshot).unwrap();
        let store = Store::open(&root, "pair-code").unwrap();
        assert_eq!(
            store_counts(&store.connection.lock().unwrap()).unwrap(),
            report
        );
        drop(store);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn mixed_batch_returns_successes_and_rejections() {
        let root = root("settlement");
        let store = Store::open(&root, "pair-code").unwrap();
        store.authenticate(&hello("vault-a", "device-a")).unwrap();
        let operation = |id: &str, path: &str| {
            SyncOperation::put(
                id,
                "vault-a",
                DocumentPut {
                    document_id: id,
                    base_revision: 0,
                    revision: 1,
                    path,
                    content: "正文",
                    updated_at: "2026-12-09T00:00:00Z",
                },
            )
        };
        let (acks, rejections) = store
            .push(
                "vault-a",
                "device-a",
                &[
                    operation("valid", "有效.md"),
                    operation("invalid", "../越界.md"),
                ],
            )
            .unwrap();
        assert_eq!(acks, vec!["valid"]);
        assert_eq!(rejections.len(), 1);
        assert_eq!(rejections[0].operation_id, "invalid");
        drop(store);
        fs::remove_dir_all(root).unwrap();
    }
}
