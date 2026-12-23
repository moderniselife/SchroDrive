//! Sends torrents through a VPN or a proxy, and through nothing else.
//!
//! One thread stays in the normal network. It only ever talks to the VPN server or the proxy.
//! Everything else, with all of the torrent client in it, moves into a network of its own that has
//! no way out but the tunnel. If the tunnel stops there is nowhere for traffic to go.

pub mod config;
pub mod openvpn;
mod seal;
mod wireguard;

use std::{net::{IpAddr, SocketAddr}, path::Path, process::Child, sync::{Arc, Mutex, atomic::{AtomicU64, Ordering}, mpsc}, time::{Duration, Instant}};

use anyhow::{Context, bail, ensure};
use config::Tunnel;
use serde_json::{Value, json};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}, sync::Notify};

/// How the tunnel is doing. `seen` is the VPN's last sign of life.
pub struct Health {
    started: Instant,
    /// Milliseconds after `started`, plus one; 0 is never.
    seen: AtomicU64,
    down: AtomicU64,
    up: AtomicU64,
    lost: Mutex<Option<String>>,
    ended: Notify,
}

impl Health {
    fn new() -> Arc<Self> {
        Arc::new(Self { started: Instant::now(), seen: 0.into(), down: 0.into(), up: 0.into(), lost: Mutex::default(), ended: Notify::new() })
    }
    fn alive(&self, since: Option<Duration>, down: u64, up: u64) {
        if let Some(s) = since {
            self.seen.store((self.started.elapsed().saturating_sub(s)).as_millis() as u64 + 1, Ordering::Relaxed);
        }
        self.down.store(down, Ordering::Relaxed);
        self.up.store(up, Ordering::Relaxed);
    }
    fn lose(&self, why: String) {
        self.lost.lock().unwrap().get_or_insert(why);
        self.ended.notify_one();
    }
}

pub struct Open {
    pub kind: &'static str,
    /// The VPN server or proxy, without any login.
    server: String,
    dns: Vec<IpAddr>,
    device: Option<String>,
    pub ipv6: bool,
    /// The proxy as the torrent client should use it.
    pub proxy: Option<String>,
    health: Arc<Health>,
}

