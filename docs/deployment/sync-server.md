# 单服务器同步部署

服务器使用一个 Rust 进程和 SQLite WAL，数据保存在 `/data`。Compose 中的 Caddy 提供 HTTPS 与 WSS，公网只开放 Caddy 的 80 和 443 端口。

## 启动

准备指向服务器的域名，并生成独立的初始化配对码：

```bash
cd deploy
export MONI_SYNC_DOMAIN=notes.example.com
export MONI_SYNC_BOOTSTRAP_TOKEN='替换为高强度随机配对码'
docker compose up -d --build
```

客户端在个人服务器或团队服务器模式中填写：

```text
wss://notes.example.com/sync
```

配对码只在首次登记设备时使用。服务器升级使用同一个持久化卷：

```bash
docker compose pull caddy
docker compose up -d --build
```

## 健康检查

```bash
docker compose ps
docker compose exec sync moni-sync-server --health-check
```

健康检查会建立真实 TCP 连接。同步协议的认证、更新和错误仍由客户端同步验收覆盖。

## 备份

在线备份不需要停止同步服务：

```bash
docker compose exec sync moni-sync-server \
  --data-dir /data \
  --backup /data/backups/sync-$(date -u +%Y%m%dT%H%M%SZ).sqlite
```

命令使用 SQLite `VACUUM INTO`，并核对文档、变更和设备记录数量。备份文件应复制到另一台存储设备。

## 恢复

恢复前停止服务，保留原数据库：

```bash
docker compose stop sync
docker compose run --rm sync \
  --data-dir /data \
  --restore /data/backups/替换为实际快照.sqlite
docker compose up -d
```

恢复命令先执行完整性检查，再把现有数据库改名为 `sync.before-restore-<时间>.sqlite`。恢复完成后核对文档与设备数量，再重新启动服务。

## 撤销设备

```bash
docker compose exec sync moni-sync-server \
  --data-dir /data \
  --revoke-device 设备UUID
```

多用户邀请、用户身份与成员权限的后续契约见[邀请制单服务器协作](../../.agents/notes/proposed/architecture/2026-12-09-invite-based-team-collaboration.md)。
