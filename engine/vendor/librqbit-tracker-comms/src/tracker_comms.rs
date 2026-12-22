use std::collections::HashSet;
use std::net::SocketAddr;
use std::net::SocketAddrV4;
use std::net::SocketAddrV6;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use anyhow::bail;
use backon::ExponentialBuilder;
use backon::Retryable;
use futures::FutureExt;
use futures::StreamExt;
use futures::future::Either;
use futures::stream::BoxStream;
use futures::stream::FuturesUnordered;
use tracing::Instrument;
use tracing::debug;
use tracing::debug_span;
use tracing::trace;
use tracing::trace_span;
use url::Url;

use crate::tracker_comms_http;
use crate::tracker_comms_udp;
use crate::tracker_comms_udp::UdpTrackerClient;
use librqbit_core::hash_id::Id20;

pub struct TrackerComms {
    info_hash: Id20,
    peer_id: Id20,
    stats: Box<dyn TorrentStatsProvider>,
    force_tracker_interval: Option<Duration>,
    tx: Sender,
    // This MUST be set as trackers don't work with 0 port.
    announce_port: u16,
    reqwest_client: reqwest::Client,
    key: u32,
    /// SchroDrive: what this torrent did since its peers started being looked for.
    session: parking_lot::Mutex<AnnounceSession>,
}

/// One start-to-stop run of a torrent, as trackers count it.
#[derive(Default)]
struct AnnounceSession {
    /// Bytes already on disk when the run began: a tracker must not be told they were downloaded.
    baseline: Option<u64>,
    last: Sample,
    /// Trackers that accepted an announce, which are owed a "stopped".
    announced: Vec<Announced>,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
struct Sample {
    uploaded: u64,
    downloaded: u64,
    left: u64,
}

enum Announced {
    Http(Url),
    Udp(SocketAddr, UdpTrackerClient),
}

/// How often to look whether a torrent finished between two announces.
const COMPLETION_POLL: Duration = Duration::from_secs(1);
/// What's left when the torrent's size isn't known yet (a magnet). 0 would claim to be a seed.
const UNKNOWN_LEFT: u64 = 16384;

impl AnnounceSession {
    fn sample(&mut self, stats: &TrackerCommsStats) -> Sample {
        if stats.total_bytes == 0 {
            // Not in the session: a magnet being resolved, or a torrent just deleted.
            if self.baseline.is_none() {
                self.baseline = Some(0);
                self.last = Sample { left: UNKNOWN_LEFT, ..Default::default() };
            }
            return self.last;
        }
        // Paused stats have no upload counter, so the last live ones stand.
        if !matches!(stats.torrent_state, TrackerCommsStatsState::Live) {
            if self.baseline.is_none() {
                return Sample { left: stats.get_left_to_download_bytes(), ..Default::default() };
            }
            return self.last;
        }
        let base = *self.baseline.get_or_insert(stats.downloaded_bytes);
        self.last = Sample {
            uploaded: stats.uploaded_bytes,
            downloaded: stats.downloaded_bytes.saturating_sub(base),
            left: stats.get_left_to_download_bytes(),
        };
        self.last
    }
}

#[derive(Default)]
pub enum TrackerCommsStatsState {
    #[default]
    None,
    Initializing,
    Paused,
    Live,
}

#[derive(Default)]
pub struct TrackerCommsStats {
    pub uploaded_bytes: u64,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub torrent_state: TrackerCommsStatsState,
}

impl TrackerCommsStats {
    pub fn get_left_to_download_bytes(&self) -> u64 {
        let total = self.total_bytes;
        let down = self.downloaded_bytes;
        if total >= down {
            return total - down;
        }
        0
    }

