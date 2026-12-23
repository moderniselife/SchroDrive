//! Keeps the list of torrents, applies the rules every couple of seconds, and puts finished files
//! in the library folder.
//!
//! On disk: `data/<hash>/` is what is downloaded and seeded. `library/<name>/` holds hard links to
//! the finished files, so they can be renamed, moved or imported without breaking seeding and
//! without taking space twice.

use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    str::FromStr,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, bail};
use bytes::Bytes;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, ConnectionOptions, DhtSessionConfig, ListenerOptions, Magnet, ManagedTorrent, Session,
    SessionOptions, SessionPersistenceConfig, TorrentStatsState, api::TorrentIdOrHash,
    dht::{DhtPersistenceConfig, Id20}, limits::LimitsConfig, torrent_from_bytes,
};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::{Config, rules::{Counter, Need, SeedRule, Tracker, folder_name, ratio}};

const TICK: Duration = Duration::from_secs(2);
const SAVE_EVERY: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Hold {
    /// Paused by a person.
    User,
    /// Seeded as long as the rules ask.
    Seeded,
    /// Not enough free space.
    Disk,
}

/// What we remember about a torrent, saved in `torrents.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    name: String,
    /// Kept until the magnet's details arrive, to look for them again after a restart.
    magnet: Option<String>,
    #[serde(default)]
    category: String,
    #[serde(default)]
    private: bool,
    added_at: u64,
    completed_at: Option<u64>,
    #[serde(default)]
    uploaded: u64,
    #[serde(default)]
    seeded_secs: u64,
    /// This torrent's own rule, instead of the server's.
    rule: Option<SeedRule>,
    hold: Option<Hold>,
    /// Folder in the library, once finished.
    library: Option<PathBuf>,
    #[serde(default)]
    hard_linked: bool,
    /// The private tracker it came from, by host name.
    #[serde(default)]
    tracker: Option<String>,
    /// What the tracker said this very torrent needs. The tracker's own rule goes first.
    #[serde(default)]
    need: Option<Need>,
    #[serde(default)]
    downloaded: u64,
    /// Someone removed it before the tracker's requirement was met. It goes once it has been.
    #[serde(default)]
    leaving: Option<bool>,
    /// Brought over from another client: the files where that client keeps them. `library` is then
    /// that place too, and nothing is put in our own library.
    #[serde(default)]
    originals: Vec<PathBuf>,
    #[serde(skip)]
    counter: Counter,
    #[serde(skip)]
    error: Option<String>,
}

#[derive(Default)]
struct State {
    entries: HashMap<Id20, Entry>,
    /// Magnets being looked up now.
    resolving: HashMap<Id20, tokio::task::JoinHandle<()>>,
    /// Private trackers by host name.
    trackers: HashMap<String, Tracker>,
    dirty: bool,
}

pub struct Manager {
    cfg: Config,
    session: Arc<Session>,
    state: Mutex<State>,
    saving: Mutex<()>,
}

#[derive(Serialize)]
pub struct FileView {
    pub path: String,
    pub size: u64,
    pub done: u64,
}

#[derive(Serialize)]
pub struct View {
    pub hash: String,
    pub name: String,
    /// finding, checking, downloading, seeding, paused, done, disk_full or error.
    pub state: &'static str,
    pub error: Option<String>,
    pub category: String,
    pub private: bool,
    pub size: u64,
    pub done: u64,
    pub finished: bool,
    pub uploaded: u64,
    pub ratio: f64,
    pub seeded_secs: u64,
    pub rule: SeedRule,
    pub down_bps: u64,
    pub up_bps: u64,
    pub peers: usize,
    pub added_at: u64,
    pub completed_at: Option<u64>,
    /// Private torrents: the tracker's host, what it asks for, and whether that is done.
    pub tracker: Option<String>,
    pub need: Option<Need>,
    pub need_met: bool,
    pub downloaded: u64,
    /// Removed, but still seeding what the tracker asks for.
    pub leaving: bool,
    /// Came from another client, and its files are still where that client put them.
    pub imported: bool,
    /// Where the finished files are.
    pub path: Option<PathBuf>,
    pub files: Vec<FileView>,
}

#[derive(Default, Deserialize)]
pub struct AddRequest {
    pub magnet: Option<String>,
    /// A .torrent file, base64.
    pub torrent: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub paused: bool,
    pub rule: Option<SeedRule>,
    /// The files are already on this machine, from another client.
    pub existing: Option<Existing>,
    /// What the tracker says this torrent needs.
    pub need: Option<Need>,
    /// The rules of the tracker it comes from. They replace the ones we have.
    pub tracker: Option<TrackerRules>,
}

