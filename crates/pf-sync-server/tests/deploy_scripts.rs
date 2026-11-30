//! The hub's deploy tooling — `scripts/sync-deploy.sh` (a deploy, a byte-identical
//! re-deploy, `--status`, the status keys, `--rollback` and its refusals, unknown
//! arguments), `deploy/set-status-key.sh`, `deploy/rollback-hub.sh`, `deploy/hub-status.sh`
//! and `scripts/sync-status.sh`'s argument handling — dry-run by `scripts/test-sync-deploy.sh`
//! against a FAKE install with the binary this build just made: a throwaway HOME for the
//! mini, fake `ssh` / `scp` that never connect, a stub `launchctl`, a `curl` that refuses any
//! non-loopback URL, and stand-ins for the previous binary (August's among them). Never the
//! mini, never the network. Here so `cargo test --workspace` runs it.

#![cfg(target_os = "macos")]

use std::path::Path;
use std::process::Command;

#[test]
fn the_deploy_tooling_dry_run_passes() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let work = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("test-sync-deploy-{}", std::process::id()));
    let out = Command::new("/bin/bash")
        .arg(repo.join("scripts/test-sync-deploy.sh"))
        .arg(env!("CARGO_BIN_EXE_promptflow-sync"))
        .arg(&work)
        // Nothing from the shell running the tests may steer it anywhere else.
        .env_remove("PF_SYNC_CONFIG")
        .env_remove("PF_SYNC_URL")
        .env_remove("PF_SYNC_STATUS_URL")
        .env_remove("PF_SYNC_BEARER")
        .env_remove("PF_SYNC_HOST")
        .output()
        .expect("could not run scripts/test-sync-deploy.sh");
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(
        out.status.success() && text.contains("DEPLOY TOOLING DRY RUN PASSED"),
        "the deploy tooling dry run failed (transcripts kept under {}):\n{text}",
        work.display()
    );
    let _ = std::fs::remove_dir_all(&work);
}

/// `deploy/rollback-hub.sh`'s window, timed with NOTHING real behind it (Phase 14, D14.18):
/// no hub, no port, no network — `sleep`, `launchctl`, `lsof` and `curl` are stubs first on
/// PATH over a VIRTUAL clock that counts the script's half-second sleeps. The rolled-back
/// binary "comes up" (`lsof` names a new pid, `curl` reads 401) a given number of ticks after
/// the kickstart. A start 20 s late — the mini's launch constraint holds a changed binary back
/// ~30 s — is waited for (the old 15 s window gave up on it: M14.25); one that never comes
/// is given exactly 180 tries, 0.5 s apart, then the binary and the config are
/// put back and restarted, exit 1, saying "within 90 s". It runs here, tonight, where
/// `scripts/test-sync-deploy.sh` (the full dry run, whose fake hub takes 127.0.0.1:9274) is OWED.
#[test]
fn the_rollback_waits_ninety_seconds_for_a_slow_start() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let stub = |dir: &Path, name: &str, body: &str| {
        let p = dir.join(name);
        std::fs::write(&p, format!("#!/bin/bash\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    };
    // (ticks of 0.5 s until the rolled-back binary answers, the exit, the ticks waited)
    for (comes_up_after, want_exit, want_ticks) in [(40u32, 0, 40u32), (1_000_000, 1, 180)] {
        let root = Path::new(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("rollback-window-{}-{comes_up_after}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (home, stubs, fake) = (root.join("home"), root.join("stubs"), root.join("fake"));
        let dir = home.join("PromptFlow-Sync");
        for d in [&dir, &stubs, &fake] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(fake.join("clock"), "0").unwrap();
        std::fs::write(fake.join("delay"), comes_up_after.to_string()).unwrap();
        // Stand-ins: the running binary, and a 5.3+ previous one (it knows the flag, by its
        // bytes, and its check of the live config passes).
        stub(&dir, "promptflow-sync", "# the running hub (a stand-in; never run)\nexit 0");
        stub(&dir, "promptflow-sync.prev", "# a 5.3+ stand-in that knows --check-config\nexit 0");
        std::fs::write(dir.join("config.toml"), "port = 23456\nbearer_token = \"x\"\n").unwrap();
        let running = std::fs::read(dir.join("promptflow-sync")).unwrap();
        let prev = std::fs::read(dir.join("promptflow-sync.prev")).unwrap();
        let config = std::fs::read(dir.join("config.toml")).unwrap();

        // The virtual clock: each `sleep 0.5` is one tick; the binary is up `delay` ticks after
        // the latest kickstart, as a new pid; before any kickstart the old hub (pid 1111) is.
        let f = fake.display();
        stub(&stubs, "sleep", &format!(
            "[ \"$1\" = 0.5 ] || {{ echo \"unexpected sleep $*\" >> {f}/errors; exit 1; }}\n\
             echo $(( $(cat {f}/clock) + 1 )) > {f}/clock"
        ));
        stub(&stubs, "launchctl", &format!(
            "echo \"launchctl $*\" >> {f}/launchctl.log\n\
             [ \"$1\" = kickstart ] && [ \"$2\" = -k ] || {{ echo \"unexpected launchctl $*\" >> {f}/errors; exit 1; }}\n\
             cat {f}/clock > {f}/started\n\
             echo $(( $(cat {f}/kicks 2>/dev/null || echo 0) + 1 )) > {f}/kicks"
        ));
        let up = format!(
            "up() {{ [ -f {f}/started ] || return 0; [ $(( $(cat {f}/clock) - $(cat {f}/started) )) -ge $(cat {f}/delay) ]; }}\n\
             pid() {{ [ -f {f}/started ] && echo $(( 2000 + $(cat {f}/kicks) )) || echo 1111; }}"
        );
        stub(&stubs, "lsof", &format!("{up}\necho \"lsof $*\" >> {f}/probes.log\nup && pid || exit 1"));
        stub(&stubs, "curl", &format!(
            "{up}\ncase \"$*\" in *http://127.0.0.1:23456/v1/health*) ;; *) echo \"unexpected curl $*\" >> {f}/errors; exit 7 ;; esac\n\
             up && printf 401 || {{ printf 000; exit 7; }}"
        ));

        let out = Command::new("/bin/bash")
            .arg(repo.join("deploy/rollback-hub.sh"))
            .env_clear()
            .env("HOME", &home)
            .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", stubs.display()))
            .output()
            .unwrap();
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        let read = |p: &str| std::fs::read_to_string(fake.join(p)).unwrap_or_default();
        let case = format!("up after {comes_up_after} ticks");
        assert_eq!(read("errors"), "", "{case}: {text}");
        assert_eq!(out.status.code(), Some(want_exit), "{case}: {text}");
        assert_eq!(read("clock").trim(), want_ticks.to_string(), "{case}: the window waited the wrong time: {text}");
        let bin = std::fs::read(dir.join("promptflow-sync")).unwrap();
        if want_exit == 0 {
            assert!(text.contains("done: the hub runs the previous binary"), "{case}: {text}");
            assert_eq!(bin, prev, "{case}: the previous binary runs");
            assert_eq!(read("kicks").trim(), "1", "{case}");
        } else {
            assert!(
                text.contains("did not answer on 127.0.0.1:23456 within 90 s — restoring the binary and the config"),
                "{case}: {text}"
            );
            assert_eq!(bin, running, "{case}: the binary it replaced is back");
            assert_eq!(std::fs::read(dir.join("config.toml")).unwrap(), config, "{case}: the config is back");
            assert_eq!(read("kicks").trim(), "2", "{case}: restarted once more, on what it put back");
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
