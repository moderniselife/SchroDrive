//! Reads a VPN provider's file (WireGuard `.conf` or OpenVPN `.ovpn`) or a proxy address.

use std::net::IpAddr;

use anyhow::{Context, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;

/// What SchroDrive hands over, on standard input.
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// The contents of a `.conf` or `.ovpn` file.
    pub config: String,
    /// OpenVPN's login, for providers that need one.
    pub username: String,
    pub password: String,
    /// Used when the file names no DNS server.
    pub dns: Vec<IpAddr>,
    /// `socks5://[user:password@]host:port`
    pub proxy: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Net {
    pub ip: IpAddr,
    pub prefix: u8,
}

impl Net {
    pub fn parse(s: &str) -> anyhow::Result<Self> {
        let (ip, prefix) = s.split_once('/').map_or((s, None), |(a, b)| (a, Some(b)));
        let ip: IpAddr = ip.trim().parse().with_context(|| format!("{s:?} isn't an address"))?;
        let most = if ip.is_ipv4() { 32 } else { 128 };
        let prefix = prefix.map_or(Ok(most), |p| p.trim().parse()).ok().filter(|p| *p <= most);
        Ok(Self { ip, prefix: prefix.with_context(|| format!("{s:?} isn't a network"))? })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        let bits = |ip: IpAddr| match ip {
            IpAddr::V4(a) => (u32::from(a) as u128) << 96,
            IpAddr::V6(a) => a.into(),
        };
        self.ip.is_ipv4() == ip.is_ipv4() && (self.prefix == 0 || (bits(self.ip) ^ bits(ip)) >> (128 - self.prefix as u32) == 0)
    }
}

impl std::fmt::Display for Net {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.ip, self.prefix)
    }
}

pub struct WireGuard {
    pub private_key: [u8; 32],
    pub addresses: Vec<Net>,
    pub dns: Vec<IpAddr>,
    pub mtu: u16,
    pub public_key: [u8; 32],
    pub preshared_key: Option<[u8; 32]>,
    pub endpoint: String,
    pub allowed: Vec<Net>,
    pub keepalive: u16,
}

pub struct OpenVpn {
    /// The file without anything that runs programs or writes files.
    pub config: String,
    pub username: String,
    pub password: String,
    pub dns: Vec<IpAddr>,
}

pub struct Proxy {
    pub host: String,
    pub port: u16,
    pub login: Option<(Vec<u8>, Vec<u8>)>,
}

pub enum Tunnel {
    WireGuard(WireGuard),
    OpenVpn(OpenVpn),
    Proxy(Proxy),
}

impl Settings {
    pub fn parse(self) -> anyhow::Result<Tunnel> {
        let vpn = !self.config.trim().is_empty();
        ensure!(!(vpn && !self.proxy.trim().is_empty()), "set a VPN or a proxy, not both");
        if !vpn {
            ensure!(!self.proxy.trim().is_empty(), "there is no VPN file or proxy");
            return Ok(Tunnel::Proxy(proxy(self.proxy.trim())?));
        }
        let has = |start: &str| self.config.lines().any(|l| l.trim().to_lowercase().starts_with(start));
        if has("[interface]") {
            return Ok(Tunnel::WireGuard(wireguard(&self.config, &self.dns)?));
        }
        ensure!(has("remote "), "that isn't a WireGuard (.conf) or OpenVPN (.ovpn) file");
        Ok(Tunnel::OpenVpn(OpenVpn { config: openvpn(&self.config)?, username: self.username, password: self.password, dns: self.dns }))
    }
}

/// `%40` is how an address says `@`. A stray `%` is itself.
fn unescape(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let (mut out, mut i) = (vec![], 0);
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| s.get(i + 1..i + 3)).flatten().and_then(|h| u8::from_str_radix(h, 16).ok());
        out.push(hex.unwrap_or(b[i]));
        i += if hex.is_some() { 3 } else { 1 };
    }
    out
}

