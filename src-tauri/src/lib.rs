use serde::Serialize;

#[derive(Serialize)]
struct NativeInfo {
    platform: String,
    app_name: String,
}

#[tauri::command]
fn get_native_info() -> NativeInfo {
    NativeInfo {
        platform: std::env::consts::OS.to_string(),
        app_name: "Moni Notes".to_string(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_native_info])
        .run(tauri::generate_context!())
        .expect("Moni Notes 客户端启动失败");
}
