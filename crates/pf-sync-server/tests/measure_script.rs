//! `scripts/sync-measure.sh` — the measuring week's kit (Phase 14, design-p14 §4.4.2): its
//! `summary` under the rules stated in its header, case by case, each case's figures DERIVED BY
//! HAND in its comments before the script was first run (never copied from its output, which
//! would enshrine any slip); `sample`'s refusals and the one line it appends; and `agent
//! install` / `remove` with HOME a temp directory and `PF_MEASURE_LAUNCHCTL` a fake that records
//! its arguments — never the real `launchctl`.
//!
//! Synthetic JSONL in temp directories and loopback stand-ins only: nothing here reaches a hub,
//! the tunnel, the tailnet or the network. Every `summary` runs with `TZ=UTC`, so a sample's
//! local day is its UTC day.

#![cfg(unix)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

fn script() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/sync-measure.sh")
}

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A fresh directory under `$TMPDIR` (outside `HOME`), its path resolved (`/var` → `/private/var`).
fn tmp(tag: &str) -> Tmp {
    let p = std::env::temp_dir().join(format!("pf-measure-{tag}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&p).unwrap();
    Tmp(std::fs::canonicalize(&p).unwrap())
}

/// Seconds since the epoch of a UTC civil time (days-from-civil, so no date crate).
fn utc(y: i64, m: i64, d: i64, h: i64, mi: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146_097 + doe - 719_468) * 86_400 + h * 3600 + mi * 60
}

#[test]
fn the_tests_own_clock_is_right() {
    // `date -u -r 1764756000` reads Wed Dec  3 10:00:00 UTC 2025.
    assert_eq!(utc(2025, 12, 3, 10, 0), 1_764_756_000);
    assert_eq!(utc(2026, 3, 1, 0, 0) - utc(2026, 2, 28, 0, 0), 86_400);
}

/// One device on `/stats`, with its request counts since the hub started.
#[derive(Clone)]
struct Dev {
    id: &'static str,
    label: String,
    pulls: u64,
    pushes: u64,
    waits: u64,
}

/// A `/stats` body's figures, cumulative since `since`, as a 0.3.0 hub serves them — or, with
/// `old`, a v0.2.0 hub's body: no `live`, `delivery`, `process`, `waiting` or `req_*`.
#[derive(Clone)]
struct Fig {
    old: bool,
    since: &'static str,
    count: u64,
    pulls: u64,
    pushes: u64,
    cpu_user: u64,
    cpu_sys: u64,
    rss: u64,
    foot: u64,
    waits: u64,
    woken: u64,
    timed_out: u64,
    wake: Vec<[u64; 2]>,
    deliv: Vec<[u64; 2]>,
    deliv_woken: Vec<[u64; 2]>,
    devices: Vec<Dev>,
}

const MB9: u64 = 9 * 1_048_576;
const MB6: u64 = 6 * 1_048_576;

impl Default for Fig {
    fn default() -> Fig {
        Fig {
            old: false,
            since: "2026-12-01T00:00:00Z",
            count: 0,
            pulls: 0,
            pushes: 0,
            cpu_user: 0,
            cpu_sys: 0,
            rss: MB9,
            foot: MB6,
            waits: 0,
            woken: 0,
            timed_out: 0,
            wake: vec![],
            deliv: vec![],
            deliv_woken: vec![],
            devices: vec![],
        }
    }
}

/// One answered sample at `t`, as `sync-measure.sh sample` writes it.
fn sample(t: i64, f: &Fig) -> Value {
    let devices: Vec<Value> = f
        .devices
        .iter()
        .map(|d| {
            let mut v = json!({
                "id": d.id, "label": d.label, "model": "iPad", "app_version": "0.1.0", "field_set": 5,
                "last_push_at": null, "last_pull_at": null, "behind": 0, "queued": 0, "held_deletes": 0
            });
            if !f.old {
                v["waiting"] = json!(false);
                v["req_pulls"] = json!(d.pulls);
                v["req_pushes"] = json!(d.pushes);
                v["req_waits"] = json!(d.waits);
            }
            v
        })
        .collect();
    let sum = |b: &Vec<[u64; 2]>| b.iter().map(|p| p[1]).sum::<u64>();
    let mut stats = json!({
        "service": "promptflow-sync", "stats_version": 1, "computed_at": "2026-12-01T00:00:00Z",
        "requests": {"since": f.since, "count": f.count, "pushes": f.pushes, "pulls": f.pulls,
                     "median_ms": 4, "p99_ms": 31, "errors_5xx": 0, "auth_refused": 0},
        "devices": devices
    });
    if !f.old {
        stats["requests"]["live_connections"] = json!(0);
        stats["live"] = json!({
            "wait_max_s": 50, "held_now": 0, "held_peak": 1, "waits": f.waits, "woken": f.woken,
            "immediate": 0, "timed_out": f.timed_out, "superseded": 0, "abandoned": 0, "refused": 0,
            "closed": 0, "wake_median_ms": 0, "wake_p99_ms": 0, "wake_buckets": f.wake
        });
        stats["delivery"] = json!({
            "batches": sum(&f.deliv), "median_ms": 0, "p99_ms": 0, "buckets": f.deliv,
            "woken_batches": sum(&f.deliv_woken), "woken_median_ms": 0, "woken_p99_ms": 0,
            "woken_buckets": f.deliv_woken, "clamped": 0
        });
        stats["process"] = json!({
            "cpu_user_ms": f.cpu_user, "cpu_system_ms": f.cpu_sys, "rss_bytes": f.rss,
            "rss_peak_bytes": f.rss, "footprint_bytes": f.foot, "open_fds": 20
        });
    }
    let version = if f.old { "0.2.0" } else { "0.3.0" };
    json!({"t": t, "health": {"service": "ok", "database": "ok", "version": version}, "stats": stats, "stats_status": 200})
}

/// The lines as `sample` writes them (one JSON object per line, `\n` after each).
fn write_jsonl(dir: &Path, lines: &[Value]) -> PathBuf {
    let p = dir.join("week.jsonl");
    let mut text = String::new();
    for v in lines {
        text.push_str(&serde_json::to_string(v).unwrap());
        text.push('\n');
    }
    std::fs::write(&p, text).unwrap();
    p
}

/// The script with `args`, under `TZ=UTC` and a PATH of the system's own tools, HOME `home`.
fn run(args: &[&str], home: &Path, env: &[(&str, &str)]) -> (i32, String, String) {
    let mut cmd = Command::new("/bin/bash");
    cmd.arg(script())
        .args(args)
        .env("TZ", "UTC")
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env_remove("PF_MEASURE_LAUNCHCTL");
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.output().unwrap();
    let (so, se) = (String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned());
    eprintln!("--- sync-measure.sh {args:?} (exit {:?})\n{so}{se}", out.status.code());
    (out.status.code().unwrap_or(-1), so, se)
}

/// `summary` of `lines`, which must exit 0; its stdout.
fn summary(lines: &[Value], baseline: Option<&str>) -> String {
    let dir = tmp("summary");
    let file = write_jsonl(&dir.0, lines);
    let mut args = vec!["summary", file.to_str().unwrap()];
    if let Some(b) = baseline {
        args.extend(["--baseline-until", b]);
    }
    let (code, out, err) = run(&args, &dir.0, &[]);
    assert_eq!(code, 0, "summary exited {code}: {out}{err}");
    out
}

/// The lines of day `date`'s block (from `day DATE` to the next blank line).
fn day_block<'a>(out: &'a str, date: &str) -> Vec<&'a str> {
    let head = format!("day {date}");
    let mut lines = out.lines().skip_while(|l| *l != head);
    assert!(lines.next().is_some(), "no `{head}` block in:\n{out}");
    lines.take_while(|l| !l.is_empty()).collect()
}

