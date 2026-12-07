//! 仓库的全文索引。每篇笔记的路径、名称与正文保存在仓库 SQLite 的 FTS5 表中，使用 trigram 分词，
//! 任意连续文字（包括中文）都可以按子串匹配。
//!
//! 索引是可以随时重建的派生数据，不属于仓库的结构版本。索引状态与节点表逐篇核对：内容哈希与路径都相同
//! 才视为最新。扫描提交时核对一次，每次搜索之前补齐一次，索引因此始终对应已经保存到磁盘的正文，
//! 写入正文的各个命令不需要各自维护索引。全部工作在后台线程完成。
//!
//! 首次建立索引需要读取全部笔记，所以按照分段进行：每一段持有仓库锁的时间很短，段与段之间释放仓库锁，
//! 保存、切换与关闭窗口不需要等待整次建立。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

use regex::{Regex, RegexBuilder};
use rusqlite::{params, Connection};

use crate::model::{Backlink, CoreResult, SearchHit, SearchResults};
use crate::storage::{path_from_unix, AppState, CoreEvent};
use crate::vault;

const CREATE_STATE: &str = "CREATE TABLE IF NOT EXISTS note_search_state (
    note_id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    links_version INTEGER NOT NULL DEFAULT 0
);";
const CREATE_INDEX: &str = "CREATE VIRTUAL TABLE IF NOT EXISTS note_search USING fts5(
    note_id UNINDEXED,
    path,
    title,
    body,
    tokenize = 'trigram'
)";
const CREATE_LINKS: &str = "CREATE TABLE IF NOT EXISTS note_links (
    source_id TEXT NOT NULL,
    target TEXT NOT NULL,
    section TEXT,
    position INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS note_links_target ON note_links(target);";

const INDEX_COLUMNS: [&str; 4] = ["note_id", "path", "title", "body"];
/// 链接索引的版本。解析规则变化时加一，已有笔记在下一次核对时重新解析
const LINKS_VERSION: i64 = 1;

/// 一次搜索最多返回的结果数量，匹配总数另行返回
pub const RESULT_LIMIT: usize = 200;
/// 持有一次仓库锁时最多索引的笔记数量
pub const INDEX_CHUNK: usize = 200;
/// trigram 分词只对三个字符及以上的查询生效
const TRIGRAM_MIN_CHARS: usize = 3;
const MAX_QUERY_CHARS: usize = 200;
const TITLE_ONLY_SNIPPET: &str = "标题或路径包含当前关键词。";

/// 打开仓库数据库时确保索引表存在。`note_search_state` 保存每篇笔记已经索引的内容哈希与路径，
/// 它是一个很小的普通表，核对索引时不需要读取正文。
/// 索引表的列与当前版本不一致时（来自其他版本的客户端）删除后重建：索引是可以随时重建的派生数据。
pub fn ensure_index(database: &Connection) -> CoreResult<()> {
    let columns = database
        .prepare("SELECT name FROM pragma_table_info('note_search')")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| format!("无法读取仓库的全文索引结构：{error}"))?;
    database
        .execute_batch(CREATE_STATE)
        .map_err(|error| format!("无法创建仓库的全文索引状态表：{error}"))?;
    let state_columns = database
        .prepare("SELECT name FROM pragma_table_info('note_search_state')")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| format!("无法读取仓库的全文索引状态结构：{error}"))?;
    if !state_columns.iter().any(|name| name == "links_version") {
        database
            .execute_batch(
                "ALTER TABLE note_search_state ADD COLUMN links_version INTEGER NOT NULL DEFAULT 0;",
            )
            .map_err(|error| format!("无法升级仓库的全文索引状态表：{error}"))?;
    }
    if !columns.is_empty() && columns != INDEX_COLUMNS {
        database
            .execute_batch("DROP TABLE note_search; DELETE FROM note_search_state;")
            .map_err(|error| format!("无法重建仓库的全文索引：{error}"))?;
    }
    database
        .execute_batch(CREATE_INDEX)
        .map_err(|error| format!("无法创建仓库的全文索引：{error}"))?;
    database
        .execute_batch(CREATE_LINKS)
        .map_err(|error| format!("无法创建仓库的笔记链接索引：{error}").into())
}

/// 一次核对中重新索引与删除的笔记数量
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct IndexChange {
    pub indexed: usize,
    pub removed: usize,
}

struct NoteEntry {
    id: String,
    path: String,
    name: String,
    hash: String,
}

