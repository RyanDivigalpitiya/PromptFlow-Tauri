# Live updates (Phase 14)

Live updates bring an edit made on one device to the others within a second or two of its push, beside the 15 s poll, which stays as the fallback. They were built on `feat/mobile-p14` on 2026-11-30 and tested against LOCAL hubs only. Nothing is deployed and nothing is installed: step 9.3 holds the sync code back until Ryan says go, and the deploy is the procedure below, for the day after 9.3. The design is `design-p14` (revision 3a), kept with the plan's phase specs in the PromptFlow workspace (`Claude/working-memory/phase-specs/phase14/design-p14.md`). Every `§` in this page is that spec's, and so is every `D14.n` and `Q14-n`. `CLAUDE.md`'s *Sync ▸ Live updates (Phase 14)* entry maps the code.

## The design in brief

- **A doorbell, never a data path (D14.1).** The hub holds `GET /v1/wait?since=<cursor>&device=<id>&wait=<secs>` open until a row that is not the waiting device's own lands past its cursor. It then answers `{"protocolVersion":1,"changed":true,"latestSeq":N}`. At its deadline it answers `changed: false` instead, and it answers at once when a newer wait from the same device supersedes it. The client's only answer to "changed" is its ORDINARY cycle, run sooner. So the pull, the 410 path, the restore generation, the hub identity, the epoch checks and the push gate stay the one apply path, and nothing a wait returns is ever written to a store. A wait writes no `devices` row either, so it never moves `behind` or LAST PULL.
- **The capability rides a sibling key the hub already sends (D14.2).** Every `/v1/changes` page and every `/v1/health` from hub 0.3.0 names `"liveWait": 50`, the longest hold it grants. A client waits only after a successful cycle whose last page named it. So a new app against the deployed v0.2.0 hub sends ZERO waits, and not one byte of an existing request changes; an old app ignores the key. `PROTOCOL_VERSION` stays 1 and `FIELD_SET` 5. No hub config key is added, because the `.prev` v0.2.0 binary would refuse a rollback over one (D14.0). Only the hub crate's own version moves, 0.2.0 → 0.3.0.
- **The hold (the hub, `crates/pf-sync-server/src/live.rs`).**
  - A hold lasts at most 50 s (D14.3), half the strictest figure ever documented for Cloudflare's edge, and is timed from its arrival. `wait` is clamped to 1–50.
  - One hold per device: a newer wait ends the older one at once. There are 32 holds in all, and a 503 beyond that.
  - SIGINT ends every hold at once.
  - The push handler publishes the oplog's newest seq AFTER its commit, and a hold subscribes before its first check, so no commit is ever lost.
  - A device's own rows never wake it; the `"server"` rows its push caused do (D14.5).
- **The client (`src-tauri/src/live.rs`, `loop_core.rs`, `sync.rs`).**
  - Each wait is one short-lived thread, at most three alive. It runs on a clone of the loop's own HTTP agent, with its own timeout (the hold + 15 s), and it never touches the store.
  - The pure controller arms only after a cycle that offered, only while the gate is open, and at most once per event.
  - A `Changed` answer costs exactly one ordinary cycle.
  - An early, failed or refused answer backs off 2 s, doubling to 120 s; a 404 backs off 600 s.
  - At most 30 live-caused cycles and 40 arms in any minute.
  - The 15 s poll, the 2 s debounce and every pacer rule are unchanged (D14.19). A wake during a typing debounce waits for that debounce's own cycle (D14.12).
  - Live trouble is never shown as sync trouble (D14.14): the TopBar indicator and the mobile popover ignore it.
- **"In the foreground" (D14.11).**
  - On iOS and iPadOS it is the pacer's own foreground. Every flush disarms the wait as it begins, so after a Control Center peek live resumes at the next cycle (≤ 15 s).
  - On the Mac it is "some PromptFlow window is visible on screen" (`NSApplication.occlusionState`), not "PromptFlow is frontmost", so the gate's side-by-side scene works while Ryan types on the iPad. It gates only the waiter, never the poll.
  - On the Mac, NSWorkspace's will-sleep also closes the gate and its did-wake re-reads it. This is beyond D14.11, which said no sleep / wake observer (C6's deviation), and its first run is owed with the occlusion observer's (below).