/// The one line of `block` that starts with `prefix`.
fn line<'a>(block: &[&'a str], prefix: &str) -> &'a str {
    let found: Vec<&&str> = block.iter().filter(|l| l.starts_with(prefix)).collect();
    assert_eq!(found.len(), 1, "expected one line starting `{prefix}` in:\n{}", block.join("\n"));
    found[0]
}

/// The lines of `out` from the line starting `head` to the next blank line.
fn section<'a>(out: &'a str, head: &str) -> Vec<&'a str> {
    let mut lines = out.lines().skip_while(|l| !l.starts_with(head));
    let first = lines.next().unwrap_or_else(|| panic!("no `{head}` section in:\n{out}"));
    std::iter::once(first).chain(lines.take_while(|l| !l.is_empty())).collect()
}

fn no_error_line(out: &str) {
    assert!(!out.lines().any(|l| l.starts_with("error")), "an error line where none belongs:\n{out}");
}

// ---- summary: the hand-computed cases of design-p14 §4.4.2 ---------------------------------

/// (a) The hub's CPU %: Σ Δ(cpu_user_ms + cpu_system_ms) ÷ Σ Δwall.
#[test]
fn a_the_cpu_percent_is_cpu_ms_over_wall_ms() {
    // By hand: 10:00 → 11:00 on 2026-12-03 is 3 600 s = 3 600 000 ms of wall. CPU goes from
    // 1 000 + 500 = 1 500 ms to 31 000 + 6 500 = 37 500 ms: Δ 36 000 ms. 36 000 / 3 600 000 =
    // 0.01 = 1.00 %. One interval of 3 600 s against a median spacing of 3 600 s is no gap:
    // coverage 1.0 h. Two samples on the day.
    let s0 = Fig { cpu_user: 1_000, cpu_sys: 500, ..Fig::default() };
    let s1 = Fig { cpu_user: 31_000, cpu_sys: 6_500, ..Fig::default() };
    let out = summary(&[sample(utc(2026, 12, 3, 10, 0), &s0), sample(utc(2026, 12, 3, 11, 0), &s1)], None);
    let day = day_block(&out, "2026-12-03");
    assert_eq!(line(&day, "  samples"), "  samples      2 · coverage 1.0 h");
    assert!(line(&day, "  hub").starts_with("  hub          cpu 1.00 % · "), "{out}");
    no_error_line(&out);
}

/// (b) Percentiles come from the day's BUCKET DELTAS, never the cumulative buckets; and every
/// bucket ceiling above 120 000 ms is the ONE overflow bucket (the hub reports it at the
/// slowest observation so far, which moves between samples).
#[test]
fn b_percentiles_come_from_the_days_bucket_deltas() {
    // By hand, delivery: at 10:00 the cumulative buckets are {5 ms: 100}; at 10:05
    // {5 ms: 100, 7300 ms: 3}. Cumulative at 10:05: 103 batches, p50 = the ⌈0.5·103⌉ = 52nd →
    // 5 ms. The day's delta is {7300 ms: 3}: 3 batches, p50 = the ⌈1.5⌉ = 2nd → 7300 ms, p99 =
    // the ⌈2.97⌉ = 3rd → 7300 ms. So the day reads 7300 ms, not 5.
    // Wake: the hub served {2: 10, 130000: 1} then {2: 10, 150000: 2} — its overflow bucket
    // (above 120 000 ms) reported at 130 s, then at 150 s. As ONE bucket that is 1 → 2: a
    // delta of 1 overflow observation, so p50 and p99 are the overflow, printed `>120000 ms`,
    // and no counter went down. (Read literally, `130000` went 1 → 0: an error line.)
    let s0 = Fig {
        waits: 11,
        woken: 11,
        wake: vec![[2, 10], [130_000, 1]],
        deliv: vec![[5, 100]],
        ..Fig::default()
    };
    let s1 = Fig {
        waits: 12,
        woken: 12,
        wake: vec![[2, 10], [150_000, 2]],
        deliv: vec![[5, 100], [7_300, 3]],
        ..Fig::default()
    };
    let out = summary(&[sample(utc(2026, 12, 3, 10, 0), &s0), sample(utc(2026, 12, 3, 10, 5), &s1)], None);
    let day = day_block(&out, "2026-12-03");
    assert_eq!(
        line(&day, "  delivery"),
        "  delivery     3 batches: p50 7300 ms, p99 7300 ms · after a wake 0: p50 -, p99 -"
    );
    assert_eq!(line(&day, "  wake"), "  wake         p50 >120000 ms, p99 >120000 ms");
    no_error_line(&out);
}

/// (c) A restart mid-day: `requests.since` changes and every counter resets — two segments, no
/// delta ACROSS the restart, no negative figure; the new hub's first sample counts from zero at
/// its `since` (the restart's head, review fix tests-measure 4); the day's totals the sum.
#[test]
fn c_a_restart_starts_a_segment_and_the_day_sums_its_segments() {
    // By hand, 2026-12-03, a sample every 6 min (360 s):
    //   10:00 since 08:00  count 100 pulls 60 pushes 20 cpu 1 000   (the file's first: never
    //                                                                 counted from zero)
    //   10:06 since 08:00  count 160 pulls 96 pushes 32 cpu 1 360   → Δ 60 / 36 / 12, cpu 360
    //   10:12 since 10:10  count  10 pulls  6 pushes  2 cpu    50   → the head, from zero at
    //                                                    10:10: Δ 10 / 6 / 2, cpu 50 over 120 s
    //   10:18 since 10:10  count  50 pulls 30 pushes 10 cpu   410   → Δ 40 / 24 / 8, cpu 360
    // Day: 60 + 10 + 40 = 110 requests, 36 + 6 + 24 = 66 pulls, 12 + 2 + 8 = 22 pushes. CPU
    // 360 + 50 + 360 = 770 ms over 360 + 120 + 360 = 840 s = 840 000 ms → 0.0917 % → 0.09 %.
    // Coverage: the three sample intervals (the restart's too — the sampler was there; the
    // head's 120 s lie inside 10:06 → 10:12 and are not counted twice) 3 × 360 = 1 080 s = 0.3 h.
    // Two segments, one restart. (Before the head, the day read 100 / 60 / 20 and 0.10 %.)
    let f = |since, count, pulls, pushes, cpu| Fig { since, count, pulls, pushes, cpu_user: cpu, ..Fig::default() };
    let out = summary(
        &[
            sample(utc(2026, 12, 3, 10, 0), &f("2026-12-03T08:00:00Z", 100, 60, 20, 1_000)),
            sample(utc(2026, 12, 3, 10, 6), &f("2026-12-03T08:00:00Z", 160, 96, 32, 1_360)),
            sample(utc(2026, 12, 3, 10, 12), &f("2026-12-03T10:10:00Z", 10, 6, 2, 50)),
            sample(utc(2026, 12, 3, 10, 18), &f("2026-12-03T10:10:00Z", 50, 30, 10, 410)),
        ],
        None,
    );
    assert!(out.lines().nth(1).unwrap().contains(" · 2 segments (1 hub restart) · "), "{out}");
    let day = day_block(&out, "2026-12-03");
    assert_eq!(line(&day, "  requests"), "  requests     110: 66 pulls, 22 pushes, 0 5xx, 0 refused");
    assert!(line(&day, "  hub").starts_with("  hub          cpu 0.09 % · "), "{out}");
    assert_eq!(line(&day, "  samples"), "  samples      4 · coverage 0.3 h");
    no_error_line(&out);
}

