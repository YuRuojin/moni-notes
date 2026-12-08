# Agent Note: 平铺仓库工作区与稳定团队身份

Status: implemented

> 工作区聚合与团队身份的规则由本文记录；窗口中的仓库数量、启动器与启动性能由[单仓库窗口、启动器与启动性能边界](2026-12-05-single-vault-launcher-and-startup.md)约束。

## Problem

工作区挂载多个 Vault 后，个人与团队分组会增加一层导航，并要求用户在创建本地文件夹时提前决定空间类型。仓库名称、当前同步状态与团队所有权如果共同决定分类，重命名、断网或暂停同步都会改变仓库归属。

需要保留 Vault 的权限与同步边界，同时让工作区直接反映用户挂载的仓库顺序。原方案的数据隔离继续有效，界面分组规则由本决策替换，关联记录为[Vault 数据隔离与工作区聚合](../../proposed/architecture/2026-12-03-vault-workspace-boundaries.md)。

## Decision

左侧栏直接平铺 Vault 根节点。`src/components/FileTree.tsx` 只生成 Vault 与文档节点，不再生成空间分组。工作区偏好加载时清理旧的分组展开标识，Vault 身份、文档 UUID 和目录身份不变。

新建或初始化本地文件夹默认创建个人 Vault。选择团队服务器后，`src-tauri/src/vault.rs` 将团队属性原子写入 `.moninote/vault.json`，设置中的 `SyncProfile` 保存 `teamId`。离线、暂停同步、关闭仓库与重新挂载都保留团队身份。

仓库名称只用于显示。`src/components/SettingsView.tsx` 允许个人 Vault 关联团队服务器，并要求团队同步填写团队标识；团队 Vault 的离线选项不会解除团队关联。完整规则见[仓库身份与悬浮界面契约 PRD](../../../../docs/prds/008-workspace-identity-and-overlay-contracts.md)。

## Alternatives considered

### 根据同步方式与仓库名称共同决定团队空间

这种规则不需要用户理解团队标识，创建过程也更短。名称可以随时修改，同步方式会随网络与设备状态变化，二者都无法提供稳定的权限边界，因此团队归属使用持久 `teamId`，名称与连接状态只用于显示。

### 保留个人与团队分组

分组可以让用户快速过滤大量个人与团队仓库，也能延续既有文档表述。工作区挂载后的主要操作对象是仓库本身，额外层级会增加展开与定位成本，因此改为平铺，并通过图标和同步设置表达身份。

### 完全删除 Vault 的内部类型

删除类型可以让本地文件夹模型更加统一。已有 `.moninote` 数据、文档访问与团队同步仍需要识别团队边界，因此保留内部类型与团队标识，界面不再要求创建时选择空间。

## Consequences

工作区减少一层导航，创建本地仓库只需要名称与目录。团队关联仍然需要稳定的团队身份，离线缓存与团队权限不会混淆。旧的分组展开状态会在加载时清理。

团队关联与解除关联具有不同的数据影响。当前实现提供团队关联，退出团队仍需遵循独立的权限与缓存清理流程，不能通过切换离线模式代替。

## Testing

- `npm run build` 通过。
- `cargo fmt --check --manifest-path src-tauri/Cargo.toml` 与 `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` 通过。
- `cargo run --manifest-path src-tauri/Cargo.toml -- --verify-local-vault .scratch` 验证团队身份写入、离线重挂载保留以及全部既有真实文件场景。
- 真实页面检查平铺仓库列表和团队同步设置。