    pub fn is_completed(&self) -> bool {
        self.downloaded_bytes >= self.total_bytes
    }
}

pub trait TorrentStatsProvider: Send + Sync {
    fn get(&self) -> TrackerCommsStats;
}

impl TorrentStatsProvider for () {
    fn get(&self) -> TrackerCommsStats {
        Default::default()
    }
}

type Sender = tokio::sync::mpsc::Sender<SocketAddr>;

enum SupportedTracker {
    Udp(Url),
    Http(Url),
}

impl std::fmt::Debug for SupportedTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SupportedTracker::Udp(u) => std::fmt::Display::fmt(u, f),
            SupportedTracker::Http(u) => std::fmt::Display::fmt(u, f),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum UdpTrackerResolveResult {
    One(SocketAddr),
    Two(SocketAddrV4, SocketAddrV6),
}

async fn udp_tracker_to_socket_addrs(
    host: url::Host<&str>,
    port: u16,
) -> anyhow::Result<UdpTrackerResolveResult> {
    let res = match host {
        url::Host::Domain(name) => {
            // Use the first IPv4 and the first IPv6 addresses only.

            let mut v4: Option<SocketAddrV4> = None;
            let mut v6: Option<SocketAddrV6> = None;
            for addr in tokio::net::lookup_host((name, port))
                .await
                .with_context(|| format!("error looking up hostname {name}"))?
            {
                match (v4, v6, addr) {
                    (None, _, SocketAddr::V4(addr)) => v4 = Some(addr),
                    (_, None, SocketAddr::V6(addr)) => v6 = Some(addr),
                    _ => continue,
                }
            }
            let res = match (v4, v6) {
                (Some(v4), Some(v6)) => UdpTrackerResolveResult::Two(v4, v6),
                (Some(v4), None) => UdpTrackerResolveResult::One(v4.into()),
                (None, Some(v6)) => UdpTrackerResolveResult::One(v6.into()),
                _ => anyhow::bail!("zero addresses returned looking up {name}"),
            };
            trace!(?res, "resolved");
            res
        }
        url::Host::Ipv4(addr) => UdpTrackerResolveResult::One((addr, port).into()),
        url::Host::Ipv6(addr) => UdpTrackerResolveResult::One((addr, port).into()),
    };
    Ok(res)
}

impl TrackerComms {
    // TODO: fix too many args
    #[allow(clippy::too_many_arguments)]
    pub fn start(
        info_hash: Id20,
        peer_id: Id20,
        trackers: HashSet<Url>,
        stats: Box<dyn TorrentStatsProvider>,
        force_interval: Option<Duration>,
        announce_port: u16,
        reqwest_client: reqwest::Client,
        udp_client: UdpTrackerClient,
    ) -> Option<BoxStream<'static, SocketAddr>> {
        let trackers = trackers
            .into_iter()
            .filter_map(|t| match t.scheme() {
                "http" | "https" => Some(SupportedTracker::Http(t)),
                "udp" => Some(SupportedTracker::Udp(t)),
                _ => {
                    debug!("unsupported tracker URL: {}", t);
                    None
                }
            })
            .collect::<Vec<_>>();
        if trackers.is_empty() {
            debug!(?info_hash, "trackers list is empty");
            return None;
        }

        tracing::trace!(?trackers);

        let (tx, mut rx) = tokio::sync::mpsc::channel::<SocketAddr>(16);

        let s = async_stream::stream! {
            use futures::StreamExt;
            let comms = Arc::new(Self {
                info_hash,
                peer_id,
                stats,
                force_tracker_interval: force_interval,
                tx,
                announce_port,
                reqwest_client,
                key: rand::random(),
                session: Default::default(),
            });
            let mut futures = FuturesUnordered::new();
            for tracker in trackers {
                futures.push(comms.add_tracker(tracker, &udp_client))
            }
            while !(futures.is_empty()) {
                tokio::select! {
                    addr = rx.recv() => {
                        if let Some(addr) = addr {
                            yield addr;
                        }
                    }
                    e = futures.next(), if !futures.is_empty() => {
                        if let Some(Err(e)) = e {
                            debug!("error: {e}");
                        }
                    }
                }
            }
        };

        Some(s.boxed())
    }