/// (c, the other half) A counter that went DOWN inside one segment is an `error` line, and that
/// interval gives no figure — never a negative one.
#[test]
fn c_a_counter_that_went_down_inside_a_segment_is_an_error_line_never_a_negative_figure() {
    // By hand: count 100 → 90 → 130 under ONE `since`. 100 → 90 went down: an error line, the
    // interval left out. 90 → 130 is +40. The day reads 40 requests, never 30 (= 130 − 100,
    // which would hide the fault) and never −10.
    let f = |count| Fig { count, pulls: count, ..Fig::default() };
    let out = summary(
        &[
            sample(utc(2026, 12, 3, 10, 0), &f(100)),
            sample(utc(2026, 12, 3, 10, 5), &f(90)),
            sample(utc(2026, 12, 3, 10, 10), &f(130)),
        ],
        None,
    );
    let errors: Vec<&str> = out.lines().filter(|l| l.starts_with("error")).collect();
    assert_eq!(errors.len(), 1, "{out}");
    assert!(errors[0].contains("requests.count went down (100 → 90)"), "{out}");
    let day = day_block(&out, "2026-12-03");
    assert_eq!(line(&day, "  requests"), "  requests     40: 40 pulls, 0 pushes, 0 5xx, 0 refused");
}

/// (c, the head) A restart between two samples: the new hub's first sample is an exact delta
/// from zero at its `since` — every counter, each device's req_* — so the minutes between the
/// restart and the next sample are counted, never dropped (review fix, tests-measure 4).
#[test]
fn c_a_restart_counts_the_new_hubs_first_sample_from_zero() {
    // By hand, 2026-12-05, every 5 min; the hub restarts at 10:02 (a deploy):
    //   09:55 since 12-01  the iPad 1 000 pulls, 0 waits
    //   10:00 since 12-01  1 020 pulls                       → Δ 20 pulls
    //   10:05 since 10:02  40 pulls, 12 waits (all quiet)    → the head from 10:02: 40 / 12
    //   10:10 since 10:02  80 pulls, 24 waits                → Δ 40 / 12
    //   10:15 since 10:02  120 pulls, 36 waits               → Δ 40 / 12
    // count = pulls + waits throughout. Day: requests 20 + 52 + 52 + 52 = 176, pulls 20 + 40 +
    // 40 + 40 = 140; waits 12 + 12 + 12 = 36, all quiet; the iPad `live` with 140 / 0 / 36.
    // (Without the head: 100 pulls and 24 waits — the 10:02–10:05 counts lost.)
    let ipad = |pulls, waits| Dev { id: "33333333-aaaa-bbbb-cccc-000000000003", label: "iPad".into(), pulls, pushes: 0, waits };
    let f = |since, pulls, waits| Fig { since, count: pulls + waits, pulls, waits, timed_out: waits, devices: vec![ipad(pulls, waits)], ..Fig::default() };
    let out = summary(
        &[
            sample(utc(2026, 12, 5, 9, 55), &f("2026-12-01T00:00:00Z", 1_000, 0)),
            sample(utc(2026, 12, 5, 10, 0), &f("2026-12-01T00:00:00Z", 1_020, 0)),
            sample(utc(2026, 12, 5, 10, 5), &f("2026-12-05T10:02:00Z", 40, 12)),
            sample(utc(2026, 12, 5, 10, 10), &f("2026-12-05T10:02:00Z", 80, 24)),
            sample(utc(2026, 12, 5, 10, 15), &f("2026-12-05T10:02:00Z", 120, 36)),
        ],
        None,
    );
    let day = day_block(&out, "2026-12-05");
    assert_eq!(line(&day, "  requests"), "  requests     176: 140 pulls, 0 pushes, 0 5xx, 0 refused");
    assert!(line(&day, "  waits").starts_with("  waits        36: 0 woken, 0 at once, 36 quiet, "), "{out}");
    assert_eq!(line(&day, "  device"), "  device       iPad [33333333] live: 140 pulls, 0 pushes, 36 waits");
    no_error_line(&out);
}

/// (c, never from zero) The FILE's first segment is never counted from zero — the hub may have
/// run for days before sampling began — nor is a restart whose `since` falls outside the
/// interval before its first sample (a restart the file did not see, or clocks that disagree).
#[test]
fn c_the_files_first_segment_and_a_since_outside_the_interval_are_never_counted_from_zero() {
    // By hand, (1): 10:00 and 10:05 on 2026-12-05, both since 12-01, count 500 → 530: the day
    // reads 30 requests, never 530.
    let f = |since, count| Fig { since, count, pulls: count, ..Fig::default() };
    let out = summary(&[sample(utc(2026, 12, 5, 10, 0), &f("2026-12-01T00:00:00Z", 500)), sample(utc(2026, 12, 5, 10, 5), &f("2026-12-01T00:00:00Z", 530))], None);
    assert_eq!(line(&day_block(&out, "2026-12-05"), "  requests"), "  requests     30: 30 pulls, 0 pushes, 0 5xx, 0 refused");
    // (2): 10:00 since 08:00 count 100; 10:05 since 09:00 — BEFORE the 10:00 sample, so not a
    // restart this file saw — count 40; 10:10 since 09:00 count 70. No head: the day reads only
    // 10:05 → 10:10's 30, never 40 + 30.
    // (3): the same with 10:05's since at 10:07 — AFTER its own sample (clocks that disagree):
    // no head either, 30.
    for since in ["2026-12-05T09:00:00Z", "2026-12-05T10:07:00Z"] {
        let out = summary(
            &[
                sample(utc(2026, 12, 5, 10, 0), &f("2026-12-05T08:00:00Z", 100)),
                sample(utc(2026, 12, 5, 10, 5), &f(since, 40)),
                sample(utc(2026, 12, 5, 10, 10), &f(since, 70)),
            ],
            None,
        );
        assert_eq!(line(&day_block(&out, "2026-12-05"), "  requests"), "  requests     30: 30 pulls, 0 pushes, 0 5xx, 0 refused", "since {since}: {out}");
    }
}