fn proxy(s: &str) -> anyhow::Result<Proxy> {
    let (scheme, rest) = s.split_once("://").context("the proxy should look like socks5://user:password@host:port")?;
    ensure!(matches!(scheme, "socks5" | "socks5h"), "only SOCKS5 proxies work for torrents, not {scheme}");
    let rest = rest.trim_end_matches('/');
    let (login, at) = rest.rsplit_once('@').map_or((None, rest), |(l, a)| (Some(l), a));
    let login = login.map(|l| l.split_once(':').unwrap_or((l, ""))).map(|(u, p)| (unescape(u), unescape(p)));
    // SOCKS has one byte for how long each is
    ensure!(login.as_ref().is_none_or(|(u, p)| (1..256).contains(&u.len()) && p.len() < 256), "the proxy's login is too long or empty");
    let (host, port) = at.rsplit_once(':').context("the proxy needs a port, like :1080")?;
    ensure!(!host.is_empty() && !at.contains('/'), "the proxy should look like socks5://user:password@host:port");
    Ok(Proxy { host: host.trim_matches(['[', ']']).into(), port: port.parse().context("the proxy's port isn't a number")?, login })
}

fn key(name: &str, v: &str) -> anyhow::Result<[u8; 32]> {
    STANDARD.decode(v).ok().and_then(|b| b.try_into().ok()).with_context(|| format!("{name} isn't a WireGuard key"))
}

fn wireguard(text: &str, fallback_dns: &[IpAddr]) -> anyhow::Result<WireGuard> {
    let mut section = String::new();
    let mut peers = 0;
    let (mut private, mut public, mut shared, mut endpoint) = (None, None, None, None);
    let (mut addresses, mut allowed, mut dns) = (vec![], vec![], vec![]);
    // Providers' servers sit behind other tunnels often enough that 1420 is the safe usual
    let (mut mtu, mut keepalive) = (1420u16, 25u16);
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.starts_with('[') {
            section = line.to_lowercase();
            peers += u32::from(section == "[peer]");
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let (k, v) = (k.trim().to_lowercase(), v.trim());
        let list = || v.split(',').map(str::trim).filter(|x| !x.is_empty());
        match (section.as_str(), k.as_str()) {
            ("[interface]", "privatekey") => private = Some(key("PrivateKey", v)?),
            ("[interface]", "address") => for a in list() { addresses.push(Net::parse(a)?) },
            // Search domains can be listed here too
            ("[interface]", "dns") => dns.extend(list().filter_map(|d| d.parse::<IpAddr>().ok())),
            ("[interface]", "mtu") => mtu = v.parse().ok().filter(|m| (1280..=1500).contains(m)).context("MTU should be from 1280 to 1500")?,
            ("[peer]", "publickey") => public = Some(key("PublicKey", v)?),
            ("[peer]", "presharedkey") => shared = Some(key("PresharedKey", v)?),
            ("[peer]", "endpoint") => endpoint = Some(v.to_string()),
            ("[peer]", "allowedips") => for a in list() { allowed.push(Net::parse(a)?) },
            ("[peer]", "persistentkeepalive") => keepalive = v.parse().unwrap_or(25),
            // PostUp and the like run commands. They are never run
            _ => {}
        }
    }
    ensure!(peers == 1, "the file should have one [Peer], this one has {peers}");
    if dns.is_empty() {
        dns = fallback_dns.to_vec();
    }
    ensure!(!dns.is_empty(), "the file has no DNS line, so names would have to be looked up outside the VPN. Add the provider's, like DNS = 10.64.0.1");
    ensure!(!addresses.is_empty(), "the file has no Address");
    ensure!(!allowed.is_empty(), "the file has no AllowedIPs");
    if let Some(d) = dns.iter().find(|d| !allowed.iter().any(|a| a.contains(**d))) {
        // Its lookups would never leave the tunnel's network, so nothing would work
        ensure!(dns.iter().any(|d| allowed.iter().any(|a| a.contains(*d))), "the DNS server {d} isn't in AllowedIPs. Use AllowedIPs = 0.0.0.0/0, ::/0");
    }
    // A server for a kind of address we have no use for only slows lookups down
    dns.retain(|d| allowed.iter().any(|a| a.contains(*d)) && addresses.iter().any(|a| a.ip.is_ipv4() == d.is_ipv4()));
    ensure!(!dns.is_empty(), "the DNS server is IPv6, but the VPN gives no IPv6 address");
    Ok(WireGuard {
        private_key: private.context("the file has no PrivateKey")?,
        public_key: public.context("the file has no PublicKey")?,
        endpoint: endpoint.context("the file has no Endpoint")?,
        preshared_key: shared,
        keepalive: if keepalive == 0 { 25 } else { keepalive },
        addresses, allowed, dns, mtu,
    })
}

