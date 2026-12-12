# Agent Note: 桌面端 WebDAV 连接测试的运行时崩溃

Status: implemented

## Problem

桌面客户端在设置页点击“测试连接”时，进程日志出现 `Cannot drop a runtime in a context where blocking is not allowed`，命令没有返回结果。命令 `sync_test_connection` 标注为 `#[tauri::command(async)]`，同步函数体被放到异步运行时执行；函数内部的 `webdav::test` 使用 Reqwest 的阻塞客户端，它在异步上下文里创建并丢弃自己的 Tokio 运行时，Tokio 因此 panic。

## Decision

`sync_test_connection` 改为异步命令，命令体内只做配置读取与校验，`webdav::test` 通过 `tauri::async_runtime::spawn_blocking` 在阻塞线程执行，再等待结果并把任务异常转换成结构化错误。同步执行路径早已通过 `sync::blocking` 进入 `spawn_blocking`，这次让连接测试与它保持一致。

## Alternatives considered

### 移除 `#[tauri::command(async)]`

让命令在主线程同步执行，阻塞客户端可以在主线程创建运行时，但网络超时会把界面卡住最长 30 秒。

### 换成异步 HTTP 客户端

WebDAV 适配器整体基于阻塞客户端，连接测试单独换成异步实现会出现两份协议代码，错误分类与请求构造都要维护两套。

## Consequences

连接测试不再崩溃，失败时返回明确的错误信息。桌面端所有 WebDAV 请求都在阻塞线程执行，与同步执行路径相同。

## Testing

- 修复后在真实 WebDAV 测试服务上调用 `sync_test_connection`：返回成功，进程日志没有新的 panic。
- `cargo test --manifest-path src-tauri/Cargo.toml` 17 项测试通过，覆盖真实 WebDAV 服务的同步、冲突与条件写入。