/// (d) An 8 h gap across midnight belongs to its midpoint's day, prints as `gap 8.0 h` and is
/// not coverage — while its counter deltas still count.
#[test]
fn d_an_eight_hour_gap_across_midnight_goes_to_its_midpoints_day() {
    // By hand: samples every 5 min from 17:30 to 18:00 on 2026-12-03 (7 samples, 6 intervals),
    // then from 02:00 to 02:30 on 2026-12-04 (7, 6). The 13 spacings are twelve of 300 s and one
    // of 28 800 s: median 300 s, so anything over 600 s is a gap. 18:00 → 02:00 (8 h) has its
    // midpoint at 22:00 on 12-03 (6 h of it before midnight, 2 h after): 12-03 gets gap 8.0 h.
    // Coverage: 6 × 300 s = 0.5 h on each day. Pulls: +10 an interval, +960 over the gap →
    // 12-03: 60 + 960 = 1 020; 12-04: 60.
    let mut lines = vec![];
    let mut pulls = 1_000;
    for i in 0..7 {
        lines.push(sample(utc(2026, 12, 3, 17, 30 + 5 * i), &Fig { count: pulls, pulls, ..Fig::default() }));
        pulls += 10;
    }
    pulls += 960 - 10;
    for i in 0..7 {
        lines.push(sample(utc(2026, 12, 4, 2, 5 * i), &Fig { count: pulls, pulls, ..Fig::default() }));
        pulls += 10;
    }
    let out = summary(&lines, None);
    let d3 = day_block(&out, "2026-12-03");
    assert_eq!(line(&d3, "  samples"), "  samples      7 · coverage 0.5 h · gap 8.0 h");
    assert_eq!(line(&d3, "  requests"), "  requests     1020: 1020 pulls, 0 pushes, 0 5xx, 0 refused");
    let d4 = day_block(&out, "2026-12-04");
    assert_eq!(line(&d4, "  samples"), "  samples      7 · coverage 0.5 h");
    assert_eq!(line(&d4, "  requests"), "  requests     60: 60 pulls, 0 pushes, 0 5xx, 0 refused");
    no_error_line(&out);
}

/// (e) A v0.2.0 segment (no `live`, `delivery`, `process` or `req_*`) prints `-` for those
/// figures, never a crash — beside a 0.3.0 segment the next day (a hub-first deploy's file).
#[test]
fn e_a_hub_before_0_3_0_prints_dashes() {
    // By hand. 12-03, v0.2.0, since 12-01: 10:00 count 100 pulls 60 pushes 20 → 10:05 count 130
    // pulls 80 pushes 25: requests 30, 20 pulls, 5 pushes; nothing else known. 12-04, 0.3.0,
    // restarted at 09:00 — after 12-03 10:05, so the restart is seen and 10:00's sample counts
    // from zero at 09:00 (the head, midpoint 09:30 on 12-04): count 10 pulls 6 pushes 2, waits 0,
    // cpu 100 over 3 600 s, the iPad 6/2/0. Then → 10:05 count 40 pulls 26 pushes 4 (+ 3 waits +
    // 7 health), waits 3 (all quiet), cpu 400, the iPad 26/4/3: Δ 30, 20 pulls, 2 pushes, cpu
    // 300 over 300 s. 12-04: requests 40, 26 pulls, 4 pushes; waits 3: 3 quiet; cpu 400 ms over
    // 3 900 s = 3 900 000 ms → 0.0103 % → 0.01 %; the iPad `live` (its waits grew) with 26 / 4 /
    // 3. Two segments: hub 0.2.0, 0.3.0. (Before the head: 30 / 20 / 2, 0.10 % and 20 / 2 / 3.)
    let ipad = |pulls, pushes, waits| Dev { id: "11111111-aaaa-bbbb-cccc-000000000001", label: "Ryan's iPad".into(), pulls, pushes, waits };
    let old = |count, pulls, pushes| Fig { old: true, count, pulls, pushes, devices: vec![ipad(0, 0, 0)], ..Fig::default() };
    let new = |count, pulls, pushes, waits, cpu, dev| Fig {
        since: "2026-12-04T09:00:00Z",
        count,
        pulls,
        pushes,
        waits,
        timed_out: waits,
        cpu_user: cpu,
        devices: vec![dev],
        ..Fig::default()
    };
    let out = summary(
        &[
            sample(utc(2026, 12, 3, 10, 0), &old(100, 60, 20)),
            sample(utc(2026, 12, 3, 10, 5), &old(130, 80, 25)),
            sample(utc(2026, 12, 4, 10, 0), &new(10, 6, 2, 0, 100, ipad(6, 2, 0))),
            sample(utc(2026, 12, 4, 10, 5), &new(40, 26, 4, 3, 400, ipad(26, 4, 3))),
        ],
        None,
    );
    let segs: Vec<&str> = out.lines().filter(|l| l.starts_with("segment")).collect();
    assert_eq!(segs.len(), 2, "{out}");
    assert!(segs[0].starts_with("segment        1: hub 0.2.0 up since 2026-12-01 00:00"), "{out}");
    assert!(segs[1].starts_with("segment        2: hub 0.3.0 up since 2026-12-04 09:00"), "{out}");
    let d3 = day_block(&out, "2026-12-03");
    assert_eq!(line(&d3, "  hub"), "  hub          cpu - · resident - · footprint - · open files -");
    assert_eq!(line(&d3, "  requests"), "  requests     30: 20 pulls, 5 pushes, 0 5xx, 0 refused");
    assert_eq!(line(&d3, "  waits"), "  waits        -");
    assert_eq!(line(&d3, "  wake"), "  wake         -");
    assert_eq!(line(&d3, "  delivery"), "  delivery     -");
    assert_eq!(line(&d3, "  device"), "  device       Ryan's iPad [11111111] -");
    let d4 = day_block(&out, "2026-12-04");
    assert!(line(&d4, "  hub").starts_with("  hub          cpu 0.01 % · resident median 9.0 MB, max 9.0 MB"), "{out}");
    assert_eq!(line(&d4, "  requests"), "  requests     40: 26 pulls, 4 pushes, 0 5xx, 0 refused");
    assert_eq!(
        line(&d4, "  waits"),
        "  waits        3: 0 woken, 0 at once, 3 quiet, 0 superseded, 0 gone, 0 refused, 0 closed · held peak 1 (since the hub's start)"
    );
    assert_eq!(line(&d4, "  device"), "  device       Ryan's iPad [11111111] live: 26 pulls, 4 pushes, 3 waits");
    no_error_line(&out);
}

/// (f) A 503 `/stats` sample (the pinned body) and a `no answer` line are counted and give no
/// delta: the answered samples either side carry the whole interval.
#[test]
fn f_a_503_and_a_no_answer_line_are_counted_and_give_no_delta() {
    // By hand: 10:00 answered (count 100, pulls 60); 10:06 /stats answered 503 with exactly
    // {service, stats_version, computed_at, database, error}; 10:12 no answer; 10:18 answered
    // (count 130, pulls 78). Four lines: 2 answered, 1 stats unavailable, 1 no answer. The one
    // delta interval is 10:00 → 10:18: requests 30, 18 pulls. The spacing is 360 s, so the
    // 1 080 s interval is a gap: coverage 0.0 h, gap 0.3 h.
    let unavailable = json!({
        "t": utc(2026, 12, 3, 10, 6),
        "health": {"service": "ok", "database": "error", "version": "0.3.0"},
        "stats": {"service": "promptflow-sync", "stats_version": 1, "computed_at": "2026-12-03T10:06:00Z",
                  "database": {"bytes": 4096, "live_nodes": null, "tombstones": null, "templates": null},
                  "error": "cannot read the database"},
        "stats_status": 503
    });
    let out = summary(
        &[
            sample(utc(2026, 12, 3, 10, 0), &Fig { count: 100, pulls: 60, ..Fig::default() }),
            unavailable,
            json!({"t": utc(2026, 12, 3, 10, 12), "error": "no answer"}),
            sample(utc(2026, 12, 3, 10, 18), &Fig { count: 130, pulls: 78, ..Fig::default() }),
        ],
        None,
    );
    assert!(
        out.lines().nth(1).unwrap().starts_with("lines          4: 2 answered, 1 stats unavailable, 1 no answer, 0 unreadable"),
        "{out}"
    );
    let day = day_block(&out, "2026-12-03");
    assert_eq!(line(&day, "  samples"), "  samples      4 (1 stats unavailable, 1 no answer) · coverage 0.0 h · gap 0.3 h");
    assert_eq!(line(&day, "  requests"), "  requests     30: 18 pulls, 0 pushes, 0 5xx, 0 refused");
    no_error_line(&out);
}

