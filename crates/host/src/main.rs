//! Conductor host: makes this PC controllable from your other tailnet devices.
//!
//! ```text
//! conductor-host              serve in the foreground (development)
//! conductor-host install      register the service and firewall rule (admin)
//! conductor-host uninstall    remove them (admin)
//! conductor-host service      entry point for the Windows service manager
//! conductor-host agent        started by the service in the console session
//! conductor-host wake-screen  turns the screen on; run by the service when another device wakes this PC
//! ```

mod ask;
mod audio;
mod block;
mod capture;
mod convert;
mod cursor;
mod desktop;
mod displays;
mod encoder;
mod files;
mod https;
mod indicator;
mod input;
mod install;
mod nearby;
mod pen;
mod pipeline;
mod power;
mod preview;
mod quality;
mod schedule;
mod server;
mod service;
mod session;
mod settings;
mod spawn;
mod state;
mod update;
mod wake;
mod window;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Context, Result};
use tokio::net::{TcpListener, TcpStream};
use tracing_subscriber::EnvFilter;

#[derive(PartialEq)]
enum Mode {
    Foreground,
    Agent,
    Service,
    Install,
    Uninstall,
    /// Prints the files or picture on the clipboard; run as the user by the agent.
    Copied,
    /// Turns on the screen; run in the console session by the service.
    WakeScreen,
    /// Puts pasted files or a picture on the clipboard; run as the user by the agent.
    PasteFiles(PathBuf),
    PasteImage(PathBuf),
}

struct Args {
    mode: Mode,
    port: u16,
    web_dir: PathBuf,
}

fn parse_args() -> Result<Args> {
    let mut mode = Mode::Foreground;
    let mut port = conductor_proto::DEFAULT_PORT;
    let mut web_dir = None;
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "agent" => mode = Mode::Agent,
            "service" => mode = Mode::Service,
            "install" => mode = Mode::Install,
            "uninstall" => mode = Mode::Uninstall,
            "copied" => mode = Mode::Copied,
            "wake-screen" => mode = Mode::WakeScreen,
            "paste-files" => mode = Mode::PasteFiles(it.next().context("paste-files needs a folder")?.into()),
            "paste-image" => mode = Mode::PasteImage(it.next().context("paste-image needs a file")?.into()),
            "--port" => port = it.next().context("--port needs a value")?.parse()?,
            "--web-dir" => web_dir = Some(PathBuf::from(it.next().context("--web-dir needs a value")?)),
            other => anyhow::bail!("unknown argument {other}"),
        }
    }
    let web_dir = web_dir.unwrap_or_else(|| {
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf()));
        match exe_dir.map(|d| d.join("web")) {
            Some(d) if d.join("index.html").exists() => d,
            _ => PathBuf::from("app/dist"),
        }
    });
    Ok(Args { mode, port, web_dir })
}

fn init_logging(file: Option<&str>) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,str0m=warn"));
    let builder = tracing_subscriber::fmt().with_env_filter(filter);
    match file.map(settings::log_file) {
        Some(Ok(f)) => builder.with_ansi(false).with_writer(Mutex::new(f)).init(),
        _ => builder.init(),
    }
}

fn main() -> Result<()> {
    let args = parse_args()?;
    match args.mode {
        Mode::Install => {
            init_logging(None);
            install::install()
        }
        Mode::Uninstall => {
            init_logging(None);
            install::uninstall()
        }
        Mode::Copied => files::print_copied(),
        Mode::WakeScreen => {
            power::wake_screen();
            // It works on a thread of its own, and tries a second way after a moment.
            std::thread::sleep(Duration::from_secs(1));
            Ok(())
        }
        Mode::PasteFiles(ref path) | Mode::PasteImage(ref path) => {
            files::put_on_clipboard(path, matches!(args.mode, Mode::PasteImage(_)))?;
            println!("pasted");
            Ok(())
        }
        Mode::Service => {
            // Before anything is written there as SYSTEM.
            let secured = settings::secure_data_dir();
            init_logging(Some("service.log"));
            match secured {
                Ok(Some(note)) => tracing::warn!("{note}"),
                Ok(None) => {}
                Err(e) => tracing::error!("securing the data folder: {e:#}"),
            }
            service::run()
        }
        Mode::Agent | Mode::Foreground => {
            init_logging((args.mode == Mode::Agent).then_some("agent.log"));
            let rt = tokio::runtime::Runtime::new()?;
            let result = rt.block_on(serve(args));
            if let Err(e) = &result {
                tracing::error!("{e:#}");
            }
            result
        }
    }
}

