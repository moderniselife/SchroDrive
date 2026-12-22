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