/// (g) A device label holding U+2028 (and a control character) is ONE row, escaped: the file is
/// split on "\n" alone, never `splitlines()`, which would break the line at the U+2028.
#[test]
fn g_a_label_holding_u2028_is_one_device_row() {
    // By hand: one device, label "Ryan's" U+2028 "iPad" U+0007, in two samples. serde_json
    // writes U+2028 raw (it escapes only below U+0020), so each line really holds one. Expect
    // 2 answered, 0 unreadable, and one device row reading `Ryan's iPad\u0007 [22222222]`.
    let dev = |pulls| Dev { id: "22222222-aaaa-bbbb-cccc-000000000002", label: "Ryan's\u{2028}iPad\u{7}".into(), pulls, pushes: 0, waits: 0 };
    let lines = [
        sample(utc(2026, 12, 3, 10, 0), &Fig { devices: vec![dev(0)], ..Fig::default() }),
        sample(utc(2026, 12, 3, 10, 5), &Fig { devices: vec![dev(4)], ..Fig::default() }),
    ];
    assert!(serde_json::to_string(&lines[0]).unwrap().contains('\u{2028}'), "the fixture must hold a raw U+2028");
    let out = summary(&lines, None);
    assert!(out.lines().nth(1).unwrap().starts_with("lines          2: 2 answered, 0 stats unavailable, 0 no answer, 0 unreadable"), "{out}");
    let day = day_block(&out, "2026-12-03");
    assert_eq!(line(&day, "  device"), "  device       Ryan's\\u2028iPad\\u0007 [22222222] off: 4 pulls, 0 pushes, 0 waits");
    assert!(!out.contains('\u{2028}') && !out.contains('\u{7}'), "a raw control character in the output");
}

/// (h) `--baseline-until`: the baseline days against the rest, and per device its `off` days
/// against its `live` days (idle days left out).
#[test]
fn h_the_baseline_table_compares_the_baseline_with_the_rest_and_off_days_with_live_days() {
    // By hand. Samples at 02:00, 08:00, 14:00 and 20:00 on 2026-12-01 … 12-04 (16 samples, one
    // segment, every spacing 6 h = 21 600 s, so no gap). The 15 intervals' midpoints are 05:00,
    // 11:00, 17:00 and 23:00 of a day: intervals 0–3 are 12-01's, 4–7 12-02's, 8–11 12-03's,
    // 12–14 12-04's. What each interval adds:
    //   the iPad: 12-01, 12-02 +60 pulls +2 pushes; 12-03 +60 +2 +18 waits; 12-04 +40 +1.
    //     → days 240/8/0 off, 240/8/0 off, 240/8/72 live, 120/3/0 off.
    //   the Mac: nothing on 12-01 and 12-04 (idle); 12-02 and 12-03 +25 pulls, +1 push on the
    //     day's first two intervals, waits +8 +8 +7 +7 → 100/2/30 live, both days.
    //   cpu: +2 160 ms an interval on 12-01, +4 320 after. delivery: +1 batch at 7 300 ms an
    //     interval, except 12-03: +1 at 240 ms, also counted after a wake.
    //   memory: resident 9.0 MB on 12-01's samples, then 10.0 MB but 11.0 MB at 12-03 14:00;
    //     footprint 6.0 MB throughout.
    // --baseline-until 2026-12-01 → baseline = 12-01 (1 day), after = 12-02 … 12-04 (3 days):
    //   cpu: baseline 4 × 2 160 = 8 640 ms over 4 × 21 600 s = 86 400 000 ms → 0.01 %;
    //        after 11 × 4 320 = 47 520 ms over 11 × 21 600 000 ms = 237 600 000 ms → 0.02 %.
    //   resident: baseline 4 × 9.0 → median 9.0, max 9.0; after 11 × 10.0 + 1 × 11.0 → median
    //        10.0, max 11.0. footprint 6.0 / 6.0 both.
    //   delivery: baseline 4 at 7 300 → p50 7300, p99 7300; after: 12-02's 4 and 12-04's 3 at
    //        7 300 and 12-03's 4 at 240 = 11 batches: p50 = the ⌈5.5⌉ = 6th (240 ×4, then
    //        7 300 ×7) → 7300, p99 = the ⌈10.89⌉ = 11th → 7300. After a wake: baseline 0 (-),
    //        after 4 at 240 → 240 / 240. (A first pass of this sum counted 12-01's 4 into
    //        "after" — 15 — and the test caught it; re-derived by hand as above.)
    //   the iPad a day: baseline 240.0 / 8.0 / 0.0 (1 day); after (240 + 240 + 120) / 3 = 200.0,
    //        (8 + 8 + 3) / 3 = 6.3, (0 + 72 + 0) / 3 = 24.0 (3 days).
    //   the Mac a day: baseline - (0 days: 12-01 idle); after 100.0 / 2.0 / 30.0 (2 days).
    //   off / live: the iPad off 3 days (12-01, 12-02, 12-04) 200.0 / 6.3 / 0.0, live 1 day
    //        240.0 / 8.0 / 72.0; the Mac off 0 days, live 2 days 100.0 / 2.0 / 30.0.
    let ipad_id = "aaaaaaaa-0000-0000-0000-00000000000a";
    let mac_id = "bbbbbbbb-0000-0000-0000-00000000000b";
    let day_of_interval = |i: usize| match i {
        0..=3 => 1,
        4..=7 => 2,
        8..=11 => 3,
        _ => 4,
    };
    let mut f = Fig { since: "2026-11-30T12:00:00Z", ..Fig::default() };
    let (mut ipad, mut mac) = ([0u64; 3], [0u64; 3]);
    let (mut d7300, mut d240) = (0u64, 0u64);
    let mut lines = vec![];
    for i in 0..16usize {
        let (d, h) = (1 + (i / 4) as i64, [2, 8, 14, 20][i % 4]);
        f.rss = if d == 1 {
            MB9
        } else if d == 3 && h == 14 {
            11 * 1_048_576
        } else {
            10 * 1_048_576
        };
        f.devices = vec![
            Dev { id: ipad_id, label: "Ryan's iPad".into(), pulls: ipad[0], pushes: ipad[1], waits: ipad[2] },
            Dev { id: mac_id, label: "Ryan's Mac".into(), pulls: mac[0], pushes: mac[1], waits: mac[2] },
        ];
        f.pulls = ipad[0] + mac[0];
        f.pushes = ipad[1] + mac[1];
        f.waits = ipad[2] + mac[2];
        f.timed_out = f.waits;
        f.count = f.pulls + f.pushes + f.waits;
        f.deliv = [[240, d240], [7_300, d7300]].into_iter().filter(|p| p[1] > 0).collect();
        f.deliv_woken = if d240 > 0 { vec![[240, d240]] } else { vec![] };
        lines.push(sample(utc(2026, 12, d, h, 0), &f));
        if i == 15 {
            break;
        }
        // Interval i (this sample → the next) belongs to day_of_interval(i).
        let k = i % 4;
        match day_of_interval(i) {
            1 | 2 => {
                ipad[0] += 60;
                ipad[1] += 2;
            }
            3 => {
                ipad[0] += 60;
                ipad[1] += 2;
                ipad[2] += 18;
            }
            _ => {
                ipad[0] += 40;
                ipad[1] += 1;
            }
        }
        if matches!(day_of_interval(i), 2 | 3) {
            mac[0] += 25;
            mac[1] += u64::from(k < 2);
            mac[2] += [8, 8, 7, 7][k];
        }
        f.cpu_user += if day_of_interval(i) == 1 { 2_160 } else { 4_320 };
        if day_of_interval(i) == 3 {
            d240 += 1;
        } else {
            d7300 += 1;
        }
    }
    let out = summary(&lines, Some("2026-12-01"));
    // The per-day rows the table is built from.
    let d1 = day_block(&out, "2026-12-01");
    assert_eq!(
        d1.iter().filter(|l| l.starts_with("  device")).copied().collect::<Vec<_>>(),
        [
            "  device       Ryan's iPad [aaaaaaaa] off: 240 pulls, 8 pushes, 0 waits",
            "  device       Ryan's Mac [bbbbbbbb] idle: 0 pulls, 0 pushes, 0 waits"
        ]
    );
    let d3 = day_block(&out, "2026-12-03");
    assert_eq!(line(&d3, "  device       Ryan's iPad"), "  device       Ryan's iPad [aaaaaaaa] live: 240 pulls, 8 pushes, 72 waits");
    let table = section(&out, "baseline");
    assert_eq!(
        table,
        [
            "baseline       the days through 2026-12-01 (1 day) against the days after (3 days)",
            "  cpu          baseline 0.01 % · after 0.02 %",
            "  resident     baseline median 9.0 MB, max 9.0 MB · after median 10.0 MB, max 11.0 MB",
            "  footprint    baseline median 6.0 MB, max 6.0 MB · after median 6.0 MB, max 6.0 MB",
            "  delivery     baseline 4 batches: p50 7300 ms, p99 7300 ms · after 11 batches: p50 7300 ms, p99 7300 ms",
            "  after a wake baseline 0 batches: p50 -, p99 - · after 4 batches: p50 240 ms, p99 240 ms",
            "  device       Ryan's iPad [aaaaaaaa] baseline 240.0 pulls, 8.0 pushes, 0.0 waits a day (1 day) · after 200.0 pulls, 6.3 pushes, 24.0 waits a day (3 days)",
            "  device       Ryan's Mac [bbbbbbbb] baseline - (0 days) · after 100.0 pulls, 2.0 pushes, 30.0 waits a day (2 days)",
        ]
    );
    let modes = section(&out, "off and live");
    assert_eq!(
        modes[1..],
        [
            "  device       Ryan's iPad [aaaaaaaa] off 3 days: 200.0 pulls, 6.3 pushes, 0.0 waits a day · live 1 day: 240.0 pulls, 8.0 pushes, 72.0 waits a day",
            "  device       Ryan's Mac [bbbbbbbb] off 0 days: - · live 2 days: 100.0 pulls, 2.0 pushes, 30.0 waits a day",
        ]
    );
    no_error_line(&out);
}

