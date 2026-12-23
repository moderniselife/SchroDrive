//! A network with nothing in it. The torrent client moves into one before it opens any socket, so
//! the tunnel that is then put in it is the only way out: there is no other route to fall back to,
//! and no other DNS server to ask.

use std::{ffi::CString, fs, net::IpAddr, path::{Path, PathBuf}, process::Command, sync::OnceLock};

use anyhow::{Context, bail};

pub const NEEDS: &str = "the VPN needs the container to have: cap_add: [NET_ADMIN, SYS_ADMIN] and devices: [/dev/net/tun]";

/// Runs `ip` in the network of the calling thread.
pub fn ip(args: &str) -> anyhow::Result<()> {
    let out = Command::new("ip").args(args.split_whitespace()).output().context("can't run ip (iproute2 is missing)")?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr);
        if why.contains("not permitted") {
            bail!("{NEEDS}");
        }
        bail!("ip {args}: {}", why.trim());
    }
    Ok(())
}

/// The network we were in before sealing, which must never be the one torrents use.
static LEFT: OnceLock<PathBuf> = OnceLock::new();

fn network() -> anyhow::Result<PathBuf> {
    fs::read_link("/proc/thread-self/ns/net").context("can't tell which network this is")
}

/// Whether the calling thread is out of the network it started in. Not knowing is an error.
pub fn sealed() -> anyhow::Result<bool> {
    Ok(LEFT.get().context("the network was never sealed")? != &network()?)
}

/// Moves the calling thread, and every thread it starts from now on, into a new empty network and
/// its own view of the file system.
pub fn seal() -> anyhow::Result<()> {
    let _ = LEFT.set(network()?);
    // SAFETY: plain system calls with constant arguments
    unsafe {
        if libc::unshare(libc::CLONE_NEWNET | libc::CLONE_NEWNS) != 0 {
            bail!("{NEEDS} ({})", std::io::Error::last_os_error());
        }
        // Drives mounted later still show up here; what we mount stays with us
        if libc::mount(c"none".as_ptr(), c"/".as_ptr(), std::ptr::null(), libc::MS_REC | libc::MS_SLAVE, std::ptr::null()) != 0 {
            bail!("can't separate the file system: {}", std::io::Error::last_os_error());
        }
    }
    ip("link set lo up")
}

fn cover(target: &str, with: &Path) -> anyhow::Result<()> {
    let target = fs::canonicalize(target).with_context(|| format!("there is no {target}"))?;
    let (from, to) = (CString::new(with.to_str().context("odd path")?)?, CString::new(target.to_str().context("odd path")?)?);
    // SAFETY: both are valid C strings
    if unsafe { libc::mount(from.as_ptr(), to.as_ptr(), std::ptr::null(), libc::MS_BIND, std::ptr::null()) } != 0 {
        bail!("can't replace {}: {}", target.display(), std::io::Error::last_os_error());
    }
    Ok(())
}

/// Makes `dns` the only servers names are looked up with. Without any, names can't be looked up.
pub fn dns(dns: &[IpAddr], state: &Path) -> anyhow::Result<()> {
    let dir: PathBuf = state.join("sealed");
    fs::create_dir_all(dir.join("empty"))?;
    let (resolv, nsswitch) = (dir.join("resolv.conf"), dir.join("nsswitch.conf"));
    let servers: String = dns.iter().take(3).map(|d| format!("nameserver {d}\n")).collect();
    fs::write(&resolv, format!("# Only the VPN's\n{servers}options timeout:3 attempts:2\n"))?;
    cover("/etc/resolv.conf", &resolv)?;
    // These answer lookups over a file, not the network, and would ask outside for us
    if let Ok(old) = fs::read_to_string("/etc/nsswitch.conf") {
        let new: String = old.lines().map(|l| if l.trim_start().starts_with("hosts:") { "hosts: files dns\n".into() } else { format!("{l}\n") }).collect();
        fs::write(&nsswitch, new)?;
        cover("/etc/nsswitch.conf", &nsswitch)?;
    }
    for d in ["/run/nscd", "/run/systemd/resolve", "/run/dbus", "/run/avahi-daemon"] {
        // Not when resolv.conf itself lives there: that is covered already
        if Path::new(d).is_dir() && !fs::canonicalize("/etc/resolv.conf").is_ok_and(|p| p.starts_with(d)) {
            cover(d, &dir.join("empty"))?;
        }
    }
    Ok(())
}

/// The names of the network interfaces here, to be sure of what is and isn't.
pub fn interfaces() -> anyhow::Result<Vec<String>> {
    let out = Command::new("ip").args(["-o", "link"]).output()?;
    Ok(String::from_utf8_lossy(&out.stdout).lines()
        .filter_map(|l| Some(l.split(": ").nth(1)?.split('@').next()?.to_string()))
        // The kernel puts its inactive fallback tunnels in every network
        .filter(|n| !matches!(n.as_str(), "tunl0" | "gre0" | "gretap0" | "erspan0" | "sit0" | "ip6tnl0" | "ip6gre0" | "ip_vti0" | "ip6_vti0" | "teql0"))
        .collect())
}
