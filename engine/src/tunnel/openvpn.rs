//! OpenVPN, run beside us in the outside network. It makes its device there without an address or
//! a route, and we take the device into the sealed network before giving it either.

use std::{collections::HashMap, fs, io::Write, net::IpAddr, os::unix::{fs::OpenOptionsExt, process::CommandExt}, path::{Path, PathBuf}, process::{Child, Command, Stdio}, time::{Duration, Instant}};

use anyhow::{Context, bail};

use super::{config::{Net, OpenVpn}, seal::NEEDS};

/// What the server gave us.
pub struct Granted {
    pub dev: String,
    pub addresses: Vec<Net>,
    pub dns: Vec<IpAddr>,
    pub mtu: u16,
}

fn private_file(path: &Path, text: &str) -> anyhow::Result<()> {
    let _ = fs::remove_file(path);
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?.write_all(text.as_bytes())?;
    Ok(())
}

/// OpenVPN calls us back with this when it has connected; it passes what it knows as variables.
pub fn up_hook(file: &str) -> anyhow::Result<()> {
    let vars: HashMap<String, String> = std::env::vars().collect();
    let temp = format!("{file}.new");
    private_file(Path::new(&temp), &serde_json::to_string(&vars)?)?;
    fs::rename(temp, file)?;
    Ok(())
}

/// Connects. Runs on the outside thread; `inside` is the thread whose network gets the device.
pub fn connect(cfg: &OpenVpn, state: &Path, inside: i32) -> anyhow::Result<(Child, Granted)> {
    let dir: PathBuf = state.join("openvpn");
    fs::create_dir_all(&dir)?;
    let (conf, login, up) = (dir.join("client.ovpn"), dir.join("login"), dir.join("up.json"));
    let _ = fs::remove_file(&up);
    private_file(&conf, &cfg.config)?;
    let dev = format!("sdvpn{}", std::process::id() % 100_000);
    let me = std::env::current_exe()?;
    let mut cmd = Command::new("openvpn");
    // Ours come after the file's, so ours win
    cmd.arg("--config").arg(&conf)
        .args(["--dev", &dev, "--dev-type", "tun", "--ifconfig-noexec", "--route-noexec", "--script-security", "2", "--verb", "2"])
        .arg("--up").arg(format!("{} openvpn-up {}", me.display(), up.display()))
        // A reconnect can bring another address, so it is a new start instead
        .args(["--remap-usr1", "SIGTERM", "--connect-retry-max", "2", "--connect-timeout", "20", "--auth-nocache", "--suppress-timestamps"])
        .args(["--ping", "10", "--ping-exit", "60"]);
    if cmd_knows("--disable-dco") {
        cmd.arg("--disable-dco");
    }
    if !cfg.username.is_empty() {
        private_file(&login, &format!("{}\n{}\n", cfg.username, cfg.password))?;
        cmd.arg("--auth-user-pass").arg(&login);
    }
    // SAFETY: prctl is safe to call between fork and exec
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    let log = dir.join("log");
    let to = fs::File::create(&log)?;
    let mut child = cmd.stdin(Stdio::null()).stdout(to.try_clone()?).stderr(to).spawn().context("can't run openvpn (is it installed?)")?;
    let done = wait(&mut child, &up, &log);
    let _ = (fs::remove_file(&conf), fs::remove_file(&login));
    let vars = match done {
        Ok(v) => v,
        Err(e) => { let _ = (child.kill(), child.wait()); return Err(e) }
    };
    let granted = granted(&vars, cfg)?;
    super::seal::ip(&format!("link set {dev} netns {inside}"))?;
    Ok((child, granted))
}

fn cmd_knows(option: &str) -> bool {
    Command::new("openvpn").arg("--help").output().is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(option.trim_start_matches('-')))
}

fn wait(child: &mut Child, up: &Path, log: &Path) -> anyhow::Result<HashMap<String, String>> {
    let until = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(b) = fs::read(up) {
            return Ok(serde_json::from_slice(&b)?);
        }
        let gone = child.try_wait()?.is_some();
        if gone || Instant::now() > until {
            let said = fs::read_to_string(log).unwrap_or_default();
            bail!("{}", explain(&said));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn explain(log: &str) -> String {
    let has = |s: &str| log.contains(s);
    if has("AUTH_FAILED") {
        return "the VPN refused the username or password".into();
    }
    if has("Cannot open TUN/TAP") || has("Cannot ioctl TUNSETIFF") {
        return NEEDS.into();
    }
    if has("auth-user-pass") && has("stdin") || has("neither stdin nor stderr are a tty") {
        return "this VPN needs a username and password".into();
    }
    let last = log.lines().rev().find(|l| l.contains("rror") || l.contains("Cannot") || l.contains("failed")).or(log.lines().last()).unwrap_or("it said nothing");
    format!("OpenVPN couldn't connect: {}", last.chars().take(200).collect::<String>())
}

fn granted(vars: &HashMap<String, String>, cfg: &OpenVpn) -> anyhow::Result<Granted> {
    let get = |k: &str| vars.get(k).map(String::as_str);
    let mut addresses = vec![];
    if let Some(a) = get("ifconfig_local") {
        addresses.push(Net::parse(&format!("{a}/32"))?);
    }
    if let Some(a) = get("ifconfig_ipv6_local") {
        addresses.push(Net::parse(&format!("{a}/128"))?);
    }
    if addresses.is_empty() {
        bail!("the VPN server gave no address");
    }
    let mut dns: Vec<IpAddr> = vec![];
    for i in 1..=30 {
        if let Some(o) = get(&format!("foreign_option_{i}")) {
            let w: Vec<&str> = o.split_whitespace().collect();
            if w.len() >= 3 && w[1].starts_with("DNS") {
                dns.extend(w[2].parse::<IpAddr>().ok());
            }
        }
        for n in 1..=4 {
            dns.extend(get(&format!("dns_server_{i}_address_{n}")).and_then(|a| a.parse::<IpAddr>().ok()));
        }
    }
    if dns.is_empty() {
        dns = cfg.dns.clone();
    }
    dns.retain(|d| addresses.iter().any(|a| a.ip.is_ipv4() == d.is_ipv4()));
    if dns.is_empty() {
        bail!("the VPN server gave no DNS server, so names would have to be looked up outside the VPN. Fill in a DNS server for the VPN");
    }
    let mtu = get("tun_mtu").and_then(|m| m.parse().ok()).unwrap_or(1500);
    Ok(Granted { dev: get("dev").context("OpenVPN named no device")?.into(), addresses, dns, mtu })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_server_gave() {
        let vars = |v: &[(&str, &str)]| v.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<HashMap<_, _>>();
        let cfg = OpenVpn { config: String::new(), username: String::new(), password: String::new(), dns: vec![] };
        let g = granted(&vars(&[("dev", "t"), ("ifconfig_local", "10.8.0.6"), ("foreign_option_1", "dhcp-option DNS 10.255.255.1"), ("foreign_option_2", "dhcp-option DOMAIN x")]), &cfg).unwrap();
        assert_eq!((g.addresses[0].to_string().as_str(), g.dns.len(), g.mtu), ("10.8.0.6/32", 1, 1500));
        assert!(granted(&vars(&[("dev", "t"), ("ifconfig_local", "10.8.0.6")]), &cfg).err().unwrap().to_string().contains("no DNS server"));
    }

    #[test]
    fn failures_in_words() {
        assert!(explain("x\nAUTH: Received control message: AUTH_FAILED\ny").contains("refused the username"));
        assert!(explain("a\nTLS Error: TLS handshake failed\nExiting").contains("handshake failed"));
    }
}