/// (i) A gap across midnight — the sampling Mac asleep overnight — holds a device's requests no
/// day can own: an evening's live use would land on the next, switched-off day (review fix,
/// tests-measure 1). They print on their own `gap` line, every day the gap touches reads `mixed`
/// for that device, and mixed days stay out of the off / live means. The hub's own figures
/// keep the midpoint rule (case (d)).
#[test]
fn i_a_device_s_requests_in_a_gap_across_midnight_are_given_to_no_day() {
    // By hand. A sample every 5 min on 2026-12-05 from 18:00 to 22:00 (49 samples, 48
    // intervals), the iPad unused. The Mac sleeps 22:00 → 07:00 (one 9 h interval); in it the
    // iPad is used live: +300 pulls, +90 waits. Then every 5 min from 12-06 07:00 to 12-07 12:00
    // (349 samples): on 12-06 the iPad, switched off, adds 20 pulls in each of the 12 intervals
    // ending in (09:00, 10:00] = 240 pulls; on 12-07 the same, 240 pulls. count = pulls + waits.
    // Spacings: all 300 s but one 32 400 s — median 300 s, so only the night is a gap.
    //   the night 22:00 → 07:00: its ends on 12-05 and 12-06 → the iPad's 300 / 0 / 90 go to no
    //     day: `gap 2026-12-05 22:00 → 2026-12-06 07:00 (9.0 h)` with that device line; 12-05 and
    //     12-06 read `mixed` for the iPad. Its hub-wide figures go to its midpoint (02:30 on
    //     12-06): 12-06's requests 390 (300 pulls) + 240 = 630, 540 pulls; gap 9.0 h on 12-06.
    //   12-05: 49 samples, coverage 48 × 300 s = 4.0 h; the iPad `mixed: 0 pulls, 0 pushes, 0 waits`.
    //   12-06: 07:00 … 23:55 = 204 samples; 204 intervals (the last, 23:55 → 00:00, midpoint
    //     23:57:30) = 17.0 h; the iPad `mixed: 240 pulls, 0 pushes, 0 waits`.
    //   12-07: 00:00 … 12:00 = 145 samples, 144 intervals = 12.0 h; the iPad `off: 240 / 0 / 0`.
    //   --baseline-until 2026-12-05: off 1 day (12-07) 240.0 / 0.0 / 0.0 a day · live 0 days ·
    //   mixed 2 days. (Before the fix: 12-05 `idle`, 12-06 `live: 540 pulls, 0 pushes, 90
    //   waits` — the evening's use on the switched-off day — and `live 1 day`.)
    let id = "cccccccc-0000-0000-0000-00000000000c";
    let f = |pulls: u64, waits: u64| Fig {
        since: "2026-12-05T07:00:00Z",
        count: pulls + waits,
        pulls,
        waits,
        timed_out: waits,
        devices: vec![Dev { id, label: "Ryan's iPad".into(), pulls, pushes: 0, waits }],
        ..Fig::default()
    };
    let mut lines = vec![];
    let mut t = utc(2026, 12, 5, 18, 0);
    while t <= utc(2026, 12, 5, 22, 0) {
        lines.push(sample(t, &f(0, 0)));
        t += 300;
    }
    let (mut pulls, waits) = (300u64, 90u64);
    let mut t = utc(2026, 12, 6, 7, 0);
    while t <= utc(2026, 12, 7, 12, 0) {
        let into = t.rem_euclid(86_400);
        if into > 9 * 3600 && into <= 10 * 3600 {
            pulls += 20;
        }
        lines.push(sample(t, &f(pulls, waits)));
        t += 300;
    }
    let out = summary(&lines, Some("2026-12-05"));
    let gap = section(&out, "gap");
    assert_eq!(
        gap,
        [
            "gap            2026-12-05 22:00 → 2026-12-06 07:00 (9.0 h): these requests are given to no day, and the days it touches read `mixed`",
            "  device       Ryan's iPad [cccccccc]: 300 pulls, 0 pushes, 90 waits",
        ]
    );
    let d5 = day_block(&out, "2026-12-05");
    assert_eq!(line(&d5, "  samples"), "  samples      49 · coverage 4.0 h");
    assert_eq!(line(&d5, "  device"), "  device       Ryan's iPad [cccccccc] mixed: 0 pulls, 0 pushes, 0 waits");
    let d6 = day_block(&out, "2026-12-06");
    assert_eq!(line(&d6, "  samples"), "  samples      204 · coverage 17.0 h · gap 9.0 h");
    assert_eq!(line(&d6, "  requests"), "  requests     630: 540 pulls, 0 pushes, 0 5xx, 0 refused");
    assert_eq!(line(&d6, "  device"), "  device       Ryan's iPad [cccccccc] mixed: 240 pulls, 0 pushes, 0 waits");
    let d7 = day_block(&out, "2026-12-07");
    assert_eq!(line(&d7, "  samples"), "  samples      145 · coverage 12.0 h");
    assert_eq!(line(&d7, "  device"), "  device       Ryan's iPad [cccccccc] off: 240 pulls, 0 pushes, 0 waits");
    let modes = section(&out, "off and live");
    assert_eq!(
        modes[1..],
        ["  device       Ryan's iPad [cccccccc] off 1 day: 240.0 pulls, 0.0 pushes, 0.0 waits a day · live 0 days: - · mixed 2 days"]
    );
    no_error_line(&out);
}

