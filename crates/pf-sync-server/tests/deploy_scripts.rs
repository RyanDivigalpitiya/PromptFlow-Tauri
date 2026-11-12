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