fn read_notes(database: &Connection) -> CoreResult<Vec<NoteEntry>> {
    let mut statement = database.prepare(
        "SELECT id, path, name, content_hash FROM nodes WHERE kind = 'note' ORDER BY path",
    )?;
    let notes = statement
        .query_map([], |row| {
            Ok(NoteEntry {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                hash: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| format!("无法读取全文索引对应的节点列表：{error}"))?;
    Ok(notes)
}

fn read_state(database: &Connection) -> CoreResult<HashMap<String, (String, String, i64)>> {
    let mut statement = database
        .prepare("SELECT note_id, path, content_hash, links_version FROM note_search_state")?;
    let entries = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ),
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| format!("无法读取仓库的全文索引状态：{error}"))?;
    Ok(entries.into_iter().collect())
}

/// 读取一篇笔记的正文供索引使用。不是有效 UTF-8 的正文留空，路径与名称仍然可以搜索，文件问题由扫描报告；
/// 读取失败（例如文件正被其他程序占用）时不写入索引行，下一次核对重新读取。
fn read_body(root: &Path, path: &str) -> CoreResult<Option<String>> {
    let file = path_from_unix(root, path)?;
    let bytes = match fs::read(&file) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    Ok(Some(String::from_utf8(bytes).unwrap_or_default()))
}

fn index_note(database: &Connection, note: &NoteEntry, body: &str) -> CoreResult<()> {
    database.execute(
        "DELETE FROM note_search WHERE note_id = ?1",
        params![note.id],
    )?;
    database.execute(
        "INSERT INTO note_search (note_id, path, title, body) VALUES (?1, ?2, ?3, ?4)",
        params![note.id, note.path, note.name, body],
    )?;
    database.execute(
        "DELETE FROM note_links WHERE source_id = ?1",
        params![note.id],
    )?;
    for (target, section, position) in parse_links(body) {
        database.execute(
            "INSERT INTO note_links (source_id, target, section, position) VALUES (?1, ?2, ?3, ?4)",
            params![note.id, target, section, position],
        )?;
    }
    database.execute(
        "INSERT OR REPLACE INTO note_search_state (note_id, path, content_hash, links_version) VALUES (?1, ?2, ?3, ?4)",
        params![note.id, note.path, note.hash, LINKS_VERSION],
    )?;
    Ok(())
}

fn link_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"\[\[([^\[\]\r\n]+)\]\]").expect("笔记链接表达式无效"))
}

fn heading_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"^#{1,6}[ \t]+(.*)$").expect("小标题表达式无效"))
}

/// 解析正文中的笔记链接：`[[目标#小节|显示文字]]` 的目标取 `|` 与 `#` 之前的部分。
/// 每条链接记录它前面最近的小标题，代码块中的内容不参与。
fn parse_links(body: &str) -> Vec<(String, Option<String>, i64)> {
    let link = link_pattern();
    let heading = heading_pattern();
    let mut links = Vec::new();
    let mut section: Option<String> = None;
    let mut fenced = false;
    let mut offset = 0usize;
    for line in body.split_inclusive('\n') {
        let text = line.trim_end_matches(['\r', '\n']);
        if text.trim_start().starts_with("```") || text.trim_start().starts_with("~~~") {
            fenced = !fenced;
        } else if !fenced {
            if let Some(found) = heading.captures(text) {
                let title = found[1].trim_end_matches('#').trim();
                section = Some(title.to_string());
            }
            for found in link.find_iter(text) {
                let inner = &text[found.start() + 2..found.end() - 2];
                let target = inner
                    .split('|')
                    .next()
                    .unwrap_or_default()
                    .split('#')
                    .next()
                    .unwrap_or_default()
                    .trim();
                if target.is_empty() {
                    continue;
                }
                links.push((
                    target.to_string(),
                    section.clone(),
                    (offset + found.start()) as i64,
                ));
            }
        }
        offset += line.len();
    }
    links
}

