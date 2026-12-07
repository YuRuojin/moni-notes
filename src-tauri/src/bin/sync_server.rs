use moni_notes_lib::sync_server::{bind, revoke_device, ServerConfig};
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
    let data_dir = match value_of(&references, "--data-dir") {
        Some(value) => PathBuf::from(value),
        None => {
            eprintln!("用法：moni-sync-server --data-dir <目录> [--listen <地址>] [--bootstrap-token <配对码>] [--revoke-device <设备标识>]");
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
            .unwrap_or_default()
            .to_string(),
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
