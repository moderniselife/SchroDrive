# Vendored crates

`librqbit-tracker-comms` 9.1.0 from [rqbit](https://github.com/ikatson/rqbit) (Apache-2.0, licence
kept beside it), changed so private trackers count
correctly and it runs without IPv6. In `src/tracker_comms.rs`:

- "completed" is sent once, when a download finishes, and "stopped" on pause, delete and shutdown.
  HTTP trackers were sent neither, and UDP trackers got "completed" on every announce of a seed.
- Bytes already on disk when a torrent starts are not reported as downloaded again.
- The tracker's normal interval is kept, rather than the shortest one it tolerates.
- A magnet whose size isn't known yet no longer announces itself as a seed.
- Announce addresses, which hold passkeys, are never logged.

In `src/tracker_comms_udp.rs`: the UDP tracker socket falls back to IPv4 on a host with no IPv6.

To update: replace the crate with the new release, reapply those changes, run `cargo test` in it.