/// 把索引与节点表核对一遍：删除全部已经不存在的笔记，最多重新索引 `limit` 篇笔记（按路径排列）。
/// `database` 可以是一个已经开启的事务：扫描在自己的事务里调用，索引与节点同时提交。
pub fn sync_index(database: &Connection, root: &Path, limit: usize) -> CoreResult<IndexChange> {
    let notes = read_notes(database)?;
    let state = read_state(database)?;
    let live: HashSet<&str> = notes.iter().map(|note| note.id.as_str()).collect();
    let mut change = IndexChange::default();
    for id in state.keys().filter(|id| !live.contains(id.as_str())) {
        database.execute("DELETE FROM note_search WHERE note_id = ?1", params![id])?;
        database.execute("DELETE FROM note_links WHERE source_id = ?1", params![id])?;
        database.execute(
            "DELETE FROM note_search_state WHERE note_id = ?1",
            params![id],
        )?;
        change.removed += 1;
    }
    for note in notes.iter().filter(|note| {
        !state.get(&note.id).is_some_and(|entry| {
            entry.0 == note.path && entry.1 == note.hash && entry.2 == LINKS_VERSION
        })
    }) {
        if change.indexed >= limit {
            break;
        }
        let Some(body) = read_body(root, &note.path)? else {
            continue;
        };
        index_note(database, note, &body)?;
        change.indexed += 1;
    }
    Ok(change)
}

/// 在一个事务中核对索引；索引已经是最新的仓库不写入任何内容
pub fn refresh_index(
    database: &mut Connection,
    root: &Path,
    limit: usize,
) -> CoreResult<IndexChange> {
    let transaction = database.transaction()?;
    let change = sync_index(&transaction, root, limit)?;
    transaction
        .commit()
        .map_err(|error| format!("无法提交全文索引的更新：{error}"))?;
    Ok(change)
}

/// 仓库根目录与它的操作锁
fn vault_lock(state: &AppState, vault_id: &str) -> CoreResult<(PathBuf, Arc<Mutex<()>>)> {
    let root = vault::vault_root(state, vault_id)?;
    let lock = state.vault_lock(vault_id)?;
    Ok((root, lock))
}