/// Options that run programs, load libraries, write files, or fight with ours. Dropped.
const DROP: &[&str] = &[
    "up", "down", "up-restart", "down-pre", "route-up", "route-pre-down", "ipchange", "tls-verify", "tls-export-cert", "client-connect",
    "client-disconnect", "client-crresponse", "learn-address", "auth-user-pass-verify", "tls-crypt-v2-verify", "script-security", "plugin",
    "iproute", "dns-updown", "engine", "providers", "pkcs11-providers", "management", "management-client", "management-hold",
    "management-query-passwords", "daemon", "log", "log-append", "syslog", "status", "writepid", "cd", "chroot", "user", "group", "setenv",
    "setenv-safe", "config", "tmp-dir", "replay-persist", "dev", "dev-type", "dev-node", "lladdr", "askpass", "auth-user-pass", "persist-tun",
    "remap-usr1", "mktun", "rmtun", "inetd", "nice", "verb", "mode", "server", "auth-gen-token-secret", "genkey", "x509-track",
    "block-outside-dns", "register-dns", "service", "ifconfig-noexec", "route-noexec", "route-nopull", "ifconfig-pool-persist",
];
/// Options that name a file, which has to be inside this one instead.
const FILES: &[&str] = &["ca", "cert", "key", "extra-certs", "tls-auth", "tls-crypt", "tls-crypt-v2", "pkcs12", "crl-verify", "secret", "dh", "http-proxy-user-pass", "peer-fingerprint-file", "capath"];

fn openvpn(text: &str) -> anyhow::Result<String> {
    let mut out = String::new();
    let mut inside: Option<String> = None;
    for line in text.lines() {
        let t = line.trim();
        if let Some(tag) = &inside {
            let end = t == format!("</{tag}>");
            if tag != "auth-user-pass" && tag != "connection" || (tag == "connection" && end) {
                out += &format!("{t}\n");
            } else if tag == "connection" && keep(t)? {
                out += &format!("{t}\n");
            }
            if end {
                inside = None;
            }
            continue;
        }
        if let Some(tag) = t.strip_prefix('<').and_then(|t| t.strip_suffix('>')).filter(|t| !t.starts_with('/')) {
            ensure!(FILES.contains(&tag) || matches!(tag, "connection" | "auth-user-pass" | "peer-fingerprint"), "the file has a part SchroDrive doesn't know: <{tag}>");
            inside = Some(tag.into());
            if tag != "auth-user-pass" {
                out += &format!("{t}\n");
            }
            continue;
        }
        if keep(t)? {
            out += &format!("{t}\n");
        }
    }
    ensure!(inside.is_none(), "the file ends in the middle of a part. Paste all of it");
    Ok(out)
}

