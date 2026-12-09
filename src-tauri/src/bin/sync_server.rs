use moni_notes_lib::sync_server::{backup, bind, restore, revoke_device, ServerConfig};
use std::net::SocketAddr;
use std::path::PathBuf;

fn value_of<'a>(arguments: &'a [&str], name: &str) -> Option<&'a str> {
    let index = arguments.iter().position(|argument| *argument == name)?;
    arguments.get(index + 1).copied()
}

#[tokio::main]
async fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let references: Vec<&str> = arguments.iter().map(String::as_str).collect();
    if arguments
        .iter()
        .any(|argument| argument == "--health-check")
    {
        let listen = value_of(&references, "--listen").unwrap_or("127.0.0.1:4317");
        let address = listen.parse::<SocketAddr>().unwrap_or_else(|error| {
            eprintln!("监听地址无效：{error}");
            std::process::exit(2);
        });
        let target = if address.ip().is_unspecified() {
            SocketAddr::new(
                std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                address.port(),
            )
        } else {
            address
        };
        match tokio::net::TcpStream::connect(target).await {
            Ok(_) => println!("healthy={target}"),
            Err(error) => {
                eprintln!("同步服务健康检查失败：{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let data_dir = match value_of(&references, "--data-dir") {
        Some(value) => PathBuf::from(value),
        None => {
            eprintln!("用法：moni-sync-server --data-dir <目录> [--listen <地址>] [--bootstrap-token <配对码>] [--revoke-device <设备标识>] [--backup <快照>] [--restore <快照>]；健康检查使用 --health-check [--listen <地址>]");
            std::process::exit(2);
        }
    };
    if let Some(device) = value_of(&references, "--revoke-device") {
        if let Err(error) = revoke_device(&data_dir, device) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        println!("已撤销设备 {device}");
        return;
    }
    if let Some(target) = value_of(&references, "--backup") {
        match backup(&data_dir, PathBuf::from(target).as_path()) {
            Ok(report) => println!(
                "备份完成：{} 篇文档，{} 条变更，{} 台设备",
                report.documents, report.changes, report.devices
            ),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if let Some(source) = value_of(&references, "--restore") {
        match restore(&data_dir, PathBuf::from(source).as_path()) {
            Ok(report) => println!(
                "恢复完成：{} 篇文档，{} 条变更，{} 台设备",
                report.documents, report.changes, report.devices
            ),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let listen: SocketAddr = value_of(&references, "--listen")
        .unwrap_or("127.0.0.1:4317")
        .parse()
        .unwrap_or_else(|error| {
            eprintln!("监听地址无效：{error}");
            std::process::exit(2);
        });
    let config = ServerConfig {
        listen,
        data_dir,
        bootstrap_token: value_of(&references, "--bootstrap-token")
            .map(str::to_string)
            .or_else(|| std::env::var("MONI_SYNC_BOOTSTRAP_TOKEN").ok())
            .unwrap_or_default(),
    };
    let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = shutdown.send(true);
    });
    let (address, serve) = match bind(config, shutdown_rx).await {
        Ok(value) => value,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    println!("listening={address}");
    serve.await;
}