/// 持有仓库锁核对一段索引，返回这一段重新索引的笔记数量
fn index_chunk(state: &AppState, vault_id: &str) -> CoreResult<usize> {
    let (root, lock) = vault_lock(state, vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let mut database = vault::connection(&root)?;
    Ok(refresh_index(&mut database, &root, INDEX_CHUNK)?.indexed)
}

/// 把索引补齐：每一段持有仓库锁的时间很短，段与段之间释放仓库锁
fn complete_index(state: &AppState, vault_id: &str) -> CoreResult<()> {
    while index_chunk(state, vault_id)? >= INDEX_CHUNK {}
    Ok(())
}

/// 在后台把索引补齐。扫描提交时索引只更新一段，剩余部分在这里完成。
/// 仓库已经不在最近列表中时没有可以索引的内容；其他失败作为仓库错误报告给界面。
pub fn build_index(state: Arc<AppState>, vault_id: String) {
    thread::spawn(move || {
        let known = state
            .session()
            .map(|session| session.record(&vault_id).is_some());
        match known {
            Ok(false) => return,
            Ok(true) => {}
            Err(error) => {
                report(&state, &vault_id, error);
                return;
            }
        }
        if let Err(error) = complete_index(&state, &vault_id) {
            report(&state, &vault_id, error);
        }
    });
}

fn report(state: &AppState, vault_id: &str, error: crate::model::CommandError) {
    state.emit(CoreEvent::VaultError {
        vault_id: vault_id.to_string(),
        message: format!("全文索引无法建立：{}", error.message),
    });
}

fn literal(keyword: &str) -> CoreResult<Regex> {
    RegexBuilder::new(&regex::escape(keyword))
        .case_insensitive(true)
        .build()
        .map_err(|error| format!("无法解析搜索关键词：{error}").into())
}

/// 正文片段：匹配位置之前 32 个字符与之后 72 个字符，连续的空白折叠为一个空格
fn snippet(body: &str, start: usize, end: usize) -> String {
    let before: String = body[..start]
        .chars()
        .rev()
        .take(32)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let after: String = body[end..].chars().take(72).collect();
    format!("{before}{}{after}", &body[start..end])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// 读取一行索引记录：笔记标识、路径、名称与正文
fn read_note_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(String, String, String, String)> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
}

/// 结果中的位置是目录名称与笔记名称，与目录树中的显示一致
fn location(path: &str, title: &str) -> String {
    path.rsplit_once('/')
        .map(|(parent, _)| format!("{} / {title}", parent.replace('/', " / ")))
        .unwrap_or_else(|| title.to_string())
}

/// 在当前仓库中搜索笔记的路径、名称与正文。索引不完整时先补齐，结果因此总是覆盖仓库中的全部笔记。
/// 三个字符及以上的关键词由 trigram 索引筛选匹配的笔记，更短的关键词逐篇检查；
/// 两者都是不区分大小写的子串匹配，结果按路径排列，正文片段取正文中的第一处匹配。
pub fn search(state: &AppState, vault_id: &str, query: &str) -> CoreResult<SearchResults> {
    let keyword = query.trim();
    let length = keyword.chars().count();
    if length > MAX_QUERY_CHARS {
        return Err(format!("搜索关键词最多 {MAX_QUERY_CHARS} 个字符，当前 {length} 个。").into());
    }
    if length == 0 {
        return Ok(SearchResults {
            hits: Vec::new(),
            total: 0,
        });
    }
    complete_index(state, vault_id)?;
    let (root, lock) = vault_lock(state, vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let mut database = vault::connection(&root)?;
    // 建立索引期间保存的笔记在查询之前补上
    while refresh_index(&mut database, &root, INDEX_CHUNK)?.indexed >= INDEX_CHUNK {}
    let needle = literal(keyword)?;
    let mut hits = Vec::new();
    let mut total = 0;
    if length >= TRIGRAM_MIN_CHARS {
        // 字符串字面量中的双引号写成两个双引号
        let phrase = format!("\"{}\"", keyword.replace('"', "\"\""));
        // 先按路径取出全部匹配记录的行号，正文只读取需要返回的记录：常见词语的匹配数量很多，正文合计很大
        let rowids: Vec<i64> = {
            let mut statement = database.prepare(
                "SELECT rowid FROM note_search WHERE note_search MATCH ?1 ORDER BY path",
            )?;
            let rows = statement.query_map(params![phrase], |row| row.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| format!("全文索引查询失败：{error}"))?
        };
        total = rowids.len();
        let mut statement = database
            .prepare("SELECT note_id, path, title, body FROM note_search WHERE rowid = ?1")?;
        for rowid in rowids.iter().take(RESULT_LIMIT) {
            let (id, path, title, body) = statement
                .query_row(params![rowid], read_note_row)
                .map_err(|error| format!("无法读取全文索引的记录 {rowid}：{error}"))?;
            let snippet = match needle.find(&body) {
                Some(found) => snippet(&body, found.start(), found.end()),
                None => String::from(TITLE_ONLY_SNIPPET),
            };
            let note = vault::node_by_id(&database, vault_id, &id)?;
            hits.push(SearchHit {
                note,
                path: location(&path, &title),
                snippet,
            });
        }
    } else {
        let mut statement =
            database.prepare("SELECT note_id, path, title, body FROM note_search ORDER BY path")?;
        let rows = statement.query_map([], read_note_row)?;
        for row in rows {
            let (id, path, title, body) =
                row.map_err(|error| format!("全文索引查询失败：{error}"))?;
            let found = needle.find(&body);
            if found.is_none() && !needle.is_match(&title) && !needle.is_match(&path) {
                continue;
            }
            total += 1;
            if hits.len() >= RESULT_LIMIT {
                continue;
            }
            let snippet = match found {
                Some(found) => snippet(&body, found.start(), found.end()),
                None => String::from(TITLE_ONLY_SNIPPET),
            };
            let note = vault::node_by_id(&database, vault_id, &id)?;
            hits.push(SearchHit {
                note,
                path: location(&path, &title),
                snippet,
            });
        }
    }
    Ok(SearchResults { hits, total })
}

/// 链接到指定笔记的全部笔记，同一篇笔记的同一小标题只返回一条。
/// 索引不完整时先补齐；重命名笔记之后按名称匹配的链接随之失效，与笔记链接的语义一致。
pub fn backlinks(state: &AppState, vault_id: &str, note_id: &str) -> CoreResult<Vec<Backlink>> {
    complete_index(state, vault_id)?;
    let (root, lock) = vault_lock(state, vault_id)?;
    let _guard = lock.lock().map_err(|_| "仓库操作锁已失效。".to_string())?;
    let mut database = vault::connection(&root)?;
    while refresh_index(&mut database, &root, INDEX_CHUNK)?.indexed >= INDEX_CHUNK {}
    let note = vault::node_by_id(&database, vault_id, note_id)?;
    let mut statement = database.prepare(
        "SELECT source_id, section, MIN(position) AS first FROM note_links WHERE target = ?1 GROUP BY source_id, section ORDER BY first",
    )?;
    let rows = statement
        .query_map(params![note.name], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| format!("无法查询笔记的反向链接：{error}"))?;
    let mut links = Vec::new();
    for (source_id, section) in rows {
        let source = vault::node_by_id(&database, vault_id, &source_id)?;
        links.push(Backlink {
            path: location(&source.path, &source.name),
            section,
            note: source,
        });
    }
    Ok(links)
}