#[test]
fn summary_refuses_what_it_cannot_read() {
    let dir = tmp("summary-refusals");
    let empty = dir.0.join("empty.jsonl");
    std::fs::write(&empty, "\n\nnot json\n").unwrap();
    let (code, _, err) = run(&["summary", empty.to_str().unwrap()], &dir.0, &[]);
    assert_eq!(code, 1, "a file with no sample: {err}");
    let (code, ..) = run(&["summary", dir.0.join("absent.jsonl").to_str().unwrap()], &dir.0, &[]);
    assert_eq!(code, 2);
    let (code, ..) = run(&["summary", empty.to_str().unwrap(), "--baseline-until", "12/01/2026"], &dir.0, &[]);
    assert_eq!(code, 2);
    let (code, ..) = run(&["summary"], &dir.0, &[]);
    assert_eq!(code, 2);
    let (code, ..) = run(&["nonsense"], &dir.0, &[]);
    assert_eq!(code, 2);
}

// ---- sample ----------------------------------------------------------------------------------

/// A loopback listener on a port from 20000..48000 (under the ephemeral range, clear of every
/// port the rails forbid and of the compat matrix's 31500–31599), and its port.
fn bind_free() -> (std::net::TcpListener, u16) {
    loop {
        let b = uuid::Uuid::new_v4();
        let port = 20000 + u16::from_le_bytes([b.as_bytes()[0], b.as_bytes()[1]]) % 28000;
        if (31500..31600).contains(&port) {
            continue;
        }
        if let Ok(l) = std::net::TcpListener::bind(("127.0.0.1", port)) {
            return (l, port);
        }
    }
}

/// Such a port with nothing listening on it (bound, then released).
fn free_port() -> u16 {
    bind_free().1
}

/// A loopback stand-in for a status surface: each path answered with its (status, body), 404
/// otherwise; it counts the connections it accepted.
fn canned(routes: Vec<(&'static str, u16, String)>) -> (u16, Arc<AtomicUsize>) {
    let (listener, port) = bind_free();
    let hits = Arc::new(AtomicUsize::new(0));
    let seen = hits.clone();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut s) = conn else { continue };
            seen.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(s.try_clone().unwrap());
            let mut first = String::new();
            if reader.read_line(&mut first).is_err() {
                continue;
            }
            loop {
                let mut h = String::new();
                if reader.read_line(&mut h).map_or(true, |n| n == 0) || h == "\r\n" {
                    break;
                }
            }
            let path = first.split_whitespace().nth(1).unwrap_or("").to_string();
            let (status, body) = routes.iter().find(|(p, ..)| *p == path).map_or((404, String::new()), |(_, s, b)| (*s, b.clone()));
            let _ = write!(
                s,
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (port, hits)
}

#[test]
fn sample_refuses_before_reading_anything() {
    let home = tmp("sample-refusals-home");
    let dir = tmp("sample-refusals");
    let (port, hits) = canned(vec![("/health", 200, "{}".into()), ("/stats", 200, "{}".into())]);
    let url = format!("http://127.0.0.1:{port}");
    let out = dir.0.join("x.jsonl");
    let o = out.to_str().unwrap();
    let missing = dir.0.join("no-such-dir/x.jsonl");
    // Each refused command is FINITE if a broken script accepted it (`--once` or `--count 1`), so
    // a regression fails here at once rather than sampling forever; each names its own reason.
    let creds = format!("http://ryan:secret@127.0.0.1:{port}");
    let path = format!("{url}/stats?x=1");
    for (args, why) in [
        (vec!["sample", "--out", o, "--once"], "--stats URL is required"),
        (vec!["sample", "--stats", "", "--out", o, "--once"], "--stats URL is required"),
        (vec!["sample", "--stats", &creds, "--out", o, "--once"], "credentials in the URL"),
        (vec!["sample", "--stats", &path, "--out", o, "--once"], "must be http(s)://host[:port]"),
        (vec!["sample", "--stats", &url, "--out", o, "--every", "5", "--count", "1"], "at least 30"),
        (vec!["sample", "--stats", &url, "--out", o, "--every", "thirty", "--count", "1"], "at least 30"),
        (vec!["sample", "--stats", &url, "--out", o, "--once", "--count", "2"], "--once and --count together"),
        (vec!["sample", "--stats", &url, "--out", o, "--count", "0"], "--count is a whole number"),
        (vec!["sample", "--stats", &url, "--out", missing.to_str().unwrap(), "--once"], "directory does not exist"),
        (vec!["sample", "--stats", &url, "--once"], "--out FILE is required"),
        (vec!["sample", "--stats", &url, "--out", o, "--once", "--bearer", "x"], "unknown argument '--bearer'"),
    ] {
        let (code, _, err) = run(&args, &home.0, &[]);
        assert_eq!(code, 2, "{args:?} was not refused: {err}");
        assert!(err.contains(why) && err.contains("nothing was read or written"), "{args:?} refused, but not for `{why}`: {err}");
    }
    std::thread::sleep(std::time::Duration::from_millis(200));
    assert_eq!(hits.load(Ordering::SeqCst), 0, "a refused sample reached the status surface");
    assert!(!out.exists(), "a refused sample wrote its file");
}

/// The playground's use: `--out` in a temp directory OUTSIDE `HOME` is accepted, and against a
/// closed loopback port `--once` appends exactly one `no answer` line.
#[test]
fn sample_once_outside_home_appends_one_no_answer_line_against_a_closed_port() {
    let home = tmp("sample-home");
    let dir = tmp("sample-out");
    let out = dir.0.join("measure.jsonl");
    let port = free_port(); // bound and released: nothing listens there
    let before = utc(2026, 1, 1, 0, 0).max(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64);
    let (code, _, err) = run(
        &["sample", "--stats", &format!("http://127.0.0.1:{port}"), "--out", out.to_str().unwrap(), "--once"],
        &home.0,
        &[],
    );
    assert_eq!(code, 0, "{err}");
    let text = std::fs::read_to_string(&out).unwrap();
    assert_eq!(text.matches('\n').count(), 1, "one line: {text}");
    let v: Value = serde_json::from_str(text.trim_end()).unwrap();
    assert_eq!(v["error"], "no answer", "{text}");
    let t = v["t"].as_i64().unwrap();
    assert!((before..before + 60).contains(&t), "t {t} is not now ({before})");
    assert_eq!(v.as_object().unwrap().len(), 2, "{text}");
}

/// One answered sample from a canned status surface: `health` and `stats` as served, and the
/// HTTP status of `/stats` — 200, then the pinned 503 body, which `summary` counts as `stats
/// unavailable`.
#[test]
fn sample_once_writes_the_health_the_stats_and_the_status() {
    let home = tmp("sample-canned-home");
    let dir = tmp("sample-canned");
    let out = dir.0.join("measure.jsonl");
    let health = json!({"service": "ok", "database": "ok", "version": "0.3.0"});
    let stats = sample(0, &Fig { count: 7, pulls: 5, ..Fig::default() })["stats"].clone();
    let down = json!({"service": "promptflow-sync", "stats_version": 1, "computed_at": "2026-12-03T10:06:00Z",
                      "database": {"bytes": null, "live_nodes": null, "tombstones": null, "templates": null},
                      "error": "cannot read the database"});
    for (status, body) in [(200u16, &stats), (503, &down)] {
        let (port, hits) = canned(vec![("/health", 200, health.to_string()), ("/stats", status, body.to_string())]);
        let (code, _, err) = run(
            &["sample", "--stats", &format!("http://127.0.0.1:{port}/"), "--out", out.to_str().unwrap(), "--once"],
            &home.0,
            &[],
        );
        assert_eq!(code, 0, "{err}");
        assert_eq!(hits.load(Ordering::SeqCst), 2, "one /health and one /stats");
    }
    let text = std::fs::read_to_string(&out).unwrap();
    let lines: Vec<Value> = text.split('\n').filter(|l| !l.is_empty()).map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.len(), 2, "{text}");
    assert_eq!((&lines[0]["health"], &lines[0]["stats"], &lines[0]["stats_status"]), (&health, &stats, &json!(200)));
    assert_eq!((&lines[1]["health"], &lines[1]["stats"], &lines[1]["stats_status"]), (&health, &down, &json!(503)));
    let (code, so, _) = run(&["summary", out.to_str().unwrap()], &home.0, &[]);
    assert_eq!(code, 0);
    assert!(so.lines().nth(1).unwrap().starts_with("lines          2: 1 answered, 1 stats unavailable, 0 no answer"), "{so}");
}