- **The switch (D14.13).** Settings ▸ Sync ▸ Live updates, per device, on by default (Q14-1). It is stored as the store's `liveUpdates` setting, outside `sync.*`, so a Join and a Leave keep it. It follows the SPARC Design System's Toggle. One dim line under it says what this device does: "On — …", "This hub doesn't offer live updates yet — …", "Live updates paused — retrying. …" or "Off — …".
- **The status surface.** It follows contract v1 as amended on 2026-11-30, and `stats_version` stays 1. The additions:
  - `requests.live_connections`: the holds open now.
  - `live`: waits by outcome, held now and at peak, and the wake's own latency. A wait whose oplog read fails answers 500 and is counted under `timed_out` (so `sync-status.sh` prints it as `quiet`), never as `abandoned`: read `requests.errors_5xx` beside it.
  - `delivery`: from a push's commit to the pull that hands it to an online device, for all batches and for those after a wake.
  - `process`: the hub's own CPU and memory.
  - On each device: `waiting`, `req_pulls`, `req_pushes` and `req_waits`.

  `scripts/sync-status.sh` prints them. Waits stay out of `pulls`, `pushes` and the latency histogram, because one 50 s hold per device a minute would make p99 the hold.
- **The rollback window is 90 s (D14.18).** `deploy/rollback-hub.sh` waits up to 90 s for the rolled-back hub, which outlasts the mini's ~30 s launch-constraint refusal.

### Compatibility, in either deploy order (§4.2.9)

The last column names each row's proof. The cells of `scripts/sync-compat-check.sh` run the real v0.2.0 binary.