fn dpi_aware() {
    use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
    unsafe { _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

async fn wait_for_tailscale() -> conductor_tailnet::Status {
    let mut warned = false;
    loop {
        match conductor_tailnet::status().await {
            Ok(s) if s.is_running() => return s,
            Ok(s) if !warned => tracing::warn!("waiting for Tailscale (state: {})", s.backend_state),
            Err(e) if !warned => tracing::warn!("waiting for Tailscale: {e:#}"),
            _ => {}
        }
        warned = true;
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// How often to check that this PC can still be reached at its own address.
const CHECK_EVERY: Duration = Duration::from_secs(15);
const CHECK_TIMEOUT: Duration = Duration::from_secs(3);

/// Serves `app` on `addr` for as long as the agent runs.
///
/// Tailscale's address can go away and come back while the PC sleeps, changes
/// networks or updates Tailscale. A socket opened before that can stay deaf
/// from then on, which would leave this PC listed as offline until it
/// restarts. So this connects to itself now and then, and listens again when
/// that stops working.
async fn keep_serving(addr: SocketAddr, mut listener: TcpListener, app: axum::Router) -> Result<()> {
    loop {
        let service = app.clone().into_make_service_with_connect_info::<SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, service).await });
        let mut missed = 0;
        while missed < 2 && !server.is_finished() {
            tokio::time::sleep(CHECK_EVERY).await;
            let reached = tokio::time::timeout(CHECK_TIMEOUT, TcpStream::connect(addr)).await;
            missed = if matches!(reached, Ok(Ok(_))) { 0 } else { missed + 1 };
        }
        // Closes the socket. Requests and sessions already going carry on.
        server.abort();
        _ = server.await;
        listener = listen_again(addr).await?;
    }
}

/// Waits for `addr` to be there again and listens on it.
async fn listen_again(addr: SocketAddr) -> Result<TcpListener> {
    let mut warned = false;
    loop {
        match TcpListener::bind(addr).await {
            Ok(listener) => {
                tracing::info!("listening on {addr} again");
                return Ok(listener);
            }
            Err(e) if !warned => tracing::warn!("{addr} went away, waiting for it: {e}"),
            Err(_) => {}
        }
        warned = true;
        // Signed in to Tailscale again, this PC can have another address. The
        // service starts a new agent, which uses that one.
        if !addr.ip().is_loopback()
            && let Ok(status) = conductor_tailnet::status().await
            && status.is_running()
            && let Some(now) = status.self_node.as_ref().and_then(|n| n.ipv4())
            && now != addr.ip()
        {
            anyhow::bail!("this PC's Tailscale address changed to {now}");
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

async fn serve(args: Args) -> Result<()> {
    dpi_aware();
    str0m::crypto::from_feature_flags().install_process_default();
    wake::watch_resume();
    power::watch_screen();
    // So the first device to ask doesn't wait for it.
    std::thread::spawn(displays::known);

    let status = wait_for_tailscale().await;
    let ip = status.self_node.as_ref().and_then(|n| n.ipv4()).context("no Tailscale IPv4 address")?;
    let state = state::AppState::new(status, ip, args.web_dir.clone())?;

    let app = server::router(state.clone());
    if args.mode == Mode::Agent {
        tokio::spawn(schedule::run(state.clone()));
        nearby::spawn(state.name.clone(), state.dns_label.clone(), ip);
    }
    let mut servers = tokio::task::JoinSet::new();
    for addr in [SocketAddr::new(ip, args.port), SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), args.port)] {
        let listener = TcpListener::bind(addr).await.with_context(|| format!("binding {addr}"))?;
        servers.spawn(keep_serving(addr, listener, app.clone()));
    }
    tracing::info!(
        "Conductor host ready: http://{}:{} (web client from {})",
        state.dns_label,
        args.port,
        args.web_dir.display()
    );
    // They only finish when something is wrong, so either one ends the agent.
    servers.join_next().await.context("nothing to serve on")??
}