#[derive(Deserialize)]
pub struct TrackerRules {
    pub name: Option<String>,
    #[serde(flatten)]
    pub need: Need,
    #[serde(default)]
    pub keep_ratio: Option<f64>,
    /// Our totals as the tracker's own site shows them now, in bytes.
    pub site_up: Option<u64>,
    pub site_down: Option<u64>,
}

#[derive(Serialize)]
pub struct TrackerView {
    pub host: String,
    pub name: String,
    #[serde(flatten)]
    pub need: Need,
    pub keep_ratio: Option<f64>,
    pub uploaded: i64,
    pub downloaded: i64,
    /// Our overall ratio there. `ratio` is what each torrent needs.
    pub overall: Option<f64>,
    pub torrents: usize,
    /// Finished torrents that haven't met the requirement yet.
    pub owing: usize,
    /// Everything is kept seeding because the overall ratio is below the target.
    pub recovering: bool,
}

#[derive(Deserialize)]
pub struct Existing {
    /// Each file of the torrent in order, or null for one that was never downloaded.
    pub files: Vec<Option<PathBuf>>,
    /// The torrent's file or folder, to show.
    pub path: PathBuf,
    #[serde(default)]
    pub uploaded: u64,
    #[serde(default)]
    pub downloaded: u64,
    #[serde(default)]
    pub seeded_secs: u64,
    pub added_at: Option<u64>,
    pub completed_at: Option<u64>,
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

pub fn parse_hash(s: &str) -> anyhow::Result<Id20> {
    Id20::from_str(&s.to_lowercase()).ok().with_context(|| format!("not a torrent hash: {s:?}"))
}

fn free_space(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut st = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `c` is a valid C string and `st` is only read when the call says it filled it in.
    unsafe {
        (libc::statvfs(c.as_ptr(), st.as_mut_ptr()) == 0).then(|| {
            let st = st.assume_init();
            st.f_bavail as u64 * st.f_frsize as u64
        })
    }
}

/// A tracker's host name, never the rest of its address: that holds the passkey.
fn host_of<'a>(mut urls: impl Iterator<Item = &'a str>) -> Option<String> {
    urls.find_map(|u| {
        let rest = u.split_once("://")?.1;
        let host = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?;
        let host = if host.starts_with('[') { host.split(']').next()?.trim_start_matches('[') } else { host.split(':').next()? };
        (!host.is_empty()).then(|| host.to_lowercase())
    })
}

/// Our totals on a tracker, from the torrents we have.
fn totals(entries: &HashMap<Id20, Entry>, host: &str) -> (u64, u64) {
    entries.values().filter(|e| e.tracker.as_deref() == Some(host)).fold((0, 0), |(u, d), e| (u + e.uploaded, d + e.downloaded))
}

/// What a torrent's tracker asks for: its own rules when set, else what came with the torrent.
fn need_of(e: &Entry, trackers: &HashMap<String, Tracker>) -> Option<Need> {
    if !e.private {
        return None;
    }
    let rules = e.tracker.as_ref().and_then(|h| trackers.get(h)).map(|t| t.need);
    rules.filter(Need::is_set).or(e.need.filter(Need::is_set))
}

/// Puts another client's files where we seed from, as links, so nothing is copied and that client's
/// own files stay where they are. Returns whether they are all hard links.
fn link_existing(data: &Path, files: &[(PathBuf, u64, Option<PathBuf>)]) -> anyhow::Result<bool> {
    let mut hard = true;
    for (rel, len, from) in files {
        let Some(from) = from else { continue };
        if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
            bail!("unsafe file name in torrent: {}", rel.display());
        }
        let from = std::fs::canonicalize(from).with_context(|| format!("can't find {}", from.display()))?;
        let meta = std::fs::metadata(&from)?;
        if !meta.is_file() || meta.len() != *len {
            bail!("{} isn't the finished file", from.display());
        }
        let to = data.join(rel);
        std::fs::create_dir_all(to.parent().context("no parent folder")?)?;
        if std::fs::hard_link(&from, &to).is_err() {
            hard = false;
            std::os::unix::fs::symlink(&from, &to).with_context(|| format!("can't link {}", to.display()))?;
        }
    }
    Ok(hard)
}

/// Links the finished files into the library. Hard links where the disk allows it, else symlinks.
fn link_into_library(data: &Path, library: &Path, files: &[PathBuf]) -> anyhow::Result<bool> {
    let mut hard = true;
    for rel in files {
        if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
            bail!("unsafe file name in torrent: {}", rel.display());
        }
        let (from, to) = (data.join(rel), library.join(rel));
        std::fs::create_dir_all(to.parent().context("no parent folder")?)?;
        if to.symlink_metadata().is_ok() {
            std::fs::remove_file(&to)?;
        }
        if std::fs::hard_link(&from, &to).is_err() {
            hard = false;
            std::os::unix::fs::symlink(&from, &to).with_context(|| format!("can't link {}", to.display()))?;
        }
    }
    Ok(hard)
}