/// Opens the tunnel and moves the calling thread into its network. Must be called before the
/// thread starts any other or opens a socket that shouldn't be outside.
pub fn open(tunnel: Tunnel, state: &Path) -> anyhow::Result<Open> {
    let health = Health::new();
    // The outside thread has to exist before we leave, to be left behind
    type Job = Box<dyn FnOnce(&tokio::runtime::Runtime) + Send>;
    let (outside, jobs) = mpsc::channel::<Job>();
    std::thread::Builder::new().name("outside".into()).spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread().thread_name("outside").enable_all().build().expect("a runtime");
        while let Ok(job) = jobs.recv() {
            job(&rt);
        }
        // Nobody asks for more, and everything it carries is spawned on it
        rt.block_on(std::future::pending::<()>());
    })?;
    fn ask<T: Send + 'static>(outside: &mpsc::Sender<Job>, f: impl FnOnce(&tokio::runtime::Runtime) -> anyhow::Result<T> + Send + 'static) -> anyhow::Result<T> {
        let (tx, rx) = mpsc::channel();
        outside.send(Box::new(move |rt| { let _ = tx.send(f(rt)); })).ok().context("the outside thread stopped")?;
        rx.recv().context("the outside thread stopped")?
    }

    let opened = match tunnel {
        Tunnel::WireGuard(cfg) => {
            let endpoint = cfg.endpoint.clone();
            let udp = ask(&outside, move |rt| rt.block_on(wireguard::connect(&endpoint)))?;
            seal::seal()?;
            seal::dns(&cfg.dns, state)?;
            let dev = "wg-torrents";
            let tun = wireguard::open_tun(dev)?;
            let ipv6 = configure(dev, &cfg.addresses, &cfg.allowed, cfg.mtu)?;
            let open = Open { kind: "wireguard", server: cfg.endpoint.clone(), dns: cfg.dns.clone(), device: Some(dev.into()), ipv6, proxy: None, health: health.clone() };
            let h = health.clone();
            ask(&outside, move |rt| { rt.spawn(wireguard::run(cfg, udp, tun, h)); Ok(()) })?;
            open
        }
        Tunnel::OpenVpn(cfg) => {
            seal::seal()?;
            // SAFETY: always succeeds
            let me = unsafe { libc::gettid() };
            let dir = state.to_path_buf();
            let server = cfg.config.lines().find_map(|l| l.strip_prefix("remote ")).unwrap_or_default().split_whitespace().take(2).collect::<Vec<_>>().join(":");
            let (child, got) = ask(&outside, move |_| openvpn::connect(&cfg, &dir, me))?;
            seal::dns(&got.dns, state)?;
            let all = [config::Net::parse("0.0.0.0/0")?, config::Net::parse("::/0")?];
            let ipv6 = configure(&got.dev, &got.addresses, &all, got.mtu)?;
            health.alive(Some(Duration::ZERO), 0, 0);
            let h = health.clone();
            ask(&outside, move |rt| { rt.spawn(watch(child, h)); Ok(()) })?;
            Open { kind: "openvpn", server, dns: got.dns, device: Some(got.dev), ipv6, proxy: None, health: health.clone() }
        }
        Tunnel::Proxy(p) => {
            let server = format!("{}:{}", p.host, p.port);
            let p = Arc::new(p);
            let first = p.clone();
            ask(&outside, move |rt| rt.block_on(sign_in(&first)).map(drop))?;
            seal::seal()?;
            // No server at all: the proxy looks names up
            seal::dns(&[], state)?;
            let inside = std::net::TcpListener::bind(("127.0.0.1", 0))?;
            inside.set_nonblocking(true)?;
            let port = inside.local_addr()?.port();
            let h = health.clone();
            health.alive(Some(Duration::ZERO), 0, 0);
            ask(&outside, move |rt| { rt.spawn(relay(inside, p, h)); Ok(()) })?;
            Open { kind: "proxy", server, dns: vec![], device: None, ipv6: false, proxy: Some(format!("socks5h://127.0.0.1:{port}")), health: health.clone() }
        }
    };
    // Every job is sent. Closing this lets the outside thread get on with carrying traffic
    drop(outside);
    opened.verify()?;
    let until = Instant::now() + Duration::from_secs(20);
    while health.seen.load(Ordering::Relaxed) == 0 {
        if let Some(why) = health.lost.lock().unwrap().take() {
            bail!("{why}");
        }
        if Instant::now() > until {
            bail!("the VPN server {} didn't answer. Check the file is still valid, and that nothing blocks its port", opened.server);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(opened)
}

/// Gives the device its addresses and routes. Returns whether it carries IPv6.
fn configure(dev: &str, addresses: &[config::Net], routes: &[config::Net], mtu: u16) -> anyhow::Result<bool> {
    seal::ip(&format!("link set {dev} mtu {mtu} up"))?;
    for a in addresses {
        let v6 = a.ip.is_ipv6();
        let added = seal::ip(&format!("{} addr add {a} dev {dev}{}", if v6 { "-6" } else { "-4" }, if v6 { " nodad" } else { "" }));
        // A server with IPv6 switched off can still use the rest
        if !v6 { added?; }
    }
    let has = |v6: bool| addresses.iter().any(|a| a.ip.is_ipv6() == v6);
    let mut ipv6 = false;
    for r in routes.iter().filter(|r| has(r.ip.is_ipv6())) {
        let v6 = r.ip.is_ipv6();
        let added = seal::ip(&format!("{} route replace {r} dev {dev}", if v6 { "-6" } else { "-4" }));
        if v6 { ipv6 |= added.is_ok() } else { added? }
    }
    Ok(ipv6)
}

async fn watch(mut child: Child, health: Arc<Health>) {
    loop {
        match child.try_wait() {
            Ok(None) => health.alive(Some(Duration::ZERO), 0, 0),
            _ => return health.lose("OpenVPN disconnected".into()),
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Connects to the proxy, up to where it is told what to connect to.
async fn sign_in(p: &config::Proxy) -> anyhow::Result<TcpStream> {
    let work = async {
        let mut s = TcpStream::connect((p.host.as_str(), p.port)).await.context("can't reach the proxy")?;
        let _ = s.set_nodelay(true);
        s.write_all(&[5, 1, if p.login.is_some() { 2 } else { 0 }]).await?;
        let mut answer = [0u8; 2];
        s.read_exact(&mut answer).await.context("that doesn't answer like a SOCKS5 proxy")?;
        match (answer, &p.login) {
            ([5, 0], _) => {}
            ([5, 2], Some((user, password))) => {
                let mut m = vec![1, user.len() as u8];
                m.extend(user);
                m.push(password.len() as u8);
                m.extend(password);
                s.write_all(&m).await?;
                s.read_exact(&mut answer).await.context("the proxy refused the username or password")?;
                ensure!(answer[1] == 0, "the proxy refused the username or password");
            }
            ([5, _], None) => bail!("the proxy needs a username and password"),
            ([5, _], Some(_)) => bail!("the proxy doesn't take a username and password"),
            _ => bail!("that doesn't answer like a SOCKS5 proxy"),
        }
        Ok(s)
    };
    tokio::time::timeout(Duration::from_secs(15), work).await.context("the proxy took too long to answer")?
}

/// Joins connections from the sealed network to the proxy. The torrent client is told no login is
/// needed; the real one is only used out here.
async fn relay(inside: std::net::TcpListener, p: Arc<config::Proxy>, health: Arc<Health>) {
    let Ok(inside) = TcpListener::from_std(inside) else { return health.lose("the proxy's relay failed".into()) };
    loop {
        let Ok((mut a, _)) = inside.accept().await else { tokio::time::sleep(Duration::from_millis(100)).await; continue };
        let p = p.clone();
        tokio::spawn(async move {
            let _ = a.set_nodelay(true);
            let mut b = match sign_in(&p).await {
                Ok(b) => b,
                Err(e) => return tracing::debug!("{e:#}"),
            };
            let greeted = async {
                let mut head = [0u8; 2];
                a.read_exact(&mut head).await?;
                a.read_exact(&mut vec![0u8; head[1] as usize]).await?;
                a.write_all(&[5, 0]).await
            };
            if greeted.await.is_ok() {
                let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
            }
        });
    }
}

impl Open {
    /// Makes sure that nothing but the tunnel is here. Anything else is a reason not to start.
    fn verify(&self) -> anyhow::Result<()> {
        let extra: Vec<String> = seal::interfaces()?.into_iter().filter(|n| n != "lo" && Some(n) != self.device.as_ref()).collect();
        if !extra.is_empty() {
            bail!("the torrent client's network isn't sealed: it also has {}", extra.join(", "));
        }
        let inside = std::fs::read_link("/proc/thread-self/ns/net")?;
        if std::fs::read_link("/proc/1/ns/net").is_ok_and(|n| n == inside) {
            bail!("the torrent client's network isn't sealed");
        }
        Ok(())
    }

    /// Ends when the tunnel does.
    pub async fn lost(&self) -> String {
        self.health.ended.notified().await;
        self.health.lost.lock().unwrap().clone().unwrap_or_default()
    }

    pub fn status(&self) -> Value {
        let h = &self.health;
        let seen = h.seen.load(Ordering::Relaxed);
        let ago = h.started.elapsed().as_secs().saturating_sub(seen / 1000);
        json!({
            "kind": self.kind, "server": self.server, "dns": self.dns, "ipv6": self.ipv6,
            // Relays aren't in touch all the time, so only VPNs can go quiet
            "connected": self.kind == "proxy" || (seen > 0 && ago < 190),
        })
    }

    /// Looks from inside: the address the world sees, and who answers our name lookups.
    pub async fn check(&self) -> anyhow::Result<Value> {
        self.verify()?;
        let mut http = reqwest::Client::builder().timeout(Duration::from_secs(20)).no_proxy();
        if let Some(p) = &self.proxy {
            http = http.proxy(reqwest::Proxy::all(p)?);
        }
        let http = http.build()?;
        let mut address = Err(anyhow::anyhow!("no answer"));
        let own = std::env::var("TORRENTS_CHECK_URL").ok();
        let sites = own.as_deref().map_or_else(|| vec!["https://api.ipify.org", "https://am.i.mullvad.net/ip", "https://icanhazip.com"], |u| vec![u]);
        for url in sites {
            address = async { Ok::<_, reqwest::Error>(http.get(url).send().await?.error_for_status()?.text().await?) }.await.map_err(anyhow::Error::from);
            if address.is_ok() { break }
        }
        let address: IpAddr = address.context("nothing can be reached through the tunnel")?.trim().parse()?;
        // This name's address is whoever asks for it, so it shows which DNS server that was
        let asker: Vec<IpAddr> = match tokio::time::timeout(Duration::from_secs(15), tokio::net::lookup_host(("whoami.akamai.net", 80))).await {
            Ok(Ok(a)) => a.map(|a: SocketAddr| a.ip()).collect(),
            _ => vec![],
        };
        if self.proxy.is_some() && !asker.is_empty() {
            bail!("names are being looked up outside the proxy");
        }
        Ok(json!({ "address": address, "dns_seen_as": asker }))
    }
}
