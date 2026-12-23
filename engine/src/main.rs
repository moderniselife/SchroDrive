//! SchroDrive's own torrent client. Downloads and seeds the torrents that debrid can't get and the
//! private ones that must never be sent there. SchroDrive starts it and talks to it over HTTP on
//! this machine only; the settings arrive as environment variables.

mod api;
mod manager;
mod rules;
mod tunnel;

use std::{future::IntoFuture, io::Read, net::SocketAddr, num::NonZeroU32, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, bail};
use rules::SeedRule;

pub struct Config {
    pub dir: PathBuf,
    pub state: PathBuf,
    pub api: SocketAddr,
    pub token: String,
    pub peer_port: u16,
    /// Network interface every torrent connection must use (a VPN's), or none.
    pub interface: Option<String>,
    pub public_rule: SeedRule,
    pub private_rule: SeedRule,
    pub min_free: u64,
    pub down: Option<NonZeroU32>,
    pub up: Option<NonZeroU32>,
    pub dht: bool,
    pub upnp: bool,
    /// The VPN or proxy everything goes through, once it is open.
    pub tunnel: Option<Arc<tunnel::Open>>,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn num(name: &str) -> anyhow::Result<Option<f64>> {
    var(name)
        .map(|v| v.parse::<f64>().ok().filter(|n| n.is_finite()).with_context(|| format!("{name} must be a number, not {v:?}")))
        .transpose()
}

fn flag(name: &str, default: bool) -> bool {
    var(name).map_or(default, |v| matches!(v.to_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// KB/s to bytes/s; 0 or unset is unlimited.
pub fn rate(kbps: Option<f64>) -> Option<NonZeroU32> {
    kbps.and_then(|k| NonZeroU32::new((k * 1024.0).clamp(0.0, u32::MAX as f64) as u32))
}

impl Config {
    fn from_env() -> anyhow::Result<Self> {
        let port = |name, default: u16| -> anyhow::Result<u16> {
            var(name).map_or(Ok(default), |v| v.parse().with_context(|| format!("{name} must be a port number")))
        };
        Ok(Self {
            dir: var("TORRENTS_DIR").context("TORRENTS_DIR is not set")?.into(),
            state: var("TORRENTS_STATE_DIR").context("TORRENTS_STATE_DIR is not set")?.into(),
            api: SocketAddr::from(([127, 0, 0, 1], port("TORRENTS_API_PORT", 8283)?)),
            token: var("TORRENTS_API_TOKEN").context("TORRENTS_API_TOKEN is not set")?,
            peer_port: port("TORRENTS_PEER_PORT", 51413)?,
            interface: var("TORRENTS_INTERFACE"),
            public_rule: SeedRule::from_settings(num("TORRENTS_RATIO")?, num("TORRENTS_SEED_MINUTES")?),
            private_rule: SeedRule::from_settings(num("TORRENTS_PRIVATE_RATIO")?, num("TORRENTS_PRIVATE_SEED_MINUTES")?),
            min_free: (num("TORRENTS_MIN_FREE_GB")?.unwrap_or(20.0).max(0.0) * 1e9) as u64,
            down: rate(num("TORRENTS_DOWN_KBPS")?),
            up: rate(num("TORRENTS_UP_KBPS")?),
            dht: flag("TORRENTS_DHT", true),
            upnp: flag("TORRENTS_UPNP", false),
            tunnel: None,
        })
    }
}

/// The interface's index while it is up. A VPN that reconnects comes back with a new one.
fn interface_index(name: &str) -> Option<u32> {
    if name.contains('/') {
        return None;
    }
    let read = |f: &str| std::fs::read_to_string(format!("/sys/class/net/{name}/{f}")).ok();
    let flags = u32::from_str_radix(read("flags")?.trim().trim_start_matches("0x"), 16).ok()?;
    (flags & 1 == 1).then(|| read("ifindex")?.trim().parse().ok())?
}

/// The VPN or proxy settings, on standard input so that keys are in no list of processes.
fn tunnel_settings() -> anyhow::Result<tunnel::config::Tunnel> {
    let mut text = String::new();
    std::io::stdin().take(1 << 20).read_to_string(&mut text)?;
    serde_json::from_str::<tunnel::config::Settings>(&text).context("can't read the VPN settings")?.parse()
}

// Not #[tokio::main]: the tunnel has to be open before there is a second thread.
fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        // From here on OpenVPN's own arguments follow
        ["openvpn-up", file, ..] => return tunnel::openvpn::up_hook(file),
        ["check-tunnel"] => {
            let kind = match tunnel_settings()? {
                tunnel::config::Tunnel::WireGuard(_) => "wireguard",
                tunnel::config::Tunnel::OpenVpn(_) => "openvpn",
                tunnel::config::Tunnel::Proxy(_) => "proxy",
            };
            println!("{kind}");
            return Ok(());
        }
        _ => {}
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TORRENTS_LOG")
                .unwrap_or_else(|_| "warn,schrodrive_torrents=info".into()),
        )
        .with_ansi(false)
        .without_time()
        .init();
    let mut cfg = Config::from_env()?;
    // Taken before the tunnel: SchroDrive is in the normal network, and a socket stays in its own.
    let socket = tokio::net::TcpSocket::new_v4()?;
    socket.set_reuseaddr(true)?;
    socket.bind(cfg.api).with_context(|| format!("can't listen on {}", cfg.api))?;
    if flag("TORRENTS_TUNNEL", false) {
        if cfg.interface.is_some() {
            bail!("set a VPN or LOCAL_TORRENTS_INTERFACE, not both");
        }
        std::fs::create_dir_all(&cfg.state)?;
        // Any failure ends us here, before a torrent has been looked at
        cfg.tunnel = Some(Arc::new(tunnel::open(tunnel_settings()?, &cfg.state)?));
    }
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(run(cfg, socket))
}

async fn run(cfg: Config, socket: tokio::net::TcpSocket) -> anyhow::Result<()> {
    let interface = cfg.interface.clone();
    let index = match interface.as_deref() {
        Some(name) => match interface_index(name) {
            Some(i) => Some(i),
            None => bail!("network interface {name} is not up: no torrent traffic until it is"),
        },
        None => None,
    };
    let tunnel = cfg.tunnel.clone();
    let (api, token) = (cfg.api, cfg.token.clone());
    // Before anything touches the disk, so a second copy can't damage the first one's state
    let listener = socket.listen(1024).with_context(|| format!("can't listen on {api}"))?;
    let manager = manager::Manager::start(cfg).await?;
    tracing::info!("ready on {api}{}", interface.as_deref().or(tunnel.as_ref().map(|t| t.kind)).map(|i| format!(", torrents only through {i}")).unwrap_or_default());

    let server = axum::serve(listener, api::router(manager.clone(), token)).into_future();
    let vpn_lost = async {
        if let Some(t) = &tunnel {
            return t.lost().await;
        }
        let Some(name) = interface.as_deref() else {
            return std::future::pending().await;
        };
        // Sockets are tied to the interface, so nothing leaks when it drops. They don't follow it
        // when it returns either: exit, and SchroDrive starts a fresh copy once it's back.
        while interface_index(name) == index {
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        "the torrent network interface went away".into()
    };
    // If SchroDrive dies without stopping us, its next copy needs our port and our files.
    let parent = std::os::unix::process::parent_id();
    let orphaned = async {
        while std::os::unix::process::parent_id() == parent {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    };
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let code = tokio::select! {
        r = server => { r?; 1 }
        why = vpn_lost => { tracing::warn!("{why}, so torrents have stopped"); 3 }
        _ = orphaned => 0,
        _ = term.recv() => 0,
        _ = tokio::signal::ctrl_c() => 0,
    };
    manager.shutdown().await;
    std::process::exit(code)
}