| Hub | App | What happens | Proved by |
|---|---|---|---|
| v0.2.0 (deployed) | old (Mac `5dd87ee`, iPad `5919b13`) | Today. | `sync-compat-check.sh` cell 1 (control) |
| v0.2.0 | **new**, switch on or off | Pages name no `liveWait` → no offer → never armed: ZERO `/v1/wait` requests, and every request byte-identical to today's. Seed, Join and pairing pass (`fieldSet` 5 = 5). Settings says "This hub doesn't offer live updates yet". | cell 2 (`check` + `live-run` → `waits=0`, `shown=unavailable`); e2e `the_live_loop_against_an_old_hub_never_waits` (beside its positive control) and `the_loop_with_live_unoffered_sends_only_baseline_requests`; sim group L5 |
| **v0.3.0** | old | Never calls `/v1/wait`; every page and health carries one extra sibling key it ignores; `/stats` gains keys FLEET ignores; the poll unchanged. | cell 3 (the BASELINE driver's `check` against the new hub; the page minus `liveWait` byte-compared with v0.2.0's over a copy of one database) |
| v0.3.0 | new, switch on | Waits while in the foreground; the poll unchanged beside it. | cell 4; e2e; sim groups L0–L4, L6 |
| v0.3.0 | new, switch off | Today, byte for byte. | e2e `a_switched_off_loop_never_waits_against_a_live_hub` (the LOOP, through the recording proxy); sim groups 5–8 run with the switch off (4c: the simulator store's own `req_waits` unchanged across them, never the hub-wide `live.waits`, which 4b's LEAF2 moves) |
| v0.3.0 → rolled back to v0.2.0 | new | The holds are cut (`Failed` → backoff); a re-arm that reaches v0.2.0 before the next cycle meets its 404 (`NotOffered`: 600 s); the next page names no `liveWait` → disarmed, `Unavailable`. So a rollback costs each live device AT MOST ONE `/v1/wait` on the old hub, then silence until a hub offers again. | compat cell 2b (the real v0.2.0 binary swapped in mid-hold, headless); sim group L5; e2e `a_hub_restart_mid_hold_is_a_quiet_backoff` |
| v0.2.0 → v0.3.0 while new apps run | new | The first page naming `liveWait` after pages that named none clears any backoff (§4.2.2 (b)'s transition rule) → armed within one poll of the hub's return. | sim group L4 (the playground hub restarted mid-hold) and L5's way back; the transition rule's table tests |

## Owed before deploy day

Each of these is a precondition of the procedure below:

- **The two tests that bind 127.0.0.1:9274**, on a day Ryan allows that port. They are `crates/pf-sync-server/tests/binary.rs`'s `the_default_status_port_on_the_sync_port_is_refused_not_retried` and `deploy_scripts.rs`'s `the_deploy_tooling_dry_run_passes`. The dry run now includes the slow-start rollback case: a fake `launchctl` that starts the rolled-back hub 20 s late, which the old 15 s window gave up on. That case is M14.25's own check and has never run. Tonight the 90 s window ran only over a virtual clock (`the_rollback_waits_ninety_seconds_for_a_slow_start`).
- **The Mac observer's first real run, attended** (§8.6 (a)–(b)). Nothing tonight could execute it, because the GUI app reads the login Keychain and no test has AppKit.
  - (a) Run an unbundled debug build (`npx tauri build --debug --no-bundle`) on a throwaway `PROMPTFLOW_STORE` with sync NOT configured, under `PROMPTFLOW_SYNC_TRACE=1`. Within 2 s of launch the trace shows `live visible=1`. ⌘H, un-hide, minimise and another Space each flip it (`from=notify`). Then sleep the Mac (Apple menu ▸ Sleep), wake it and unlock it: the trace must show `live visible=0 from=sleep` before the sleep, then a `from=wake` line at wake (its value may be 0 while the lock screen is up), and after unlocking `live visible=1` from `wake`, `notify` or `focus`. Sync is not configured here, so no cycle runs and there is no `from=cycle` line. If the `from=sleep` or the `from=wake` line is missing, the observers are on the wrong notification centre or never fire. The app launches and quits normally.
  - (b) With Ryan's yes to the playground's own namespaced Keychain item, run `scripts/sync-playground.sh gui a`. ⌘H turns `a` `waiting: false` on the playground's `/stats` within 55 s, and un-hide turns it back to `true` within 5 s. Sleep and wake likewise: after unlocking, `a` shows `waiting: true` again within ~20 s (one poll plus the arm).
  - A failure in either is fixed before deploy day.
- **`scripts/sync-status.sh --probe-wait` through the real tunnel**, on deploy day, at step 4b below and before any app moves. It is the one-minute proof that the route works, that Access covers `/v1/wait`, and that Cloudflare's edge passes a held answer whole. It judges the hold from the moment the request went out to the answer's first byte (the hub's hold plus about one round trip), and prints the name lookup and the TCP and TLS handshakes before it apart, so a slow DNS answer or handshake to the edge is not read as a late answer. Tonight it ran only against local hubs, canned loopback answers and a slow loopback proxy.

The procedure's other preconditions are also still to come:

- `feat/mobile` merged into `feat/mobile-p14` (Phase 13, the iPhone) — done at `52c4aaf` on 2026-11-30. `feat/mobile-p14` merged into `feat/mobile` and `dev` — still to come, after the review and on Ryan's go (the procedure's first precondition below).
- Part B: the simulator groups 4c and L0–L6, on both idioms — done at C9 on 2026-11-30 (step 14.2's simulator check: `scripts/sim-sync-check.sh` green on the iPad and, with `PF_SIM_PHONE=1`, on an iPhone Air device of its own).
- The review, its fix round and the final check.

The rest of §8.6 can only be confirmed on deploy day and during the week: Cloudflare's edge over a week (`abandoned` beside `timed_out`), occlusion at a locked screen and a sleeping display (a display asleep is not the system asleep, which (a) above checks), iOS socket reclaim and cellular paths, the Toggle's thumb GLIDING in the packaged Mac app, whether the 90 s window was needed, and the week's figures.

## The deploy procedure (§4.5)

This is §4.5 word for word, for the day after step 9.3. NOTHING of it was run on 2026-11-30. Only the spec's revision tags (`[R: …]`) are left out, step 4b is set under step 4 so that it renders as its own line, and step 1 reads "every device" where the spec reads "both devices": by deploy day gate 5b may have paired the iPhone, so the hub can hold three (the spec's §4.5 is owed the same word). `[V …]` marks what the spec verified in the code.

**Preconditions (Opus, before asking Ryan):** step 9.3's few days of ordinary use are done; Ryan has said go; `feat/mobile-p14` is merged into `feat/mobile` and `dev`; on the merged commit every suite is green INCLUDING the two tests that bind 127.0.0.1:9274 (`the_deploy_tooling_dry_run_passes`, `the_default_status_port_on_the_sync_port_is_refused_not_retried`) on a day Ryan allows that port; `scripts/sync-compat-check.sh` green (five cells) and its `--self-test` green; `scripts/sync-playground.sh check` green; the owed attended Mac checks of §8.6 done.

**Hub first (recommended):**

1. *(Ryan's Mac, attended, ~2 min)* `scripts/sync-status.sh` — expect `hub v0.2.0, protocol 1, fieldSet 5`, every device `behind 0`, `queued 0`, `live not on this hub`. `mkdir -p ~/PromptFlow-Measure`, then save `scripts/sync-status.sh --stats-raw http://100.71.221.96:9274 > ~/PromptFlow-Measure/pre-deploy.json`.
2. Start the sampler so the deploy itself is on the record: `scripts/sync-measure.sh agent install --stats http://100.71.221.96:9274 --out ~/PromptFlow-Measure/week.jsonl` (Ryan says yes to the LaunchAgent, §12 Q14-13); `launchctl print gui/$UID/com.ryandiv.promptflow-measure` shows it loaded, and a first line lands in the file within a minute. If he declines it: `nohup scripts/sync-measure.sh sample --stats … --out … &`, knowing a reboot or a logout ends it.
3. From the MAIN tree at the merged commit, with a clean `git status`: `env -u CARGO_TARGET_DIR scripts/sync-deploy.sh` (no argument) — the script builds with `cargo build --release`, which honours `CARGO_TARGET_DIR`, but ships `$REPO/target/release/promptflow-sync` [V `scripts/sync-deploy.sh` L135, L150–151], so under a builder's own target dir it would ship whatever stale binary sits there (today the Nov 28 v0.2.0 build). Expect: the release build; the shipped binary's `--check-config` against the live config answering 0 (no key was added, D14.0); "kept the replaced binary as promptflow-sync.prev"; the restart; ~30 s with no hub (the launch constraint [V the script's note]). The apps fail a cycle or two and keep their queues — the Mac's indicator may turn red for those cycles, as at every deploy. Nothing else.
4. *(after ≥ 30 s)* `scripts/sync-deploy.sh --status` (listeners on 9273 and 9274), then `scripts/sync-status.sh`: `hub v0.3.0, protocol 1, fieldSet 5` — **if it says fieldSet 6, STOP and roll back**; `liveWait 50` on the identity line; `apps ok`; the `live` line with `held 0 now` (old apps never wait); `delivery` showing the poll's figure (median ~7 s); `process` showing a few MB. FLEET's card ONLINE (its `/health` keys are unchanged; VERSION reads 0.3.0).
   - 4b. *(1 minute, before any app moves)* `scripts/sync-status.sh --probe-wait` — expect `200 changed:false` at 50.0 ± 0.5 s (§4.3.4). A 401 / 403: the Access application does not cover `/v1/wait` — fix its path (or roll back) BEFORE any app is updated; a 524, or a cut before 50 s: the edge does not pass a held response — roll back, and §8.6's edge item is answered.
5. *(the baseline day, recommended, §12 Q14-7)* leave it a day with the old apps.
6. The apps, in any order: the Mac through the `release` skill (its Keychain prompt is Ryan's); the iPad and the iPhone by device builds (unlocked by Ryan). Each, at its first cycle, names itself `waiting` on `/stats`; Settings ▸ Sync says "Live updates — On …". Keep `/Applications/PromptFlow.app.prev` through the whole week (the `release` skill suggests removing it once verified — not this time), and keep each device's previous release build for a reinstall: the occlusion observer runs whatever the switch says, so the apps' own way back is a reinstall.
7. *(5 min — also the deploy's own check)* the Mac and the iPad side by side: type on the Mac, pause, and the edit is on the iPad within ~2–3 s of the pause; the same the other way; `scripts/sync-status.sh`: `held` = the number of devices open, `woken` counting up, `p99` where step 1 had it (waits are outside the histogram), `delivery … after a wake` well under a second; Home on the iPad → its `waiting` goes to `-` within ~50 s. On a debug build only, a 524 in the client's trace would say the edge cut a hold — the release apps do not trace, so a hub `live` line whose `abandoned` grows like `waits` is the sign instead (§8.6). On the Mac, against the real hub (`scripts/sync-status.sh`'s WAIT column): ⌘H → the Mac's `waiting` reads `-` within 55 s; un-hide → `yes` within 5 s; minimise, and move to another Space, likewise. One eyeball: flipped, the switch's thumb GLIDES in the packaged Mac app — the Design System's rule is about that WebView, which qa does not run.
8. The week: the sampler runs; the devices follow §4.4.3's off / on days (Settings ▸ Sync ▸ Live updates, per device); on the last day Ryan screenshots each day of Settings ▸ Battery on the iPad and the iPhone. At the week's end, `scripts/sync-measure.sh agent remove`.
9. Gate 6: `scripts/sync-measure.sh summary ~/PromptFlow-Measure/week.jsonl --baseline-until <the baseline day>` → Opus reports (§9); keep, tune or switch off.

**Apps first (also safe):** the new apps against v0.2.0 send exactly today's requests and say "This hub doesn't offer live updates yet"; deploy the hub later as steps 1–4; every app starts waiting within one poll of the hub's return.

**Rollback, from the smallest:**

- One device: Settings ▸ Sync ▸ Live updates off — that device only polls; nothing else changes.
- Every device, hub-wide: `scripts/sync-deploy.sh --rollback` and nothing else. It swaps `.prev` (v0.2.0) back in with the config untouched (nothing was added to it), restarts, and since C4 waits up to 90 s for the rolled-back hub to answer; each live app sends at most ONE more wait (a 404 on v0.2.0, then a 600 s backoff) and sees no `liveWait` at its next cycle, then sends none; nothing else moves (`FIELD_SET`, the protocol and every request are unchanged). If it still reports failure, wait 30 s and read `scripts/sync-deploy.sh --status` before anything else.
- The apps never need rolling back for live updates' sake: against v0.2.0 they behave as the old apps.

**What Ryan does:** steps 1–7 attended (about fifteen minutes, plus the Mac's Keychain prompt, the LaunchAgent's yes and the devices' unlocks); then, for a week, each device's switch flipped on its off / on days and one set of battery screenshots on the last day; then gate 6 (five minutes).

## The measuring kit (§4.4)

The kit is built for the deploy and the week after it. The hub reports its own figures on the tokenless status surface (`/stats`, contract v1 as amended). `scripts/sync-measure.sh` samples them from Ryan's Mac over the tailnet and summarises the week. Ryan's Settings ▸ Battery screenshots tell the devices' side.

### What is measured (§4.4.1)

| Question (14.4) | Figure | Source |
|---|---|---|
| The hub's CPU on the mini | CPU % per day = Δ(`cpu_user_ms` + `cpu_system_ms`) ÷ Δwall between samples, within one `requests.since` segment | `/stats` `process` (the hub, whole process) |
| The hub's memory | resident and footprint median / max per day; peak | `/stats` `process` |
| Connections held | `held_now` / `held_peak`; waits per day by outcome | `/stats` `live` |
| How long an edit takes to reach the other device | hub→device: `delivery` p50 / p99 per day, all batches and after a wake; device→hub: the 2 s debounce + one push RTT (unchanged by Phase 14) | `/stats` `delivery` buckets (per-day windows); the e2e and sim-check latencies |
| The hub's own share of a wake | `wake` p50 / p99 | `/stats` `live` |
| Requests per device (the radio-activity proxy) | pulls / pushes / waits per device per day | `/stats` `devices[].req_*` |
| The iPad's and iPhone's energy | PromptFlow's share in Settings ▸ Battery per DAY (each day of the 10-day chart tapped), with its screen-on and background time — switch-off days against switch-on days of the SAME build | Ryan's screenshots (§4.4.3, §4.4.4) |

### `scripts/sync-measure.sh` (§4.4.2, as built)

```text
scripts/sync-measure.sh sample  --stats URL --out FILE.jsonl [--every SECS] [--once] [--count N]   (SECS ≥ 30, default 300)
scripts/sync-measure.sh agent   install --stats URL --out FILE.jsonl | remove
scripts/sync-measure.sh summary FILE.jsonl [--baseline-until YYYY-MM-DD]
```

It is read-only and tokenless. It reads `URL/health` and `URL/stats` and nothing else: no Keychain, no tunnel, no ssh. The URL is required and has no default.

- **`sample`** appends one JSON line per sample to `--out` and writes nothing else.
  - An answered sample is `{"t": <epoch s>, "health": …, "stats": …, "stats_status": <the HTTP status of /stats>}`.
  - When `/health` gives no JSON answer, the line is `{"t": …, "error": "no answer"}`, so a deploy's ~30 s without a hub shows as such.
  - By default it samples every `--every` seconds. `--once` takes one sample and exits (what the agent runs). `--count N` takes N samples and exits.
  - It refuses, with exit 2 and before anything is read: any other argument, a missing URL, a URL with credentials in it (or anything but `http(s)://host[:port]`), an `--every` under 30, and an `--out` whose directory does not exist.
- **`agent install`** writes `~/Library/LaunchAgents/com.ryandiv.promptflow-measure.plist` and loads it with `launchctl bootstrap gui/<uid>`, booting out an older copy first.
  - It is a USER agent. It runs this script's `sample --once --stats URL --out FILE` every 300 s (`StartInterval`, `RunAtLoad`), with a `PATH` naming the `jq` and `curl` it found, so a reboot, a logout or a closed terminal does not end the record.
  - launchd MISSES every interval that falls while the Mac sleeps (`launchd.plist(5)`, `StartInterval`), so a night the sampling Mac sleeps is a gap in the file. Keep it awake across midnight for the week (on AC with the lid open; on AC this Mac already does not sleep), or that night's per-device requests cannot be given to a day and the days it touches read `mixed` (below).
  - It refuses, with exit 2 and before writing anything, an `--out` outside `$HOME` and a copy of the script outside `$HOME`. Both must outlive a reboot, which empties `/tmp`, `$TMPDIR` and every scratchpad, so install from the main tree.
  - **`agent remove`** boots the agent out and deletes the plist. The samples file is kept.
- **`summary`** reads only its file, split on `"\n"` alone, because a device label may hold a U+2028. It prints per local day under the rules in the script's header. `crates/pf-sync-server/tests/measure_script.rs` pins them case by case, each case's figures derived by hand in its comments.
  - **Samples.** A sample is ANSWERED when `/stats` answered 200 with its `requests` block. A 503 `/stats` (the pinned body) counts as `stats unavailable`, and an `error` line as `no answer`. Neither gives a figure.
  - **Segments.** A change of `requests.since` (a restart) starts a new segment. Deltas are taken only between consecutive answered samples of one segment. A counter that went down inside a segment is an `error` line, and that interval gives no figure, never a negative one. The first answered sample after a restart seen in the file (its `since` between that sample and the one before) is a delta from zero at `since`, because every counter, each device's `req_*` and the process's CPU start there; so a deploy, a rollback or a crash loses none of the minutes before the next sample, and the CPU there includes the hub's startup. The file's first segment is never taken from zero.
  - **Days.** An interval belongs wholly to the local day of its MIDPOINT. One longer than twice the file's median spacing is a GAP: its deltas count, but its hours print as `gap`, not as coverage. The exception is a device's requests in a gap whose ends fall on different local days (the sampling Mac asleep overnight): they print on their own `gap FROM → TO` line under the segments and are given to no day, and every day the gap touches reads `mixed` for each device whose counters moved in it. Otherwise an evening's live use would land on the next, switched-off day.
  - **Figures per day:**
    - samples, coverage and gap;
    - the hub's CPU %, as Σ Δ(`cpu_user_ms` + `cpu_system_ms`) ÷ Σ Δwall, to two decimals;
    - resident and footprint median and max, and open files max;
    - requests by kind, waits by outcome, and `held_peak` max: the hub's gauge since its start, not the day's own peak (a day after a busy one shows the old peak), so the line says `(since the hub's start)`;
    - wake, delivery and after-a-wake p50 / p99 from the day's SUMMED BUCKET DELTAS, never from the cumulative buckets. Each percentile is the ceiling of the bucket holding the ⌈p·n⌉-th observation, as the hub reads its own, in ms. Every bucket ceiling above 120 000 ms is read as the ONE overflow bucket, because the hub reports that bucket at the slowest observation so far, which moves between samples. It prints as `>120000 ms`;
    - per device, its pulls, pushes and waits. The device-day reads `mixed` when a cross-midnight gap holds some of its requests, else `live` when its waits grew, `idle` when it made no request at all, and `off` otherwise. So switch-off and switch-on days are told apart from the hub's own counts, with nothing for Ryan to log.
  - **Shapes.** A hub before 0.3.0 has no `live`, `delivery`, `process` or `req_*`, and those figures print `-`.
  - **`--baseline-until DATE`** adds a closing table. It sets the days through DATE against the days after it, for the hub's CPU %, memory, delivery p50 / p99 (all, and after a wake) and each device's pulls / pushes / waits a day. Then, per device over every day, it sets its `off` days against its `live` days and counts its `mixed` ones. Per-device means are over the device's `off` and `live` days only, never an idle or a mixed one.

The playground's `check` runs the sampler against its own hub, whatever its version (its step (2), §4.6.1). It takes two samples 30 s apart around the live step, and its summary must read the hub as the caller stated. Against a hub that offers live updates, with a driver that has `live-run`, a day block of that summary reads like this:

```text
day 2026-11-30
  samples      2 · coverage 0.0 h
  hub          cpu 0.03 % · resident median 11.9 MB, max 11.9 MB · footprint median 4.1 MB, max 4.2 MB · open files max 16
  requests     5: 3 pulls, 1 pushes, 0 5xx, 0 refused
  waits        2: 1 woken, 0 at once, 0 quiet, 0 superseded, 1 gone, 0 refused, 0 closed · held peak 1 (since the hub's start)
  wake         p50 1 ms, p99 1 ms
  delivery     3 batches: p50 342 ms, p99 419 ms · after a wake 1: p50 1 ms, p99 1 ms
  device       Playground A [3ad427d2] off: 1 pulls, 1 pushes, 0 waits
  device       Playground B [dcfdd0c3] live: 2 pulls, 0 pushes, 2 waits
```

### The baseline (§4.4.3)

Two baselines, because the hub's figures and the devices' battery need different ones. **The hub's:** hub first, then a polling-only day on the new instrumentation with the OLD apps (§4.5 step 5) — right for the hub, since an old app sends exactly what a new one sends with its switch off (§5). **The devices':** the NEW build on each device with its switch OFF for at least two days and ON for at least two, alternating where Ryan can (off, on, off, on, then on), so the comparison is one build against itself and nothing of Phases 10–13 lands in "live's cost"; the summary tells the days apart from each device's own `req_waits` (§4.4.2). On the last day Ryan taps each day of Settings ▸ Battery's 10-day chart and screenshots that day's per-app list with PromptFlow's screen-on and background time. If he prefers fewer flips, one off day and the rest on is the floor — and the report says how thin that is. As built: flip each device's switch at the END of the day before (after its last use, before midnight), so every calendar day runs under one setting, as iOS's Battery chart counts per calendar day; and keep the sampling Mac awake across midnight, since a night it sleeps shows as a `gap` line and `mixed` days.

### The energy story, told as it is (§4.4.4)

- **What cannot be measured with the tools allowed:** true energy per feature. Xcode's energy gauge and Instruments need an attached debugger (forbidden: Developer Mode is off and an attach wedges the simulator launches [V project memory]); Xcode Organizer's energy reports need TestFlight or App Store users [I]; MetricKit gives daily CPU, network bytes and run time but no energy figure, only on a real device, and would need a new Objective-C subscriber and a way off the device [V web, `read-test-measure.md` §6.3]. None is built.
- **What is measured:** (1) PromptFlow's share of the battery in Settings ▸ Battery on the iPad and the iPhone, over 24 hours and 10 days, with its screen-on time — real energy as iOS measures it, coarse and confounded by how much he used the app, so compared per hour on screen, baseline against live; (2) each device's requests per day on the hub (`req_*`): an open, idle device makes 240 polls an hour today, and live adds ≈ 72 waits an hour on top (+30 %), each a small request through Cloudflare; a remote change costs one wake plus the pull a poll would have made anyway. What the count is NOT is a measure of radio work: ureq's pool drops a connection idle for 15 s [V `read-clients.md` §1.3] and the poll fires 15 s after a cycle ENDS, so an idle poll likely pays a fresh TCP + TLS handshake each time [I], while a wait re-arms on the connection its answer just freed [V P-A] — so the count likely OVERSTATES live's radio cost against the poll's; read it as an upper-bound proxy.
- **What to expect, honestly:** while the app is open the screen dominates its energy and the poll already wakes the radio every 15 s; live adds requests but no new kind of activity, and nothing RUNS while the app is closed (no `UIBackgroundModes` [V]) — but a wait in flight at a backgrounding is still answered by the hub at its deadline, up to 50 s later, which on cellular is a downlink packet to a radio that may have gone idle (Apple's TN2277 advises cancelling such long-polls when going to the background); §12 Q14-11 has a cheap way if the week's battery share moves. The figure to read at gate 6 is whether PromptFlow's battery share per screen-on hour moved beyond day-to-day noise. If it did, the cheapest tune is D14.19's relaxed poll while live is healthy (≈ −45 % requests), which makes live CHEAPER than today's polling alone.

### Request-rate arithmetic, one open and idle device (§4.4.5)

| Configuration | Requests an hour | vs today |
|---|---|---|
| Today (poll 15 s) | 240 changes | — |
| Live, poll unchanged (this build) | 240 + 72 waits = 312 | +30 % |
| Live, 25 s holds (rejected, D14.3) | 240 + 144 = 384 | +60 % |
| Live, poll relaxed to 60 s while healthy (the tune, D14.19) | 60 + 72 = 132 | −45 % |

## Gate 6 (§9)

With the Mac and the iPad side by side, an edit on one appears on the other within a second or two, measured from the moment the editing device pushes. That push lands 2 s after its typing pauses, so in the hand it reads as "about two to three seconds after I stop typing".

From `scripts/sync-measure.sh summary ~/PromptFlow-Measure/week.jsonl --baseline-until <the baseline day>`, Opus reports:

- the hub's CPU % and memory per day against the baseline;
- delivery p50 / p99 against the baseline, all batches and after a wake;
- waits per day by outcome, and the held peak (the hub's since its start, read on the day it rose);
- requests per device per day, live against baseline;
- PromptFlow's battery share per screen-on hour on the iPad and the iPhone, from Ryan's screenshots, each device's switch-off days against its switch-on days of the same build;
- anything odd: immediate answers, abandoned or refused waits, 5xx.

Ryan then keeps it, tunes it (D14.19's relaxed poll, or a shorter hold) or switches it off (`--rollback`, or the per-device switch).
