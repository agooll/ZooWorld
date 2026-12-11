#![windows_subsystem = "windows"]

use std::{
    env,
    ffi::OsStr,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
};

#[link(name = "user32")]
unsafe extern "system" {
    fn MessageBoxW(
        window: *mut core::ffi::c_void,
        message: *const u16,
        title: *const u16,
        style: u32,
    ) -> i32;
}

const REQUIRED_ASSETS: &[&str] = &[
    "dist-desktop/web/index.html",
    "dist-desktop/worker.mjs",
    "dist-desktop/daemon.mjs",
    "dist-desktop/protocol-health.mjs",
    "dist-desktop/protocol-api-profile.mjs",
];

fn is_app_root(dir: &Path) -> bool {
    dir.join("package.json").is_file() && dir.join("apps").join("desktop").join("main.mjs").is_file()
}

fn locate_app_root(executable: &Path) -> Result<PathBuf, String> {
    if let Some(override_dir) = env::var_os("ASTER_APP_DIR") {
        let candidate = PathBuf::from(override_dir);
        if is_app_root(&candidate) {
            return Ok(candidate);
        }
        return Err(format!(
            "环境变量 ASTER_APP_DIR 指向的目录不是有效的 Zoo World 项目根：{}",
            candidate.display()
        ));
    }

    let mut current = executable.parent();
    for _ in 0..4 {
        let Some(dir) = current else { break };
        if is_app_root(dir) {
            return Ok(dir.to_path_buf());
        }
        current = dir.parent();
    }

    Err("无法定位 Zoo World 项目根目录（未找到 package.json 与 apps/desktop/main.mjs）。".into())
}

fn launch() -> Result<(), String> {
    let executable = env::current_exe().map_err(|error| error.to_string())?;
    let app = locate_app_root(&executable)?;

    let electron_dist = app.join("node_modules").join("electron").join("dist");
    let branded = electron_dist.join("ZooWorld.exe");
    let fallback = electron_dist.join("electron.exe");
    let electron = if branded.is_file() { branded } else { fallback };
    if !electron.is_file() {
        return Err(format!(
            "缺少 Electron 运行时：{}\n请在项目目录执行 npm install。",
            electron.display()
        ));
    }

    for asset in REQUIRED_ASSETS {
        if !app.join(asset).is_file() {
            return Err(format!(
                "桌面构建不完整（缺少 {asset}）。\n请在项目目录执行 npm run build:desktop。"
            ));
        }
    }

    Command::new(electron)
        .arg(".")
        .args(env::args_os().skip(1))
        .current_dir(&app)
        .env_remove("ELECTRON_RUN_AS_NODE")
        .spawn()
        .map_err(|error| format!("无法打开 Zoo World 桌面版：{error}"))?;
    Ok(())
}

fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain(Some(0)).collect()
}

fn main() {
    if let Err(error) = launch() {
        let title = wide("Zoo World 启动失败");
        let message = wide(&error);
        unsafe {
            MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), 0x10);
        }
        std::process::exit(1);
    }
}
