//! WireGuard without the kernel's help. Encrypted packets go through a socket in the outside
//! network; what is inside them comes and goes through a device in the sealed one.

use std::{fs::OpenOptions, io::{Read, Write}, net::{IpAddr, SocketAddr}, os::fd::{AsRawFd, OwnedFd}, sync::Arc, time::Duration};

use anyhow::{Context, bail};
use boringtun::{noise::{Tunn, TunnResult}, x25519::{PublicKey, StaticSecret}};
use tokio::{io::unix::AsyncFd, net::UdpSocket};

use super::{Health, config::{Net, WireGuard}, seal::NEEDS};

/// Opens a tun device in the calling thread's network.
pub fn open_tun(name: &str) -> anyhow::Result<OwnedFd> {
    use std::os::unix::fs::OpenOptionsExt;
    let f = OpenOptions::new().read(true).write(true).custom_flags(libc::O_NONBLOCK).open("/dev/net/tun").with_context(|| NEEDS)?;
    // SAFETY: a zeroed ifreq is valid, and the name fits with its closing zero
    unsafe {
        let mut req: libc::ifreq = std::mem::zeroed();
        for (to, from) in req.ifr_name.iter_mut().zip(name.bytes().take(15)) {
            *to = from as libc::c_char;
        }
        req.ifr_ifru.ifru_flags = (libc::IFF_TUN | libc::IFF_NO_PI) as libc::c_short;
        if libc::ioctl(f.as_raw_fd(), libc::TUNSETIFF as _, &req) < 0 {
            bail!("{NEEDS} ({})", std::io::Error::last_os_error());
        }
    }
    Ok(f.into())
}

/// The VPN server's address. This one lookup has to happen outside: there is no tunnel yet.
pub async fn connect(endpoint: &str) -> anyhow::Result<UdpSocket> {
    let to = tokio::net::lookup_host(endpoint).await.ok().and_then(|mut a| a.next())
        .with_context(|| format!("can't find the VPN server {endpoint}"))?;
    let any: SocketAddr = if to.is_ipv4() { ([0, 0, 0, 0], 0).into() } else { ([0u16; 8], 0).into() };
    let s = UdpSocket::bind(any).await?;
    s.connect(to).await.with_context(|| format!("can't reach the VPN server {to}"))?;
    Ok(s)
}

fn source(packet: &[u8]) -> Option<IpAddr> {
    match packet.first()? >> 4 {
        4 => Some(IpAddr::from(<[u8; 4]>::try_from(packet.get(12..16)?).ok()?)),
        6 => Some(IpAddr::from(<[u8; 16]>::try_from(packet.get(8..24)?).ok()?)),
        _ => None,
    }
}

/// Carries packets until the VPN has been silent for too long.
pub async fn run(cfg: WireGuard, udp: UdpSocket, tun: OwnedFd, health: Arc<Health>) {
    // SAFETY: the file is owned by the AsyncFd and keeps its descriptor until both are dropped
    let tun = match unsafe { AsyncFd::register(std::fs::File::from(tun)) } {
        Ok(t) => t,
        Err(e) => return health.lose(format!("the VPN's device failed: {e}")),
    };
    let mut peer = Tunn::new(StaticSecret::from(cfg.private_key), PublicKey::from(cfg.public_key), cfg.preshared_key, Some(cfg.keepalive), 1, None);
    let (mut from_net, mut from_tun, mut out) = (vec![0u8; 65536], vec![0u8; 65536], vec![0u8; 65536 + 256]);
    let ours = |p: &[u8], allowed: &[Net]| source(p).is_some_and(|ip| allowed.iter().any(|a| a.contains(ip)));
    // Keys are renewed every 2 minutes, so this long means it is gone
    let silence = Duration::from_secs(std::env::var("TORRENTS_TUNNEL_SILENCE").ok().and_then(|v| v.parse().ok()).unwrap_or(240));
    let mut timer = tokio::time::interval(Duration::from_millis(250));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    if let TunnResult::WriteToNetwork(b) = peer.format_handshake_initiation(&mut out, false) {
        let _ = udp.send(b).await;
    }
    loop {
        tokio::select! {
            r = udp.recv(&mut from_net) => {
                // An error here is the network saying it can't get there right now
                let Ok(mut n) = r else { tokio::time::sleep(Duration::from_millis(50)).await; continue };
                for _ in 0..64 {
                    let mut packet = &from_net[..n];
                    loop {
                        match peer.decapsulate(None, packet, &mut out) {
                            TunnResult::WriteToNetwork(b) => { let _ = udp.send(b).await; packet = &[]; }
                            // A full device drops, as any network does
                            TunnResult::WriteToTunnelV4(p, _) | TunnResult::WriteToTunnelV6(p, _) => {
                                if ours(p, &cfg.allowed) { let _ = tun.get_ref().write(p); }
                                break;
                            }
                            _ => break,
                        }
                    }
                    match udp.try_recv(&mut from_net) { Ok(m) => n = m, Err(_) => break }
                }
            }
            r = tun.readable() => {
                let Ok(mut ready) = r else { return health.lose("the VPN's device went away".into()) };
                for _ in 0..64 {
                    match ready.try_io(|f| f.get_ref().read(&mut from_tun)) {
                        Ok(Ok(n)) => if let TunnResult::WriteToNetwork(b) = peer.encapsulate(&from_tun[..n], &mut out) { let _ = udp.send(b).await; },
                        Ok(Err(e)) => return health.lose(format!("the VPN's device failed: {e}")),
                        Err(_) => break,
                    }
                }
            }
            _ = timer.tick() => {
                match peer.update_timers(&mut out) {
                    TunnResult::WriteToNetwork(b) => { let _ = udp.send(b).await; }
                    TunnResult::Err(_) => if let TunnResult::WriteToNetwork(b) = peer.format_handshake_initiation(&mut out, true) { let _ = udp.send(b).await; },
                    _ => {}
                }
                let (since, tx, rx, _, _) = peer.stats();
                health.alive(since, rx as u64, tx as u64);
                // The server may have moved: end, and look it up again at the next start
                if since.is_some_and(|s| s > silence) {
                    return health.lose("the VPN server stopped answering".into());
                }
            }
        }
    }
}