// ---- agent -----------------------------------------------------------------------------------

/// `agent install` / `remove` with HOME a temp directory and `PF_MEASURE_LAUNCHCTL` a fake that
/// records its arguments; a `launchctl` first on PATH that fails the test if it is ever run.
#[test]
fn agent_install_and_remove_go_through_launchctl_and_refuse_what_a_reboot_would_lose() {
    let home = tmp("agent-home");
    let work = tmp("agent-work");
    let h = &home.0;
    let stub = |path: &Path, body: &str| {
        std::fs::write(path, format!("#!/bin/bash\n{body}\n")).unwrap();
        std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    };
    std::fs::create_dir_all(work.0.join("stubs")).unwrap();
    let real_marker = work.0.join("REAL-LAUNCHCTL-RAN");
    stub(&work.0.join("stubs/launchctl"), &format!("touch '{}'\nexit 99", real_marker.display()));
    let log = work.0.join("launchctl.log");
    let fake = work.0.join("fake-launchctl");
    stub(&fake, &format!("printf '%s\\n' \"$*\" >>'{}'\nexit 0", log.display()));
    // The agent runs its script all week, so the script installs only from under HOME: a copy.
    std::fs::create_dir_all(h.join("bin")).unwrap();
    let copy = h.join("bin/sync-measure.sh");
    std::fs::copy(script(), &copy).unwrap();
    std::fs::create_dir_all(h.join("Measure")).unwrap();
    let week = h.join("Measure/week & <co>.jsonl");
    let url = "http://127.0.0.1:20001";
    let path = format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", work.0.join("stubs").display());
    let agent = |script: &Path, args: &[&str]| {
        let out = Command::new("/bin/bash")
            .arg(script)
            .args(args)
            .env("HOME", h)
            .env("PATH", &path)
            .env("PF_MEASURE_LAUNCHCTL", &fake)
            .output()
            .unwrap();
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        eprintln!("--- agent {args:?} (exit {:?})\n{text}", out.status.code());
        (out.status.code().unwrap_or(-1), text)
    };
    let plist = h.join("Library/LaunchAgents/com.ryandiv.promptflow-measure.plist");
    let uid = unsafe { libc::getuid() };

    // Refused, before anything is written or loaded: an --out outside HOME; this tree's own
    // script (outside the temp HOME); a URL with credentials.
    let outside = work.0.join("week.jsonl");
    for (script, args) in [
        (&copy, vec!["agent", "install", "--stats", url, "--out", outside.to_str().unwrap()]),
        (&script(), vec!["agent", "install", "--stats", url, "--out", week.to_str().unwrap()]),
        (&copy, vec!["agent", "install", "--stats", "http://u:p@127.0.0.1:20001", "--out", week.to_str().unwrap()]),
        (&copy, vec!["agent", "install", "--out", week.to_str().unwrap()]),
        (&copy, vec!["agent", "start"]),
    ] {
        let (code, text) = agent(script, &args);
        assert_eq!(code, 2, "{args:?} was not refused: {text}");
        assert!(!plist.exists() && !log.exists(), "{args:?} wrote or loaded something");
    }

    let (code, text) = agent(&copy, &["agent", "install", "--stats", url, "--out", week.to_str().unwrap()]);
    assert_eq!(code, 0, "{text}");
    let lint = Command::new("/usr/bin/plutil").arg("-lint").arg(&plist).output().unwrap();
    assert!(lint.status.success(), "{}", String::from_utf8_lossy(&lint.stdout));
    let json_out = Command::new("/usr/bin/plutil").args(["-convert", "json", "-o", "-"]).arg(&plist).output().unwrap();
    let p: Value = serde_json::from_slice(&json_out.stdout).unwrap();
    assert_eq!(p["Label"], "com.ryandiv.promptflow-measure");
    assert_eq!(
        p["ProgramArguments"],
        json!(["/bin/bash", copy.to_str().unwrap(), "sample", "--once", "--stats", url, "--out", week.to_str().unwrap()])
    );
    assert_eq!((&p["StartInterval"], &p["RunAtLoad"]), (&json!(300), &json!(true)));
    let agent_path = p["EnvironmentVariables"]["PATH"].as_str().unwrap();
    assert!(agent_path.split(':').any(|d| Path::new(d).join("jq").exists()), "the agent's PATH finds no jq: {agent_path}");
    assert_eq!(
        std::fs::read_to_string(&log).unwrap(),
        format!("bootout gui/{uid}/com.ryandiv.promptflow-measure\nbootstrap gui/{uid} {}\n", plist.display())
    );

    let (code, text) = agent(&copy, &["agent", "remove"]);
    assert_eq!(code, 0, "{text}");
    assert!(!plist.exists(), "the plist is still there");
    assert!(std::fs::read_to_string(&log).unwrap().ends_with(&format!("bootout gui/{uid}/com.ryandiv.promptflow-measure\n")));
    assert!(!real_marker.exists(), "the REAL launchctl was run");
}
