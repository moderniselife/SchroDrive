//! When a torrent has seeded enough, and what counts towards it. No I/O, so it is easy to test.

use serde::{Deserialize, Serialize};

/// Stop seeding at either limit, whichever comes first. `None` means that limit never stops it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SeedRule {
    pub ratio: Option<f64>,
    pub minutes: Option<u64>,
}

impl SeedRule {
    /// From two settings where a negative (or missing) number means no limit.
    pub fn from_settings(ratio: Option<f64>, minutes: Option<f64>) -> Self {
        Self {
            ratio: ratio.filter(|r| *r >= 0.0),
            minutes: minutes.filter(|m| *m >= 0.0).map(|m| m as u64),
        }
    }

    pub fn reached(&self, ratio: f64, seeded_secs: u64) -> bool {
        self.ratio.is_some_and(|r| ratio >= r) || self.minutes.is_some_and(|m| seeded_secs >= m * 60)
    }
}

/// Trackers count from what clients tell them every half hour or so, so their numbers lag ours a
/// little. Going this much past a requirement makes sure theirs gets there too.
const MARGIN: f64 = 1.05;

/// What a private tracker asks for every torrent downloaded from it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Need {
    #[serde(default)]
    pub ratio: Option<f64>,
    #[serde(default)]
    pub minutes: Option<u64>,
    /// Both the ratio and the time are required; otherwise either will do.
    #[serde(default)]
    pub both: bool,
}

impl Need {
    pub fn is_set(&self) -> bool {
        self.ratio.is_some_and(|r| r > 0.0) || self.minutes.is_some_and(|m| m > 0)
    }

    pub fn met(&self, ratio: f64, seeded_secs: u64) -> bool {
        let r = self.ratio.filter(|r| *r > 0.0).map(|r| ratio >= r * MARGIN);
        let t = self.minutes.filter(|m| *m > 0).map(|m| seeded_secs as f64 >= m as f64 * 60.0 * MARGIN);
        match (r, t) {
            (Some(r), Some(t)) if self.both => r && t,
            (Some(r), Some(t)) => r || t,
            (r, t) => r.or(t).unwrap_or(true),
        }
    }
}

/// What we know about one private tracker: its rules, and our totals there.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Tracker {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub need: Need,
    /// Keep everything from this tracker seeding while our overall ratio there is below this.
    #[serde(default)]
    pub keep_ratio: Option<f64>,
    /// Added to what we count ourselves: earlier history, and torrents removed since.
    #[serde(default)]
    pub base_up: i64,
    #[serde(default)]
    pub base_down: i64,
}

impl Tracker {
    /// Overall ratio; `None` when nothing was downloaded, which no tracker holds against anyone.
    pub fn overall(&self, up: u64, down: u64) -> Option<f64> {
        let down = down as i64 + self.base_down;
        (down > 0).then(|| (up as i64 + self.base_up).max(0) as f64 / down as f64)
    }

    /// Whether the overall ratio needs every torrent seeding. `stopped` torrents are only woken
    /// below the target, and only rest again a little above it, so they don't flap.
    pub fn needs_more(&self, overall: Option<f64>, stopped: bool) -> bool {
        match (self.keep_ratio.filter(|k| *k > 0.0), overall) {
            (Some(k), Some(o)) => o < if stopped { k } else { k * MARGIN },
            _ => false,
        }
    }
}

/// rqbit's upload counter starts again at 0 whenever a torrent stops; this keeps the running total.
#[derive(Clone, Copy, Debug, Default)]
pub struct Counter {
    last: u64,
}

impl Counter {
    /// Bytes to add to the total for this reading.
    pub fn advance(&mut self, now: u64) -> u64 {
        let add = if now >= self.last { now - self.last } else { now };
        self.last = now;
        add
    }
}

pub fn ratio(uploaded: u64, size: u64) -> f64 {
    if size == 0 { 0.0 } else { uploaded as f64 / size as f64 }
}

/// A torrent's name as one safe folder name.
pub fn folder_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c })
        .collect();
    let mut s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    while s.len() > 200 {
        s.pop();
    }
    let s = s.trim_matches(['.', ' ']).to_string();
    if s.is_empty() { "torrent".into() } else { s }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn either_limit_stops_seeding() {
        let r = SeedRule { ratio: Some(1.0), minutes: Some(60) };
        assert!(!r.reached(0.99, 3599));
        assert!(r.reached(1.0, 0));
        assert!(r.reached(0.0, 3600));
    }

    #[test]
    fn negative_or_missing_means_forever_and_zero_means_at_once() {
        assert!(!SeedRule::from_settings(Some(-1.0), None).reached(1e9, u64::MAX / 100));
        assert!(SeedRule::from_settings(Some(0.0), None).reached(0.0, 0));
    }

    #[test]
    fn a_tracker_requirement_is_either_or_both_with_a_margin() {
        let either = Need { ratio: Some(1.0), minutes: Some(60), both: false };
        assert!(!either.met(1.0, 3600), "just at the limit, the tracker may not see it yet");
        assert!(either.met(1.06, 0) && either.met(0.0, 3800));
        let both = Need { both: true, ..either };
        assert!(!both.met(1.06, 0) && !both.met(0.0, 3800) && both.met(1.06, 3800));
        let only_time = Need { ratio: None, both: true, ..either };
        assert!(!only_time.met(9.0, 0) && only_time.met(0.0, 3800));
        assert!(!Need::default().is_set() && Need::default().met(0.0, 0));
    }

    #[test]
    fn the_overall_ratio_wakes_below_the_target_and_rests_above_it() {
        let t = Tracker { keep_ratio: Some(1.0), base_up: 50, base_down: 100, ..Default::default() };
        assert_eq!(t.overall(0, 0), Some(0.5));
        assert_eq!(t.overall(50, 0), Some(1.0));
        assert!(t.needs_more(Some(0.99), true) && !t.needs_more(Some(1.0), true));
        assert!(t.needs_more(Some(1.0), false) && !t.needs_more(Some(1.06), false));
        assert!(!t.needs_more(None, true), "nothing downloaded: no ratio to keep");
        assert!(!Tracker::default().needs_more(Some(0.0), true));
    }

    #[test]
    fn uploads_add_up_across_restarts() {
        let mut c = Counter::default();
        let total: u64 = [10, 30, 0, 5, 5].iter().map(|n| c.advance(*n)).sum();
        assert_eq!(total, 35);
    }

    #[test]
    fn names_cannot_leave_their_folder() {
        assert_eq!(folder_name("../../etc/passwd"), "etc passwd");
        assert_eq!(folder_name(".."), "torrent");
        assert_eq!(folder_name("Show.S01E01: Pilot?"), "Show.S01E01 Pilot");
        assert!(folder_name(&"é".repeat(300)).len() <= 200);
    }
}