fn keep(line: &str) -> anyhow::Result<bool> {
    if line.is_empty() || line.starts_with(['#', ';']) {
        return Ok(false);
    }
    // OpenVPN reads quotes and leading dashes too, so "up" and --up are the same as up
    let mut words = line.split_whitespace();
    let word = words.next().unwrap_or_default().trim_start_matches('-').to_lowercase();
    if !word.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        bail!("the file has an option SchroDrive can't read: {word}");
    }
    if FILES.contains(&word.as_str()) && words.next().is_some_and(|w| w != "[inline]") {
        bail!("the file needs another file ({line}). Put that file's contents in it, between <{word}> and </{word}>");
    }
    Ok(!DROP.contains(&word.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

    fn wg(extra: &str, peer: &str) -> anyhow::Result<WireGuard> {
        let config = format!("[Interface]\nPrivateKey = {KEY}\n{extra}\n[Peer]\nPublicKey = {KEY}\n{peer}\nEndpoint = vpn.example.org:51820\n");
        match (Settings { config, ..Default::default() }).parse()? {
            Tunnel::WireGuard(w) => Ok(w),
            _ => panic!(),
        }
    }

    #[test]
    fn a_mullvad_file() {
        let w = wg("Address = 10.66.1.2/32,fc00:bbbb::3/128\nDNS = 10.64.0.1", "AllowedIPs = 0.0.0.0/0,::0/0").unwrap();
        assert_eq!((w.addresses.len(), w.allowed.len(), w.mtu, w.keepalive), (2, 2, 1420, 25));
        assert_eq!(w.dns, ["10.64.0.1".parse::<IpAddr>().unwrap()]);
        assert_eq!(w.private_key[31], 31);
    }

    #[test]
    fn a_file_that_would_leak_or_not_work_is_refused() {
        let no = |a: &str, b: &str| format!("{:#}", wg(a, b).err().unwrap());
        assert!(no("Address = 10.0.0.2", "AllowedIPs = 0.0.0.0/0").contains("no DNS line"));
        assert!(no("Address = 10.0.0.2\nDNS = 1.1.1.1", "AllowedIPs = 10.0.0.0/8").contains("isn't in AllowedIPs"));
        assert!(no("Address = 10.0.0.2\nDNS = 1.1.1.1", "AllowedIPs = 0.0.0.0/0\n[Peer]").contains("has 2"));
        assert!(no("Address = 10.0.0.2\nDNS = fd00::1", "AllowedIPs = 0.0.0.0/0, ::/0").contains("no IPv6 address"));
    }

    #[test]
    fn networks() {
        let n = Net::parse("10.64.0.0/10").unwrap();
        assert!(n.contains("10.127.1.1".parse().unwrap()) && !n.contains("10.128.0.1".parse().unwrap()));
        assert!(Net::parse("::/0").unwrap().contains("2001::1".parse().unwrap()));
        assert!(!Net::parse("0.0.0.0/0").unwrap().contains("2001::1".parse().unwrap()));
        assert!(Net::parse("10.0.0.0/33").is_err());
    }

    #[test]
    fn openvpn_files_cannot_run_anything() {
        let c = "client\ndev tun\nremote vpn.example.org 1194 udp\n--up /bin/evil\nUP \"x\"\nplugin a.so\nsetenv opt up /bin/evil\nauth-user-pass\n\tdown y\n# note\n<ca>\nup is only text here\n</ca>\nverb 9\nredirect-gateway def1\n";
        let out = openvpn(c).unwrap();
        assert_eq!(out, "client\nremote vpn.example.org 1194 udp\n<ca>\nup is only text here\n</ca>\nredirect-gateway def1\n");
        assert!(openvpn("remote x 1\nca ca.crt").unwrap_err().to_string().contains("between <ca>"));
        assert!(openvpn("remote x 1\n\"up\" /bin/evil").is_err());
        assert!(openvpn("remote x 1\n<connection>\nremote y 2\nup /bin/evil\n</connection>").unwrap().contains("remote y 2\n</connection>"));
        assert!(openvpn("remote x 1\n<ca>\nabc").is_err());
    }

    #[test]
    fn proxies() {
        let p = proxy("socks5://me:pa%40ss@proxy.example.org:1080/").unwrap();
        assert_eq!((p.host.as_str(), p.port, p.login), ("proxy.example.org", 1080, Some((b"me".to_vec(), b"pa@ss".to_vec()))));
        assert_eq!(unescape("100%é%4"), "100%é%4".as_bytes());
        assert_eq!(proxy("socks5h://[::1]:9").unwrap().host, "::1");
        assert!(proxy("http://x:1").is_err() && proxy("socks5://x").is_err() && proxy("x:1").is_err());
        assert!(Settings { config: "[Interface]".into(), proxy: "socks5://x:1".into(), ..Default::default() }.parse().is_err());
        assert!(Settings { config: "hello".into(), ..Default::default() }.parse().is_err());
    }
}