    fn add_tracker(
        &self,
        url: SupportedTracker,
        client: &UdpTrackerClient,
    ) -> Either<
        impl std::future::Future<Output = anyhow::Result<()>> + '_ + Send,
        impl std::future::Future<Output = anyhow::Result<()>> + '_ + Send,
    > {
        let info_hash = self.info_hash;
        match url {
            SupportedTracker::Udp(url) => {
                let span = debug_span!(parent: None, "udp_tracker", tracker = %url, info_hash = ?info_hash);
                self.task_single_tracker_monitor_udp(url, client.clone())
                    .instrument(span)
                    .right_future()
            }
            SupportedTracker::Http(url) => {
                let span = debug_span!(
                    parent: None,
                    "http_tracker",
                    tracker = %url,
                    info_hash = ?info_hash
                );
                self.task_single_tracker_monitor_http(url)
                    .instrument(span)
                    .left_future()
            }
        }
    }

    fn sample(&self) -> Sample {
        let stats = self.stats.get();
        self.session.lock().sample(&stats)
    }

    /// Files are still being checked: what's left isn't known, so announcing would be wrong.
    async fn wait_until_checked(&self) {
        while matches!(
            self.stats.get().torrent_state,
            TrackerCommsStatsState::Initializing
        ) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// Waits for the next announce. True when the torrent finished meanwhile, which is announced
    /// straight away: private trackers record the download from that event.
    async fn wait_or_completed(&self, interval: Duration, announced_left: u64) -> bool {
        let deadline = tokio::time::Instant::now() + interval;
        loop {
            // Always sampled: the last reading is what "stopped" reports, for seeds too.
            let left = self.sample().left;
            if announced_left > 0 && left == 0 {
                return true;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return false;
            }
            tokio::time::sleep(COMPLETION_POLL.min(deadline - now)).await;
        }
    }

    async fn task_single_tracker_monitor_http(&self, tracker_url: Url) -> anyhow::Result<()> {
        trace!(url=%tracker_url, "starting monitor");
        self.wait_until_checked().await;
        let mut event = Some(tracker_comms_http::TrackerRequestEvent::Started);

        loop {
            let (interval, left) = (|| self.tracker_one_request_http(&tracker_url, event))
                .retry(
                    ExponentialBuilder::new()
                        .without_max_times()
                        .with_jitter()
                        .with_factor(2.)
                        .with_min_delay(Duration::from_secs(10))
                        .with_max_delay(Duration::from_secs(600)),
                )
                .notify(|err, retry_in| {
                    // The error can hold the announce address, and with it a private passkey.
                    let _ = err;
                    debug!(?retry_in, "error calling tracker")
                })
                .await
                .context("this shouldn't fail")?;

            if matches!(event, Some(tracker_comms_http::TrackerRequestEvent::Started)) {
                self.session
                    .lock()
                    .announced
                    .push(Announced::Http(tracker_url.clone()));
            }
            let interval = self.force_tracker_interval.unwrap_or(interval);
            debug!("sleeping for {:?} after calling tracker", interval);
            event = self
                .wait_or_completed(interval, left)
                .await
                .then_some(tracker_comms_http::TrackerRequestEvent::Completed);
        }
    }

    async fn tracker_one_request_http(
        &self,
        tracker_url: &Url,
        event: Option<tracker_comms_http::TrackerRequestEvent>,
    ) -> anyhow::Result<(Duration, u64)> {
        let sample = self.sample();
        let url = self.http_announce_url(tracker_url, event, sample);
        let response: reqwest::Response = self.reqwest_client.get(url).send().await?;
        if !response.status().is_success() {
            anyhow::bail!("tracker responded with {:?}", response.status());
        }
        let bytes = response.bytes().await?;
        if let Ok((error, _)) =
            bencode::from_bytes_with_rest::<tracker_comms_http::TrackerError>(&bytes)
        {
            tracing::warn!(
                info_hash = ?self.info_hash,
                host = tracker_url.host_str().unwrap_or(""),
                "tracker refused the announce: {}",
                error.failure_reason
            );
            anyhow::bail!(
                "tracker returned failure. Failure reason: {}",
                error.failure_reason
            )
        };
        let response = bencode::from_bytes_with_rest::<tracker_comms_http::TrackerResponse>(&bytes)
            .map_err(|e| {
                tracing::trace!("error deserializing TrackerResponse: {e:#}");
                e.into_kind()
            })?
            .0;

        for peer in response.iter_peers() {
            self.tx.send(peer).await?;
        }
        // The tracker's normal interval. The minimum is how often it tolerates, not what it asks.
        let interval = response
            .interval
            .max(response.min_interval.unwrap_or(0))
            .max(30);
        Ok((Duration::from_secs(interval), sample.left))
    }

    fn http_announce_url(
        &self,
        tracker_url: &Url,
        event: Option<tracker_comms_http::TrackerRequestEvent>,
        sample: Sample,
    ) -> Url {
        let request = tracker_comms_http::TrackerRequest {
            info_hash: &self.info_hash,
            peer_id: &self.peer_id,
            port: self.announce_port,
            uploaded: sample.uploaded,
            downloaded: sample.downloaded,
            left: sample.left,
            compact: true,
            no_peer_id: false,
            event,
            ip: None,
            numwant: None,
            key: Some(self.key),
            trackerid: None,
        };
        let mut url = tracker_url.clone();
        let mut queries = request.as_querystring();
        if let Some(url_query) = url.query() {
            queries.push_str(&format!("&{}", url_query));
        }
        url.set_query(Some(&queries));
        url
    }

    async fn task_single_tracker_monitor_udp(
        &self,
        url: Url,
        client: UdpTrackerClient,
    ) -> anyhow::Result<()> {
        if url.scheme() != "udp" {
            bail!("expected UDP scheme in {}", url);
        }
        let (host, port) = (
            url.host().context("missing host")?,
            url.port().context("missing port")?,
        );

        self.wait_until_checked().await;
        let mut event = tracker_comms_udp::EVENT_STARTED;
        let mut announced_left = 0u64;
        let mut sleep_interval: Option<Duration> = None;
        let mut prev_addrs: Option<UdpTrackerResolveResult> = None;
        loop {
            if let Some(i) = sleep_interval {
                trace!(interval=?sleep_interval, "sleeping");
                if self.wait_or_completed(i, announced_left).await {
                    event = tracker_comms_udp::EVENT_COMPLETED;
                }
            }
            let left_now = self.sample().left;
            let mut accepted = false;

            // This should retry forever until the addrs are resolved.
            let addrs = (async || {
                udp_tracker_to_socket_addrs(host.clone(), port)
                    .instrument(trace_span!("resolve", ?host))
                    .await
                    .or_else(|err| prev_addrs.ok_or(err))
            })
            .retry(
                ExponentialBuilder::new()
                    .without_max_times()
                    .with_max_delay(Duration::from_secs(60))
                    .with_jitter(),
            )
            .notify(|err, retry| debug!(retry_in=?retry, "error resolving tracker: {err:#}"))
            .await
            .context("this shouldn't happen: failed resolving tracker addrs")?;

            prev_addrs = Some(addrs);

            match addrs {
                UdpTrackerResolveResult::One(addr) => {
                    match self
                        .tracker_one_request_udp(addr, &client, event)
                        .instrument(trace_span!("udp request", ?addr))
                        .await
                    {
                        Ok(sleep) => {
                            accepted = true;
                            sleep_interval = Some(sleep)
                        }
                        Err(_) => {
                            sleep_interval = Some(sleep_interval.unwrap_or(Duration::from_secs(60)))
                        }
                    }
                }
                UdpTrackerResolveResult::Two(v4, v6) => {
                    let (r4, r6) = tokio::join!(
                        self.tracker_one_request_udp(v4.into(), &client, event)
                            .instrument(trace_span!("udp request", addr=?v4)),
                        self.tracker_one_request_udp(v6.into(), &client, event)
                            .instrument(trace_span!("udp request", addr=?v6))
                    );
                    accepted = r4.is_ok() || r6.is_ok();
                    sleep_interval = Some(
                        r4.or(r6)
                            .ok()
                            .or(sleep_interval)
                            .unwrap_or(Duration::from_secs(60)),
                    )
                }
            }
            if accepted {
                // A lost "started" or "completed" is sent again; an accepted one never is.
                event = tracker_comms_udp::EVENT_NONE;
                announced_left = left_now;
            }
        }
    }

    async fn tracker_one_request_udp(
        &self,
        addr: SocketAddr,
        client: &UdpTrackerClient,
        event: u32,
    ) -> anyhow::Result<Duration> {
        use tracker_comms_udp::*;

        let sample = self.sample();
        let request = AnnounceFields {
            info_hash: self.info_hash,
            peer_id: self.peer_id,
            downloaded: sample.downloaded,
            left: sample.left,
            uploaded: sample.uploaded,
            event,
            key: self.key,
            port: self.announce_port,
        };

        match client.announce(addr, request).await {
            Ok(response) => {
                trace!(len = response.addrs.len(), "received announce response");
                if event == EVENT_STARTED {
                    self.session
                        .lock()
                        .announced
                        .push(Announced::Udp(addr, client.clone()));
                }
                for addr in response.addrs {
                    self.tx.send(addr).await.context("rx closed")?;
                }
                let sleep = response.interval.max(5);
                let sleep = Duration::from_secs(sleep as u64);
                Ok(sleep)
            }
            Err(e) => {
                debug!(?addr, "error reading announce response: {e:#}");
                Err(e)
            }
        }
    }
}

/// Pausing, deleting or shutting down drops this: say goodbye, so the tracker stops listing us and
/// counts the final upload.
impl Drop for TrackerComms {
    fn drop(&mut self) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (last, announced) = {
            let mut s = self.session.lock();
            (s.last, std::mem::take(&mut s.announced))
        };
        for tracker in announced {
            match tracker {
                Announced::Http(url) => {
                    let url = self.http_announce_url(
                        &url,
                        Some(tracker_comms_http::TrackerRequestEvent::Stopped),
                        last,
                    );
                    let req = self
                        .reqwest_client
                        .get(url)
                        .timeout(Duration::from_secs(10));
                    rt.spawn(async move {
                        let _ = req.send().await;
                    });
                }
                Announced::Udp(addr, client) => {
                    let request = tracker_comms_udp::AnnounceFields {
                        info_hash: self.info_hash,
                        peer_id: self.peer_id,
                        downloaded: last.downloaded,
                        left: last.left,
                        uploaded: last.uploaded,
                        event: tracker_comms_udp::EVENT_STOPPED,
                        key: self.key,
                        port: self.announce_port,
                    };
                    rt.spawn(async move {
                        let _ = client.announce(addr, request).await;
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod session_tests {
    use super::*;

    fn stats(state: TrackerCommsStatsState, up: u64, down: u64, total: u64) -> TrackerCommsStats {
        TrackerCommsStats {
            uploaded_bytes: up,
            downloaded_bytes: down,
            total_bytes: total,
            torrent_state: state,
        }
    }

    #[test]
    fn a_reseeded_torrent_reports_no_download() {
        let mut s = AnnounceSession::default();
        let x = s.sample(&stats(TrackerCommsStatsState::Live, 0, 100, 100));
        assert_eq!((x.downloaded, x.left), (0, 0));
        assert_eq!(s.sample(&stats(TrackerCommsStatsState::Live, 7, 100, 100)).uploaded, 7);
    }

    #[test]
    fn a_magnet_of_unknown_size_is_not_a_seed_and_counts_in_full() {
        let mut s = AnnounceSession::default();
        assert_eq!(s.sample(&TrackerCommsStats::default()).left, UNKNOWN_LEFT);
        let x = s.sample(&stats(TrackerCommsStatsState::Live, 0, 40, 100));
        assert_eq!((x.downloaded, x.left), (40, 60));
    }

    #[test]
    fn the_last_totals_survive_pausing_and_deleting() {
        let mut s = AnnounceSession::default();
        s.sample(&stats(TrackerCommsStatsState::Live, 0, 0, 100));
        let live = s.sample(&stats(TrackerCommsStatsState::Live, 9, 50, 100));
        assert_eq!(s.sample(&stats(TrackerCommsStatsState::Paused, 0, 50, 100)), live);
        assert_eq!(s.sample(&TrackerCommsStats::default()), live);
    }
}
