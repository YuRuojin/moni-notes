use serde_json::Value;
use std::path::Path;
use tauri::AppHandle;

/// 原生窗口在网页首帧之前显示的底色，与静态开屏的背景使用同一个来源：
/// `src/themes/builtins.ts` 中 `--animal-bg-color` 的浅色与深色取值。
pub const SHELL_BACKGROUND_LIGHT: &str = "#fcfbf5";
pub const SHELL_BACKGROUND_DARK: &str = "#1d2a26";

/// 覆盖了核心底色的内置主题：窗口底色按主题取值，顺序为主题标识、浅色底色、深色底色。
/// `vite.config.ts` 在构建期逐项核对这张表与令牌是否一致。
/// 第三方插件主题在构建期不可见，窗口底色沿用核心取值。
pub const THEME_BACKGROUNDS: &[(&str, &str, &str)] = &[
    ("glass", "#ffffff", "#0c0c0d"),
    ("powder-glass", "#f7f8f3", "#0c100e"),
];

/// 窗口创建之前读取的最小启动配置：主题、动态效果偏好与低负载设置。
/// 不读取仓库、目录快照或设备会话中的任何列表。
#[derive(Clone, Debug)]
pub struct BootPreferences {
    pub theme: String,
    pub accent: String,
    pub motion: String,
    pub low_power: bool,
}

impl Default for BootPreferences {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            accent: "mint".into(),
            motion: "system".into(),
            low_power: false,
        }
    }
}

impl BootPreferences {
    pub fn dark(&self) -> bool {
        match self.theme.as_str() {
            "dark" => true,
            "light" => false,
            _ => system_prefers_dark(),
        }
    }

    pub fn background(&self) -> tauri::window::Color {
        let entry = THEME_BACKGROUNDS
            .iter()
            .find(|entry| entry.0 == self.accent);
        let value = match entry {
            Some((_, light, dark)) => {
                if self.dark() {
                    *dark
                } else {
                    *light
                }
            }
            None => {
                if self.dark() {
                    SHELL_BACKGROUND_DARK
                } else {
                    SHELL_BACKGROUND_LIGHT
                }
            }
        };
        parse_hex(value)
    }
}

fn parse_hex(value: &str) -> tauri::window::Color {
    let channels: Vec<u8> = (1..value.len())
        .step_by(2)
        .map(|offset| {
            u8::from_str_radix(&value[offset..offset + 2], 16).expect("窗口底色必须是十六进制颜色")
        })
        .collect();
    tauri::window::Color(channels[0], channels[1], channels[2], 255)
}

/// Windows 的应用主题决定 `prefers-color-scheme`，这里在窗口创建之前读取同一个注册表值。
fn system_prefers_dark() -> bool {
    #[cfg(windows)]
    {
        if let Ok(key) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
            .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize")
        {
            if let Ok(value) = key.get_value::<u32, _>("AppsUseLightTheme") {
                return value == 0;
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn read_boot_preferences(config_dir: &Path) -> BootPreferences {
    let settings: Value = match std::fs::read(config_dir.join("settings.json")) {
        Ok(data) => serde_json::from_slice(&data).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };
    let text = |key: &str| {
        settings
            .get("appearance")
            .and_then(|appearance| appearance.get(key))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    BootPreferences {
        theme: text("theme").unwrap_or_else(|| "system".into()),
        accent: text("accent").unwrap_or_else(|| "mint".into()),
        motion: text("motion").unwrap_or_else(|| "system".into()),
        low_power: settings
            .get("appearance")
            .and_then(|appearance| appearance.get("lowPowerMode"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

/// 验收与诊断使用的附加浏览器参数，来自环境变量 `MONI_NOTES_WEBVIEW_ARGS`
/// （例如 `--remote-debugging-port=9333`），没有设置时使用 WebView2 的默认参数。
/// 显式传入参数时必须重复 wry 的默认参数，WebView2 不会再自动补充它们。
fn browser_arguments() -> Option<String> {
    let extra = std::env::var("MONI_NOTES_WEBVIEW_ARGS").ok()?;
    Some(format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required {extra}"
    ))
}

/// 创建应用窗口。底色与初始化脚本来自最小启动配置，网页首帧之前不会出现白色底色。
/// 初始化脚本把窗口标签、目标仓库与主题偏好交给页面，页面脚本运行之前即可读取。
pub fn create_window(
    app: &AppHandle,
    label: &str,
    vault_id: Option<&str>,
    preferences: &BootPreferences,
) -> tauri::Result<()> {
    let mut window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .expect("tauri.conf.json 必须声明 main 窗口配置");
    window_config.label = label.to_string();
    let boot = serde_json::json!({
        "windowLabel": label,
        "vaultId": vault_id,
        "theme": if preferences.dark() { "dark" } else { "light" },
        "accent": preferences.accent,
        "motion": preferences.motion,
        "lowPower": preferences.low_power,
        "build": if cfg!(debug_assertions) { "dev" } else { "release" },
        "platform": std::env::consts::OS,
    });
    let script = format!(
        "window.__MONI_BOOT__ = {};",
        serde_json::to_string(&boot).expect("启动配置序列化失败")
    );
    let mut builder = tauri::WebviewWindowBuilder::from_config(app, &window_config)?
        .initialization_script(&script)
        .background_color(preferences.background());
    if let Some(arguments) = browser_arguments() {
        builder = builder.additional_browser_args(&arguments);
    }
    builder.build()?;
    Ok(())
}
