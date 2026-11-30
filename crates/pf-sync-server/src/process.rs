//! The hub's own CPU and memory (Phase 14, step 14.4, D14.17) — `/stats`'s `process` block,
//! read on each request (two syscalls and one directory listing), so measuring the hub on the
//! mini needs no ssh: the tokenless status surface carries it.
//!
//! Whole-process figures (the tokio workers and the status listener included):
//! * CPU from `getrusage(RUSAGE_SELF)`: `ru_utime` / `ru_stime`, microseconds, as ms.
//! * The peak resident size from the same call's `ru_maxrss` — BYTES on macOS and iOS, KB
//!   on Linux (measured on this Mac, design-p14 `read-hub.md` (e)).
//! * On macOS the current resident size and the physical footprint (what Activity Monitor
//!   calls "Memory") from `proc_pid_rusage(getpid(), RUSAGE_INFO_V2)` — and NEVER its
//!   `ri_user_time` / `ri_system_time`, which are mach ticks, not nanoseconds.
//! * Open files: the entries of `/dev/fd`, less the handle reading it.
//!
//! A figure the platform does not give is `None` (served as null); a failed read never turns
//! `/stats` into a 503.

use serde::Serialize;

/// `/stats`'s `process`, exactly these keys.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Usage {
    pub cpu_user_ms: Option<u64>,
    pub cpu_system_ms: Option<u64>,
    pub rss_bytes: Option<u64>,
    pub rss_peak_bytes: Option<u64>,
    pub footprint_bytes: Option<u64>,
    pub open_fds: Option<u64>,
}

/// What `ru_maxrss` counts in.
const MAXRSS_UNIT: u64 = if cfg!(any(target_os = "macos", target_os = "ios")) { 1 } else { 1024 };

/// This process's usage now.
pub fn usage() -> Usage {
    let mut u = Usage::default();
    // SAFETY: getrusage writes a plain C struct, which zeroed memory is a valid value of.
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) } == 0 {
        u.cpu_user_ms = Some(ms_of(ru.ru_utime));
        u.cpu_system_ms = Some(ms_of(ru.ru_stime));
        u.rss_peak_bytes = u64::try_from(ru.ru_maxrss).ok().map(|m| m.saturating_mul(MAXRSS_UNIT));
    }
    #[cfg(target_os = "macos")]
    {
        // SAFETY: as above; the buffer is the v2 struct the flavour names.
        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::proc_pid_rusage(
                libc::getpid(),
                libc::RUSAGE_INFO_V2,
                &mut info as *mut libc::rusage_info_v2 as *mut libc::rusage_info_t,
            )
        };
        if rc == 0 {
            u.rss_bytes = Some(info.ri_resident_size);
            u.footprint_bytes = Some(info.ri_phys_footprint);
        }
    }
    u.open_fds = std::fs::read_dir("/dev/fd")
        .ok()
        .map(|d| (d.count() as u64).saturating_sub(1));
    u
}

fn ms_of(t: libc::timeval) -> u64 {
    let secs = u64::try_from(t.tv_sec).unwrap_or(0);
    let micros = u64::try_from(t.tv_usec).unwrap_or(0);
    secs.saturating_mul(1000).saturating_add(micros / 1000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    /// This thread's own CPU time, read independently of `usage()`.
    fn thread_cpu() -> Duration {
        // SAFETY: clock_gettime writes a plain struct.
        let mut ts: libc::timespec = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) }, 0);
        Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32)
    }

    /// The figures are this process's, in the units the block names: ~50 ms of CPU burnt here
    /// (timed by this thread's own clock) shows as at least 40 ms more — and not a thousand
    /// times more, which a microsecond read as a millisecond would; ~50 MB touched shows as a
    /// resident size that grew; and the peak lies within 4x of the resident size, which catches
    /// `ru_maxrss` read in the wrong unit (KB on macOS, where it is bytes, is 1024x).
    #[test]
    fn usage_reads_this_process() {
        let before = usage();
        let wall = Instant::now();
        let burn_from = thread_cpu();
        let mut x = 0u64;
        while thread_cpu() - burn_from < Duration::from_millis(50) {
            for i in 0..10_000u64 {
                x = std::hint::black_box(x.wrapping_mul(6364136223846793005).wrapping_add(i));
            }
        }
        let mut touched = vec![0u8; 50 << 20];
        for i in (0..touched.len()).step_by(4096) {
            touched[i] = 1;
        }
        std::hint::black_box(&touched);
        let after = usage();
        let elapsed_ms = wall.elapsed().as_millis() as u64;

        let cpu = |u: &Usage| u.cpu_user_ms.unwrap() + u.cpu_system_ms.unwrap();
        let burnt = cpu(&after) - cpu(&before);
        assert!(burnt >= 40, "50 ms of CPU burnt here shows as {burnt} ms");
        let cores = std::thread::available_parallelism().map_or(16, |n| n.get() as u64);
        assert!(burnt <= (elapsed_ms + 50) * cores, "{burnt} ms of CPU in {elapsed_ms} ms on {cores} cores");

        let peak = after.rss_peak_bytes.unwrap();
        #[cfg(target_os = "macos")]
        {
            let (rss0, rss) = (before.rss_bytes.unwrap(), after.rss_bytes.unwrap());
            assert!(rss > rss0, "50 MB touched, and the resident size went {rss0} -> {rss}");
            assert!(rss >= 50 << 20, "{rss} bytes resident with 50 MB touched");
            assert!(peak >= rss && peak <= 4 * rss, "peak {peak} against resident {rss}");
            assert!(after.footprint_bytes.unwrap() > 0);
        }
        assert!(peak >= 50 << 20, "{peak}");
        assert!(after.open_fds.unwrap() >= 3, "stdin, stdout and stderr at least: {:?}", after.open_fds);
        drop(touched);
    }
}
