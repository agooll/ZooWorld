use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

static SHUTDOWN: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
}

#[cfg(windows)]
unsafe extern "system" fn console_ctrl_handler(_ctrl_type: u32) -> i32 {
    SHUTDOWN.store(true, Ordering::SeqCst);
    1
}

#[cfg(windows)]
fn install_ctrl_handler() {
    unsafe {
        SetConsoleCtrlHandler(Some(console_ctrl_handler), 1);
    }
}

#[cfg(not(windows))]
fn install_ctrl_handler() {}

struct Options {
    workspace: Option<PathBuf>,
    open_browser: bool,
    check_only: bool,
    show_help: bool,
}

fn parse_args() -> Result<Options, String> {
    let mut opts = Options {
        workspace: None,
        open_browser: true,
        check_only: false,
        show_help: false,
    };
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => opts.show_help = true,
            "--no-open" => opts.open_browser = false,
            "--check-only" => opts.check_only = true,
            "--workspace" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--workspace 需要传入目录路径".to_string())?;
                opts.workspace = Some(PathBuf::from(value));
            }
            other => return Err(format!("不支持的参数：{other}（使用 --help 查看帮助）")),
        }
    }
    Ok(opts)
}

fn print_help() {
    println!(
        "\
Asterisk Rust 源码启动器（一键拉起 Worker + Daemon + Web，无需打包 exe）

用法：
  npm run dev:rust [-- 选项]
  cargo run --manifest-path apps/launcher/Cargo.toml -- [选项]

选项：
  --workspace <目录>   指定 Daemon 使用的工作目录（默认 ./workspace）
  --no-open            启动完成后不自动打开浏览器
  --check-only         仅检查项目根目录与 Node/workerd 运行时环境后退出
  -h, --help           显示此帮助信息
"
    );
}

fn is_repo_root(dir: &Path) -> bool {
    dir.join("package.json").is_file()
        && dir.join("apps").join("worker").join("src").join("index.ts").is_file()
        && dir.join("apps").join("daemon").join("src").join("index.ts").is_file()
        && dir.join("apps").join("web").join("package.json").is_file()
}

fn locate_repo_root() -> Result<PathBuf, String> {
    if let Some(dir) = env::var_os("ASTER_APP_DIR") {
        let candidate = PathBuf::from(dir);
        if is_repo_root(&candidate) {
            return Ok(candidate);
        }
        return Err(format!(
            "ASTER_APP_DIR 不是有效的 Asterisk 仓库根目录：{}",
            candidate.display()
        ));
    }

    let mut candidates = Vec::new();
    if let Ok(cwd) = env::current_dir() {
        candidates.push(cwd);
    }
    if let Ok(exe) = env::current_exe()
        && let Some(parent) = exe.parent()
    {
        candidates.push(parent.to_path_buf());
    }

    for start in candidates {
        let mut cursor = Some(start.as_path());
        for _ in 0..6 {
            let Some(dir) = cursor else { break };
            if is_repo_root(dir) {
                return Ok(dir.to_path_buf());
            }
            cursor = dir.parent();
        }
    }
    Err("未能定位 Asterisk 仓库根目录（需包含 package.json 与 apps/{worker,daemon,web}）。".into())
}

fn npm_program() -> &'static str {
    if cfg!(windows) { "npm.cmd" } else { "npm" }
}

fn run_runtime_check(root: &Path) -> Result<(), String> {
    println!("[launcher] 正在检查本地 Node / workerd 运行时...");
    let status = Command::new("node")
        .arg("scripts/check-runtime.mjs")
        .current_dir(root)
        .status()
        .map_err(|e| format!("无法执行 node scripts/check-runtime.mjs：{e}"))?;
    if !status.success() {
        return Err(format!(
            "运行时自检失败（退出码 {:?}）。请先运行 npm install。",
            status.code()
        ));
    }
    Ok(())
}

fn pipe_output<R: Read + Send + 'static>(reader: R, label: &'static str, is_err: bool) {
    thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line in buf.lines().map_while(Result::ok) {
            if is_err {
                eprintln!("[{label}] {line}");
            } else {
                println!("[{label}] {line}");
            }
        }
    });
}

fn spawn_service(root: &Path, label: &'static str, args: &[&str]) -> Result<Child, String> {
    let mut child = Command::new(npm_program())
        .args(args)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 {label} 失败：{e}"))?;

    if let Some(stdout) = child.stdout.take() {
        pipe_output(stdout, label, false);
    }
    if let Some(stderr) = child.stderr.take() {
        pipe_output(stderr, label, true);
    }
    Ok(child)
}

