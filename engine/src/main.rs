//! SchroDrive's own torrent client. Downloads and seeds the torrents that debrid can't get and the
//! private ones that must never be sent there. SchroDrive starts it and talks to it over HTTP on
//! this machine only; the settings arrive as environment variables.

mod api;
mod manager;
mod rules;

use std::{future::IntoFuture, net::SocketAddr, num::NonZeroU32, path::PathBuf, time::Duration};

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

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TORRENTS_LOG")
                .unwrap_or_else(|_| "warn,schrodrive_torrents=info".into()),
        )
        .with_ansi(false)
        .without_time()
        .init();
    let cfg = Config::from_env()?;
    let interface = cfg.interface.clone();
    let index = match interface.as_deref() {
        Some(name) => match interface_index(name) {
            Some(i) => Some(i),
            None => bail!("network interface {name} is not up: no torrent traffic until it is"),
        },
        None => None,
    };
    let (api, token) = (cfg.api, cfg.token.clone());
    // Taken before anything touches the disk, so a second copy can't damage the first one's state.
    let listener = tokio::net::TcpListener::bind(api).await.with_context(|| format!("can't listen on {api}"))?;
    let manager = manager::Manager::start(cfg).await?;
    tracing::info!("ready on {api}{}", interface.as_deref().map(|i| format!(", torrents only through {i}")).unwrap_or_default());

    let server = axum::serve(listener, api::router(manager.clone(), token)).into_future();
    let vpn_lost = async {
        let Some(name) = interface.as_deref() else {
            return std::future::pending().await;
        };
        // Sockets are tied to the interface, so nothing leaks when it drops. They don't follow it
        // when it returns either: exit, and SchroDrive starts a fresh copy once it's back.
        while interface_index(name) == index {
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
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
        _ = vpn_lost => { tracing::warn!("the torrent network interface went away, stopping"); 3 }
        _ = orphaned => 0,
        _ = term.recv() => 0,
        _ = tokio::signal::ctrl_c() => 0,
    };
    manager.shutdown().await;
    std::process::exit(code)
}
