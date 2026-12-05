use crate::model::{
    JournalRecord, LegacyMigrationDocument, LegacyMigrationVault, NodeIdentity, NodeKind, VaultType,
};
use crate::operations;
use crate::storage::{atomic_write, normalize_root, AppState};
use crate::vault;
use std::fs;
use std::path::{Path, PathBuf};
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
        } else {
            fs::copy(entry.path(), &destination)
                .map_err(|error| format!("无法复制 {}：{error}", entry.path().display()))?;
        }
    }
    Ok(())
}

fn selected(result: &crate::model::NodeOperationResult) -> Result<String, String> {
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

pub fn verify_local_vault(base: &Path) -> Result<(), String> {
    fs::create_dir_all(base).map_err(|error| format!("无法创建验收目录：{error}"))?;
    let run_dir = base.join(format!("run-{}", Uuid::new_v4()));
    fs::create_dir(&run_dir).map_err(|error| format!("无法创建独立验收目录：{error}"))?;
    let result = run_checks(&run_dir);
    if result.is_ok() {
        fs::remove_dir_all(&run_dir)
            .map_err(|error| format!("无法清理验收目录 {}：{error}", run_dir.display()))?;
    } else {
        eprintln!("验收现场保留在 {}", run_dir.display());
    }
    result
}

fn run_checks(run_dir: &Path) -> Result<(), String> {
    let state = AppState::new(run_dir.join("config"))?;
    let mut vault = vault::create_vault(&state, run_dir, "真实仓库", VaultType::Personal)?;
    verify(vault.root_path.contains("真实仓库"), "Vault 根目录不正确")?;
    let root = PathBuf::from(&vault.root_path);
    verify(
        root.join(".moni/core.sqlite").exists(),
        "SQLite 元数据未创建",
    )?;
    let created = operations::create_note(
        &state,
        &vault.id,
        None,
        "首页",
        "# 首页\n\n初始正文",
        vault.tree_revision,
        "create-home",
    )?;
    let home_id = selected(&created)?;
    vault.tree_revision = created.tree_revision;
    let snapshot = vault::read_document(&state, &vault.id, &home_id)?;
    verify(
        snapshot.content == "# 首页\n\n初始正文",
        "新建笔记读取结果不正确",
    )?;

    let saved = vault::save_document(
        &state,
        &vault.id,
        &home_id,
        "# 首页\n\n已经保存",
        snapshot.revision,
        "save-home",
    )?;
    verify(saved.revision == snapshot.revision + 1, "文档修订号未递增")?;
    verify(
        fs::read_to_string(root.join("首页.md")).map_err(|error| error.to_string())?
            == "# 首页\n\n已经保存",
        "Markdown 文件未保存",
    )?;

    atomic_write(&root.join("首页.md"), "# 首页\n\n外部编辑".as_bytes())?;
    let lock = state.vault_lock(&vault.id)?;
    let _guard = lock.lock().map_err(|_| "Vault 锁失效".to_string())?;
    let (scanned, _) = vault::scan_vault_unlocked(&state, &vault.id, "external-edit")?;
    drop(_guard);
    let external = vault::read_document(&state, &vault.id, &home_id)?;
    verify(
        external.content == "# 首页\n\n外部编辑",
        "外部修改未进入文档会话",
    )?;
    verify(
        external.revision == saved.revision + 1,
        "外部修改未生成新修订",
    )?;
    vault = scanned;

    let duplicate = operations::duplicate_node(
        &state,
        &vault.id,
        &home_id,
        vault.tree_revision,
        "duplicate-home",
    )?;
    let duplicate_id = selected(&duplicate)?;
    verify(duplicate_id != home_id, "副本沿用了源文档 UUID")?;
    let repeated = operations::duplicate_node(
        &state,
        &vault.id,
        &home_id,
        vault.tree_revision,
        "duplicate-home",
    )?;
    verify(
        repeated.tree_revision == duplicate.tree_revision,
        "重复 operationId 生成了额外副本",
    )?;
    vault.tree_revision = duplicate.tree_revision;

    let stale = operations::create_note(
        &state,
        &vault.id,
        None,
        "过期写入",
        "",
        saved.revision,
        "stale-operation",
    );
    verify(stale.is_err(), "过期目录树修订未被拒绝")?;

    let renamed = operations::rename_node(
        &state,
        &vault.id,
        &home_id,
        "新首页",
        vault.tree_revision,
        "rename-home",
    )?;
    verify(
        renamed.changes.iter().any(|change| {
            change
                .node
                .as_ref()
                .map(|node| node.id == home_id)
                .unwrap_or(false)
        }),
        "重命名改变了文档身份",
    )?;
    verify(
        root.join("新首页.md").exists() && !root.join("首页.md").exists(),
        "重命名未应用到真实文件",
    )?;
    vault.tree_revision = renamed.tree_revision;

    let folder = operations::create_folder(
        &state,
        &vault.id,
        None,
        "归档",
        vault.tree_revision,
        "create-folder",
    )?;
    let folder_id = selected(&folder)?;
    let moved = operations::move_node(
        &state,
        &vault.id,
        &home_id,
        Some(&folder_id),
        folder.tree_revision,
        "move-home",
    )?;
    verify(root.join("归档/新首页.md").exists(), "移动未应用到真实文件")?;
    vault.tree_revision = moved.tree_revision;

    let deleted = operations::delete_node(
        &state,
        &vault.id,
        &home_id,
        vault.tree_revision,
        "delete-home",
    )?;
    verify(
        !root.join("归档/新首页.md").exists(),
        "删除后源文件仍然存在",
    )?;
    verify(deleted.trash_entry.is_some(), "删除未生成回收站记录")?;
    let trash = vault::list_trash(&root, &vault.id)?;
    verify(trash.len() == 1, "回收站条目数量不正确")?;
    let restored = operations::restore_trash(
        &state,
        &vault.id,
        &trash[0].id,
        Some(&folder_id),
        deleted.tree_revision,
        "restore-home",
    )?;
    verify(root.join("归档/新首页.md").exists(), "回收站恢复失败")?;
    verify(selected(&restored)? == home_id, "恢复改变了文档身份")?;

    let imported = operations::import_asset(
        &state,
        &vault.id,
        &home_id,
        "图片.png",
        &[0, 1, 2, 3],
        restored.tree_revision,
        "import-image",
    )?;
    let asset_id = selected(&imported)?;
    let asset = imported
        .changes
        .iter()
        .find_map(|change| change.node.as_ref().filter(|node| node.id == asset_id))
        .ok_or_else(|| "附件结果缺少节点".to_string())?;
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
        phase: "prepared".into(),
    };
    vault::write_journal(&root, &journal)?;
    fs::rename(root.join("归档/新首页.md"), root.join("归档/中断恢复.md"))
        .map_err(|error| format!("无法模拟进程中断：{error}"))?;
    let lock = state.vault_lock(&vault.id)?;
    let _guard = lock.lock().map_err(|_| "Vault 锁失效".to_string())?;
    let (recovered, _) = vault::scan_vault_unlocked(&state, &vault.id, "recover-interrupted")?;
    drop(_guard);
    verify(root.join("归档/中断恢复.md").exists(), "中断事务未恢复文件")?;
    verify(
        vault::read_document(&state, &vault.id, &home_id)?.note.path == "归档/中断恢复.md",
        "中断恢复改变了文档身份",
    )?;
    vault = recovered;

    let duplicate_snapshot = vault::read_document(&state, &vault.id, &duplicate_id)?;
    verify(
        duplicate_snapshot.content == "# 首页\n\n外部编辑",
        "副本正文与源修订不一致",
    )?;
    let team = vault::set_team(&state, &vault.id)?;
    verify(team.vault_type == VaultType::Team, "团队身份未写入 Vault")?;
    vault::close_vault(&state, &vault.id)?;
    let reopened = vault::open_vault_folder(&state, &root, None, false)?;
    verify(reopened.mounted, "关闭后无法重新挂载")?;
    verify(
        reopened.vault_type == VaultType::Team,
        "离线重挂载后团队身份丢失",
    )?;
    verify(
        vault::read_document(&state, &vault.id, &home_id)?.content == "# 首页\n\n外部编辑",
        "重新挂载后正文不一致",
    )?;

    let moved_root = run_dir.join("移动后的仓库");
    vault::close_vault(&state, &vault.id)?;
    copy_directory(&root, &moved_root)?;
    fs::remove_dir_all(&root).map_err(|error| format!("无法完成 Vault 移动：{error}"))?;
    let relocated = vault::relocate_vault(&state, &vault.id, &moved_root)?;
    verify(
        Path::new(&relocated.root_path) == normalize_root(&moved_root)?,
        "Vault 重新定位失败",
    )?;
    verify(
        vault::read_document(&state, &vault.id, &home_id)?.content == "# 首页\n\n外部编辑",
        "重新定位后正文不一致",
    )?;
    let nested = vault::create_vault(&state, &moved_root, "嵌套仓库", VaultType::Personal);
    verify(
        nested.is_err() && !moved_root.join("嵌套仓库").exists(),
        "嵌套仓库校验失败后留下了目录",
    )?;

    let migrated = vault::migrate_legacy_vault(
        &state,
        run_dir,
        LegacyMigrationVault {
            id: "legacy-vault".into(),
            name: "迁移仓库".into(),
            vault_type: VaultType::Personal,
            documents: vec![LegacyMigrationDocument {
                id: "legacy-note".into(),
                name: "旧笔记".into(),
                path: vec!["旧目录".into(), "旧笔记".into()],
                content: "# 旧正文".into(),
            }],
        },
    )?;
    let expected_parent = normalize_root(run_dir)?;
    verify(
        Path::new(&migrated.root_path).parent() == Some(expected_parent.as_path()),
        "迁移仓库位置不正确",
    )?;
    verify(
        fs::read_to_string(run_dir.join("迁移仓库/旧目录/旧笔记.md"))
            .map_err(|error| error.to_string())?
            == "# 旧正文",
        "原型正文迁移失败",
    )?;

    state.save_settings(serde_json::json!({
        "version": 2,
        "shortcuts": {
            "bindings": { "node.duplicate": ["Ctrl+Shift+D"] },
            "updatedAt": null
        }
    }))?;
    let settings = state.load_settings(None)?;
    verify(
        settings["shortcuts"]["bindings"]["node.duplicate"][0] == "Ctrl+Shift+D",
        "快捷键设置未持久保存",
    )?;
    let snapshot = state.snapshot()?;
    verify(snapshot.workspace.version == 2, "工作区版本不正确")?;
    println!("真实 Vault 验收通过：文件事务、附件、外部修改、中断恢复、迁移、重新定位、幂等与设置持久化均正常。");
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