impl Manager {
    pub async fn start(cfg: Config) -> anyhow::Result<Arc<Self>> {
        for d in [cfg.dir.join("data"), cfg.dir.join("library"), cfg.state.clone()] {
            std::fs::create_dir_all(&d).with_context(|| format!("can't create {}", d.display()))?;
        }
        let file = cfg.state.join("torrents.json");
        let entries: HashMap<String, Entry> = match std::fs::read(&file) {
            Ok(b) => serde_json::from_slice(&b).with_context(|| format!("{} is damaged", file.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(e) => return Err(e).with_context(|| format!("can't read {}", file.display())),
        };
        let entries = entries.into_iter().map(|(h, e)| Ok((parse_hash(&h)?, e))).collect::<anyhow::Result<_>>()?;

        // Many containers have no IPv6 at all, and asking for it there is an error.
        let ipv4_only = std::net::UdpSocket::bind((std::net::Ipv6Addr::UNSPECIFIED, 0)).is_err();
        let trackers = match std::fs::read(cfg.state.join("trackers.json")) {
            Ok(b) => serde_json::from_slice(&b).context("trackers.json is damaged")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(e) => return Err(e).context("can't read trackers.json"),
        };
        let tunnel = cfg.tunnel.clone();
        let proxied = tunnel.as_ref().is_some_and(|t| t.proxy.is_some());
        let ipv4_only = ipv4_only || tunnel.as_ref().is_some_and(|t| !t.ipv6);
        let session = Session::new_with_opts(cfg.dir.join("data"), SessionOptions {
            // A proxy carries no UDP. In the sealed network it would only fail, so it isn't tried
            dht: (cfg.dht && !proxied).then(|| DhtSessionConfig {
                persistence: Some(DhtPersistenceConfig { config_filename: Some(cfg.state.join("dht.json")), ..Default::default() }),
                ..Default::default()
            }),
            bind_device_name: cfg.interface.clone(),
            fastresume: true,
            persistence: Some(SessionPersistenceConfig::Json { folder: Some(cfg.state.join("session")) }),
            // Our own name and peer id: pretending to be another client gets accounts banned.
            peer_id: Some(librqbit::generate_azereus_style(*b"SD", (0, 1, 0, 0))),
            client_name_and_version: Some(concat!("SchroDrive/", env!("CARGO_PKG_VERSION")).into()),
            listen: Some(ListenerOptions {
                listen_addr: (std::net::Ipv6Addr::UNSPECIFIED, cfg.peer_port).into(),
                ipv4_only,
                enable_upnp_port_forwarding: cfg.upnp && cfg.interface.is_none() && tunnel.is_none(),
                ..Default::default()
            }),
            connect: tunnel.as_ref().and_then(|t| t.proxy.clone()).map(|p| ConnectionOptions { proxy_url: Some(p), enable_tcp: false, ..Default::default() }),
            ratelimits: LimitsConfig { upload_bps: cfg.up, download_bps: cfg.down },
            disable_local_service_discovery: true,
            ipv4_only,
            ..Default::default()
        }).await.context("can't start the torrent session")?;

        let m = Arc::new(Self { cfg, session, saving: Mutex::new(()), state: Mutex::new(State { entries, trackers, ..Default::default() }) });
        let t = m.clone();
        tokio::spawn(async move {
            let (mut last, mut saved) = (Instant::now(), Instant::now());
            loop {
                tokio::time::sleep(TICK).await;
                let elapsed = last.elapsed();
                last = Instant::now();
                t.tick(elapsed).await;
                if saved.elapsed() >= SAVE_EVERY {
                    saved = Instant::now();
                    t.save().await;
                }
            }
        });
        Ok(m)
    }

    fn data_dir(&self, h: &Id20) -> PathBuf {
        self.cfg.dir.join("data").join(h.as_string())
    }

    fn handle(&self, h: &Id20) -> Option<Arc<ManagedTorrent>> {
        self.session.get(TorrentIdOrHash::Hash(*h))
    }

    fn rule(&self, e: &Entry) -> SeedRule {
        e.rule.unwrap_or(if e.private { self.cfg.private_rule } else { self.cfg.public_rule })
    }

    fn options(&self, h: &Id20, paused: bool) -> AddTorrentOptions {
        AddTorrentOptions {
            paused,
            overwrite: true,
            output_folder: Some(self.data_dir(h).to_string_lossy().into_owned()),
            ..Default::default()
        }
    }

    async fn save(&self) {
        // Held throughout, so an older list can never be written over a newer one.
        let _writing = self.saving.lock().await;
        let (json, trackers) = {
            let mut st = self.state.lock().await;
            if !std::mem::take(&mut st.dirty) {
                return;
            }
            let all: HashMap<String, &Entry> = st.entries.iter().map(|(h, e)| (h.as_string(), e)).collect();
            (serde_json::to_vec_pretty(&all), serde_json::to_vec_pretty(&st.trackers))
        };
        let write = |name: &str, json: serde_json::Result<Vec<u8>>| -> anyhow::Result<()> {
            use std::io::Write;
            let file = self.cfg.state.join(name);
            let tmp = file.with_extension("tmp");
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(&json?)?;
            f.sync_all()?;
            Ok(std::fs::rename(&tmp, &file)?)
        };
        if let Err(e) = write("torrents.json", json).and_then(|_| write("trackers.json", trackers)) {
            tracing::error!("can't save the torrent list: {e:#}");
            self.state.lock().await.dirty = true;
        }
    }

    pub async fn add(self: &Arc<Self>, r: AddRequest) -> anyhow::Result<String> {
        use base64::Engine;
        let file = r.torrent.as_deref()
            .map(|b| base64::engine::general_purpose::STANDARD.decode(b).context("the .torrent file isn't valid base64"))
            .transpose()?;
        let (hash, name, private, tracker) = match (&file, &r.magnet) {
            (Some(b), _) => {
                let t = torrent_from_bytes(b).ok().context("not a valid .torrent file")?;
                let name = t.info.data.name.as_ref().map(|n| String::from_utf8_lossy(n.as_ref()).into_owned());
                let announce = t.announce.iter().chain(t.announce_list.iter().flatten()).filter_map(|u| std::str::from_utf8(u.as_ref()).ok());
                (t.info_hash, name, t.info.data.private, host_of(announce).filter(|_| t.info.data.private))
            }
            (None, Some(m)) => {
                let m = Magnet::parse(m).ok().context("not a valid magnet link")?;
                (m.as_id20().context("only v1 torrents are supported")?, m.name, false, None)
            }
            (None, None) => bail!("send a magnet link or a .torrent file"),
        };
        let key = hash.as_string();
        {
            let mut st = self.state.lock().await;
            if let (Some(host), Some(rules)) = (&tracker, &r.tracker) {
                Self::apply_rules(&mut st, host, rules);
            }
            if let Some(e) = st.entries.get_mut(&hash) {
                // Wanted again after all
                e.leaving = None;
                st.dirty = true;
                return Ok(key);
            }
        }
        let mut options = self.options(&hash, r.paused);
        let mut hard_linked = false;
        if let Some(x) = &r.existing {
            let bytes = file.clone().context("existing files need the .torrent file")?;
            let listed = self.session.add_torrent(
                AddTorrent::from_bytes(Bytes::from(bytes)),
                Some(AddTorrentOptions { list_only: true, ..self.options(&hash, true) }),
            ).await.context("can't read the torrent's files")?;
            let AddTorrentResponse::ListOnly(l) = listed else { bail!("already added") };
            let details: Vec<_> = l.info.iter_file_details().map(|f| (f.filename.to_pathbuf(), f.len, f.attrs().padding)).collect();
            if details.len() != x.files.len() {
                bail!("the torrent has {} files, but {} were given", details.len(), x.files.len());
            }
            if details.iter().zip(&x.files).any(|(d, f)| !d.2 && f.is_none()) {
                options.only_files = Some(details.iter().zip(&x.files).enumerate().filter(|(_, (d, f))| d.2 || f.is_some()).map(|(i, _)| i).collect());
            }
            let links: Vec<_> = details.into_iter().zip(&x.files).map(|((p, len, _), f)| (p, len, f.clone())).collect();
            let data = self.data_dir(&hash);
            let _ = tokio::fs::remove_dir_all(&data).await; // left over from an attempt that failed
            let (to, l) = (data.clone(), links);
            match tokio::task::spawn_blocking(move || link_existing(&to, &l)).await? {
                Ok(hard) => hard_linked = hard,
                Err(e) => {
                    let _ = tokio::fs::remove_dir_all(&data).await;
                    return Err(e);
                }
            }
        }
        {
            let mut st = self.state.lock().await;
            if st.entries.contains_key(&hash) {
                return Ok(key);
            }
            st.entries.insert(hash, Entry {
                name: r.name.filter(|n| !n.trim().is_empty()).or(name).unwrap_or_else(|| key.clone()),
                magnet: if file.is_none() { r.magnet.clone() } else { None },
                category: r.category,
                private,
                added_at: r.existing.as_ref().and_then(|x| x.added_at).unwrap_or_else(now),
                completed_at: r.existing.as_ref().map(|x| x.completed_at.unwrap_or_else(now)),
                uploaded: r.existing.as_ref().map_or(0, |x| x.uploaded),
                seeded_secs: r.existing.as_ref().map_or(0, |x| x.seeded_secs),
                downloaded: r.existing.as_ref().map_or(0, |x| x.downloaded),
                rule: r.rule,
                hold: r.paused.then_some(Hold::User),
                library: r.existing.as_ref().map(|x| x.path.clone()),
                hard_linked,
                originals: r.existing.map(|x| x.files.into_iter().flatten().collect()).unwrap_or_default(),
                tracker,
                need: r.need,
                leaving: None,
                counter: Counter::default(),
                error: None,
            });
            st.dirty = true;
        }
        self.save().await;
        if let Some(b) = file {
            let add = self.session.add_torrent(AddTorrent::from_bytes(Bytes::from(b)), Some(options)).await;
            if let Err(e) = add {
                let mut st = self.state.lock().await;
                st.entries.remove(&hash);
                st.dirty = true;
                return Err(e.context("can't add the torrent"));
            }
        }
        Ok(key)
    }

    /// Asks the network for a magnet's details, which can take a while or never finish.
    fn resolve(self: &Arc<Self>, h: Id20, magnet: String) -> tokio::task::JoinHandle<()> {
        let m = self.clone();
        tokio::spawn(async move {
            let res = m.session.add_torrent(AddTorrent::from_url(magnet), Some(m.options(&h, false))).await;
            let mut st = m.state.lock().await;
            st.resolving.remove(&h);
            let Some(e) = st.entries.get_mut(&h) else { return };
            match res {
                Ok(_) => {
                    e.magnet = None;
                    e.error = None;
                    if let Some(t) = m.handle(&h) {
                        e.private = t.with_metadata(|md| md.info.info().private).unwrap_or(false);
                    }
                }
                Err(err) => e.error = Some(format!("{err:#}")),
            }
            st.dirty = true;
        })
    }

    async fn tick(self: &Arc<Self>, elapsed: Duration) {
        let free = free_space(&self.cfg.dir).unwrap_or(u64::MAX);
        let mut guard = self.state.lock().await;
        let st = &mut *guard;
        let hashes: Vec<Id20> = st.entries.keys().copied().collect();
        // Trackers where the overall ratio is below the target, for resting and for seeding torrents
        let mut wake = HashSet::new();
        let mut stay = HashSet::new();
        for (host, t) in &st.trackers {
            let (up, down) = totals(&st.entries, host);
            let overall = t.overall(up, down);
            if t.needs_more(overall, true) {
                wake.insert(host.clone());
            }
            if t.needs_more(overall, false) {
                stay.insert(host.clone());
            }
        }
        let mut leave = vec![];
        for h in hashes {
            let Some(t) = self.handle(&h) else {
                let e = &st.entries[&h];
                if e.hold.is_none() && let Some(m) = e.magnet.clone() && !st.resolving.contains_key(&h) {
                    let task = self.resolve(h, m);
                    st.resolving.insert(h, task);
                }
                continue;
            };
            let e = st.entries.get_mut(&h).expect("listed above");
            let s = t.stats();
            let live = matches!(s.state, TorrentStatsState::Live);
            let mut dirty = false;
            if e.private && e.tracker.is_none() {
                e.tracker = host_of(t.shared().trackers.iter().map(|u| u.as_str()));
                dirty |= e.tracker.is_some();
            }
            if e.originals.is_empty() && s.progress_bytes > e.downloaded {
                e.downloaded = s.progress_bytes;
                dirty = true;
            }
            if live {
                let up = e.counter.advance(s.uploaded_bytes);
                e.uploaded += up;
                dirty |= up > 0;
                if s.finished {
                    e.seeded_secs += elapsed.as_secs_f64().round() as u64;
                    dirty = true;
                }
            } else {
                e.counter = Counter::default();
            }
            if s.finished && s.total_bytes > 0 && e.library.is_none() {
                match self.finish(&h, e, &t).await {
                    Ok(()) => tracing::info!("finished {}", e.name),
                    Err(err) => {
                        tracing::error!("can't put {} in the library: {err:#}", e.name);
                        e.error = Some(format!("{err:#}"));
                    }
                }
                dirty = true;
            }
            // Rules. A torrent's own rule is a person's choice and wins; then what its tracker asks
            // for, with the overall ratio; then the server's rule for its kind.
            let r = ratio(e.uploaded, s.total_bytes);
            let need = need_of(e, &st.trackers);
            let on = |set: &HashSet<String>| e.tracker.as_ref().is_some_and(|t| set.contains(t));
            let enough = match (e.rule, need) {
                (Some(rule), _) => rule.reached(r, e.seeded_secs),
                (None, Some(n)) => n.met(r, e.seeded_secs) && !on(&stay),
                (None, None) => self.rule(e).reached(r, e.seeded_secs) && !on(&stay),
            };
            if let Some(files) = e.leaving && s.finished && need.is_none_or(|n| n.met(r, e.seeded_secs)) {
                leave.push((h, files));
                continue;
            }
            if e.hold == Some(Hold::Seeded) && e.rule.is_none() && on(&wake) {
                tracing::info!("seeding {} again: the overall ratio on {} is low", e.name, e.tracker.as_deref().unwrap_or(""));
                e.hold = None;
                dirty = true;
            } else if e.hold.is_none() && s.finished && e.library.is_some() && enough {
                tracing::info!("seeded enough: {} (ratio {:.2})", e.name, ratio(e.uploaded, s.total_bytes));
                e.hold = Some(Hold::Seeded);
                dirty = true;
            } else if e.hold.is_none() && !s.finished && free < self.cfg.min_free {
                tracing::warn!("low on disk space, holding {}", e.name);
                e.hold = Some(Hold::Disk);
                dirty = true;
            } else if e.hold == Some(Hold::Disk) && free > self.cfg.min_free.saturating_add(self.cfg.min_free / 10) {
                e.hold = None;
                dirty = true;
            }
            // Bring the torrent in line. A torrent still being checked refuses; the next tick retries.
            let paused = t.is_paused();
            if e.hold.is_some() && !paused {
                // Whatever was uploaded since the reading above still counts.
                if let Some(l) = t.live() {
                    e.uploaded += e.counter.advance(l.get_uploaded_bytes());
                }
                let _ = self.session.pause(&t).await;
            } else if e.hold.is_none() && paused && !matches!(s.state, TorrentStatsState::Error) {
                let _ = self.session.unpause(&t).await;
            }
            st.dirty |= dirty;
        }
        drop(guard);
        for (h, files) in leave {
            match self.remove(&h, files, false).await {
                Ok(_) => tracing::info!("removed {}: its tracker's requirement is met", h.as_string()),
                Err(e) => tracing::warn!("can't remove {}: {e:#}", h.as_string()),
            }
        }
    }

    async fn finish(&self, h: &Id20, e: &mut Entry, t: &ManagedTorrent) -> anyhow::Result<()> {
        let files: Vec<PathBuf> = t.with_metadata(|m| {
            m.file_infos.iter().filter(|f| !f.attrs.padding).map(|f| f.relative_filename.clone()).collect()
        })?;
        let root = self.cfg.dir.join("library");
        let mut dir = root.join(folder_name(&e.name));
        if dir.exists() {
            dir = root.join(format!("{} [{}]", folder_name(&e.name), &h.as_string()[..8]));
        }
        let (data, to) = (self.data_dir(h), dir.clone());
        e.hard_linked = tokio::task::spawn_blocking(move || link_into_library(&data, &to, &files)).await??;
        e.library = Some(dir);
        e.completed_at = Some(now());
        e.error = None;
        Ok(())
    }

    pub async fn set_paused(&self, h: &Id20, paused: bool) -> anyhow::Result<()> {
        let mut st = self.state.lock().await;
        let e = st.entries.get_mut(h).context("no such torrent")?;
        if paused {
            e.hold = Some(Hold::User);
        } else {
            // Resuming one that has seeded enough means "keep going", so its limits come off.
            if e.hold == Some(Hold::Seeded) {
                e.rule = Some(SeedRule::default());
            }
            e.hold = None;
            e.error = None;
        }
        st.dirty = true;
        if paused && let Some(task) = st.resolving.remove(h) {
            task.abort();
        }
        drop(st);
        if paused && let Some(t) = self.handle(h) && !t.is_paused() {
            let _ = self.session.pause(&t).await;
        }
        self.save().await;
        Ok(())
    }

    pub async fn set_rule(&self, h: &Id20, rule: Option<SeedRule>) -> anyhow::Result<()> {
        let mut st = self.state.lock().await;
        let e = st.entries.get_mut(h).context("no such torrent")?;
        e.rule = rule;
        if e.hold == Some(Hold::Seeded) {
            e.hold = None; // the next tick decides again with the new rule
        }
        st.dirty = true;
        Ok(())
    }

    /// Removes a torrent. Without `files`, a finished torrent's files stay in the library.
    ///
    /// With `keep_owing`, one that still owes its tracker seeding goes only when that is done, and
    /// the answer is `false`. Its library copy goes now if `files` says so: that is what was asked.
    pub async fn remove(&self, h: &Id20, files: bool, keep_owing: bool) -> anyhow::Result<bool> {
        let mut st = self.state.lock().await;
        if keep_owing {
            let size = self.handle(h).map(|t| t.stats()).filter(|s| s.finished).map(|s| s.total_bytes);
            let st = &mut *st;
            let e = st.entries.get_mut(h).context("no such torrent")?;
            let owes = need_of(e, &st.trackers).zip(size).is_some_and(|(n, size)| !n.met(ratio(e.uploaded, size), e.seeded_secs));
            if owes {
                tracing::info!("{} was removed but still owes its tracker seeding; it goes when that is done", e.name);
                e.leaving = Some(files);
                if e.hold == Some(Hold::User) {
                    e.hold = None;
                }
                st.dirty = true;
                // Not when the library is only links to the data, or is the files themselves
                if files && e.hard_linked && e.originals.is_empty() && let Some(lib) = &e.library {
                    let _ = tokio::fs::remove_dir_all(lib).await;
                }
                return Ok(false);
            }
        }
        let e = st.entries.remove(h).context("no such torrent")?;
        if let Some(host) = &e.tracker {
            // The tracker still counts it, so our totals there must too
            let t = st.trackers.entry(host.clone()).or_default();
            t.base_up += e.uploaded as i64;
            t.base_down += e.downloaded as i64;
        }
        if let Some(task) = st.resolving.remove(h) {
            task.abort();
        }
        st.dirty = true;
        if self.handle(h).is_some() {
            self.session.delete(TorrentIdOrHash::Hash(*h), files).await?;
        }
        drop(st);
        self.save().await;
        let data = self.data_dir(h);
        // A hard-linked library keeps its files when the seeding copy goes.
        if files || (e.library.is_some() && e.hard_linked) {
            let _ = tokio::fs::remove_dir_all(&data).await;
        }
        if files && !e.originals.is_empty() {
            // Only the torrent's own files, then folders that are empty without them. Its folder
            // may hold other things
            for f in &e.originals {
                if let Err(err) = tokio::fs::remove_file(f).await && err.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!("can't delete {}: {err}", f.display());
                }
            }
            if let Some(root) = &e.library {
                for f in &e.originals {
                    let mut dir = f.parent();
                    while let Some(d) = dir.filter(|d| d.starts_with(root)) {
                        if tokio::fs::remove_dir(d).await.is_err() {
                            break;
                        }
                        dir = d.parent();
                    }
                }
            }
        } else if files && let Some(lib) = &e.library {
            let _ = tokio::fs::remove_dir_all(lib).await;
        }
        Ok(true)
    }

    fn apply_rules(st: &mut State, host: &str, r: &TrackerRules) {
        let (up, down) = totals(&st.entries, host);
        let t = st.trackers.entry(host.to_string()).or_default();
        if let Some(n) = &r.name {
            t.name = n.trim().to_string();
        }
        t.need = r.need;
        t.keep_ratio = r.keep_ratio;
        if let Some(site) = r.site_up {
            t.base_up = site as i64 - up as i64;
        }
        if let Some(site) = r.site_down {
            t.base_down = site as i64 - down as i64;
        }
        st.dirty = true;
        // Decide again about those that stopped under the old rules
        for e in st.entries.values_mut().filter(|e| e.tracker.as_deref() == Some(host)) {
            if e.hold == Some(Hold::Seeded) && e.rule.is_none() {
                e.hold = None;
            }
        }
    }

    pub async fn set_tracker(&self, host: &str, r: &TrackerRules) -> anyhow::Result<()> {
        let host = host.trim().to_lowercase();
        if host.is_empty() || host.contains(['/', ' ', '@']) {
            bail!("give the tracker's host name only, such as tracker.example.org");
        }
        Self::apply_rules(&mut *self.state.lock().await, &host, r);
        self.save().await;
        Ok(())
    }

    /// Every private tracker we have rules or torrents for.
    pub async fn trackers(&self) -> Vec<TrackerView> {
        let st = self.state.lock().await;
        let hosts: std::collections::BTreeSet<&String> = st.trackers.keys().chain(st.entries.values().filter_map(|e| e.tracker.as_ref())).collect();
        hosts.into_iter().map(|host| {
            let t = st.trackers.get(host).cloned().unwrap_or_default();
            let (up, down) = totals(&st.entries, host);
            let overall = t.overall(up, down);
            let here = || st.entries.iter().filter(|(_, e)| e.tracker.as_ref() == Some(host));
            TrackerView {
                name: if t.name.is_empty() { host.clone() } else { t.name.clone() },
                need: t.need,
                keep_ratio: t.keep_ratio,
                uploaded: (up as i64 + t.base_up).max(0),
                downloaded: (down as i64 + t.base_down).max(0),
                overall,
                torrents: here().count(),
                owing: here().filter(|(h, e)| e.library.is_some() && !self.met(h, e, &st.trackers)).count(),
                recovering: t.needs_more(overall, true),
                host: host.clone(),
            }
        }).collect()
    }

    fn met(&self, h: &Id20, e: &Entry, trackers: &HashMap<String, Tracker>) -> bool {
        let size = self.handle(h).map_or(0, |t| t.stats().total_bytes);
        need_of(e, trackers).is_none_or(|n| n.met(ratio(e.uploaded, size), e.seeded_secs))
    }

    pub fn limits(&self) -> LimitsConfig {
        self.session.ratelimits.get_config()
    }

    pub fn set_limits(&self, down_kbps: Option<f64>, up_kbps: Option<f64>) {
        if let Some(d) = down_kbps {
            self.session.ratelimits.set_download_bps(crate::rate(Some(d)));
        }
        if let Some(u) = up_kbps {
            self.session.ratelimits.set_upload_bps(crate::rate(Some(u)));
        }
    }

    pub async fn check_tunnel(&self) -> anyhow::Result<serde_json::Value> {
        self.cfg.tunnel.as_ref().context("no VPN or proxy is set")?.check().await
    }

    pub fn status(&self) -> serde_json::Value {
        let l = self.limits();
        serde_json::json!({
            "version": env!("CARGO_PKG_VERSION"),
            "interface": self.cfg.interface,
            "tunnel": self.cfg.tunnel.as_ref().map(|t| t.status()),
            "peer_port": self.session.announce_port(),
            "free_bytes": free_space(&self.cfg.dir),
            "min_free_bytes": self.cfg.min_free,
            "down_limit_kbps": l.download_bps.map_or(0, |n| n.get() / 1024),
            "up_limit_kbps": l.upload_bps.map_or(0, |n| n.get() / 1024),
            "public_rule": self.cfg.public_rule,
            "private_rule": self.cfg.private_rule,
        })
    }

    pub async fn list(&self) -> Vec<View> {
        let st = self.state.lock().await;
        let mut out: Vec<View> = st.entries.iter().map(|(h, e)| self.view(h, e, &st.trackers)).collect();
        out.sort_by(|a, b| b.added_at.cmp(&a.added_at).then_with(|| a.hash.cmp(&b.hash)));
        out
    }

    fn view(&self, h: &Id20, e: &Entry, trackers: &HashMap<String, Tracker>) -> View {
        let t = self.handle(h);
        let s = t.as_ref().map(|t| t.stats());
        let size = s.as_ref().map_or(0, |s| s.total_bytes);
        let finished = s.as_ref().is_some_and(|s| s.finished && s.total_bytes > 0);
        let live = s.as_ref().and_then(|s| s.live.as_ref());
        let checking = matches!(s.as_ref().map(|s| s.state), Some(TorrentStatsState::Initializing { .. }));
        let error = e.error.clone().or_else(|| s.as_ref().and_then(|s| s.error.clone()));
        let state = match (e.hold, &s) {
            _ if error.is_some() => "error",
            (Some(Hold::User), _) => "paused",
            (Some(Hold::Seeded), _) => "done",
            (Some(Hold::Disk), _) => "disk_full",
            (None, None) => "finding",
            _ if checking => "checking",
            _ if finished => "seeding",
            _ => "downloading",
        };
        let files = t.as_ref().and_then(|t| t.with_metadata(|m| {
            m.file_infos.iter().enumerate().filter(|(_, f)| !f.attrs.padding).map(|(i, f)| FileView {
                path: f.relative_filename.to_string_lossy().into_owned(),
                size: f.len,
                done: s.as_ref().and_then(|s| s.file_progress.get(i).copied()).unwrap_or(0),
            }).collect()
        }).ok()).unwrap_or_default();
        View {
            hash: h.as_string(),
            name: e.name.clone(),
            state,
            error,
            category: e.category.clone(),
            private: e.private,
            size,
            done: s.as_ref().map_or(0, |s| s.progress_bytes),
            finished,
            uploaded: e.uploaded,
            ratio: ratio(e.uploaded, size),
            seeded_secs: e.seeded_secs,
            rule: self.rule(e),
            down_bps: live.map_or(0, |l| l.download_speed.as_bytes()),
            up_bps: live.map_or(0, |l| l.upload_speed.as_bytes()),
            peers: live.map_or(0, |l| l.snapshot.peer_stats.live as usize),
            added_at: e.added_at,
            completed_at: e.completed_at,
            tracker: e.tracker.clone(),
            need: need_of(e, trackers),
            need_met: finished && need_of(e, trackers).is_none_or(|n| n.met(ratio(e.uploaded, size), e.seeded_secs)),
            downloaded: e.downloaded,
            leaving: e.leaving.is_some(),
            imported: !e.originals.is_empty(),
            path: e.library.clone(),
            files,
        }
    }

    /// Records the last uploads, tells the trackers we're leaving, and saves.
    pub async fn shutdown(&self) {
        {
            let mut st = self.state.lock().await;
            let hashes: HashSet<Id20> = st.entries.keys().copied().collect();
            for h in hashes {
                if let (Some(t), Some(e)) = (self.handle(&h), st.entries.get_mut(&h)) && let Some(l) = t.live() {
                    e.uploaded += e.counter.advance(l.get_uploaded_bytes());
                }
            }
            st.dirty = true;
        }
        self.save().await;
        self.session.stop().await;
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