fn http_health_ok(port: u16, path: &str) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

fn port_open(port: u16) -> bool {
    let addrs: [SocketAddr; 2] = [
        ([127, 0, 0, 1], port).into(),
        ([0, 0, 0, 0, 0, 0, 0, 1], port).into(),
    ];
    addrs
        .iter()
        .any(|addr| TcpStream::connect_timeout(addr, Duration::from_millis(250)).is_ok())
}

fn wait_until<F: Fn() -> bool>(
    label: &str,
    timeout: Duration,
    children: &mut [(&str, Child)],
    predicate: F,
) -> Result<(), String> {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if SHUTDOWN.load(Ordering::SeqCst) {
            return Err("已收到中断信号，取消启动。".into());
        }
        if predicate() {
            return Ok(());
        }
        for (name, child) in children.iter_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!("{name} 在就绪前意外退出（{status}）。"));
            }
        }
        thread::sleep(Duration::from_millis(250));
    }
    Err(format!("等待 {label} 就绪超时（{} 秒）。", timeout.as_secs()))
}

fn open_browser(url: &str) {
    #[cfg(windows)]
    {
        let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn kill_child_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

fn shutdown_all(children: &mut Vec<(&'static str, Child)>) {
    println!("\n[launcher] 正在停止所有本地服务...");
    for (name, child) in children.iter_mut().rev() {
        println!("[launcher] 停止 {name} (pid={})", child.id());
        kill_child_tree(child);
    }
    children.clear();
    println!("[launcher] 全部服务已退出。");
}

fn run() -> Result<(), String> {
    let opts = parse_args()?;
    if opts.show_help {
        print_help();
        return Ok(());
    }

    let root = locate_repo_root()?;
    println!("[launcher] 项目根目录：{}", root.display());
    run_runtime_check(&root)?;

    if opts.check_only {
        println!("[launcher] 运行时与项目路径检查通过（--check-only 模式退出）。");
        return Ok(());
    }

    install_ctrl_handler();
    let mut children: Vec<(&'static str, Child)> = Vec::new();

    println!("[launcher] 1/3 启动 Worker (http://127.0.0.1:8787)...");
    let worker = spawn_service(&root, "worker", &["run", "dev:worker"])?;
    children.push(("worker", worker));

    if let Err(err) = wait_until(
        "Worker /api/health",
        Duration::from_secs(45),
        &mut children,
        || http_health_ok(8787, "/api/health"),
    ) {
        shutdown_all(&mut children);
        return Err(err);
    }
    println!("[launcher] Worker 已就绪。");

    println!("[launcher] 2/3 启动本机 Daemon...");
    let workspace_owned = opts
        .workspace
        .as_ref()
        .map(|p| p.to_string_lossy().to_string());
    let daemon = if let Some(ws) = workspace_owned.as_deref() {
        spawn_service(&root, "daemon", &["run", "dev:daemon", "--", "--workspace", ws])?
    } else {
        spawn_service(&root, "daemon", &["run", "dev:daemon"])?
    };
    children.push(("daemon", daemon));

    println!("[launcher] 3/3 启动 Web UI (http://127.0.0.1:5199)...");
    let web = spawn_service(&root, "web", &["run", "dev:web"])?;
    children.push(("web", web));

    if let Err(err) = wait_until(
        "Web UI :5199",
        Duration::from_secs(30),
        &mut children,
        || port_open(5199),
    ) {
        shutdown_all(&mut children);
        return Err(err);
    }

    let url = "http://127.0.0.1:5199";
    println!("[launcher] Asterisk 源码环境已全部就绪：{url}（按 Ctrl+C 统一停止）");
    if opts.open_browser {
        open_browser(url);
    }

    let mut exit_err: Option<String> = None;
    while !SHUTDOWN.load(Ordering::SeqCst) {
        for (name, child) in children.iter_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_err = Some(format!("{name} 已退出（{status}），正在联动关闭其他服务。"));
                    SHUTDOWN.store(true, Ordering::SeqCst);
                    break;
                }
                Ok(None) => {}
                Err(err) => {
                    exit_err = Some(format!("监听 {name} 状态失败：{err}"));
                    SHUTDOWN.store(true, Ordering::SeqCst);
                    break;
                }
            }
        }
        thread::sleep(Duration::from_millis(200));
    }

    shutdown_all(&mut children);
    if let Some(err) = exit_err {
        return Err(err);
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("[launcher] 错误：{err}");
        std::process::exit(1);
    }
}
