//! The scenario matrix (§7.1 of the development plan) — the project's main correctness
//! instrument, built before any real client was wired.
//!
//! Each test drives the REAL axum router in-process against a temp database, through
//! two fake devices that keep their own replicas and merge with the same
//! `promptflow-core` code the shipping clients use. Anything that passes here is a
//! property of the protocol, not of one client's implementation.

mod harness;

use harness::{Device, Hub};
use promptflow_core::merge::MAX_FUTURE_SKEW_MS;
use promptflow_core::model::now_ms;
use promptflow_core::wire::{Current, Outcome, PushRequest, Reason, WireOp, PROTOCOL_VERSION};
use std::time::Duration;
use tokio::time::Instant;
use uuid::Uuid;

/// T1 — pull-then-push echo divergence. A edits X and pushes; B has an OLDER unpushed
/// edit to the same node. B's pull must not clobber its own newer local text, and after
/// B pushes both replicas read B's text.
#[tokio::test]
async fn t1_a_pull_never_clobbers_a_newer_local_edit() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let x = a.create("original");
    a.sync(&hub).await;
    b.sync(&hub).await;
    assert_eq!(b.text(x), "original");

    // A edits and pushes; B edits LATER but has not pushed yet.
    a.edit_text(x, "from A", 1_000);
    a.sync(&hub).await;
    b.edit_text(x, "from B", 2_000);

    // B pulls A's older edit — its own newer text must survive the merge.
    b.pull(&hub).await;
    assert_eq!(b.text(x), "from B", "a pull must not undo a newer local edit");

    b.sync(&hub).await;
    a.sync(&hub).await;
    assert_eq!(a.text(x), "from B");
    assert_eq!(hub.node(x).await.unwrap().text, "from B");
}

/// T2 — repair visibility. A moves X under P while offline; B deletes P's subtree; A
/// pushes afterwards. The hub reparents X to the root as a `"server"` op, and A — whose
/// pull filters out its OWN ops — must still receive it.
#[tokio::test]
async fn t2_a_server_repair_reaches_the_device_that_caused_it() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let p = a.create("parent");
    let x = a.create("child");
    a.sync(&hub).await;
    b.sync(&hub).await;

    // B deletes P (and X with it) at t=5000.
    b.delete_subtree(p, 5_000);
    b.sync(&hub).await;

    // A, offline, moved X under P at t=6000 — after the delete in wall-clock terms, so
    // the resurrect test passes and the repair is what is left to do.
    a.move_under(x, Some(p), 6_000);
    let results = a.push(&hub).await;
    let r = results.iter().find(|r| r.id == x).unwrap();
    assert_eq!(r.outcome, Outcome::Partial, "accepted, then repaired");
    match r.current.as_ref().unwrap() {
        Current::Node(n) => assert_eq!(n.parent, None, "X was reparented to the root"),
        _ => panic!("expected the repaired node"),
    }

    // The repair is filed under `"server"`, so A's own pull still sees it...
    a.pull(&hub).await;
    assert_eq!(a.parent_of(x), None);
    // ...and so does B, which never knew X came back.
    b.sync(&hub).await;
    assert_eq!(b.parent_of(x), None);
    assert_eq!(b.text(x), "child");
}

/// T3 — a delete cascades to children the deleting device never knew about. A creates C
/// under P and pushes; B (which has not pulled) deletes P. B must learn C died.
#[tokio::test]
async fn t3_a_delete_cascades_to_unknown_children() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let p = a.create("parent");
    a.sync(&hub).await;
    b.sync(&hub).await;

    // A adds a child B has never seen.
    let c = a.create_child("new child", p, 3_000);
    a.sync(&hub).await;

    // B deletes P from its own (stale) replica — it can only name P.
    b.delete_subtree(p, 4_000);
    let results = b.push(&hub).await;
    assert_eq!(results.len(), 1, "B could only name the node it knew about");
    assert_eq!(results[0].outcome, Outcome::Applied);

    // The cascade tombstone for C is a `"server"` op, which is exactly what makes it
    // reach B (whose pull filters out B's own ops).
    b.pull(&hub).await;
    assert!(b.get(c).is_none(), "B must learn the cascade killed C");
    a.sync(&hub).await;
    assert!(a.get(c).is_none());
    assert!(a.get(p).is_none());
}

/// T4 — the bootstrap gate. A fresh device with local state of its own must NOT push
/// until it has adopted the hub's outline, and the adopt must leave nothing pending: a
/// journal carried through the wipe would push thousands of junk tombstones on the very
/// first cycle and trip the mass-delete tripwire.
#[tokio::test]
async fn t4_a_device_cannot_push_before_it_has_adopted_hub_state() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    mac.create("the real outline");
    mac.sync(&hub).await;

    let mut ipad = Device::new("ipad");
    ipad.bootstrapped = false;
    // Stale local data, plus deletes the user made before ever configuring sync.
    let stale: Vec<Uuid> = (0..3).map(|i| ipad.create(&format!("stale {i}"))).collect();
    ipad.delete_subtree(stale[0], 1_000);
    assert!(!ipad.journal_is_empty());

    let refused = ipad.push(&hub).await;
    assert!(refused.is_empty(), "an un-bootstrapped device must refuse to push");
    assert_eq!(hub.live_count().await, 1, "and nothing of its state reached the hub");
    assert!(!ipad.outbox_is_empty(), "the refusal consumed nothing");

    ipad.bootstrap(&hub).await;
    assert!(ipad.bootstrapped);
    assert!(ipad.outbox_is_empty(), "the wipe must not leave junk tombstones");
    assert!(ipad.journal_is_empty());
    assert_eq!(ipad.live_count(), 1);

    // Normal syncing from here.
    let fresh = ipad.create("typed on the iPad");
    ipad.sync(&hub).await;
    mac.sync(&hub).await;
    assert_eq!(mac.text(fresh), "typed on the iPad");
}

/// T5 — a delete that loses to a newer edit repairs the DELETING device from the push
/// response alone, with no pull in between.
#[tokio::test]
async fn t5_a_losing_delete_reconverges_from_the_response() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let x = a.create("keep me");
    a.sync(&hub).await;
    b.sync(&hub).await;

    a.edit_text(x, "edited later", 9_000);
    a.sync(&hub).await;

    b.delete_subtree(x, 5_000);
    let results = b.push(&hub).await;
    assert_eq!(results[0].outcome, Outcome::Rejected);
    assert_eq!(results[0].reason, Some(Reason::Stale));

    // No pull — the response alone puts the node back on B.
    assert_eq!(b.text(x), "edited later");
    assert!(b.journal_is_empty(), "the delete must leave the journal");
}

/// T6 — an identical full-state re-push costs nothing: no oplog entries, no sequence
/// movement, and every op reported as `applied`.
#[tokio::test]
async fn t6_an_identical_repush_is_free() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    for i in 0..5 {
        a.create(&format!("node {i}"));
    }
    a.sync(&hub).await;
    let seq_after_first = hub.latest_seq().await;

    // Push the SAME live state again, the way the iPad client does every cycle.
    let results = a.push_full_state(&hub).await;
    assert_eq!(results.len(), 5);
    assert!(results.iter().all(|r| r.outcome == Outcome::Applied));
    assert!(results.iter().all(|r| r.current.is_none()));
    assert_eq!(
        hub.latest_seq().await,
        seq_after_first,
        "a no-op push must not burn a sequence, or every cycle would flood the log"
    );
}

/// T7 — a renumber (structure clock) and typing (content clock) on the same rows both
/// survive. This is the whole reason the clocks are split.
#[tokio::test]
async fn t7_a_renumber_and_typing_both_survive() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let one = a.create("one");
    let two = a.create("two");
    a.sync(&hub).await;
    b.sync(&hub).await;

    // A renumbers the sibling list (structure only).
    a.set_position(one, 4096, 3_000);
    a.set_position(two, 8192, 3_000);
    // B types into both (content only), slightly later.
    b.edit_text(one, "ONE typed on B", 4_000);
    b.edit_text(two, "TWO typed on B", 4_000);

    a.sync(&hub).await;
    b.sync(&hub).await;
    a.sync(&hub).await;

    for (id, text, pos) in [(one, "ONE typed on B", 4096), (two, "TWO typed on B", 8192)] {
        let n = hub.node(id).await.unwrap();
        assert_eq!(n.text, text, "B's typing must survive A's renumber");
        assert_eq!(n.position, pos, "A's positions must survive B's typing");
        assert_eq!(a.text(id), text);
        assert_eq!(b.position_of(id), pos);
    }
}

/// T8 — undo restamps, so an undone edit propagates and wins. The negative half matters
/// as much: WITHOUT the restamp the same sequence loses, which is what "undo un-undoes
/// itself" means.
#[tokio::test]
async fn t8_an_undo_only_propagates_because_it_restamps() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let x = a.create("original");
    a.sync(&hub).await;
    b.sync(&hub).await;

    // B types at t=5000 and pushes.
    b.edit_text(x, "typed on B", 5_000);
    b.sync(&hub).await;
    a.sync(&hub).await;
    assert_eq!(a.text(x), "typed on B");

    // A undoes back to "original". The restored image carries PRE-EDIT content, so its
    // clock is what decides whether the undo means anything.
    a.edit_text(x, "original", 9_000); // restamped, as the store now does
    a.sync(&hub).await;
    assert_eq!(hub.node(x).await.unwrap().text, "original");

    // The counter-case: the same restore carrying its ORIGINAL clock loses outright.
    let mut c = Device::new("third");
    c.sync(&hub).await;
    c.edit_text(x, "un-restamped undo", 1); // a pre-edit clock
    let results = c.push(&hub).await;
    assert_eq!(
        results[0].outcome,
        Outcome::Rejected,
        "an un-restamped undo silently loses — this is the bug the restamp prevents"
    );
    assert_eq!(hub.node(x).await.unwrap().text, "original");
}

/// T9 — style ranges the pushing client cannot even render survive a round trip. The
/// iPad paints bold only, so italic/underline must ride through it opaquely.
#[tokio::test]
async fn t9_style_ranges_round_trip_through_a_client_that_cannot_paint_them() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let mut ipad = Device::new("ipad");

    let x = mac.create("bold italic under");
    mac.set_styles(x, vec![0, 4], vec![5, 6], vec![12, 5], 1_000);
    mac.sync(&hub).await;
    ipad.sync(&hub).await;

    // The iPad edits the TEXT. Its splice adjuster shifts every array; nothing is
    // dropped just because the app has no UI for it.
    ipad.splice_text(x, 0, 0, "XX", 2_000);
    ipad.sync(&hub).await;
    mac.sync(&hub).await;

    let n = hub.node(x).await.unwrap();
    assert_eq!(n.text, "XXbold italic under");
    assert_eq!(n.bold_ranges, vec![2, 4]);
    assert_eq!(n.italic_ranges, vec![7, 6], "italic survived a bold-only client");
    assert_eq!(n.underline_ranges, vec![14, 5]);
    assert_eq!(mac.get(x).unwrap().italic_ranges, vec![7, 6]);
}

/// T10 — one broken clock does not poison a batch.
#[tokio::test]
async fn t10_a_skewed_clock_is_rejected_per_op() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");

    let sane = a.create("sane");
    let broken = a.create("broken");
    a.set_clock(broken, now_ms() + MAX_FUTURE_SKEW_MS + 3_600_000);

    let results = a.push(&hub).await;
    let sane_r = results.iter().find(|r| r.id == sane).unwrap();
    let broken_r = results.iter().find(|r| r.id == broken).unwrap();
    assert_eq!(sane_r.outcome, Outcome::Applied);
    assert_eq!(broken_r.outcome, Outcome::Rejected);
    assert_eq!(broken_r.reason, Some(Reason::ClockSkew));
    assert!(hub.node(sane).await.is_some());
    assert!(hub.node(broken).await.is_none());
}

/// T11 — the crash seams. A push replayed after an unacknowledged response is a no-op;
/// a pull re-applied because the cursor never advanced is idempotent.
#[tokio::test]
async fn t11_replayed_pushes_and_pulls_are_idempotent() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let x = a.create("state");
    a.sync(&hub).await;
    let seq = hub.latest_seq().await;

    // The response never reached A, so A pushes the same outbox again.
    a.push_full_state(&hub).await;
    assert_eq!(hub.latest_seq().await, seq, "the replay changed nothing");

    // B pulls but crashes before advancing its cursor, then pulls the same range again.
    b.pull(&hub).await;
    let before = b.snapshot_texts();
    b.cursor = 0;
    b.pull(&hub).await;
    assert_eq!(b.snapshot_texts(), before, "re-applying a pull is idempotent");
    assert_eq!(b.text(x), "state");
}

/// T12 — an exact clock tie is hub-authoritative, and BOTH arrival orders converge to
/// the same replica everywhere.
#[tokio::test]
async fn t12_ties_converge_under_either_arrival_order() {
    for (first, second) in [("mac", "ipad"), ("ipad", "mac")] {
        let hub = Hub::new().await;
        let mut seed = Device::new("seed");
        let x = seed.create("seed");
        seed.sync(&hub).await;

        let mut a = Device::new(first);
        let mut b = Device::new(second);
        a.sync(&hub).await;
        b.sync(&hub).await;

        // Same clock, different bytes.
        a.edit_text(x, &format!("{first} wins?"), 7_000);
        b.edit_text(x, &format!("{second} wins?"), 7_000);

        a.sync(&hub).await;
        let results = b.push(&hub).await;
        assert_eq!(results[0].outcome, Outcome::Rejected);
        assert_eq!(results[0].reason, Some(Reason::Tie));

        // The loser adopts `current` from the response alone; both replicas and the hub
        // now read the same thing, whichever device pushed first.
        let winner = format!("{first} wins?");
        assert_eq!(b.text(x), winner);
        assert_eq!(a.text(x), winner);
        assert_eq!(hub.node(x).await.unwrap().text, winner);
    }
}

/// T13 — two devices move each other's node under the other. Whichever push lands
/// second has its structure group rejected wholesale, and both replicas end acyclic.
#[tokio::test]
async fn t13_a_mutual_move_converges_acyclic() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let n1 = a.create("one");
    let n2 = a.create("two");
    a.sync(&hub).await;
    b.sync(&hub).await;

    a.move_under(n1, Some(n2), 3_000);
    b.move_under(n2, Some(n1), 3_500);

    a.sync(&hub).await;
    let results = b.push(&hub).await;
    assert_eq!(results[0].outcome, Outcome::Rejected);
    assert_eq!(results[0].reason, Some(Reason::Invalid));

    b.pull(&hub).await;
    a.sync(&hub).await;
    for dev in [&a, &b] {
        assert!(!dev.has_cycle(), "a replica must never hold a parent loop");
    }
    assert_eq!(hub.node(n1).await.unwrap().parent, Some(n2));
    assert_eq!(hub.node(n2).await.unwrap().parent, None);
    // Acyclic is not the same as CONVERGED, and the difference is the whole bug: the
    // losing device has to be able to ADOPT the rejection. Every other losing group comes
    // back at a clock at least as new as the pusher's, so its own `>=` takes it; a cycle
    // rejection returning the stored clock would be strictly older than the move being
    // rejected, and B would keep its own parent forever while the hub said otherwise.
    for dev in [&a, &b] {
        assert_eq!(dev.parent_of(n1), Some(n2), "{}: n1 agrees with the hub", dev.id);
        assert_eq!(dev.parent_of(n2), None, "{}: n2 agrees with the hub", dev.id);
    }
}

/// The batch-ordering guarantee, which is not a nicety: tree validation repairs a node
/// whose parent it cannot find by moving it to the ROOT, and every client's batch order is
/// arbitrary with respect to the tree. A nested outline pushed child-first would arrive
/// flat — on the hub AND, because the repair does not move the structure clock, on the
/// device that sent it.
#[tokio::test]
async fn a_batch_that_names_a_child_before_its_parent_still_nests() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");

    // Three levels, pushed in the WORST possible order.
    let grandparent = a.create("grandparent");
    let parent = a.create_child("parent", grandparent, 2_000);
    let child = a.create_child("child", parent, 2_000);
    a.reverse_outbox();

    a.push(&hub).await;
    assert_eq!(hub.node(child).await.unwrap().parent, Some(parent));
    assert_eq!(hub.node(parent).await.unwrap().parent, Some(grandparent));
    assert_eq!(hub.node(grandparent).await.unwrap().parent, None);

    // And the sender is not flattened by the repairs it would otherwise get back.
    assert_eq!(a.parent_of(child), Some(parent));
    assert_eq!(a.parent_of(parent), Some(grandparent));

    // A device bootstrapping from the snapshot gets it nested too — it applies in one
    // pass and nothing ever re-queues a node it adopted from there.
    let mut b = Device::new("ipad");
    b.bootstrap(&hub).await;
    assert_eq!(b.parent_of(child), Some(parent));
    assert_eq!(b.parent_of(parent), Some(grandparent));
}

/// A cascade stamps the PARENT's `deletedAt` onto children whose clocks the hub never
/// compared against. A child edited after the delete was made must not be tombstoned by
/// it: every client would refuse that tombstone through its own merge, leaving the node
/// dead on the hub and alive on the devices under a parent that no longer exists —
/// invisible in the outline and unreachable by any later op.
#[tokio::test]
async fn a_cascade_never_kills_a_child_that_outlived_the_delete() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let p = a.create("parent");
    let c = a.create_child("child", p, 1_000);
    a.sync(&hub).await;
    b.sync(&hub).await;

    // B deletes the parent at 5000, offline. A keeps working on the child afterwards.
    b.delete_subtree(p, 5_000);
    a.edit_text(c, "still being written at 9000", 9_000);
    a.sync(&hub).await;

    let results = b.push(&hub).await;
    // The explicit delete of the child loses on its own merits...
    let child_result = results.iter().find(|r| r.id == c).unwrap();
    assert_eq!(child_result.outcome, Outcome::Rejected);
    assert_eq!(child_result.reason, Some(Reason::Stale));
    // ...and the parent's cascade must NOT go behind its back and kill it anyway.
    let stored = hub.node(c).await.expect("the child outlived the delete");
    assert_eq!(stored.text, "still being written at 9000");
    assert_eq!(stored.parent, None, "and it was re-rooted, not left under a corpse");

    b.pull(&hub).await;
    a.sync(&hub).await;
    for dev in [&a, &b] {
        assert_eq!(
            dev.text(c),
            "still being written at 9000",
            "{}: every replica agrees the child is alive",
            dev.id
        );
        assert_eq!(dev.parent_of(c), None, "{}: and reachable from the root", dev.id);
    }
}

/// T15 — the mass-delete tripwire refuses the batch outright, and the confirm header
/// (an explicit user action, never automatic) lets exactly that batch through.
#[tokio::test]
async fn t15_the_mass_delete_tripwire_needs_an_explicit_confirmation() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let ids: Vec<Uuid> = (0..60).map(|i| a.create(&format!("node {i}"))).collect();
    a.sync(&hub).await;

    for id in &ids {
        a.delete_subtree(*id, now_ms());
    }
    let refused = a.try_push(&hub, false).await;
    assert_eq!(refused.status, 428);
    assert_eq!(
        hub.live_count().await,
        60,
        "a refused batch must leave no trace at all"
    );
    assert!(!a.journal_is_empty(), "the deletes stay pending");

    let confirmed = a.try_push(&hub, true).await;
    assert_eq!(confirmed.status, 200);
    assert_eq!(hub.live_count().await, 0);
}

/// T16 — first-configuration seeding. A store with N live nodes and no cursor enqueues
/// all N, and the hub holds N after one cycle. Without it the outbox would only ever
/// carry post-configuration edits and the hub would start empty forever.
#[tokio::test]
async fn t16_first_configuration_seeds_the_hub_from_an_existing_store() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    // An outline that existed long before sync was configured: nothing is queued.
    for i in 0..25 {
        mac.create_quietly(&format!("existing {i}"));
    }
    assert!(mac.outbox_is_empty(), "ordinary edits queue; a pre-existing store does not");

    mac.enqueue_everything();
    mac.sync(&hub).await;
    assert_eq!(hub.live_count().await, 25);

    let mut ipad = Device::new("ipad");
    ipad.bootstrap(&hub).await;
    assert_eq!(ipad.live_count(), 25);
}

/// T17 — a push where EVERY op is rejected still empties the outbox and leaves the next
/// cycle with nothing to send. Without that, a losing device re-pushes the same batch
/// forever.
#[tokio::test]
async fn t17_a_wholly_rejected_push_does_not_loop() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");

    let x = a.create("shared");
    let y = a.create("also shared");
    a.sync(&hub).await;
    b.sync(&hub).await;

    // A wins both nodes decisively.
    a.edit_text(x, "A's x", 9_000);
    a.edit_text(y, "A's y", 9_000);
    a.sync(&hub).await;

    // B pushes older edits to both — everything loses.
    b.edit_text(x, "B's x", 1_000);
    b.edit_text(y, "B's y", 1_000);
    let results = b.push(&hub).await;
    assert!(results.iter().all(|r| r.outcome == Outcome::Rejected));
    assert!(b.outbox_is_empty(), "every named op leaves the outbox, whatever the outcome");
    assert_eq!(b.text(x), "A's x", "and `current` repaired the replica");
    assert_eq!(b.text(y), "A's y");

    let seq = hub.latest_seq().await;
    b.sync(&hub).await;
    assert_eq!(hub.latest_seq().await, seq, "the next cycle pushes nothing");
}

/// T18 — an import (`replace_all`) propagates as deletes for everything replaced plus
/// upserts for everything imported, and a second device converges on the new document.
#[tokio::test]
async fn t18_an_import_propagates_as_deletes_plus_upserts() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let mut ipad = Device::new("ipad");

    let old: Vec<Uuid> = (0..5).map(|i| mac.create(&format!("old {i}"))).collect();
    mac.sync(&hub).await;
    ipad.sync(&hub).await;
    assert_eq!(ipad.live_count(), 5);

    // `replace_all` while sync is configured: the user chose to replace the document.
    let imported = mac.replace_all(&["imported A", "imported B", "imported C"]);
    // Enough deletes to matter but under the 50-node floor, so the tripwire stays out
    // of the way — the confirm affordance has its own test (T15).
    mac.sync(&hub).await;

    ipad.sync(&hub).await;
    assert_eq!(ipad.live_count(), 3);
    for id in &old {
        assert!(ipad.get(*id).is_none(), "a replaced node must die everywhere");
    }
    for id in &imported {
        assert!(ipad.get(*id).is_some());
    }
}

/// The 410 path: a cursor the log can no longer serve sends the client back to
/// `/v1/snapshot`. Compaction is a v1 non-goal, so the reachable case is a hub restored
/// from a backup — a cursor from the FUTURE.
#[tokio::test]
async fn a_cursor_the_log_cannot_serve_sends_the_client_to_the_snapshot() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.create("something");
    a.sync(&hub).await;

    let gone = hub.raw_changes(9_999, "ipad").await;
    assert_eq!(gone.status, 410);

    // And the recovery path actually recovers.
    let mut b = Device::new("ipad");
    b.cursor = 9_999;
    b.sync(&hub).await;
    assert_eq!(b.live_count(), 1);
}

/// Auth is not optional, and a probe cannot tell which gate it failed — on every route,
/// the live-update wait (Phase 14) included: checked once, at arrival, as for every route.
#[tokio::test]
async fn w14_every_endpoint_needs_both_credentials() {
    let hub = Hub::new().await;
    assert_eq!(hub.raw_health(None).await.status, 401, "no bearer at all");
    assert_eq!(
        hub.raw_health(Some("wrong-token")).await.status,
        401,
        "a wrong bearer is indistinguishable from a missing one"
    );
    assert_eq!(hub.raw_health(Some(harness::BEARER)).await.status, 200);
    assert_eq!(hub.raw_wait_bearer(None).await.status, 401, "a wait with no bearer");
    assert_eq!(hub.raw_wait_bearer(Some("wrong-token")).await.status, 401, "a wait with a wrong bearer");
    let ok = hub.raw_wait_bearer(Some(harness::BEARER)).await;
    assert_eq!((ok.status, ok.json["changed"].as_bool()), (200, Some(true)), "a cursor below zero rings at once");
    assert_eq!(hub.live().waits, 1, "a refused wait never entered a hold");
}

/// A protocol-version mismatch is a hard 400, not a best-effort merge.
#[tokio::test]
async fn a_future_protocol_version_is_refused() {
    let hub = Hub::new().await;
    let body = serde_json::json!({
        "protocolVersion": 2,
        "deviceId": "mac",
        "ops": []
    });
    assert_eq!(hub.raw_push(&body, false).await.status, 400);
}

/// The reserved device id cannot be claimed by a real device — it is what makes a
/// repair reach the device that caused it.
#[tokio::test]
async fn the_server_device_id_is_reserved() {
    let hub = Hub::new().await;
    let body = serde_json::json!({
        "protocolVersion": 1,
        "deviceId": "server",
        "ops": []
    });
    assert_eq!(hub.raw_push(&body, false).await.status, 400);
    assert_eq!(hub.raw_changes(0, "server").await.status, 400);
}

/// `/v1/snapshot` must read state and `latestSeq` at ONE instant: a client that
/// bootstraps from a torn read skips every op that landed between the two halves, and
/// nothing ever tells it.
#[tokio::test]
async fn a_snapshot_and_its_sequence_come_from_one_instant() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    for i in 0..40 {
        a.create(&format!("n{i}"));
    }
    a.sync(&hub).await;

    let snap = hub.raw_snapshot().await;
    let nodes = snap.json["nodes"].as_array().unwrap().len();
    let latest = snap.json["latestSeq"].as_i64().unwrap();
    assert_eq!(nodes, 40);
    assert_eq!(latest, hub.latest_seq().await);

    // Everything the snapshot holds was written at or before `latestSeq`, so a client
    // that starts pulling from there misses nothing.
    let after = hub.raw_changes(latest, "ipad").await;
    assert_eq!(after.json["ops"].as_array().unwrap().len(), 0);
}

/// A node whose parent is missing from the hub entirely (a client pushed a child before
/// its parent) is repaired to the root rather than becoming invisible.
#[tokio::test]
async fn an_orphan_lands_at_the_root_rather_than_vanishing() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let ghost = Uuid::new_v4();
    let child = a.create("orphan");
    a.move_under(child, Some(ghost), 2_000);

    let results = a.push(&hub).await;
    assert_eq!(results[0].outcome, Outcome::Partial);
    let stored = hub.node(child).await.unwrap();
    assert_eq!(stored.parent, None);
    assert_eq!(stored.text, "orphan", "the content is not collateral damage");
}

/// Two orphans repaired in ONE push must not collide on a position — the tree lookup
/// reads through the same transaction it is writing in.
#[tokio::test]
async fn two_repairs_in_one_push_get_distinct_positions() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let ghost = Uuid::new_v4();
    let one = a.create("orphan one");
    let two = a.create("orphan two");
    a.move_under(one, Some(ghost), 2_000);
    a.move_under(two, Some(ghost), 2_000);

    a.push(&hub).await;
    let p1 = hub.node(one).await.unwrap().position;
    let p2 = hub.node(two).await.unwrap().position;
    assert_ne!(p1, p2, "a second repair must see the first one's position");
}

/// Health reports what an operator actually needs: how far the log has run, how much is
/// live, and when each device last spoke.
#[tokio::test]
async fn health_reports_per_device_progress() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    a.create("one");
    a.sync(&hub).await;
    b.sync(&hub).await;
    b.delete_subtree(a.first_id(), now_ms());
    b.sync(&hub).await;

    let h = hub.raw_health(Some(harness::BEARER)).await;
    assert_eq!(h.json["liveNodes"], 0);
    assert_eq!(h.json["tombstones"], 1);
    let devices = h.json["perDevice"].as_array().unwrap();
    assert_eq!(devices.len(), 2);
    for d in devices {
        assert!(d["lastPullSeq"].as_i64().is_some());
    }
}

/// A resurrect brings back the NODE, not the subtree — a deliberate, documented
/// semantics choice that must not quietly drift.
#[tokio::test]
async fn a_resurrect_does_not_bring_back_the_subtree() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let p = a.create("parent");
    let kid = a.create_child("child", p, 1_000);
    a.sync(&hub).await;

    let mut b = Device::new("ipad");
    b.sync(&hub).await;
    b.delete_subtree(p, 5_000);
    b.sync(&hub).await;

    // A revives only P.
    a.edit_text(p, "back from the dead", 9_000);
    a.push(&hub).await;

    assert!(hub.node(p).await.is_some());
    assert!(
        hub.node(kid).await.is_none(),
        "resurrect brings back the node, not its subtree"
    );
}

/// 2026-08-12, hole (1): the tripwire counted OPS, but one delete naming a unit root
/// kills its whole live subtree — 211 ops took 340 nodes and the count never saw the
/// cascades. The doomed set now follows every live target down.
#[tokio::test]
async fn the_tripwire_weighs_cascades_not_ops() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let parent = a.create("unit root");
    for i in 0..60 {
        a.create_child(&format!("child {i}"), parent, now_ms());
    }
    a.sync(&hub).await;
    assert_eq!(hub.live_count().await, 61);
    std::thread::sleep(std::time::Duration::from_millis(2));

    let one_op = |at: i64| {
        serde_json::to_value(promptflow_core::wire::PushRequest {
            protocol_version: promptflow_core::wire::PROTOCOL_VERSION,
            device_id: a.id.clone(),
            ops: vec![promptflow_core::wire::WireOp::Delete {
                id: parent,
                deleted_at: at,
            }],
            template_ops: vec![],
        })
        .unwrap()
    };
    let refused = hub.raw_push(&one_op(now_ms()), false).await;
    assert_eq!(refused.status, 428, "one op, sixty-one victims: {:?}", refused.json);
    assert_eq!(hub.live_count().await, 61, "a refused batch leaves no trace");

    let confirmed = hub.raw_push(&one_op(now_ms()), true).await;
    assert_eq!(confirmed.status, 200);
    assert_eq!(hub.live_count().await, 0);
}

/// Phase 8 (D8.17): a 428 names what the held push would KILL — `kills`, cascades included,
/// exactly the device's `held_deletes` on the status surface — beside `deletes` (which also
/// counts the device's recent kills it was weighed with) and `threshold`.
#[tokio::test]
async fn a_held_push_names_its_kills_cascades_included_equal_to_held_deletes() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let parent = a.create("unit root");
    for i in 0..60 {
        a.create_child(&format!("child {i}"), parent, now_ms());
    }
    let loose: Vec<Uuid> = (0..30).map(|i| a.create(&format!("loose {i}"))).collect();
    a.sync(&hub).await;
    assert_eq!(hub.live_count().await, 91);
    std::thread::sleep(std::time::Duration::from_millis(2));
    // Thirty deletes the hub lets through (under the bar)…
    let push = |ops: Vec<promptflow_core::wire::WireOp>| {
        serde_json::to_value(promptflow_core::wire::PushRequest {
            protocol_version: promptflow_core::wire::PROTOCOL_VERSION,
            device_id: a.id.clone(),
            ops,
            template_ops: vec![],
        })
        .unwrap()
    };
    let small: Vec<_> = loose
        .iter()
        .map(|id| promptflow_core::wire::WireOp::Delete { id: *id, deleted_at: now_ms() })
        .collect();
    assert_eq!(hub.raw_push(&push(small), false).await.status, 200);
    // …then ONE op that would kill sixty-one: held, and the body says so.
    let held = hub
        .raw_push(&push(vec![promptflow_core::wire::WireOp::Delete { id: parent, deleted_at: now_ms() }]), false)
        .await;
    assert_eq!(held.status, 428, "{:?}", held.json);
    assert_eq!(held.json["kills"], 61, "this push's own kills, cascades included: {:?}", held.json);
    assert_eq!(held.json["threshold"], 50);
    assert_eq!(held.json["deletes"], 91, "weighed with the thirty recent kills");
    let row = hub.device_row(&a.id).await.unwrap();
    assert_eq!(row.held_deletes, 61, "kills == the status surface's held_deletes");
}

/// 2026-08-12, holes (2) and (3): a per-request count let chunked pushes walk under the
/// bar, and a confirmation released only the one request that carried the header. A
/// device's recent deletes now count with it, and one confirmation covers the device
/// for the same window — one press per burst, not per chunk.
#[tokio::test]
async fn the_tripwire_sees_across_chunks_and_a_confirm_covers_the_burst() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let ids: Vec<Uuid> = (0..100).map(|i| a.create(&format!("node {i}"))).collect();
    a.sync(&hub).await;
    std::thread::sleep(std::time::Duration::from_millis(2));

    let chunk = |ids: &[Uuid], at: i64| {
        serde_json::to_value(promptflow_core::wire::PushRequest {
            protocol_version: promptflow_core::wire::PROTOCOL_VERSION,
            device_id: a.id.clone(),
            ops: ids
                .iter()
                .map(|id| promptflow_core::wire::WireOp::Delete {
                    id: *id,
                    deleted_at: at,
                })
                .collect(),
            template_ops: vec![],
        })
        .unwrap()
    };

    // Chunk 1: 30 deletes, under the 50 floor — passes on its own.
    let r1 = hub.raw_push(&chunk(&ids[..30], now_ms()), false).await;
    assert_eq!(r1.status, 200);
    // Chunk 2: 25 more. Alone it is under the bar; with the 30 just applied it is not.
    let r2 = hub.raw_push(&chunk(&ids[30..55], now_ms()), false).await;
    assert_eq!(r2.status, 428, "chunking under the bar must not defeat the tripwire");
    // The human confirms ONCE — this chunk applies and the confirmation stands.
    let r3 = hub.raw_push(&chunk(&ids[30..55], now_ms()), true).await;
    assert_eq!(r3.status, 200);
    // Chunk 3 follows unconfirmed, exactly as a client draining its outbox would send
    // it — the standing confirmation covers it.
    let r4 = hub.raw_push(&chunk(&ids[55..85], now_ms()), false).await;
    assert_eq!(r4.status, 200, "one press covers the burst: {:?}", r4.json);
    assert_eq!(hub.live_count().await, 15);
}

// MARK: - Prompt templates: the second record type (FIELD_SET 3)

const PLAN: &str = "New-Feature-Plan";
const LAUNCH: &str = "5f0e7f3c-3a43-4c38-9a37-0d1f4f6d2b11";

/// T19 — a template made on one device reaches the other, an edit comes back, a delete
/// crosses, and `createdAt` stays the first save's everywhere.
#[tokio::test]
async fn t19_templates_cross_devices() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let mut ipad = Device::new("ipad");

    mac.save_template(LAUNCH, "Launch", "- ship", 1_000);
    mac.sync(&hub).await;
    assert!(mac.template_outbox_is_empty(), "an applied template leaves the queue");
    ipad.sync(&hub).await;
    assert_eq!(ipad.template(LAUNCH).unwrap().body, "- ship");

    ipad.save_template(LAUNCH, "Launch", "- ship it", 2_000);
    ipad.sync(&hub).await;
    mac.sync(&hub).await;
    let t = mac.template(LAUNCH).unwrap();
    assert_eq!(t.body, "- ship it", "the edit came back");
    assert_eq!(t.created_at, 1_000, "createdAt is the first save's on every replica");

    mac.delete_template(LAUNCH, 3_000);
    mac.sync(&hub).await;
    ipad.sync(&hub).await;
    assert!(ipad.template(LAUNCH).is_none(), "the delete crossed");
    assert!(hub.template(LAUNCH).await.is_none());

    let h = hub.raw_health(Some(harness::BEARER)).await.json;
    assert_eq!(h["liveTemplates"], 0);
    assert_eq!(h["templateTombstones"], 1);
    assert_eq!(h["fieldSet"], promptflow_core::FIELD_SET, "health names the hub's own field set");
}

/// T20 — a template delete that loses to a newer edit re-converges the DELETING device
/// from the push response alone, as T5 does for a node.
#[tokio::test]
async fn t20_a_template_delete_loses_to_a_newer_edit() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let mut ipad = Device::new("ipad");
    mac.save_template(PLAN, "Plan", "# Plan", 1_000);
    mac.sync(&hub).await;
    ipad.sync(&hub).await;

    ipad.save_template(PLAN, "Plan", "# Plan, edited at 9000", 9_000);
    ipad.sync(&hub).await;
    mac.delete_template(PLAN, 5_000);
    let results = mac.push_templates(&hub).await;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].outcome, Outcome::Rejected);
    assert_eq!(results[0].reason, Some(Reason::Stale));

    // No pull: the response alone puts the template back on the Mac.
    assert_eq!(mac.template(PLAN).unwrap().body, "# Plan, edited at 9000");
    assert!(mac.template_outbox_is_empty(), "the losing delete left the queue");
    assert!(hub.template(PLAN).await.is_some());
}

/// T21 — the mass-delete tripwire weighs NODES. Deleting every template is not a mass
/// delete, and those deletes do not count as the device's recent deletes either: a node
/// batch under the floor on its own still passes right after them.
#[tokio::test]
async fn t21_template_deletes_never_count_toward_the_tripwire() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let nodes: Vec<Uuid> = (0..45).map(|i| mac.create(&format!("node {i}"))).collect();
    for i in 0..60 {
        mac.save_template(&format!("t-{i}"), &format!("T {i}"), "- x", 1_000 + i);
    }
    mac.sync(&hub).await;
    std::thread::sleep(std::time::Duration::from_millis(2));

    for i in 0..60 {
        mac.delete_template(&format!("t-{i}"), now_ms());
    }
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "sixty template deletes are not a mass delete: {:?}", r.json);
    assert_eq!(hub.health().await.live_templates, 0);

    // Inside the tripwire's window: 40 node deletes, under the floor of 50 on their own.
    // Were the 60 template deletes counted as recent, this would be 100 and refused.
    for id in &nodes[..40] {
        mac.delete_subtree(*id, now_ms());
    }
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "template deletes must not weigh on a node batch: {:?}", r.json);
    assert_eq!(hub.live_count().await, 5);
}

/// T22 — `/v1/snapshot` carries the live templates, read in the same transaction as the
/// nodes and `latestSeq`, so a bootstrapping device that pulls on from there misses
/// nothing — and a deleted template is not in it.
#[tokio::test]
async fn t22_the_snapshot_carries_templates_from_the_same_instant() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    for i in 0..3 {
        mac.create(&format!("n{i}"));
    }
    mac.save_template(PLAN, "Plan", "# Plan", 1_000);
    mac.save_template(LAUNCH, "Launch", "- ship", 1_001);
    mac.save_template("doomed", "Doomed", "- x", 1_002);
    mac.sync(&hub).await;
    mac.delete_template("doomed", 2_000);
    mac.sync(&hub).await;

    let snap = hub.raw_snapshot().await;
    let ids: Vec<&str> = snap.json["templates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [LAUNCH, PLAN], "live templates only, in id order");
    let latest = snap.json["latestSeq"].as_i64().unwrap();
    assert_eq!(latest, hub.latest_seq().await);
    let after = hub.raw_changes(latest, "ipad").await;
    assert_eq!(after.json["ops"].as_array().unwrap().len(), 0);
    assert!(after.json.get("templateOps").is_none(), "nothing after the snapshot's instant");

    let mut ipad = Device::new("ipad");
    ipad.bootstrap(&hub).await;
    assert_eq!(ipad.template(PLAN).unwrap().body, "# Plan");
    assert!(ipad.template("doomed").is_none());
    assert_eq!(ipad.live_count(), 3);
}

/// T23 — a node-only push and a node-only page carry nothing of templates: no
/// `templateOps`, no `templateResults`, no `hasMore`. That is what keeps an older peer
/// (which ignores unknown keys anyway) and an older reader of the hub's bytes unchanged.
/// The sibling keys every answer gained since are the hub's identity and its restore
/// generation (FIELD_SETs 4 and 5), and on a page the live-update capability `liveWait`
/// (Phase 14, no FIELD_SET: `w18`, `w19`).
#[tokio::test]
async fn t23_a_node_only_push_is_byte_identical_and_has_no_template_results() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let x = mac.create("plain");
    let body = serde_json::to_value(PushRequest {
        protocol_version: PROTOCOL_VERSION,
        device_id: "mac".into(),
        ops: vec![WireOp::upsert(mac.get(x).unwrap().clone())],
        template_ops: vec![],
    })
    .unwrap();
    let keys = |v: &serde_json::Value| {
        let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
        k.sort();
        k
    };
    assert_eq!(keys(&body), ["deviceId", "ops", "protocolVersion"]);

    let r = hub.raw_push(&body, false).await;
    assert_eq!(r.status, 200);
    assert_eq!(keys(&r.json), ["hubId", "latestSeq", "protocolVersion", "restoreGen", "results"]);

    let page = hub.raw_changes(0, "ipad").await;
    assert_eq!(keys(&page.json), ["hubId", "latestSeq", "liveWait", "ops", "protocolVersion", "restoreGen"]);
}

/// T24 — node and template rows interleave in ONE oplog, and the byte cap truncates pages
/// in the middle of them. Every row must arrive exactly once, in order, each page's rows
/// inside (cursor, latestSeq], and the cursor must only ever move forward.
#[tokio::test]
async fn t24_mixed_rows_across_a_truncated_page_keep_the_cursor_monotone() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let big = |i: i64| format!("# Big {i}\n{}", "x".repeat(200 * 1024));
    let mut ids = Vec::new();
    for i in 0..30 {
        ids.push(mac.create(&format!("node {i}")));
        mac.save_template(&format!("big-{i}"), &format!("Big {i}"), &big(i), 1_000 + i);
        mac.sync(&hub).await; // one node row, then one template row, per push
    }
    let latest = hub.latest_seq().await;

    let mut ipad = Device::new("ipad");
    let mut seen: Vec<i64> = Vec::new();
    let mut mixed_pages = 0;
    loop {
        let before = ipad.cursor;
        let page = ipad.pull_page(&hub).await.expect("no 410 here");
        assert!(page.latest_seq > before, "the cursor must move forward");
        let mut node_seqs: Vec<i64> = page.ops.iter().map(|o| o.seq).collect();
        let tpl_seqs: Vec<i64> = page.template_ops.iter().map(|o| o.seq).collect();
        if !node_seqs.is_empty() && !tpl_seqs.is_empty() {
            mixed_pages += 1;
        }
        for s in node_seqs.iter().chain(&tpl_seqs) {
            assert!(*s > before && *s <= page.latest_seq, "seq {s} outside ({before}, {}]", page.latest_seq);
        }
        node_seqs.extend(tpl_seqs);
        seen.extend(node_seqs);
        if !page.has_more {
            break;
        }
    }
    assert!(ipad.pull_page_bytes.len() >= 2, "6 MB of templates must take more than one page");
    assert!(mixed_pages >= 2, "the pages carried both kinds of row");
    assert_eq!(ipad.cursor, latest);
    seen.sort_unstable();
    assert_eq!(seen, (1..=latest).collect::<Vec<_>>(), "every row exactly once");
    for (i, id) in ids.iter().enumerate() {
        assert_eq!(ipad.text(*id), format!("node {i}"));
        assert!(ipad.template(&format!("big-{i}")).is_some());
    }
}

/// The red team's wedge (B1): a device offline while a 256 KB template is saved 41 times
/// is ~10.7 MB of rows behind — more than ureq's default 10 MB read limit, so a 2000-row
/// page would have failed its every cycle forever with the cursor stuck in front of it.
/// Pages are capped by BYTES, so it pulls to completion in several.
#[tokio::test]
async fn t25_a_stale_device_pulls_41_large_template_saves_in_byte_capped_pages() {
    use pf_sync_server::hub::MAX_PAGE_BYTES;
    use promptflow_core::template::MAX_BODY_BYTES;
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let mut ipad = Device::new("ipad");
    mac.save_template(PLAN, "Plan", "# Plan", 1_000);
    mac.sync(&hub).await;
    ipad.sync(&hub).await;

    let body = |i: i64| {
        let head = format!("# Plan, save {i}\n");
        format!("{head}{}", "x".repeat(MAX_BODY_BYTES - head.len()))
    };
    for i in 0..41 {
        mac.save_template(PLAN, "Plan", &body(i), 2_000 + i);
        mac.sync(&hub).await;
    }

    ipad.pull(&hub).await;
    let pages = &ipad.pull_page_bytes;
    let total: usize = pages.iter().sum();
    assert!(total > 10 * 1024 * 1024, "the backlog really is past 10 MB: {total}");
    assert!(pages.len() >= 3, "{} pages: {pages:?}", pages.len());
    for (i, b) in pages.iter().enumerate() {
        // The cap is crossed by at most one row (~256 KB of body plus its JSON).
        assert!(*b <= MAX_PAGE_BYTES + 300 * 1024, "page {i} is {b} bytes: {pages:?}");
    }
    assert_eq!(ipad.template(PLAN).unwrap().body, body(40), "and it ends current");
    assert_eq!(ipad.cursor, hub.latest_seq().await);
}

/// An oplog row whose `op` this build does not know — written by a FUTURE hub before a
/// rollback, say — is skipped and the cursor moves past it. It is never guessed to be a
/// node: this one's payload parses as a perfectly good node, which is exactly what the v1
/// reader (anything not `"delete"` is an upsert) would have handed every device.
#[tokio::test]
async fn an_unknown_oplog_op_is_skipped_and_never_decoded_as_a_node() {
    let dir = std::env::temp_dir().join(format!("pf-hub-scenario-{}", Uuid::new_v4()));
    let path = dir.join("sync.sqlite");
    let hub = Hub::on_disk(&path).await;
    let mut mac = Device::new("mac");
    let before = mac.create("before");
    mac.sync(&hub).await;

    let phantom = harness::node(Uuid::new_v4(), "phantom", 5_000, 5_000);
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute(
            "INSERT INTO oplog (device_id, node_id, op, payload, server_ts)
             VALUES ('future', ?1, 'node_rename', ?2, 0)",
            rusqlite::params![phantom.id.to_string(), serde_json::to_string(&phantom).unwrap()],
        )
        .unwrap();
    }
    let after = mac.create("after");
    mac.sync(&hub).await;

    let mut ipad = Device::new("ipad");
    ipad.sync(&hub).await; // a 500 here would fail the pull outright
    assert!(ipad.get(phantom.id).is_none(), "an unknown op string must never decode as a node");
    assert_eq!(ipad.text(before), "before");
    assert_eq!(ipad.text(after), "after");
    assert_eq!(ipad.cursor, hub.latest_seq().await, "and the cursor moved past it");
    drop(hub);
    let _ = std::fs::remove_dir_all(&dir);
}

/// m2: a template op whose `type` this hub does not know (a newer client's) is skipped —
/// it gets no result — and everything else in the push, nodes included, still applies.
/// Before `#[serde(other)]` it would have failed the whole body 400.
#[tokio::test]
async fn a_template_op_of_an_unknown_type_is_skipped_and_the_rest_applies() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let x = mac.create("node");
    let body = serde_json::json!({
        "protocolVersion": 1,
        "deviceId": "mac",
        "ops": [{ "type": "upsert", "node": mac.get(x).unwrap() }],
        "templateOps": [
            { "type": "rename", "id": PLAN, "to": "Plan" },
            { "type": "upsert", "template": { "id": PLAN, "name": "Plan", "body": "# Plan", "createdAt": 1, "updatedAt": 1 } }
        ]
    });
    let r = hub.raw_push(&body, false).await;
    assert_eq!(r.status, 200, "{:?}", r.json);
    assert_eq!(r.json["results"].as_array().unwrap().len(), 1);
    let tr = r.json["templateResults"].as_array().unwrap();
    assert_eq!(tr.len(), 1, "the unknown op names nothing and gets no result");
    assert_eq!(tr[0]["outcome"], "applied");
    assert!(hub.node(x).await.is_some());
    assert!(hub.template(PLAN).await.is_some());
}

/// m5: the hub enforces EXACTLY the client's rules (promptflow-core's `template`), and a
/// refusal carries no `current` — there is nothing to converge to.
#[tokio::test]
async fn a_template_no_client_could_have_stored_is_refused_as_invalid() {
    let hub = Hub::new().await;
    let tpl = |id: &str, name: &str, body: &str| {
        serde_json::json!({ "type": "upsert", "template": { "id": id, "name": name, "body": body, "createdAt": 1, "updatedAt": 1 } })
    };
    let body = serde_json::json!({
        "protocolVersion": 1,
        "deviceId": "mac",
        "ops": [],
        "templateOps": [
            tpl("a:b", "Colon", "# x"),
            tpl("untrimmed", " Name", "# x"),
            tpl("trailing", "Name", "# x\n"),
            tpl("blank", "Name", "   "),
            { "type": "delete", "id": "a b", "deletedAt": 5 },
            tpl("fine", "Fine", "# x"),
        ]
    });
    let r = hub.raw_push(&body, false).await;
    assert_eq!(r.status, 200, "{:?}", r.json);
    let tr = r.json["templateResults"].as_array().unwrap();
    assert_eq!(tr.len(), 6);
    for res in &tr[..5] {
        assert_eq!(res["outcome"], "rejected", "{res}");
        assert_eq!(res["reason"], "invalid", "{res}");
        assert!(res.get("current").is_none(), "{res}");
    }
    assert_eq!(tr[5]["outcome"], "applied");
    let h = hub.health().await;
    assert_eq!((h.live_templates, h.template_tombstones), (1, 0), "only the valid one landed");
}

/// The push route reads up to `MAX_PUSH_BYTES` (axum's default is 2 MB, which a few
/// 256 KB templates or a batch of long prompts passes) and answers an over-limit body
/// with its REAL status, 413 — never "malformed push" 400, which a client cannot act on.
#[tokio::test]
async fn an_over_limit_push_is_a_413_and_a_large_legal_one_is_accepted() {
    use pf_sync_server::api::MAX_PUSH_BYTES;
    let hub = Hub::new().await;
    let padded = |pad: usize| {
        format!(
            r#"{{"protocolVersion":1,"deviceId":"mac","ops":[],"pad":"{}"}}"#,
            "x".repeat(pad)
        )
        .into_bytes()
    };
    let r = hub.raw_push_bytes(padded(MAX_PUSH_BYTES), false).await;
    assert_eq!(r.status, 413, "{:?}", r.json);
    assert_eq!(r.json["protocolVersion"], PROTOCOL_VERSION, "still the hub's error shape");

    let r = hub.raw_push_bytes(padded(3 * 1024 * 1024), false).await;
    assert_eq!(r.status, 200, "past axum's 2 MB default, under ours: {:?}", r.json);

    let r = hub.raw_push_bytes(b"{not json".to_vec(), false).await;
    assert_eq!(r.status, 400, "a body that does not parse is still a 400");
}

/// T6 for templates (M1): re-offering templates the hub already holds — what a sync
/// switched back on, or the 410 re-offer, does with every one of them — comes back
/// `applied` with NO `current`, and burns no sequence. On the hub a tie is otherwise a
/// loss, and every re-offer would echo every full body straight back.
#[tokio::test]
async fn t6_an_identical_template_re_push_is_free() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    mac.save_template(PLAN, "Plan", "# Plan", 1_000);
    mac.save_template(LAUNCH, "Launch", "- ship", 1_001);
    mac.sync(&hub).await;
    let seq = hub.latest_seq().await;

    mac.save_template(PLAN, "Plan", "# Plan", 1_000); // the same row, re-queued
    mac.save_template(LAUNCH, "Launch", "- ship", 1_001);
    let results = mac.push_templates(&hub).await;
    assert_eq!(results.len(), 2);
    for r in &results {
        assert_eq!(r.outcome, Outcome::Applied, "{r:?}");
        assert!(r.current.is_none(), "a re-offer must not echo the body back: {r:?}");
    }
    assert_eq!(hub.latest_seq().await, seq, "and writes nothing");
    assert!(mac.template_outbox_is_empty());
}

// MARK: - The hub's identity (FIELD_SET 4)

/// Every answer a client compares names the hub's DATABASE: health, a changes page, a
/// snapshot and a push response all carry the same `hubId`. It lives in the file, so a
/// restart keeps it (a hub restored from a backup brings its own back, which is how a
/// client tells a restore from a reset), and a fresh database — a reset — has a new one.
#[tokio::test]
async fn the_hub_names_its_database_on_every_answer() {
    let dir = std::env::temp_dir().join(format!("pf-hub-scenario-{}", Uuid::new_v4()));
    let path = dir.join("sync.sqlite");
    let hub = Hub::on_disk(&path).await;
    let mut mac = Device::new("mac");
    let x = mac.create("x");
    let body = serde_json::json!({
        "protocolVersion": 1,
        "deviceId": "mac",
        "ops": [{ "type": "upsert", "node": mac.get(x).unwrap() }],
    });

    let health = hub.raw_health(Some(harness::BEARER)).await.json;
    let id = health["hubId"].as_str().expect("health names the hub").to_string();
    assert!(Uuid::parse_str(&id).is_ok(), "a UUID: {id}");
    assert_eq!(hub.raw_push(&body, false).await.json["hubId"], id.as_str(), "the push response");
    assert_eq!(hub.raw_changes(0, "ipad").await.json["hubId"], id.as_str(), "a changes page");
    assert_eq!(hub.raw_snapshot().await.json["hubId"], id.as_str(), "the snapshot");
    drop(hub);

    assert_eq!(health["restoreGen"], 0, "never restored");

    // The same file, reopened (a restart, a redeploy, a restored backup): the same hub.
    let again = Hub::on_disk(&path).await;
    assert_eq!(again.raw_health(Some(harness::BEARER)).await.json["hubId"], id.as_str());
    drop(again);

    // `--mark-restored` (the last step of a restore): the same hub, a new generation —
    // named on every answer.
    let g1 = pf_sync_server::hub::Hub::mark_restored(&path).unwrap();
    assert!(g1 > 0);
    let restored = Hub::on_disk(&path).await;
    assert_eq!(restored.raw_health(Some(harness::BEARER)).await.json["hubId"], id.as_str());
    assert_eq!(restored.raw_health(Some(harness::BEARER)).await.json["restoreGen"], g1);
    assert_eq!(restored.raw_push(&body, false).await.json["restoreGen"], g1);
    assert_eq!(restored.raw_changes(0, "ipad").await.json["restoreGen"], g1);
    assert_eq!(restored.raw_snapshot().await.json["restoreGen"], g1);
    drop(restored);
    assert!(pf_sync_server::hub::Hub::mark_restored(&path).unwrap() > g1, "a second mark moves it on");

    // A fresh database (a reset): a different hub.
    let fresh = Hub::new().await;
    let other = fresh.raw_health(Some(harness::BEARER)).await.json["hubId"].clone();
    assert!(other.is_string() && other != id.as_str(), "a reset hub must not pass for the old one: {other}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The SAME backup restored twice ("yesterday's still shows the problem — go back again"):
/// the generation lives in the restored file, so `stored + 1` handed the second restore
/// the very generation the first one did, and a device that had recorded it pulled on as
/// if nothing had happened. Every mark issues a generation the hub never had — different
/// from the backup's, from the first restore's, and from each other.
#[tokio::test]
async fn restoring_the_same_backup_twice_issues_a_new_generation_each_time() {
    let dir = std::env::temp_dir().join(format!("pf-hub-scenario-{}", Uuid::new_v4()));
    let path = dir.join("sync.sqlite");
    let backup = dir.join("backup.sqlite");
    let hub = Hub::on_disk(&path).await;
    let id = hub.raw_health(Some(harness::BEARER)).await.json["hubId"].clone();
    drop(hub);
    std::fs::copy(&path, &backup).unwrap();
    let restore = || {
        for f in ["sync.sqlite-wal", "sync.sqlite-shm"] {
            let _ = std::fs::remove_file(dir.join(f));
        }
        std::fs::copy(&backup, &path).unwrap();
        pf_sync_server::hub::Hub::mark_restored(&path).unwrap()
    };
    let first = restore();
    let second = restore();
    assert!(first != 0 && second != 0, "never the backup's own (0)");
    assert_ne!(first, second, "the same backup restored twice must not reuse a generation");
    let again = Hub::on_disk(&path).await;
    let health = again.raw_health(Some(harness::BEARER)).await.json;
    assert_eq!((health["hubId"].clone(), health["restoreGen"].as_i64()), (id, Some(second)), "the same hub, the second generation");
    drop(again);
    let _ = std::fs::remove_dir_all(&dir);
}

/// `--mark-restored` on a path with no database — step 2 of the procedure skipped, or a
/// typo in `db_path` — used to CREATE one: a fresh hub with a new identity, which turned a
/// restore into a reset (every device stopped). It refuses, creates nothing, and so does
/// a file that is not a hub's database.
#[test]
fn mark_restored_refuses_a_missing_database_and_creates_nothing() {
    let dir = std::env::temp_dir().join(format!("pf-hub-scenario-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let missing = dir.join("sync.sqlite");
    let e = pf_sync_server::hub::Hub::mark_restored(&missing).unwrap_err().to_string();
    assert!(e.contains("no database at"), "{e}");
    assert!(!missing.exists(), "a missing database must never be created");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "nothing at all was created");
    // Nor a directory that is not there.
    let deeper = dir.join("nowhere/sync.sqlite");
    assert!(pf_sync_server::hub::Hub::mark_restored(&deeper).is_err());
    assert!(!dir.join("nowhere").exists());
    // A file that is not a hub's database: refused, untouched.
    let other = dir.join("other.sqlite");
    rusqlite::Connection::open(&other).unwrap().execute_batch("CREATE TABLE t (x);").unwrap();
    let e = pf_sync_server::hub::Hub::mark_restored(&other).unwrap_err().to_string();
    assert!(e.contains("not a sync hub"), "{e}");
    let tables: i64 = rusqlite::Connection::open(&other)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(tables, 1, "no hub schema was written into it");
    let _ = std::fs::remove_dir_all(&dir);
}

// MARK: - The tripwire weighs only pushes that kill (dev plan 4.2 (e))

/// A push is weighed only when it would kill a LIVE node. A device that journalled
/// deletes of scratch nodes the hub never had (made and removed while sync was off) sends
/// pre-emptive tombstones: they kill nothing, and they are not "recent deletes" either — so
/// neither they, nor the delete-free and template-only pushes that follow them inside the
/// ten-minute window, are ever held.
#[tokio::test]
async fn pre_emptive_tombstones_and_delete_free_pushes_are_never_held() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let kept = mac.create("kept");
    mac.sync(&hub).await;

    // Sync off: 100 scratch nodes made and deleted. Only the deletes were journalled.
    for i in 0..100 {
        let id = mac.create_quietly(&format!("scratch {i}"));
        mac.delete_subtree(id, now_ms());
    }
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "100 deletes that kill nothing: {:?}", r.json);
    assert_eq!(hub.health().await.tombstones, 100, "pre-emptive tombstones, as designed");

    // The next pushes, inside the window: an edit, then a template, then one real kill.
    mac.edit_text(kept, "edited after the re-enable", now_ms());
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "a delete-free push is never weighed: {:?}", r.json);
    mac.save_template(PLAN, "Plan", "# Plan", now_ms());
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "a template-only push is never weighed: {:?}", r.json);
    let doomed = mac.create("one real delete");
    mac.sync(&hub).await;
    std::thread::sleep(std::time::Duration::from_millis(2));
    mac.delete_subtree(doomed, now_ms());
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "one kill is one kill, not 101: {:?}", r.json);
    assert!(hub.node(doomed).await.is_none());
}

/// M3, carried over from 4.4: Clear Completed's own kills shrink the threshold under
/// them (it is a fifth of what is LIVE), so the very next push used to be weighed against
/// a bar the deletion had just lowered — a template save right after a Clear Completed
/// came back 428 while the panel said "0 deletions pending". A push that kills nothing is
/// not weighed at all.
#[tokio::test]
async fn a_template_only_push_right_after_a_clear_completed_is_never_held() {
    let hub = Hub::new().await;
    let mut mac = Device::new("mac");
    let ids: Vec<Uuid> = (0..300).map(|i| mac.create(&format!("node {i}"))).collect();
    mac.sync(&hub).await;
    std::thread::sleep(std::time::Duration::from_millis(2));

    // Clear Completed: 60 kills, exactly the 300-node threshold — allowed, unconfirmed.
    for id in &ids[..60] {
        mac.delete_subtree(*id, now_ms());
    }
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "{:?}", r.json);
    assert_eq!(hub.live_count().await, 240, "the threshold is now max(50, 48) = 50 < 60 recent");

    mac.save_template(PLAN, "Plan", "# Plan", now_ms());
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "a template-only push is not a deletion: {:?}", r.json);
    mac.edit_text(ids[100], "typed right after", now_ms());
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 200, "nor is an edit: {:?}", r.json);

    // A push that DOES kill is still weighed with the burst before it.
    std::thread::sleep(std::time::Duration::from_millis(2));
    mac.delete_subtree(ids[200], now_ms());
    let r = mac.try_push(&hub, false).await;
    assert_eq!(r.status, 428, "61 real kills inside the window: {:?}", r.json);
}

/// An identity is minted only for a NEW database (no identity, empty log). A database that
/// held data before identities existed — the corrupt August one on the mini — stays
/// WITHOUT one, open after open, so no device can seed or join it until it is reset.
#[tokio::test]
async fn an_identity_is_minted_only_for_a_new_database() {
    let dir = std::env::temp_dir().join(format!("pf-hub-scenario-{}", Uuid::new_v4()));
    let path = dir.join("sync.sqlite");
    let hub = Hub::on_disk(&path).await;
    let mut mac = Device::new("mac");
    mac.create("held before identities existed");
    mac.sync(&hub).await;
    drop(hub);
    // Make it the pre-4.2 shape: data, and no identity.
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute("DELETE FROM meta WHERE key = 'hub_id'", [])
        .unwrap();
    for _ in 0..2 {
        let legacy = Hub::on_disk(&path).await;
        let h = legacy.raw_health(Some(harness::BEARER)).await.json;
        assert!(h.get("hubId").is_none(), "never minted for a database that holds data: {h}");
        assert_eq!(h["latestSeq"], 1);
        assert!(legacy.raw_snapshot().await.json.get("hubId").is_none());
        assert!(legacy.raw_changes(0, "ipad").await.json.get("hubId").is_none());
    }
    // Reset (the file moved aside): a new database, with an identity.
    let _ = std::fs::remove_dir_all(&dir);
    let fresh = Hub::on_disk(&path).await;
    assert!(fresh.raw_health(Some(harness::BEARER)).await.json["hubId"].is_string());
    drop(fresh);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Every live → dead transition counts against the device whose push caused it — its own
/// deletes AND the cascades they set off (filed under "server" so they reach its pull).
/// Before, only rows filed under the pusher counted, so the same outline was held after
/// ~105 nodes deleted one by one, after 126–252 in uuid order, and never when the roots
/// went first. Now a 630-node outline (30 roots × 20 children) deleted root-first,
/// root-only and in uuid order is held at about the same count each way: the count the
/// hub weighs when it holds (`deletes`: this push's victims plus the device's kills in
/// the window) lands just past the threshold, whichever way the outline goes.
#[tokio::test]
async fn the_tripwire_holds_an_outline_at_about_the_same_count_in_any_delete_order() {
    /// (nodes killed before the hold, the count the hold weighed)
    async fn held_at(order: &str) -> (usize, usize) {
        let hub = Hub::new().await;
        let mut a = Device::new("mac");
        let mut trees: Vec<(Uuid, Vec<Uuid>)> = Vec::new();
        for i in 0..30 {
            let root = a.create(&format!("root {i}"));
            let kids = (0..20)
                .map(|j| a.create_child(&format!("child {i}.{j}"), root, now_ms()))
                .collect();
            trees.push((root, kids));
        }
        a.sync(&hub).await;
        assert_eq!(hub.live_count().await, 630);
        std::thread::sleep(std::time::Duration::from_millis(2));
        // What one push carries, push after push.
        let pushes: Vec<Vec<Uuid>> = match order {
            // Each subtree in one push, its root first.
            "root-first" => trees
                .iter()
                .map(|(r, k)| std::iter::once(*r).chain(k.iter().copied()).collect())
                .collect(),
            // Only the roots, one push each — the cascade does the rest.
            "root-only" => trees.iter().map(|(r, _)| vec![*r]).collect(),
            // The real client: every node its own delete, 21 to a push, in uuid order —
            // i.e. an arbitrary interleaving of roots and children. The ids here are
            // random, so sorting THEM made the hold point vary run to run and the bounds
            // below flaky; a fixed-seed hash of each node's place gives the same kind of
            // interleaving, identically every run.
            _ => {
                fn mix(mut z: u64) -> u64 {
                    // splitmix64
                    z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
                    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
                    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
                    z ^ (z >> 31)
                }
                let mut all: Vec<(u64, Uuid)> = trees
                    .iter()
                    .enumerate()
                    .flat_map(|(i, (r, k))| {
                        std::iter::once(*r)
                            .chain(k.iter().copied())
                            .enumerate()
                            .map(move |(j, id)| (mix((i * 21 + j) as u64 ^ 0x5EED), id))
                    })
                    .collect();
                all.sort();
                let all: Vec<Uuid> = all.into_iter().map(|(_, id)| id).collect();
                all.chunks(21).map(|c| c.to_vec()).collect()
            }
        };
        for ids in pushes {
            let body = serde_json::to_value(PushRequest {
                protocol_version: PROTOCOL_VERSION,
                device_id: a.id.clone(),
                ops: ids
                    .iter()
                    .map(|id| WireOp::Delete { id: *id, deleted_at: now_ms() })
                    .collect(),
                template_ops: vec![],
            })
            .unwrap();
            let r = hub.raw_push(&body, false).await;
            if r.status == 428 {
                let weighed = r.json["deletes"].as_u64().unwrap() as usize;
                return (630 - hub.live_count().await, weighed);
            }
            assert_eq!(r.status, 200, "{:?}", r.json);
        }
        panic!("{order}: the whole outline went without a single hold");
    }
    let mut held = Vec::new();
    for order in ["root-first", "root-only", "uuid"] {
        let (killed, weighed) = held_at(order).await;
        held.push((order, killed, weighed));
    }
    eprintln!("held (order, killed before, weighed): {held:?}");
    for (order, killed, weighed) in &held {
        // 630 live and a threshold of max(50, live/5): the hold comes as the kills in the
        // window plus this push's pass ~a fifth of what is left — ~105 kills, ~125 weighed,
        // a push with several subtrees in it being held a little earlier.
        assert!((50..=130).contains(killed), "{order}: held after {killed} of 630 ({held:?})");
        assert!((105..=200).contains(weighed), "{order}: weighed {weighed} ({held:?})");
    }
    let (lo, hi) = (
        held.iter().map(|h| h.2).min().unwrap(),
        held.iter().map(|h| h.2).max().unwrap(),
    );
    assert!(hi - lo <= 75, "the delete order must not move the hold much: {held:?}");
}

// MARK: - Phase 5.3: what the status surface counts (syncs, conflicts, devices, integrity)
//
// Read through `pf_sync_server::status`'s own query functions on the hub's connection, so
// these pin the numbers the listener serves, not a parallel computation.

/// Two devices at a shared starting point: X created on A, both synced.
async fn two_devices_sharing_x(hub: &Hub) -> (Device, Device, Uuid) {
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    let x = a.create("shared");
    a.sync(hub).await;
    b.sync(hub).await;
    (a, b, x)
}

/// A push body sent as is, for re-sending the same bytes.
fn push_body(device: &str, ops: serde_json::Value, templates: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "protocolVersion": 1, "deviceId": device, "ops": ops, "templateOps": templates })
}

#[tokio::test]
async fn the_days_are_fourteen_consecutive_zero_filled_and_end_today() {
    let hub = Hub::new().await;
    let days = hub.days().await;
    assert_eq!(days.len(), 14);
    assert!(days.iter().all(|d| d.syncs == 0 && d.conflicts == 0), "zero-filled: {days:?}");
    // Consecutive, oldest first, by the database's own calendar arithmetic.
    for w in days.windows(2) {
        let next: String = hub
            .with_conn(|c| {
                c.query_row("SELECT date(?1, '+1 day')", [&w[0].date], |r| r.get(0)).unwrap()
            })
            .await;
        assert_eq!(next, w[1].date, "{days:?}");
    }
    let today: String = hub
        .with_conn(|c| {
            c.query_row(
                "SELECT date(?1 / 1000, 'unixepoch', 'localtime')",
                [now_ms()],
                |r| r.get(0),
            )
            .unwrap()
        })
        .await;
    assert_eq!(days.last().unwrap().date, today, "today is the last entry");

    let mut a = Device::new("mac");
    a.create("one");
    a.sync(&hub).await;
    assert_eq!(hub.today().await, (1, 0), "a push with an edit lands in today's entry");
    let totals = pf_sync_server::status::totals(&hub.days().await);
    assert_eq!((totals.syncs_today, totals.syncs_14d, totals.conflicts_14d), (1, 1, 0));
}

#[tokio::test]
async fn the_counts_survive_reopening_an_on_disk_hub() {
    let dir = std::env::temp_dir().join(format!("pf-hub-scenario-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("sync.sqlite");
    {
        let hub = Hub::on_disk(&path).await;
        let mut a = Device::new("mac");
        a.create("one");
        a.sync(&hub).await;
        a.create("two");
        a.sync(&hub).await;
        assert_eq!(hub.today().await, (2, 0));
    }
    let hub = Hub::on_disk(&path).await;
    assert_eq!(hub.today().await, (2, 0), "the counts live in the database, not the process");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The D8 flow: both devices edit X offline, the NEWER edit reaches the hub first, and the
/// older one is pushed after — it lost to a newer edit the hub already held.
#[tokio::test]
async fn the_d8_flow_counts_one_conflict() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    a.edit_text(x, "mac's version", 2_000);
    b.edit_text(x, "studio's version", 3_000);
    b.sync(&hub).await;
    a.sync(&hub).await;
    let (syncs, conflicts) = hub.today().await;
    assert_eq!(conflicts, 1, "{syncs} syncs");
    assert_eq!(a.text(x), "studio's version");
}

/// T1's flow (the older edit synced first) is not a conflict at the hub: nothing pushed
/// ever lost. (With clocks AFTER the node's creation tick — T1 itself edits at 1000,
/// below the harness's creation clock of 1001, so its first edit really is stale.)
#[tokio::test]
async fn t1_counts_no_conflict() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    a.edit_text(x, "from A", 2_000);
    a.sync(&hub).await;
    b.edit_text(x, "from B", 3_000);
    b.pull(&hub).await;
    b.sync(&hub).await;
    a.sync(&hub).await;
    let (syncs, conflicts) = hub.today().await;
    assert!(syncs >= 3);
    assert_eq!(conflicts, 0);
}

/// A whole-node image carries the group its device never touched. Moved here, typed there:
/// the mover's stale CONTENT group loses — but its clock is one the hub already accepted,
/// so nothing was lost (in either arrival order).
#[tokio::test]
async fn moved_here_typed_there_is_not_a_conflict() {
    for typer_first in [true, false] {
        let hub = Hub::new().await;
        let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
        a.set_position(x, 9 * 1024, 3_000);
        b.edit_text(x, "typed there", 4_000);
        if typer_first {
            b.sync(&hub).await;
            let r = a.push(&hub).await;
            assert_eq!(r[0].outcome, Outcome::Partial, "the content group lost");
            assert_eq!(r[0].reason, Some(Reason::Stale));
        } else {
            a.sync(&hub).await;
            let r = b.push(&hub).await;
            assert_eq!(r[0].outcome, Outcome::Partial, "the structure group lost");
        }
        a.sync(&hub).await;
        b.sync(&hub).await;
        assert_eq!(hub.today().await.1, 0, "typer_first = {typer_first}");
        assert_eq!(a.text(x), "typed there");
        assert_eq!(b.position_of(x), 9 * 1024);
    }
}

/// Re-offering untouched nodes (a sync switched back on, a 410) — every image older than
/// the hub's — loses nothing, and is not a sync either: it wrote nothing.
#[tokio::test]
async fn an_untouched_reoffer_is_neither_a_conflict_nor_a_sync() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    let y = a.create("second");
    a.sync(&hub).await;
    b.sync(&hub).await;
    b.edit_text(x, "edited on B", 5_000);
    b.set_position(y, 7 * 1024, 5_000);
    b.sync(&hub).await;
    let before = hub.today().await;
    let results = a.push_full_state(&hub).await;
    assert!(results.iter().all(|r| r.outcome != Outcome::Applied), "every image was stale");
    assert_eq!(hub.today().await, before, "no sync, no conflict");
}

/// An identical re-push writes nothing and is not a sync (T6's free re-push, counted).
#[tokio::test]
async fn an_identical_reoffer_is_not_a_sync() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.create("one");
    a.create("two");
    a.sync(&hub).await;
    assert_eq!(hub.today().await, (1, 0));
    a.push_full_state(&hub).await;
    a.push_full_state(&hub).await;
    assert_eq!(hub.today().await, (1, 0), "nothing written, nothing counted");
}

/// An image the hub ACCEPTED, superseded since by another device's newer edit, and then
/// re-sent (a replay after a lost response) lost nothing new.
#[tokio::test]
async fn a_lost_then_re_pushed_already_accepted_image_is_not_a_conflict() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    a.edit_text(x, "accepted", 2_000);
    let image = a.get(x).unwrap().clone();
    a.sync(&hub).await;
    b.sync(&hub).await;
    b.edit_text(x, "newer", 3_000);
    b.sync(&hub).await;
    let replay = push_body("mac", serde_json::json!([{ "type": "upsert", "node": image }]), serde_json::json!([]));
    let r = hub.raw_push(&replay, false).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json["results"][0]["outcome"], "rejected");
    assert_eq!(hub.today().await.1, 0);
}

/// A delete made before another device's newer edit loses to it: a lost edit.
#[tokio::test]
async fn a_delete_against_a_newer_edit_is_a_conflict() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    b.edit_text(x, "kept alive", 5_000);
    b.sync(&hub).await;
    a.delete_subtree(x, 4_000);
    let r = a.push(&hub).await;
    assert_eq!(r[0].outcome, Outcome::Rejected);
    assert_eq!(hub.today().await.1, 1);
}

/// A template saved on top of an older version, after another device's newer save
/// reached the hub, lost to it.
#[tokio::test]
async fn a_stale_template_save_is_a_conflict() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    a.save_template(PLAN, "Plan", "# Plan", 1_000);
    a.sync(&hub).await;
    b.sync(&hub).await;
    a.save_template(PLAN, "Plan", "# Plan, from the Mac", 2_000);
    b.save_template(PLAN, "Plan", "# Plan, from the iPad", 3_000);
    b.sync(&hub).await;
    a.sync(&hub).await;
    assert_eq!(hub.today().await.1, 1);
    // …and a stale template DELETE lost to a newer save the same way.
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    a.save_template(PLAN, "Plan", "# Plan", 1_000);
    a.sync(&hub).await;
    b.sync(&hub).await;
    b.save_template(PLAN, "Plan", "# Plan, edited", 9_000);
    b.sync(&hub).await;
    a.delete_template(PLAN, 5_000);
    a.sync(&hub).await;
    assert_eq!(hub.today().await.1, 1);
}

/// An exact tie is hub-authoritative and never a conflict (whoever lands second simply
/// adopts the first) — T12's flow, counted.
#[tokio::test]
async fn a_tie_is_not_a_conflict() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    a.edit_text(x, "mac wins?", 7_000);
    b.edit_text(x, "ipad wins?", 7_000);
    a.sync(&hub).await;
    let r = b.push(&hub).await;
    assert_eq!(r[0].reason, Some(Reason::Tie));
    assert_eq!(hub.today().await.1, 0);
}

/// A conflict is counted only beside its sync: a push whose ONLY op is a lost edit (it
/// wrote nothing) is still one sync, with one conflict — never a conflict on its own.
#[tokio::test]
async fn conflicts_never_exceed_syncs() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    let base = hub.today().await;
    a.edit_text(x, "older", 2_000);
    b.edit_text(x, "newer", 3_000);
    b.sync(&hub).await;
    let r = a.push(&hub).await; // A pushes WITHOUT pulling: its one op loses
    assert_eq!(r[0].outcome, Outcome::Rejected);
    let (syncs, conflicts) = hub.today().await;
    assert_eq!((syncs - base.0, conflicts - base.1), (2, 1), "B's push, and A's losing one");
    for d in hub.days().await {
        assert!(d.conflicts <= d.syncs, "{d:?}");
    }
}

/// A refused op (a clock far ahead, a template the hub calls invalid) is not an edit the
/// hub accepted: a device that re-sends it at every poll adds no syncs — only the
/// integrity counters, which count each refusal.
#[tokio::test]
async fn a_refused_op_repushed_is_not_a_sync() {
    let hub = Hub::new().await;
    let mut skewed = harness::node(Uuid::new_v4(), "broken clock", 0, 0);
    let far = now_ms() + MAX_FUTURE_SKEW_MS + 3_600_000;
    skewed.updated_at = far;
    skewed.structure_updated_at = far;
    let body = push_body(
        "mac",
        serde_json::json!([{ "type": "upsert", "node": skewed }]),
        serde_json::json!([{ "type": "upsert", "template": { "id": "a:b", "name": "Colon", "body": "# x", "createdAt": 1, "updatedAt": 1 } }]),
    );
    for _ in 0..3 {
        let r = hub.raw_push(&body, false).await;
        assert_eq!(r.status, 200);
        assert_eq!(r.json["results"][0]["reason"], "clockSkew");
        assert_eq!(r.json["templateResults"][0]["reason"], "invalid");
    }
    assert_eq!(hub.today().await, (0, 0), "three refused pushes are no syncs");
    let i = hub.integrity().await;
    assert_eq!((i.refused_clock_skew, i.refused_invalid), (3, 3), "each refusal counted");
}

/// The integrity counters: an orphan repair, a cycle refused as invalid.
#[tokio::test]
async fn the_integrity_counters_count_repairs_and_refusals() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    let p = a.create("parent");
    let x = a.create("child");
    a.sync(&hub).await;
    b.sync(&hub).await;
    b.delete_subtree(p, 5_000);
    b.sync(&hub).await;
    a.move_under(x, Some(p), 6_000); // under a dead parent: repaired to the root
    a.push(&hub).await;
    assert_eq!(hub.integrity().await.orphan_repairs, 1);

    // A mutual move: whichever lands second has its structure refused as a cycle.
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    let n1 = a.create("one");
    let n2 = a.create("two");
    a.sync(&hub).await;
    b.sync(&hub).await;
    a.move_under(n1, Some(n2), 3_000);
    b.move_under(n2, Some(n1), 4_000);
    a.sync(&hub).await;
    b.sync(&hub).await;
    let i = hub.integrity().await;
    assert_eq!((i.orphan_repairs, i.refused_invalid), (0, 1));
}

// Device reports (query parameters).

/// A report is never a reason to refuse a sync request: garbage in every field still
/// pulls, pushes and snapshots, and keys the hub does not know are ignored.
#[tokio::test]
async fn a_garbage_report_never_fails_a_pull_a_push_or_a_snapshot() {
    let hub = Hub::new().await;
    let junk = "fieldSet=abc&queued=lots&label=%ZZ%00&replaces=,,,&colour=blue&model=";
    let r = hub.raw_changes_q(0, "mac", junk).await;
    assert_eq!(r.status, 200, "{:?}", r.json);
    let r = hub.raw_snapshot_q(&format!("device=mac&{junk}")).await;
    assert_eq!(r.status, 200, "{:?}", r.json);
    let body = push_body("mac", serde_json::json!([]), serde_json::json!([]));
    let r = hub.raw_push_q(&body, junk, false).await;
    assert_eq!(r.status, 200, "{:?}", r.json);
    let row = hub.device_row("mac").await.unwrap();
    assert_eq!(row.label, "%ZZ", "the control character stripped, the rest kept as text");
    assert_eq!((row.field_set, row.queued), (0, 0), "unparsable numbers are no value");
}

/// What every client before 5.3 sends — no report at all — is served as before, and its
/// row reads as "never reported": empty strings and zeros, never null.
#[tokio::test]
async fn no_report_reads_as_never_reported() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.create("one");
    a.sync(&hub).await;
    let row = hub.device_row("mac").await.unwrap();
    assert_eq!((row.label.as_str(), row.model.as_str(), row.app_version.as_str()), ("", "", ""));
    assert_eq!((row.field_set, row.queued, row.held_deletes), (0, 0, 0));
    assert!(row.last_push_at.is_some() && row.last_pull_at.is_some());
    assert!(row.last_push_at.unwrap().ends_with('Z'));
}

/// The report is recorded where the device speaks, and a field it leaves out keeps what
/// it said last.
#[tokio::test]
async fn a_report_is_recorded_and_a_missing_field_keeps_its_last_value() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.report = "label=Office+Mac&model=Mac17%2C6&appVersion=0.1.0&fieldSet=5&queued=2".into();
    a.create("one");
    a.sync(&hub).await;
    let row = hub.device_row("mac").await.unwrap();
    assert_eq!(
        (row.label.as_str(), row.model.as_str(), row.app_version.as_str(), row.field_set),
        ("Office Mac", "Mac17,6", "0.1.0", 5)
    );
    a.report = "queued=0".into();
    a.sync(&hub).await;
    let row = hub.device_row("mac").await.unwrap();
    assert_eq!((row.label.as_str(), row.queued), ("Office Mac", 0));
}

/// A snapshot that names its device records the pull — its cursor is the snapshot's
/// `latestSeq` — so a JOINING device is visible before it ever pushes. One naming the
/// reserved `server` id is served and recorded nowhere; one naming nobody records nothing.
#[tokio::test]
async fn a_snapshot_naming_its_device_records_the_pull() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.create("one");
    a.create("two");
    a.sync(&hub).await;
    let latest = hub.latest_seq().await;

    let r = hub.raw_snapshot_q("device=ipad&label=iPad&fieldSet=5&queued=0").await;
    assert_eq!(r.status, 200);
    assert_eq!(hub.last_pull_seq("ipad").await, Some(latest));
    let row = hub.device_row("ipad").await.unwrap();
    assert_eq!((row.label.as_str(), row.behind), ("iPad", 0));
    assert!(row.last_pull_at.is_some() && row.last_push_at.is_none());

    let r = hub.raw_snapshot_q("device=server&label=Sneaky").await;
    assert_eq!(r.status, 200, "a bootstrap never fails on a name");
    let r = hub.raw_snapshot_q("").await;
    assert_eq!(r.status, 200);
    let ids: Vec<String> = hub.devices().await.into_iter().map(|d| d.id).collect();
    assert_eq!(ids.len(), 2, "mac and ipad only: {ids:?}");
}

/// `behind` counts the log rows past the device's last pull that are not its own.
#[tokio::test]
async fn behind_counts_what_the_device_has_not_pulled() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    assert_eq!(hub.device_row("ipad").await.unwrap().behind, 0);
    a.edit_text(x, "one", 2_000);
    a.sync(&hub).await;
    a.create("two");
    a.sync(&hub).await;
    assert_eq!(hub.device_row("ipad").await.unwrap().behind, 2);
    assert_eq!(hub.device_row("mac").await.unwrap().behind, 0, "its own rows never count");
    b.pull(&hub).await;
    assert_eq!(hub.device_row("ipad").await.unwrap().behind, 0);
}

/// Sixty nodes created and synced on `a`; then every one deleted locally, so the next push
/// is over the tripwire.
async fn a_device_about_to_be_held(hub: &Hub) -> Device {
    let mut a = Device::new("mac");
    let ids: Vec<Uuid> = (0..60).map(|i| a.create(&format!("node {i}"))).collect();
    a.sync(hub).await;
    for id in &ids {
        a.delete_subtree(*id, now_ms());
    }
    a
}

/// A 428 records the deletes it holds — and NOTHING of its report: the pull's queue
/// length stands. The next successful push clears the hold.
#[tokio::test]
async fn a_held_push_shows_its_deletes_and_keeps_the_pulls_queued() {
    let hub = Hub::new().await;
    let mut a = a_device_about_to_be_held(&hub).await;
    a.report = "queued=60".into();
    a.pull(&hub).await;
    a.report = "queued=999&label=From+the+428".into();
    let r = a.try_push(&hub, false).await;
    assert_eq!(r.status, 428);
    let row = hub.device_row("mac").await.unwrap();
    assert_eq!(row.held_deletes, 60);
    assert_eq!(row.queued, 60, "a refused push records no report");
    assert_eq!(row.label, "");

    a.report = "queued=0".into();
    let r = a.try_push(&hub, true).await;
    assert_eq!(r.status, 200);
    let row = hub.device_row("mac").await.unwrap();
    assert_eq!((row.held_deletes, row.queued), (0, 0));
}

/// A device whose FIRST push is held has no row yet: the hold still shows.
#[tokio::test]
async fn a_hold_on_a_device_with_no_row_yet_still_shows() {
    let hub = Hub::new().await;
    let mut a = a_device_about_to_be_held(&hub).await;
    a.id = "fresh-id".into();
    let r = a.try_push(&hub, false).await;
    assert_eq!(r.status, 428);
    assert_eq!(hub.device_row("fresh-id").await.unwrap().held_deletes, 60);
}

/// A report of an empty queue means nothing is held.
#[tokio::test]
async fn a_report_of_an_empty_queue_clears_the_hold() {
    let hub = Hub::new().await;
    let mut a = a_device_about_to_be_held(&hub).await;
    assert_eq!(a.try_push(&hub, false).await.status, 428);
    assert_eq!(hub.device_row("mac").await.unwrap().held_deletes, 60);
    let r = hub.raw_changes_q(0, "mac", "queued=0").await;
    assert_eq!(r.status, 200);
    assert_eq!(hub.device_row("mac").await.unwrap().held_deletes, 0);
}

/// The note of a hold is best effort: a failure to write it must never turn the 428 the
/// device acts on (it offers Confirm) into a 500.
#[tokio::test]
async fn a_hold_that_cannot_be_noted_is_still_a_428() {
    let hub = Hub::new().await;
    let mut a = a_device_about_to_be_held(&hub).await;
    hub.with_conn(|c| {
        c.execute_batch(
            "CREATE TRIGGER no_holds_u BEFORE UPDATE ON devices WHEN NEW.held_deletes > 0
               BEGIN SELECT RAISE(ABORT, 'no holds'); END;
             CREATE TRIGGER no_holds_i BEFORE INSERT ON devices WHEN NEW.held_deletes > 0
               BEGIN SELECT RAISE(ABORT, 'no holds'); END;",
        )
        .unwrap()
    })
    .await;
    let r = a.try_push(&hub, false).await;
    assert_eq!(r.status, 428, "{:?}", r.json);
    assert!(r.json["deletes"].as_u64().is_some());
}

/// A Seed or a Join re-mints a device's id; the new id names the old one (`replaces`) and
/// the hub retires its row — otherwise a device that left with deletes held would show
/// them held forever under an id that never speaks again. Never itself, never `server`.
#[tokio::test]
async fn a_replaced_device_id_is_retired() {
    let hub = Hub::new().await;
    let mut old = a_device_about_to_be_held(&hub).await;
    assert_eq!(old.try_push(&hub, false).await.status, 428);
    assert_eq!(hub.device_row("mac").await.unwrap().held_deletes, 60);

    let r = hub.raw_changes_q(0, "mac-2", "replaces=mac,mac-2,server").await;
    assert_eq!(r.status, 200);
    let ids: Vec<String> = hub.devices().await.into_iter().map(|d| d.id).collect();
    assert_eq!(ids, vec!["mac-2".to_string()], "the old row is gone; the new one stays");

    // On a snapshot (a joiner) and on a push the same.
    hub.raw_changes_q(0, "old-a", "").await;
    hub.raw_changes_q(0, "old-b", "").await;
    assert_eq!(hub.raw_snapshot_q("device=new-a&replaces=old-a").await.status, 200);
    let body = push_body("new-b", serde_json::json!([]), serde_json::json!([]));
    assert_eq!(hub.raw_push_q(&body, "replaces=old-b", false).await.status, 200);
    let ids: Vec<String> = hub.devices().await.into_iter().map(|d| d.id).collect();
    assert!(!ids.contains(&"old-a".to_string()) && !ids.contains(&"old-b".to_string()), "{ids:?}");
}

/// An edit that TIES with a tombstone (the same millisecond as the delete) is a tie, and
/// ties are never conflicts — in either arrival order. The tombstone rule counted it when
/// the delete arrived first (+1) and not when the edit did (0), so the day's count
/// depended on the order. An edit strictly OLDER than the delete, never accepted here,
/// still counts — it died with the node.
#[tokio::test]
async fn a_node_edit_tied_with_a_tombstone_is_not_a_conflict_in_either_order() {
    // The delete first, then an edit at its very instant.
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    let base = hub.today().await;
    a.delete_subtree(x, 7_000);
    a.sync(&hub).await;
    b.edit_text(x, "typed at the same ms", 7_000);
    let r = b.push(&hub).await;
    assert_eq!((r[0].outcome, r[0].reason), (Outcome::Rejected, Some(Reason::Tombstone)), "a tie still loses to the delete");
    assert_eq!(hub.today().await.1 - base.1, 0, "delete first: a tie is not a conflict");

    // The edit first, then a delete at its very instant (refused: a tie keeps the row).
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    let base = hub.today().await;
    b.edit_text(x, "typed at the same ms", 7_000);
    b.sync(&hub).await;
    a.delete_subtree(x, 7_000);
    a.push(&hub).await;
    assert_eq!(hub.today().await.1 - base.1, 0, "edit first: a tie is not a conflict");

    // Strictly older than the delete, and never accepted: a lost edit.
    let hub = Hub::new().await;
    let (mut a, mut b, x) = two_devices_sharing_x(&hub).await;
    let base = hub.today().await;
    a.delete_subtree(x, 7_000);
    a.sync(&hub).await;
    b.edit_text(x, "typed just before the delete", 6_999);
    b.push(&hub).await;
    assert_eq!(hub.today().await.1 - base.1, 1, "an older edit that died with the node is a conflict");
}

/// The same for templates: a save at the delete's very instant is a tie, never a
/// conflict, in either order; a save strictly older than the delete still counts.
#[tokio::test]
async fn a_template_save_tied_with_a_tombstone_is_not_a_conflict_in_either_order() {
    const PLAN: &str = "New-Feature-Plan";
    async fn pair(hub: &Hub) -> (Device, Device) {
        let mut a = Device::new("mac");
        let mut b = Device::new("ipad");
        a.save_template(PLAN, "Plan", "# Plan", 1_000);
        a.sync(hub).await;
        b.sync(hub).await;
        (a, b)
    }
    // The delete first, then a save at its very instant.
    let hub = Hub::new().await;
    let (mut a, mut b) = pair(&hub).await;
    let base = hub.today().await;
    a.delete_template(PLAN, 7_000);
    a.sync(&hub).await;
    b.save_template(PLAN, "Plan", "# Plan, saved at the same ms", 7_000);
    let r = b.push_templates(&hub).await;
    assert_eq!(r[0].outcome, Outcome::Rejected, "a tie still loses to the delete");
    assert_eq!(hub.today().await.1 - base.1, 0, "delete first: a tie is not a conflict");

    // The save first, then a delete at its very instant.
    let hub = Hub::new().await;
    let (mut a, mut b) = pair(&hub).await;
    let base = hub.today().await;
    b.save_template(PLAN, "Plan", "# Plan, saved at the same ms", 7_000);
    b.sync(&hub).await;
    a.delete_template(PLAN, 7_000);
    a.push_templates(&hub).await;
    assert_eq!(hub.today().await.1 - base.1, 0, "save first: a tie is not a conflict");

    // Strictly older than the delete, never accepted: a lost edit.
    let hub = Hub::new().await;
    let (mut a, mut b) = pair(&hub).await;
    let base = hub.today().await;
    a.delete_template(PLAN, 7_000);
    a.sync(&hub).await;
    b.save_template(PLAN, "Plan", "# Plan, saved just before the delete", 6_999);
    b.push_templates(&hub).await;
    assert_eq!(hub.today().await.1 - base.1, 1, "an older save that died with the template is a conflict");
}

// MARK: - Phase 5.3: the status surface itself (contract v1)

/// A hub over a temp database file (the status listener reads the FILE).
async fn hub_on_disk(tag: &str) -> (Hub, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("pf-hub-status-{tag}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let hub = Hub::on_disk(&dir.join("sync.sqlite")).await;
    (hub, dir)
}

/// The keys of a JSON object, sorted.
fn keys(v: &serde_json::Value) -> Vec<String> {
    let mut k: Vec<String> = v.as_object().unwrap_or_else(|| panic!("not an object: {v}")).keys().cloned().collect();
    k.sort();
    k
}

fn sorted(k: &[&str]) -> Vec<String> {
    let mut v: Vec<String> = k.iter().map(|s| s.to_string()).collect();
    v.sort();
    v
}

/// FLEET's intake rule (a), as FLEET's code checks it (`_iso_time` in its server_status
/// backend): `YYYY-MM-DDTHH:MM:SS`, an optional fraction of any length, then `Z` or `±HH:MM`
/// — and then Python's `datetime.fromisoformat`, which has no year 0 (`fleet_time` adds that
/// floor; `round_trips` checks the rest of "a real instant"). ASCII digits only (`\d` would
/// take any Unicode digit).
const FLEET_TIME: &str =
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$";

/// `days[].date`: a DATE, `YYYY-MM-DD`, and nothing more.
const FLEET_DATE: &str = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$";

fn fleet_time(s: &str) -> bool {
    regex_automata::meta::Regex::new(FLEET_TIME).unwrap().is_match(s) && !s.starts_with("0000-")
}

fn fleet_date(s: &str) -> bool {
    regex_automata::meta::Regex::new(FLEET_DATE).unwrap().is_match(s)
}

/// `YYYY-MM-DDTHH:MM:SSZ` — what FLEET's ISO check and jq's `fromdateiso8601` accept.
fn is_iso_z(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 20
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 => *c == b'-',
            10 => *c == b'T',
            13 | 16 => *c == b':',
            19 => *c == b'Z',
            _ => c.is_ascii_digit(),
        })
}

/// FLEET's `/stats` intake, as `SERVER-TAB.md` describes it: any failure blanks every
/// number on the card. Non-negative integers (a bool is not an int), `database` an object
/// (rule b), exactly 14 consecutive days oldest first, no day with more conflicts than
/// syncs, totals equal to the day sums, unique device ids, and times as rule (a) writes
/// them (`FLEET_TIME`).
async fn fleet_intake(hub: &Hub, s: &serde_json::Value) -> Result<(), String> {
    fn count(v: &serde_json::Value, what: &str) -> Result<i64, String> {
        match v.as_i64() {
            Some(n) if n >= 0 && !v.is_boolean() => Ok(n),
            _ => Err(format!("{what}: not a non-negative integer: {v}")),
        }
    }
    fn time(v: &serde_json::Value, what: &str, nullable: bool) -> Result<(), String> {
        match v {
            serde_json::Value::Null if nullable => Ok(()),
            serde_json::Value::String(t) if fleet_time(t) => Ok(()),
            _ => Err(format!("{what}: not an ISO time: {v}")),
        }
    }
    time(&s["computed_at"], "computed_at", false)?;
    time(&s["last_sync_at"], "last_sync_at", true)?;
    if !s["database"].is_object() {
        return Err(format!("database is not an object: {}", s["database"]));
    }
    for k in ["bytes", "live_nodes", "tombstones", "templates"] {
        count(&s["database"][k], k)?;
    }
    let days = s["days"].as_array().ok_or("days is not an array")?;
    if days.len() != 14 {
        return Err(format!("{} days", days.len()));
    }
    let (mut syncs, mut conflicts) = (0, 0);
    for (i, d) in days.iter().enumerate() {
        let (sy, co) = (count(&d["syncs"], "syncs")?, count(&d["conflicts"], "conflicts")?);
        if co > sy {
            return Err(format!("a day with more conflicts than syncs: {d}"));
        }
        syncs += sy;
        conflicts += co;
        if i > 0 {
            let prev = days[i - 1]["date"].as_str().unwrap().to_string();
            let next: String = hub
                .with_conn(move |c| c.query_row("SELECT date(?1, '+1 day')", [prev], |r| r.get(0)).unwrap())
                .await;
            if d["date"].as_str() != Some(next.as_str()) {
                return Err(format!("days are not consecutive at {d}"));
            }
        }
    }
    let t = &s["totals"];
    if count(&t["syncs_14d"], "syncs_14d")? != syncs
        || count(&t["conflicts_14d"], "conflicts_14d")? != conflicts
        || count(&t["syncs_today"], "syncs_today")? != count(&days[13]["syncs"], "today")?
    {
        return Err(format!("totals differ from the day sums: {t}"));
    }
    let mut ids = std::collections::HashSet::new();
    for d in s["devices"].as_array().ok_or("devices is not an array")? {
        if !ids.insert(d["id"].as_str().unwrap_or("").to_string()) {
            return Err(format!("a duplicate device id: {d}"));
        }
        for k in ["field_set", "behind", "queued", "held_deletes"] {
            count(&d[k], k)?;
        }
        for k in ["label", "model", "app_version"] {
            if !d[k].is_string() {
                return Err(format!("{k} is not a string: {d}"));
            }
        }
        time(&d["last_push_at"], "last_push_at", true)?;
        time(&d["last_pull_at"], "last_pull_at", true)?;
    }
    for k in ["count", "pushes", "pulls", "median_ms", "p99_ms", "errors_5xx", "auth_refused", "live_connections"] {
        count(&s["requests"][k], k)?;
    }
    time(&s["requests"]["since"], "since", false)?;
    for k in ["orphan_repairs", "refused_clock_skew", "refused_invalid"] {
        count(&s["integrity"][k], k)?;
    }
    Ok(())
}

/// Every key on both routes, nested, exactly as contract v1 writes them (the mobile plan's
/// *The status surface — contract v1*, with its 2026-11-30 amendment for Phase 14's `live`,
/// `delivery`, `process` and the devices' `waiting` / `req_*`): a rename anywhere —
/// `conflicts_14d`, a day's `date` — fails here before FLEET's strict intake ever sees it.
/// And the whole `/stats` passes that intake, with a wait held (`live_connections` 1).
#[tokio::test]
async fn w20_the_status_routes_serve_exactly_contract_v1() {
    let (hub, dir) = hub_on_disk("golden").await;
    // Something to count: two devices, one conflict, and an app newer than this hub.
    let mut a = Device::new("mac");
    a.report = "label=Mac&model=Mac17%2C6&appVersion=0.1.0&fieldSet=5&queued=0".into();
    let mut b = Device::new("ipad");
    b.report = "label=iPad&fieldSet=99".into();
    let x = a.create("shared");
    a.sync(&hub).await;
    b.sync(&hub).await;
    a.edit_text(x, "older", 2_000);
    b.edit_text(x, "newer", 3_000);
    b.sync(&hub).await;
    a.sync(&hub).await;
    // …and a wait held by the iPad while the body is read.
    let held = hub.spawn_wait(b.cursor, "ipad", Some(50));
    hub.until_held("ipad").await;

    let h = hub.raw_status("/health", &[]).await;
    assert_eq!(h.status, 200);
    assert_eq!(
        keys(&h.json),
        sorted(&["service", "database", "database_error", "apps", "apps_newer", "version", "protocol", "field_set", "started_at"])
    );
    assert_eq!(h.json["service"], "ok");
    assert_eq!(h.json["database"], "ok");
    assert!(h.json["database_error"].is_null(), "null, not absent: {}", h.json);
    assert_eq!(h.json["apps"], "newer");
    let newer = h.json["apps_newer"].as_array().unwrap();
    assert_eq!(newer.len(), 1);
    assert_eq!(keys(&newer[0]), sorted(&["label", "app_version", "field_set"]));
    assert_eq!((newer[0]["label"].as_str(), newer[0]["app_version"].as_str()), (Some("iPad"), Some("")));
    // The hub crate's own version: 0.3.0 from Phase 14 (live updates), whose additions to
    // this body are contract v1's amendment of 2026-11-30 (Phase 14 C3).
    assert_eq!(h.json["version"], "0.3.0");
    assert_eq!(h.json["protocol"], 1);
    assert_eq!(h.json["field_set"], promptflow_core::wire::FIELD_SET);
    assert!(is_iso_z(h.json["started_at"].as_str().unwrap()));

    let s = hub.raw_status("/stats", &[]).await;
    assert_eq!(s.status, 200);
    let j = &s.json;
    assert_eq!(
        keys(j),
        sorted(&[
            "service", "stats_version", "computed_at", "database", "last_sync_at", "totals", "days", "devices", "requests", "integrity",
            "live", "delivery", "process",
        ])
    );
    assert_eq!((j["service"].as_str(), j["stats_version"].as_i64()), (Some("promptflow-sync"), Some(1)));
    assert_eq!(keys(&j["database"]), sorted(&["bytes", "live_nodes", "tombstones", "templates"]));
    assert_eq!(keys(&j["totals"]), sorted(&["syncs_today", "syncs_14d", "conflicts_14d"]));
    for d in j["days"].as_array().unwrap() {
        assert_eq!(keys(d), sorted(&["date", "syncs", "conflicts"]));
    }
    for d in j["devices"].as_array().unwrap() {
        assert_eq!(
            keys(d),
            sorted(&[
                "id", "label", "model", "app_version", "field_set", "last_push_at", "last_pull_at", "behind", "queued", "held_deletes",
                "waiting", "req_pulls", "req_pushes", "req_waits",
            ])
        );
    }
    assert_eq!(
        keys(&j["requests"]),
        sorted(&["since", "count", "pushes", "pulls", "median_ms", "p99_ms", "errors_5xx", "auth_refused", "live_connections"])
    );
    assert_eq!(keys(&j["integrity"]), sorted(&["orphan_repairs", "refused_clock_skew", "refused_invalid"]));
    assert_eq!(
        keys(&j["live"]),
        sorted(&[
            "wait_max_s", "held_now", "held_peak", "waits", "woken", "immediate", "timed_out", "superseded", "abandoned", "refused",
            "closed", "wake_median_ms", "wake_p99_ms", "wake_buckets",
        ])
    );
    assert_eq!(
        keys(&j["delivery"]),
        sorted(&[
            "batches", "median_ms", "p99_ms", "buckets", "woken_batches", "woken_median_ms", "woken_p99_ms", "woken_buckets", "clamped",
        ])
    );
    assert_eq!(
        keys(&j["process"]),
        sorted(&["cpu_user_ms", "cpu_system_ms", "rss_bytes", "rss_peak_bytes", "footprint_bytes", "open_fds"])
    );
    // Every Phase 14 figure is a non-negative integer (or, under `process`, null where the
    // platform gives none), every bucket list an array of `[ceiling_ms, count]` pairs.
    for block in ["live", "delivery", "process"] {
        for (k, v) in j[block].as_object().unwrap() {
            if k.ends_with("buckets") {
                for pair in v.as_array().unwrap_or_else(|| panic!("{block}.{k}: {v}")) {
                    let pair = pair.as_array().unwrap();
                    assert!(pair.len() == 2 && pair.iter().all(|n| n.as_u64().is_some_and(|n| n > 0)), "{block}.{k}: {v}");
                }
            } else {
                assert!(v.as_u64().is_some() || (block == "process" && v.is_null()), "{block}.{k}: {v}");
            }
        }
    }
    #[cfg(target_os = "macos")]
    for k in ["cpu_user_ms", "cpu_system_ms", "rss_bytes", "rss_peak_bytes", "footprint_bytes", "open_fds"] {
        assert!(j["process"][k].as_u64().is_some(), "process.{k} is served on macOS: {}", j["process"]);
    }

    assert_eq!(j["totals"]["conflicts_14d"], 1);
    assert_eq!(j["database"]["live_nodes"], 1);
    assert_eq!(j["requests"]["live_connections"], 1, "the held wait");
    assert_eq!((j["live"]["held_now"].as_u64(), j["live"]["waits"].as_u64(), j["live"]["wait_max_s"].as_u64()), (Some(1), Some(1), Some(50)));
    let device = |id: &str| j["devices"].as_array().unwrap().iter().find(|d| d["id"] == id).unwrap().clone();
    let mac = device("mac");
    assert_eq!((mac["label"].as_str(), mac["model"].as_str(), mac["field_set"].as_i64()), (Some("Mac"), Some("Mac17,6"), Some(5)));
    assert_eq!(mac["waiting"], false);
    // Two syncs each pulled and pushed; the iPad's first sync had nothing to push.
    assert_eq!((mac["req_pulls"].as_u64(), mac["req_pushes"].as_u64(), mac["req_waits"].as_u64()), (Some(2), Some(2), Some(0)));
    let ipad = device("ipad");
    assert_eq!(ipad["waiting"], true);
    assert_eq!((ipad["req_pulls"].as_u64(), ipad["req_pushes"].as_u64(), ipad["req_waits"].as_u64()), (Some(2), Some(1), Some(1)));
    fleet_intake(&hub, j).await.unwrap();

    hub.live.close();
    assert_eq!(held.await.unwrap().status, 503);
    let s = hub.raw_status("/stats", &[]).await;
    assert_eq!((s.json["requests"]["live_connections"].as_u64(), s.json["live"]["closed"].as_u64()), (Some(0), Some(1)));
    assert_eq!(device_of(&s.json, "ipad")["waiting"], false);
    let _ = std::fs::remove_dir_all(dir);
}

/// One device's entry on a `/stats` body.
fn device_of(stats: &serde_json::Value, id: &str) -> serde_json::Value {
    stats["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == id)
        .unwrap_or_else(|| panic!("no device {id}: {stats}"))
        .clone()
}

/// A hub that has never synced serves `last_sync_at: null` — present and null, never
/// omitted, never "" — and its empty `/stats` still passes FLEET's intake.
#[tokio::test]
async fn a_hub_that_never_synced_serves_null_times() {
    let (hub, dir) = hub_on_disk("fresh").await;
    let s = hub.raw_status("/stats", &[]).await;
    assert_eq!(s.status, 200);
    assert!(s.json.as_object().unwrap().contains_key("last_sync_at"));
    assert!(s.json["last_sync_at"].is_null());
    assert_eq!(s.json["devices"], serde_json::json!([]));
    assert_eq!((s.json["requests"]["median_ms"].as_i64(), s.json["requests"]["p99_ms"].as_i64()), (Some(0), Some(0)));
    fleet_intake(&hub, &s.json).await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// Never served, on either route: node text, notes, template names or bodies, tokens, or
/// anything from the hub's config (the database's path included).
#[tokio::test]
async fn the_status_surface_never_serves_secrets() {
    const CANARY: &str = "Zq7canaryXv";
    let dir = std::env::temp_dir().join(format!("pf-hub-{CANARY}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let hub = Hub::on_disk(&dir.join("sync.sqlite")).await;
    let mut a = Device::new("mac");
    let x = a.create(&format!("text {CANARY}"));
    a.sync(&hub).await;
    let mut n = a.get(x).unwrap().clone();
    n.note = format!("note {CANARY}");
    n.updated_at = 5_000;
    let body = push_body("mac", serde_json::json!([{ "type": "upsert", "node": n }]), serde_json::json!([]));
    assert_eq!(hub.raw_push(&body, false).await.status, 200);
    a.save_template("canary-template", &format!("Name {CANARY}"), &format!("# Body {CANARY}"), 6_000);
    a.sync(&hub).await;
    hub.raw_changes_q(0, "ipad", "").await;
    for path in ["/health", "/stats"] {
        let text = hub.status_text(path).await;
        for secret in [CANARY, harness::BEARER, &dir.display().to_string()] {
            assert!(!text.contains(secret), "{path} served {secret:?}: {text}");
        }
    }
    let _ = std::fs::remove_dir_all(dir);
}

/// The status surface reads on a connection of its own — never the hub's, never under its
/// mutex — so it answers while a push holds both the mutex and a write transaction.
#[tokio::test]
async fn status_answers_while_a_push_holds_the_hub() {
    let (hub, dir) = hub_on_disk("held").await;
    let mut a = Device::new("mac");
    a.create("one");
    a.sync(&hub).await;
    let guard = hub.inner.lock().await;
    guard.with_conn(|c| {
        c.execute_batch("BEGIN IMMEDIATE; INSERT INTO meta (key, value) VALUES ('mid-push', '1');").unwrap()
    });
    let answered = tokio::time::timeout(std::time::Duration::from_secs(2), hub.raw_status("/stats", &[])).await;
    guard.with_conn(|c| c.execute_batch("ROLLBACK;").unwrap());
    drop(guard);
    let r = answered.expect("the status surface waited for the hub");
    assert_eq!(r.status, 200);
    assert_eq!(r.json["database"]["live_nodes"], 1);
    let _ = std::fs::remove_dir_all(dir);
}

/// A database the listener cannot read is UNKNOWN, not zero: `/stats` answers 503 with an
/// error, a `database` whose every figure is null, and no other figure; `/health` says so
/// while still answering. (`golden_an_unreadable_database_answers_503_with_database_an_object`
/// pins every way a database can be unreadable.)
#[tokio::test]
async fn an_unreadable_database_is_unknown_not_zero() {
    use tower::ServiceExt;
    let state = pf_sync_server::status::StatusState {
        db_path: std::env::temp_dir().join(format!("pf-hub-missing-{}/sync.sqlite", Uuid::new_v4())),
        metrics: std::sync::Arc::new(pf_sync_server::metrics::Metrics::new(now_ms())),
    };
    let call = |path: &'static str| {
        let router = pf_sync_server::status::router(state.clone());
        async move {
            let res = router
                .oneshot(axum::http::Request::get(path).body(axum::body::Body::empty()).unwrap())
                .await
                .unwrap();
            let status = res.status().as_u16();
            let bytes = http_body_util::BodyExt::collect(res.into_body()).await.unwrap().to_bytes();
            (status, serde_json::from_slice::<serde_json::Value>(&bytes).unwrap())
        }
    };
    let (status, j) = call("/stats").await;
    assert_eq!(status, 503);
    assert_eq!(keys(&j), sorted(&["service", "stats_version", "computed_at", "database", "error"]));
    assert_eq!(j["error"], "cannot read the database");
    assert_eq!(j["database"], serde_json::json!({ "bytes": null, "live_nodes": null, "tombstones": null, "templates": null }));
    let (status, j) = call("/health").await;
    assert_eq!(status, 200);
    assert_eq!((j["service"].as_str(), j["database"].as_str()), (Some("ok"), Some("error")));
    assert_eq!(j["database_error"], "cannot read the database");
    assert_eq!((j["apps"].as_str(), j["apps_newer"].clone()), (Some("ok"), serde_json::json!([])));
}

/// A pre-identity database (the corrupt August one, between the Phase 6 deploy and the
/// reset) reads as a database error, in the phrase that says what to do.
#[tokio::test]
async fn a_pre_identity_database_is_a_database_error() {
    let (hub, dir) = hub_on_disk("noid").await;
    hub.with_conn(|c| c.execute("DELETE FROM meta WHERE key = 'hub_id'", []).unwrap()).await;
    let h = hub.raw_status("/health", &[]).await;
    assert_eq!(h.json["database"], "error");
    assert_eq!(h.json["database_error"], "no hub identity — a pre-identity database; reset it");
    let _ = std::fs::remove_dir_all(dir);
}

/// A failed data route is remembered for `/health` by its error CODE, and ANY data route
/// that then succeeds — a plain pull, with nobody pushing — clears it.
#[tokio::test]
async fn a_database_error_is_shown_until_any_data_route_succeeds() {
    let (hub, dir) = hub_on_disk("dberr").await;
    hub.with_conn(|c| {
        c.execute_batch(
            "CREATE TRIGGER broken BEFORE INSERT ON devices WHEN NEW.device_id = 'broken'
               BEGIN SELECT RAISE(ABORT, 'disk on fire at /secret/path'); END;",
        )
        .unwrap()
    })
    .await;
    let r = hub.raw_changes(0, "broken").await;
    assert_eq!(r.status, 500);
    let h = hub.raw_status("/health", &[]).await;
    assert_eq!(h.json["database"], "error");
    let phrase = h.json["database_error"].as_str().unwrap().to_string();
    assert!(phrase.starts_with("last write failed: "), "{phrase}");
    assert!(!phrase.contains("secret") && !phrase.contains("fire"), "a code, never the message: {phrase}");
    let r = hub.raw_changes(0, "mac").await;
    assert_eq!(r.status, 200);
    let h = hub.raw_status("/health", &[]).await;
    assert_eq!((h.json["database"].as_str(), h.json["database_error"].is_null()), (Some("ok"), true));
    let _ = std::fs::remove_dir_all(dir);
}

/// `requests` counts what the sync listener answered — the refused ones (401, 413)
/// included, since the meter sits outside the auth layer and the body limit — and never
/// the status listener's own traffic.
#[tokio::test]
async fn the_request_metrics_count_refusals_and_never_status_traffic() {
    let (hub, dir) = hub_on_disk("metrics").await;
    assert_eq!(hub.raw_health(None).await.status, 401);
    assert_eq!(hub.raw_health(Some("wrong-bearer-0123456789abcdef0123456789")).await.status, 401);
    let big = format!(r#"{{"protocolVersion":1,"deviceId":"mac","ops":[],"pad":"{}"}}"#, "x".repeat(pf_sync_server::api::MAX_PUSH_BYTES));
    assert_eq!(hub.raw_push_bytes(big.into_bytes(), false).await.status, 413);
    hub.raw_changes(0, "mac").await;
    hub.raw_snapshot().await;
    for _ in 0..3 {
        hub.raw_status("/stats", &[]).await;
    }
    let r = hub.raw_status("/stats", &[]).await.json["requests"].clone();
    assert_eq!(r["count"], 5, "{r}");
    assert_eq!((r["auth_refused"].as_i64(), r["pushes"].as_i64(), r["pulls"].as_i64()), (Some(2), Some(1), Some(2)));
    assert_eq!(r["errors_5xx"], 0);
    assert!(r["median_ms"].as_i64().unwrap() >= 1);
    let _ = std::fs::remove_dir_all(dir);
}

/// GET only, two routes, 404 for anything else — and nothing at all for a request that
/// carries Cloudflare's headers (a belt for a misrouted tunnel).
#[tokio::test]
async fn the_status_listener_serves_two_get_routes_and_nothing_else() {
    let (hub, dir) = hub_on_disk("routes").await;
    assert_eq!(hub.raw_status("/nowhere", &[]).await.status, 404);
    assert_eq!(hub.raw_status("/v1/health", &[]).await.status, 404);
    assert_eq!(hub.raw_status("/stats", &[("cf-ray", "8d1f-SJC")]).await.status, 404);
    assert_eq!(hub.raw_status("/health", &[("cf-access-jwt-assertion", "x.y.z")]).await.status, 404);
    {
        use tower::ServiceExt;
        let state = pf_sync_server::status::StatusState { db_path: hub.db_path.clone().unwrap(), metrics: hub.metrics.clone() };
        let res = pf_sync_server::status::router(state)
            .oneshot(axum::http::Request::post("/stats").body(axum::body::Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status().as_u16(), 405);
    }
    let _ = std::fs::remove_dir_all(dir);
}

// MARK: - FLEET's intake rules, pinned (golden)
//
// The FLEET Claude's two intake requirements for the status surface:
//   (a) every timestamp is `YYYY-MM-DDTHH:MM:SS[.fff]` followed by `Z` or `±HH:MM`;
//   (b) in `/stats`, `database` is ALWAYS an object — never null, never absent.
// Each test below drives the REAL status router and checks every time-valued place in the
// body, found by walking it, so a time added later under any `*_at` / `since` key is held
// to the rule without anyone remembering to list it here.

/// Every time-valued place in a status body: `(path, value)` for each key ending `_at` or
/// named `since`, each `date`, and any OTHER string shaped like a date — which the caller
/// expects to be none (a time served under a name that hides it).
#[derive(Default, Debug)]
struct TimePlaces {
    times: Vec<(String, serde_json::Value)>,
    dates: Vec<(String, serde_json::Value)>,
    stray: Vec<(String, String)>,
}

fn time_places(v: &serde_json::Value) -> TimePlaces {
    fn walk(v: &serde_json::Value, path: &str, key: &str, out: &mut TimePlaces) {
        match v {
            serde_json::Value::Object(m) => {
                for (k, x) in m {
                    let p = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
                    walk(x, &p, k, out);
                }
            }
            serde_json::Value::Array(a) => {
                for (i, x) in a.iter().enumerate() {
                    walk(x, &format!("{path}[{i}]"), key, out);
                }
            }
            _ if key.ends_with("_at") || key == "since" => out.times.push((path.to_string(), v.clone())),
            _ if key == "date" => out.dates.push((path.to_string(), v.clone())),
            serde_json::Value::String(s)
                if s.len() >= 10 && s.as_bytes()[..10].iter().enumerate().all(|(i, c)| match i {
                    4 | 7 => *c == b'-',
                    _ => c.is_ascii_digit(),
                }) =>
            {
                out.stray.push((path.to_string(), s.clone()))
            }
            _ => {}
        }
    }
    let mut out = TimePlaces::default();
    walk(v, "", "", &mut out);
    out
}

/// Whether `t` names a real instant: SQLite reads it and writes it back byte for byte (a
/// regex alone passes `2025-02-30T25:61:00Z`).
fn round_trips(t: &str, fmt: &str) -> bool {
    let c = rusqlite::Connection::open_in_memory().unwrap();
    c.query_row("SELECT strftime(?1, ?2)", [fmt, t], |r| r.get::<_, Option<String>>(0))
        .unwrap()
        .as_deref()
        == Some(t)
}

/// Rule (a) over a whole body: every time null (where `nullable`) or FLEET's format — and
/// the contract's own narrower form, whole seconds and `Z`, a real instant — every date
/// `YYYY-MM-DD` and a real day, and no stray time. Returns the time places' paths.
fn assert_fleet_times(body: &serde_json::Value, nullable: &[&str]) -> Vec<String> {
    let places = time_places(body);
    for (path, v) in &places.times {
        match v {
            serde_json::Value::Null => {
                let generic = path.split('.').map(|seg| seg.split('[').next().unwrap()).collect::<Vec<_>>().join(".");
                assert!(nullable.contains(&generic.as_str()), "{path} is null, and is never null: {body}");
            }
            serde_json::Value::String(t) => {
                assert!(fleet_time(t), "{path} = {t:?} breaks FLEET's rule (a)");
                assert!(is_iso_z(t), "{path} = {t:?} is not the contract's whole-second Z form");
                assert!(round_trips(t, "%Y-%m-%dT%H:%M:%SZ"), "{path} = {t:?} is not a real instant");
            }
            other => panic!("{path} is neither a time nor null: {other}"),
        }
    }
    for (path, v) in &places.dates {
        let d = v.as_str().unwrap_or_else(|| panic!("{path} is not a string: {v}"));
        assert!(fleet_date(d), "{path} = {d:?} is not YYYY-MM-DD");
        assert!(round_trips(d, "%Y-%m-%d"), "{path} = {d:?} is not a real day");
    }
    assert!(places.stray.is_empty(), "a time served under a name that is not a time's: {:?}", places.stray);
    places.times.iter().map(|(p, _)| p.clone()).collect()
}

/// The checkers above, checked: a verifier that passes everything proves nothing. FLEET's
/// rule takes `.fff` and an offset and refuses the rest; a regex-valid but impossible
/// instant fails the round trip; a time under a name that hides it is found.
#[test]
fn the_fleet_time_checks_refuse_what_fleet_refuses() {
    for ok in ["2026-11-22T14:54:17Z", "2026-11-22T14:54:17.123Z", "2026-11-22T14:54:17.12Z", "2026-11-22T14:54:17+05:30", "2026-11-22T14:54:17.000-08:00", "0001-01-01T00:00:00Z"] {
        assert!(fleet_time(ok), "{ok}");
    }
    for bad in [
        "2026-11-22 14:54:17Z",
        "2026-11-22T14:54:17",
        "2026-11-22T14:54Z",
        "2026-11-22T14:54:17.Z",
        "0000-07-18T07:06:40Z",
        "2026-11-22T14:54:17+0530",
        "-249-10-15T19:33:20Z",
        "10000-01-01T00:00:00Z",
        "",
        "2026-11-22T14:54:17Z ",
        "\u{0663}026-11-22T14:54:17Z",
    ] {
        assert!(!fleet_time(bad), "{bad:?}");
    }
    assert!(fleet_date("2026-11-22") && !fleet_date("2026-11-22T00:00:00Z") && !fleet_date("26-11-22"));
    assert!(round_trips("2024-02-29T12:00:00Z", "%Y-%m-%dT%H:%M:%SZ"));
    assert!(!round_trips("2025-02-29T12:00:00Z", "%Y-%m-%dT%H:%M:%SZ") && !round_trips("2025-02-30", "%Y-%m-%d"));
    let p = time_places(&serde_json::json!({ "seen": "2026-11-22T14:54:17Z", "date": "2026-11-22", "x": [{ "last_at": null }] }));
    assert_eq!((p.times.len(), p.dates.len(), p.stray.len()), (1, 1, 1), "{p:?}");
    assert_eq!(p.stray[0].0, "seen");
}

/// One GET to the status router over `state` — the real router, as the binary serves it.
async fn status_call(state: &pf_sync_server::status::StatusState, path: &str) -> (u16, serde_json::Value, String) {
    use tower::ServiceExt;
    let res = pf_sync_server::status::router(state.clone())
        .oneshot(axum::http::Request::get(path).body(axum::body::Body::empty()).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = http_body_util::BodyExt::collect(res.into_body()).await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    (status, serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path}: not JSON ({e}): {text}")), text)
}

/// GOLDEN (1). A healthy `/stats`: every time on it — `computed_at`, `last_sync_at`, each
/// device's `last_push_at` / `last_pull_at` (one of them never pushed: null), `requests.since`
/// — is FLEET's rule (a), is exactly the stored instant (or this request's clock), and
/// every `days[].date` is a bare `YYYY-MM-DD` ending today; `database` is an object of
/// exactly contract v1's four non-negative integers.
#[tokio::test]
async fn golden_stats_every_time_meets_fleets_rule_and_database_is_an_object() {
    let (hub, dir) = hub_on_disk("golden-times").await;
    let mut a = Device::new("mac");
    a.create("one");
    a.create("two");
    a.sync(&hub).await;
    a.sync(&hub).await;
    assert_eq!(hub.raw_changes(0, "ipad").await.status, 200, "a device that only ever pulled");

    let before = now_ms();
    let s = hub.raw_status("/stats", &[]).await;
    let after = now_ms();
    assert_eq!(s.status, 200, "{}", s.json);
    let j = &s.json;

    // (b): an object, exactly the four keys, each a non-negative integer.
    assert!(j["database"].is_object(), "database: {}", j["database"]);
    assert_eq!(keys(&j["database"]), sorted(&["bytes", "live_nodes", "tombstones", "templates"]));
    for k in ["bytes", "live_nodes", "tombstones", "templates"] {
        assert!(j["database"][k].as_i64().is_some_and(|n| n >= 0), "database.{k}: {}", j["database"][k]);
    }
    assert_eq!(j["database"]["live_nodes"], 2);
    assert!(j["database"]["bytes"].as_i64().unwrap() > 0);

    // (a): every time on the body, found by walking it.
    let mut paths = assert_fleet_times(j, &["last_sync_at", "devices.last_push_at", "devices.last_pull_at"]);
    paths.sort();
    assert_eq!(
        paths,
        sorted(&[
            "computed_at",
            "last_sync_at",
            "devices[0].last_push_at",
            "devices[0].last_pull_at",
            "devices[1].last_push_at",
            "devices[1].last_pull_at",
            "requests.since",
        ]),
        "the time places moved: {j}"
    );

    // …and each is the RIGHT instant, not merely well-formed.
    let iso = pf_sync_server::status::iso_utc;
    let computed = j["computed_at"].as_str().unwrap();
    assert!(iso(before).as_str() <= computed && computed <= iso(after).as_str(), "computed_at {computed} outside [{before}, {after}]");
    assert_eq!(j["requests"]["since"], iso(hub.metrics.started_at_ms));
    let (stored_sync, mac_push, mac_pull, ipad_pull): (String, i64, i64, i64) = hub
        .with_conn(|c| {
            let at = |q: &str| c.query_row(q, [], |r| r.get::<_, i64>(0)).unwrap();
            (
                c.query_row("SELECT value FROM meta WHERE key = 'last_sync_at'", [], |r| r.get(0)).unwrap(),
                at("SELECT last_push_at FROM devices WHERE device_id = 'mac'"),
                at("SELECT last_pull_at FROM devices WHERE device_id = 'mac'"),
                at("SELECT last_pull_at FROM devices WHERE device_id = 'ipad'"),
            )
        })
        .await;
    assert_eq!(j["last_sync_at"], iso(stored_sync.parse().unwrap()));
    let device = |id: &str| j["devices"].as_array().unwrap().iter().find(|d| d["id"] == id).unwrap().clone();
    assert_eq!((device("mac")["last_push_at"].clone(), device("mac")["last_pull_at"].clone()), (iso(mac_push).into(), iso(mac_pull).into()));
    let ipad = device("ipad");
    assert!(ipad.as_object().unwrap().contains_key("last_push_at") && ipad["last_push_at"].is_null(), "never pushed: null, present: {ipad}");
    assert_eq!(ipad["last_pull_at"], iso(ipad_pull));

    // days[].date is a DATE: 14 of them, the last today in the hub's local time.
    let dates: Vec<&str> = j["days"].as_array().unwrap().iter().map(|d| d["date"].as_str().unwrap()).collect();
    assert_eq!(dates.len(), 14);
    let today: String = hub
        .with_conn(|c| c.query_row("SELECT date(?1 / 1000, 'unixepoch', 'localtime')", [after], |r| r.get(0)).unwrap())
        .await;
    assert_eq!(dates[13], today);
    fleet_intake(&hub, j).await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// GOLDEN (1b). A stored time that is not an instant is served as null — unknown — never
/// as "1970-01-01T00:00:00Z" (what SQLite's `CAST('garbage' AS INTEGER)` = 0 made of it)
/// and never as a year with a sign (`-249-10-15T…`, which `strftime` wrote) or a fifth
/// digit; a stored 0 IS the epoch and is served as such.
#[tokio::test]
async fn golden_a_stored_time_that_is_not_an_instant_is_null_never_1970() {
    let (hub, dir) = hub_on_disk("golden-garbage").await;
    hub.with_conn(|c| {
        c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync_at', 'garbage')", []).unwrap();
        c.execute_batch(
            "INSERT INTO devices (device_id, last_push_at, last_pull_at) VALUES
               ('textual',  'abc',               NULL),
               ('empty',    '',                  '12abc'),
               ('ancient',  -70000000000000,     NULL),
               ('year0000', -62150000000000,     NULL),
               ('future',   1000000000000000,    NULL),
               ('fraction', 1763251200000.5,     NULL),
               ('epoch',    0,                   1763251200000);",
        )
        .unwrap();
    })
    .await;
    let s = hub.raw_status("/stats", &[]).await;
    assert_eq!(s.status, 200, "{}", s.json);
    let j = &s.json;
    assert_fleet_times(j, &["last_sync_at", "devices.last_push_at", "devices.last_pull_at"]);
    assert!(j["last_sync_at"].is_null(), "a stored 'garbage' is unknown, not 1970: {}", j["last_sync_at"]);
    let device = |id: &str| j["devices"].as_array().unwrap().iter().find(|d| d["id"] == id).unwrap_or_else(|| panic!("{id}: {j}")).clone();
    for id in ["textual", "empty", "ancient", "year0000", "future", "fraction"] {
        let d = device(id);
        assert!(d["last_push_at"].is_null() && d["last_pull_at"].is_null(), "{id}: {d}");
    }
    let epoch = device("epoch");
    assert_eq!((epoch["last_push_at"].as_str(), epoch["last_pull_at"].as_str()), (Some("1970-01-01T00:00:00Z"), Some("2025-11-16T00:00:00Z")));
    fleet_intake(&hub, j).await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// GOLDEN (2). Every way the status listener can fail to read the database answers 503
/// with `database` an OBJECT of contract v1's four keys: the three counts null (unknown,
/// never 0), and `bytes` the file's length when there is a file to stat, else null. The
/// envelope and the error phrase stay; `computed_at` is rule (a); the path is never served;
/// and `/health` says "error" while its `started_at` stays rule (a).
#[tokio::test]
async fn golden_an_unreadable_database_answers_503_with_database_an_object() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("pf-hub-unreadable-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    // A real hub database, then four ways to spoil one.
    let real = dir.join("real.sqlite");
    {
        let hub = Hub::on_disk(&real).await;
        let mut a = Device::new("mac");
        a.create("one");
        a.sync(&hub).await;
    }
    let corrupt = dir.join("corrupt.sqlite");
    std::fs::copy(&real, &corrupt).unwrap();
    {
        use std::io::{Seek, Write};
        let mut f = std::fs::OpenOptions::new().write(true).open(&corrupt).unwrap();
        f.seek(std::io::SeekFrom::Start(0)).unwrap();
        f.write_all(&[0xAB; 100]).unwrap(); // the 100-byte header: "file is not a database"
    }
    let locked = dir.join("locked.sqlite");
    std::fs::copy(&real, &locked).unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    let locked_bites = std::fs::File::open(&locked).is_err(); // false as root: skip that case
    let text = dir.join("text.sqlite");
    std::fs::write(&text, "not a database\n".repeat(200)).unwrap();
    let foreign = dir.join("foreign.sqlite");
    rusqlite::Connection::open(&foreign).unwrap().execute_batch("CREATE TABLE unrelated (x);").unwrap();
    let a_dir = dir.join("a-directory.sqlite");
    std::fs::create_dir_all(&a_dir).unwrap();
    let len = |p: &std::path::Path| std::fs::metadata(p).unwrap().len() as i64;

    let mut cases: Vec<(&str, std::path::PathBuf, Option<i64>)> = vec![
        ("no file at the path", dir.join("missing/sync.sqlite"), None),
        ("a directory at the path", a_dir.clone(), None),
        ("a hub database with its header overwritten", corrupt.clone(), Some(len(&corrupt))),
        ("a text file", text.clone(), Some(3000)),
        ("a SQLite file that is not a hub's", foreign.clone(), Some(len(&foreign))),
    ];
    if locked_bites {
        cases.push(("a hub database nobody may read (mode 000)", locked.clone(), Some(len(&locked))));
    }
    let metrics = std::sync::Arc::new(pf_sync_server::metrics::Metrics::new(now_ms()));
    for (name, path, bytes) in cases {
        let state = pf_sync_server::status::StatusState { db_path: path.clone(), metrics: metrics.clone() };
        let (status, j, raw) = status_call(&state, "/stats").await;
        assert_eq!(status, 503, "{name}: {j}");
        assert_eq!(keys(&j), sorted(&["service", "stats_version", "computed_at", "database", "error"]), "{name}");
        assert_eq!((j["service"].as_str(), j["stats_version"].as_i64(), j["error"].as_str()), (Some("promptflow-sync"), Some(1), Some("cannot read the database")), "{name}");
        // (b): an object, never null, never absent — the counts null, `bytes` what stat says.
        assert!(j["database"].is_object(), "{name}: database is {}", j["database"]);
        assert_eq!(keys(&j["database"]), sorted(&["bytes", "live_nodes", "tombstones", "templates"]), "{name}");
        for k in ["live_nodes", "tombstones", "templates"] {
            assert!(j["database"][k].is_null(), "{name}: {k} is unknown, not {}", j["database"][k]);
        }
        assert_eq!(j["database"]["bytes"].as_i64(), bytes, "{name}: {}", j["database"]);
        // (a)
        assert_eq!(assert_fleet_times(&j, &[]), vec!["computed_at".to_string()], "{name}");
        assert!(!raw.contains(&dir.display().to_string()) && !raw.contains("sqlite"), "{name}: the path is never served: {raw}");

        let (status, h, _) = status_call(&state, "/health").await;
        assert_eq!((status, h["database"].as_str()), (200, Some("error")), "{name}: {h}");
        assert_eq!(assert_fleet_times(&h, &[]), vec!["started_at".to_string()], "{name}");
    }
    // The same files, readable again, serve 200 — the 503 was the file, not the router.
    let ok = pf_sync_server::status::StatusState { db_path: real, metrics };
    assert_eq!(status_call(&ok, "/stats").await.0, 200);
    let _ = std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600));
    let _ = std::fs::remove_dir_all(dir);
}

/// GOLDEN (3). `/health`'s `started_at` is rule (a) and exactly the process's start — on a
/// healthy database and an unreadable one — and stays rule (a) for a clock outside the
/// four-digit years (clamped: the contract never makes it null), as does `/stats`'s
/// `requests.since`, which is the same instant.
#[tokio::test]
async fn golden_health_started_at_meets_fleets_rule() {
    let (hub, dir) = hub_on_disk("golden-health").await;
    let iso = pf_sync_server::status::iso_utc;
    let h = hub.raw_status("/health", &[]).await;
    assert_eq!((h.status, h.json["database"].as_str()), (200, Some("ok")), "{}", h.json);
    assert_eq!(assert_fleet_times(&h.json, &[]), vec!["started_at".to_string()]);
    assert_eq!(h.json["started_at"], iso(hub.metrics.started_at_ms));

    let unreadable = pf_sync_server::status::StatusState {
        db_path: dir.join("missing/sync.sqlite"),
        metrics: hub.metrics.clone(),
    };
    let (status, j, _) = status_call(&unreadable, "/health").await;
    assert_eq!((status, j["database"].as_str()), (200, Some("error")));
    assert_eq!(j["started_at"], iso(hub.metrics.started_at_ms));

    for (clock, want) in [
        (0, "1970-01-01T00:00:00Z"),
        (i64::MAX, "9999-12-31T23:59:59Z"),
        (1_000_000_000_000_000, "9999-12-31T23:59:59Z"),
        (-70_000_000_000_000, "0001-01-01T00:00:00Z"),
    ] {
        let state = pf_sync_server::status::StatusState {
            db_path: hub.db_path.clone().unwrap(),
            metrics: std::sync::Arc::new(pf_sync_server::metrics::Metrics::new(clock)),
        };
        let (_, h, _) = status_call(&state, "/health").await;
        assert_fleet_times(&h, &[]);
        assert_eq!(h["started_at"], want, "a clock at {clock}");
        let (status, s, _) = status_call(&state, "/stats").await;
        assert_eq!(status, 200);
        assert_fleet_times(&s, &["last_sync_at", "devices.last_push_at", "devices.last_pull_at"]);
        assert_eq!(s["requests"]["since"], want, "a clock at {clock}");
    }
    let _ = std::fs::remove_dir_all(dir);
}

// MARK: - Phase 14: live updates — `GET /v1/wait`, the doorbell (design-p14 §4.1, §6.2)
//
// A wait is held until a row not filed under the waiting device lands past its cursor, and
// answers `changed` — or `changed: false` at its deadline or when a newer wait from the same
// device ends it. Every test that waits a hold out runs on tokio's PAUSED clock, so a 50 s
// hold costs milliseconds and its timing is exact; each hold is also wrapped in a generous
// virtual timeout, so a hold that never ends FAILS rather than hanging the suite.

/// A held wait's answer, or a failure if the hub has not answered within `within` (virtual).
async fn answered(h: tokio::task::JoinHandle<harness::Raw>, within: u64) -> harness::Raw {
    tokio::time::timeout(Duration::from_secs(within), h)
        .await
        .unwrap_or_else(|_| panic!("the wait was not answered within {within} s"))
        .unwrap()
}

/// Two devices that share one node, both caught up: `b`'s cursor is the log's end.
async fn caught_up(hub: &Hub) -> (Device, Device, Uuid) {
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    let x = a.create("shared");
    a.sync(hub).await;
    b.sync(hub).await;
    assert_eq!(b.cursor, hub.latest_seq().await);
    (a, b, x)
}

#[tokio::test(start_paused = true)]
async fn w1_a_wait_answers_at_once_when_another_devices_row_is_already_past_the_cursor() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.create("one");
    a.create("two");
    a.sync(&hub).await;
    let latest = hub.latest_seq().await;
    assert!(latest >= 2);

    let start = Instant::now();
    let r = hub.raw_wait(0, "ipad", Some(50)).await;
    assert_eq!(Instant::now() - start, Duration::ZERO, "answered at arrival");
    assert_eq!(r.status, 200);
    assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "changed": true, "latestSeq": latest}));
    assert_eq!(r.cache, "no-store");
    let c = hub.live();
    assert_eq!((c.waits, c.immediate, c.woken, c.held_now), (1, 1, 0, 0));

    // The same rows are the WRITER's own: past its cursor, they never ring it.
    let start = Instant::now();
    let r = answered(hub.spawn_wait(0, "mac", Some(3)), 60).await;
    assert_eq!((r.status, r.json["changed"].as_bool()), (200, Some(false)), "{}", r.json);
    assert_eq!(Instant::now() - start, Duration::from_secs(3));
    assert_eq!(r.json["latestSeq"], latest);
}

/// On a MULTI-THREAD, real-time runtime, 50 times: a held wait is woken by another device's
/// push, and the page its device pulls next already holds the row — the wake never precedes
/// visibility (the push publishes after its commit, and the hold checks under the mutex).
/// The push runs in a task of its own, on a worker, as the hub's handler does — so a publish
/// placed before the commit really races the woken hold for the mutex (M14.1).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn w2_a_wait_is_woken_by_another_devices_push_and_its_next_page_holds_the_row() {
    for i in 0..50 {
        let hub = std::sync::Arc::new(Hub::new().await);
        let (mut a, b, x) = caught_up(&hub).await;
        let held = hub.spawn_wait(b.cursor, "ipad", Some(10));
        hub.until_held_within("ipad", Duration::from_secs(5)).await;
        let text = format!("PFCANARY edit {i}");
        a.edit_text(x, &text, 10_000 + i);
        let pusher = {
            let hub = hub.clone();
            tokio::spawn(async move {
                a.sync(&hub).await;
                a
            })
        };
        let r = tokio::time::timeout(Duration::from_secs(5), held)
            .await
            .unwrap_or_else(|_| panic!("iteration {i}: the push never woke the wait"))
            .unwrap();
        let a = pusher.await.unwrap();
        assert!(a.outbox_is_empty(), "iteration {i}: the push landed");
        assert_eq!(r.json["changed"], true, "iteration {i}: {}", r.json);
        let latest = r.json["latestSeq"].as_i64().unwrap();
        assert!(latest > b.cursor, "iteration {i}");
        let page = hub.raw_changes(b.cursor, "ipad").await;
        assert_eq!(page.status, 200);
        assert!(
            page.text.contains(&text),
            "iteration {i}: woken, but the next page does not hold the row: {}",
            page.text
        );
        let c = hub.live();
        assert_eq!((c.woken, c.immediate), (1, 0), "iteration {i}");
    }
}

#[tokio::test(start_paused = true)]
async fn w3_a_wait_is_not_woken_by_its_own_push() {
    let hub = Hub::new().await;
    let (_a, mut b, x) = caught_up(&hub).await;
    let cursor = b.cursor;
    let start = Instant::now();
    let held = hub.spawn_wait(cursor, "ipad", Some(10));
    hub.until_held("ipad").await;
    b.edit_text(x, "typed on the iPad", 20_000);
    b.create("and a new row");
    b.sync(&hub).await;
    assert!(hub.latest_seq().await > cursor, "the iPad's own push landed");
    let r = answered(held, 60).await;
    assert_eq!(r.json["changed"], false, "woken by its own push: {}", r.json);
    assert_eq!(Instant::now() - start, Duration::from_secs(10), "held to its deadline");
    let c = hub.live();
    assert_eq!((c.woken, c.immediate, c.timed_out), (0, 0, 1));
}

/// D14.5: the `"server"` rows a device's OWN push caused — here a cascade tombstone for a
/// child it never knew about — do wake it, as its next pull would have delivered them.
#[tokio::test(start_paused = true)]
async fn w4_server_rows_its_own_push_caused_do_wake_it() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    let p = a.create("parent");
    a.sync(&hub).await;
    b.sync(&hub).await;
    a.create_child("a child the iPad never saw", p, 3_000);
    a.sync(&hub).await;
    // The iPad's cursor is past the child's row (so that row cannot ring it), but its replica
    // never saw the child: its delete can name only the parent.
    b.cursor = hub.latest_seq().await;
    let cursor = b.cursor;
    let start = Instant::now();
    let held = hub.spawn_wait(cursor, "ipad", Some(50));
    hub.until_held("ipad").await;
    b.delete_subtree(p, 4_000);
    b.push(&hub).await;
    let r = answered(held, 60).await;
    assert_eq!(r.json["changed"], true, "{}", r.json);
    assert_eq!(Instant::now() - start, Duration::ZERO, "woken by the push, not the deadline");
    let filers: Vec<String> = hub
        .with_conn(|c| {
            let mut st = c.prepare("SELECT device_id FROM oplog WHERE seq > ?1 ORDER BY seq").unwrap();
            st.query_map([cursor], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        })
        .await;
    assert_eq!(filers, ["ipad", "server"], "the iPad's delete, then the hub's cascade");
    assert_eq!(hub.live().woken, 1);
}

#[tokio::test(start_paused = true)]
async fn w5_a_quiet_wait_ends_at_its_hold() {
    let hub = Hub::new().await;
    let start = Instant::now();
    let r = answered(hub.spawn_wait(0, "ipad", Some(7)), 600).await;
    assert_eq!(Instant::now() - start, Duration::from_secs(7));
    assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "changed": false, "latestSeq": 0}));
    assert_eq!(r.cache, "no-store");
    let start = Instant::now();
    let r = answered(hub.spawn_wait(0, "ipad", None), 600).await;
    assert_eq!(Instant::now() - start, Duration::from_secs(50), "absent = the hub's own 50 s");
    assert_eq!(r.json["changed"], false);
    assert_eq!(hub.live().timed_out, 2);
}

#[tokio::test(start_paused = true)]
async fn w6_the_hold_is_clamped_to_one_to_fifty_seconds() {
    let hub = Hub::new().await;
    for (asked, held) in [(0, 1), (1, 1), (49, 49), (50, 50), (51, 50), (500, 50), (u32::MAX, 50)] {
        let start = Instant::now();
        let r = answered(hub.spawn_wait(0, "ipad", Some(asked)), 600).await;
        assert_eq!(r.json["changed"], false);
        assert_eq!(Instant::now() - start, Duration::from_secs(held), "wait={asked}");
    }
}

/// A cursor the log cannot serve — past its end (a restored or reset hub) or below zero —
/// rings at once; its `latestSeq` is the log's end, BELOW the cursor: the "behind" answer the
/// client turns into one ordinary cycle, which meets the 410 or the new identity.
#[tokio::test(start_paused = true)]
async fn w7_a_cursor_past_the_log_answers_changed_at_once() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    a.create("one");
    a.sync(&hub).await;
    let latest = hub.latest_seq().await;
    for since in [latest + 1, latest + 500, -1] {
        let start = Instant::now();
        let r = hub.raw_wait(since, "ipad", Some(50)).await;
        assert_eq!(Instant::now() - start, Duration::ZERO, "since={since}");
        assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "changed": true, "latestSeq": latest}));
    }
    assert_eq!(hub.live().immediate, 3);
}

/// D14.6: a second wait from one device ends the first AT ONCE — within 1 s of virtual time
/// of the second's entry, not merely eventually — answered quiet and counted `superseded`,
/// leaving one hold. (The supersede written as a `select!` branch behind an `if`
/// precondition never fires: the first then runs to its 50 s deadline. M14.5b.)
#[tokio::test(start_paused = true)]
async fn w8_a_second_wait_from_one_device_ends_the_first() {
    let hub = Hub::new().await;
    let first = hub.spawn_wait(0, "ipad", Some(50));
    hub.until_held("ipad").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    let entered = Instant::now();
    let second = hub.spawn_wait(0, "ipad", Some(50));
    let r = answered(first, 120).await;
    assert!(Instant::now() - entered < Duration::from_secs(1), "the first hold outlived its supersede by {:?}", Instant::now() - entered);
    assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "changed": false, "latestSeq": 0}));
    hub.until_held("ipad").await;
    let c = hub.live();
    assert_eq!((c.superseded, c.held_now, c.waits, c.timed_out), (1, 1, 2, 0));
    let r = answered(second, 120).await;
    assert_eq!(Instant::now() - entered, Duration::from_secs(50), "the second keeps its own deadline");
    assert_eq!(r.json["changed"], false);
    let c = hub.live();
    assert_eq!((c.superseded, c.timed_out, c.held_now), (1, 1, 0));
}

#[tokio::test(start_paused = true)]
async fn w9_the_cap_answers_503_and_counts_it() {
    let hub = Hub::new().await;
    let max = pf_sync_server::live::MAX_HELD;
    let holds: Vec<_> = (0..max).map(|i| hub.spawn_wait(0, &format!("device{i}"), Some(50))).collect();
    for i in 0..max {
        hub.until_held(&format!("device{i}")).await;
    }
    let start = Instant::now();
    let r = hub.raw_wait(0, "one-too-many", Some(50)).await;
    assert_eq!(Instant::now() - start, Duration::ZERO, "a refusal is at once — never a hold, never a quiet answer");
    assert_eq!(r.status, 503);
    assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "error": "too many live waits"}));
    assert_eq!(r.cache, "no-store");
    let c = hub.live();
    assert_eq!((c.refused, c.held_now, c.waits), (1, max as u64, max as u64));
    // A device that already holds one is never refused: its new hold replaces the old.
    let again = hub.spawn_wait(0, "device5", Some(50));
    let r = answered(holds.into_iter().nth(5).unwrap(), 120).await;
    assert_eq!((r.status, r.json["changed"].as_bool()), (200, Some(false)));
    assert_eq!(hub.live().refused, 1);
    hub.live.close();
    assert_eq!(answered(again, 120).await.status, 503);
}

/// A push that appends no row — an identical re-offer, or a mass delete held 428 — wakes
/// nobody: the hold runs to its deadline.
#[tokio::test(start_paused = true)]
async fn w10_a_held_or_noop_push_wakes_nobody() {
    let hub = Hub::new().await;
    let mut a = a_device_about_to_be_held(&hub).await;
    let mut b = Device::new("ipad");
    b.sync(&hub).await;
    let cursor = b.cursor;
    let start = Instant::now();
    let held = hub.spawn_wait(cursor, "ipad", Some(20));
    hub.until_held("ipad").await;
    let r = a.try_push(&hub, false).await;
    assert_eq!(r.status, 428, "the mass delete is held");
    let mut c = Device::new("ipad2");
    c.sync(&hub).await;
    let results = c.push_full_state(&hub).await;
    assert!(!results.is_empty() && results.iter().all(|r| r.outcome == Outcome::Applied && r.current.is_none()));
    assert_eq!(hub.latest_seq().await, cursor, "neither push appended a row");
    let r = answered(held, 60).await;
    assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "changed": false, "latestSeq": cursor}));
    assert_eq!(Instant::now() - start, Duration::from_secs(20));
    assert_eq!((hub.live().woken, hub.live().timed_out), (0, 1));
}

/// hyper DROPS a handler whose client went away: the guard counts it `abandoned`, puts the
/// gauge back and frees the device's slot under the cap.
#[tokio::test(start_paused = true)]
async fn w11_a_dropped_wait_is_counted_abandoned_and_frees_its_slot() {
    let hub = Hub::new().await;
    let max = pf_sync_server::live::MAX_HELD;
    let mut holds: Vec<_> = (0..max).map(|i| hub.spawn_wait(0, &format!("device{i}"), Some(50))).collect();
    for i in 0..max {
        hub.until_held(&format!("device{i}")).await;
    }
    assert_eq!(hub.raw_wait(0, "newcomer", Some(50)).await.status, 503, "at the cap");
    let gone = holds.remove(0);
    gone.abort();
    assert!(gone.await.is_err_and(|e| e.is_cancelled()));
    let c = hub.live();
    assert_eq!((c.abandoned, c.held_now), (1, max as u64 - 1));
    assert!(!hub.holds("device0"), "the slot is free");
    let newcomer = hub.spawn_wait(0, "newcomer", Some(50));
    hub.until_held("newcomer").await;
    assert_eq!(hub.live().refused, 1, "the freed slot was taken, not refused");
    hub.live.close();
    for h in holds.into_iter().chain([newcomer]) {
        assert_eq!(answered(h, 120).await.status, 503);
    }
    let c = hub.live();
    assert_eq!((c.abandoned, c.closed, c.held_now), (1, max as u64, 0));
}

/// The hold is timed from ARRIVAL, as the edge times it: while a push holds the hub mutex past
/// the hold's deadline, the wait answers quiet AT its deadline — never after the lock.
#[tokio::test(start_paused = true)]
async fn w12_the_hold_is_timed_from_arrival_while_a_push_holds_the_hub() {
    let hub = Hub::new().await;
    let pushing = hub.inner.lock().await;
    let start = Instant::now();
    let held = hub.spawn_wait(0, "ipad", Some(5));
    let r = answered(held, 120).await;
    assert_eq!(Instant::now() - start, Duration::from_secs(5));
    assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "changed": false, "latestSeq": 0}));
    drop(pushing);
    assert_eq!(hub.live().timed_out, 1);
}

/// A hold never keeps the hub mutex across its wait: with 32 waits held, a push answers at
/// once (a hold that kept the mutex would pass only once the holds timed out, at 50 s).
#[tokio::test(start_paused = true)]
async fn w13_a_push_completes_while_32_waits_are_held() {
    let hub = Hub::new().await;
    let max = pf_sync_server::live::MAX_HELD;
    let holds: Vec<_> = (0..max).map(|i| hub.spawn_wait(0, &format!("device{i}"), Some(50))).collect();
    for i in 0..max {
        hub.until_held(&format!("device{i}")).await;
    }
    let mut a = Device::new("mac");
    a.create("written while 32 devices wait");
    let start = Instant::now();
    a.sync(&hub).await;
    assert_eq!(Instant::now() - start, Duration::ZERO, "the push waited for the holds");
    assert!(a.outbox_is_empty());
    for h in holds {
        let r = answered(h, 120).await;
        assert_eq!(r.json["changed"], true, "every waiting device is woken by the mac's row");
    }
    assert_eq!(Instant::now() - start, Duration::ZERO);
    assert_eq!(hub.live().woken, max as u64);
}

/// A wait is not a pull: no `last_pull_seq`, no `last_pull_at`, no device report, so
/// `behind` and LAST PULL on the status surface never move for one.
#[tokio::test(start_paused = true)]
async fn w15_a_wait_never_records_a_pull() {
    let hub = Hub::new().await;
    let (mut a, b, _x) = caught_up(&hub).await;
    a.create("the iPad is behind by this");
    a.sync(&hub).await;
    async fn raw(hub: &Hub) -> (Option<i64>, Option<i64>, Option<String>) {
        hub.with_conn(|c| {
            c.query_row(
                "SELECT last_pull_seq, last_pull_at, label FROM devices WHERE device_id = 'ipad'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap()
        })
        .await
    }
    let before = raw(&hub).await;
    let behind = hub.device_row("ipad").await.unwrap().behind;
    assert!(behind > 0);
    // An immediate answer, a quiet one, and one with a report-shaped query.
    assert_eq!(hub.raw_wait(b.cursor, "ipad", Some(5)).await.json["changed"], true);
    assert_eq!(answered(hub.spawn_wait(hub.latest_seq().await, "ipad", Some(5)), 60).await.json["changed"], false);
    assert_eq!(hub.raw_wait_q("since=0&device=ipad&wait=1&label=Renamed&queued=9").await.status, 200);
    assert_eq!(raw(&hub).await, before, "a wait wrote the device's row");
    assert_eq!(hub.device_row("ipad").await.unwrap().behind, behind);
    assert!(hub.device_row("nobody").await.is_none());
    assert_eq!(hub.raw_wait(-1, "nobody", Some(1)).await.status, 200);
    assert!(hub.device_row("nobody").await.is_none(), "a wait from an unknown device makes no row");
}

/// D14.16: a wait is an answered request (`count`) but neither a pull, a push nor a latency
/// observation; its own figures are under `live`.
#[tokio::test(start_paused = true)]
async fn w16_waits_are_counted_apart() {
    let hub = Hub::new().await;
    let (_a, b, _x) = caught_up(&hub).await;
    let before = hub.metrics.counts();
    let observed = hub.metrics.latency_observations();
    assert_eq!(answered(hub.spawn_wait(b.cursor, "ipad", Some(30)), 60).await.json["changed"], false);
    assert_eq!(hub.raw_wait(-1, "ipad", None).await.json["changed"], true);
    let after = hub.metrics.counts();
    assert_eq!(after.count, before.count + 2, "every wait is an answered request");
    assert_eq!((after.pulls, after.pushes), (before.pulls, before.pushes), "a wait is not a pull");
    assert_eq!(hub.metrics.latency_observations(), observed, "a wait is not in the latency histogram");
    assert_eq!((after.median_ms, after.p99_ms), (before.median_ms, before.p99_ms));
    assert_eq!(hub.live().waits, 2);
}

// MARK: - Phase 14: the status surface's live figures (step 14.3, design-p14 §4.3)

/// `requests.live_connections` is the number of waits held now — 1 while the iPad's is held, 0
/// once a push has woken it — and the device that holds it reads `waiting`.
#[tokio::test]
async fn w17_live_connections_counts_held_waits() {
    let (hub, dir) = hub_on_disk("w17").await;
    let (mut a, b, x) = caught_up(&hub).await;
    let s = hub.raw_status("/stats", &[]).await;
    assert_eq!(s.json["requests"]["live_connections"], 0);
    assert_eq!(device_of(&s.json, "ipad")["waiting"], false);

    let held = hub.spawn_wait(b.cursor, "ipad", Some(50));
    hub.until_held("ipad").await;
    let s = hub.raw_status("/stats", &[]).await;
    assert_eq!((s.json["requests"]["live_connections"].as_u64(), s.json["live"]["held_now"].as_u64()), (Some(1), Some(1)));
    assert_eq!(device_of(&s.json, "ipad")["waiting"], true);
    assert_eq!(device_of(&s.json, "mac")["waiting"], false, "only the device that holds one");

    a.edit_text(x, "wakes the iPad", 5_000);
    a.sync(&hub).await;
    let r = tokio::time::timeout(Duration::from_secs(5), held).await.expect("the push never woke the wait").unwrap();
    assert_eq!(r.json["changed"], true);
    let s = hub.raw_status("/stats", &[]).await;
    let live = &s.json["live"];
    assert_eq!(s.json["requests"]["live_connections"], 0, "{}", s.json);
    assert_eq!((live["held_now"].as_u64(), live["held_peak"].as_u64(), live["waits"].as_u64(), live["woken"].as_u64()), (Some(0), Some(1), Some(1), Some(1)));
    assert_eq!(device_of(&s.json, "ipad")["waiting"], false);
    let _ = std::fs::remove_dir_all(dir);
}

/// `devices[].req_*`: each route counts under the device id it names — a changes page's and a
/// snapshot's `device` as pulls, a push body's `deviceId`, a wait's `device` — and nothing
/// under `server`, an empty id or a request that names none.
#[tokio::test]
async fn devices_count_their_requests_by_kind() {
    let hub = Hub::new().await;
    let (mut a, _b, x) = caught_up(&hub).await;
    let req = |p: u64, s: u64, w: u64| pf_sync_server::metrics::DeviceReq { pulls: p, pushes: s, waits: w };
    let r = hub.metrics.device_requests();
    assert_eq!((r["mac"], r["ipad"]), (req(1, 1, 0), req(1, 0, 0)));

    assert_eq!(hub.raw_snapshot_q("device=ipad").await.status, 200);
    assert_eq!(hub.raw_snapshot_q("").await.status, 200);
    assert_eq!(hub.raw_wait(-1, "ipad", Some(1)).await.status, 200);
    assert_eq!(hub.raw_wait_q("since=0&device=server").await.status, 400);
    assert_eq!(hub.raw_wait_q("since=0").await.status, 400);
    assert_eq!(hub.raw_changes(0, "server").await.status, 400);
    a.edit_text(x, "a second push", 5_000);
    a.sync(&hub).await;
    let r = hub.metrics.device_requests();
    assert_eq!(r.len(), 2, "{r:?}");
    assert_eq!((r["mac"], r["ipad"]), (req(2, 2, 0), req(2, 0, 1)));
}

/// The delivery figure (§4.3.2): a batch — one push — handed to a device that was ONLINE (its
/// previous pull within the last 60 s) is timed from the push's commit to the pull, on the
/// hub's own clock: real sleeps of ~120 ms show as a median of at least 100 ms. Two pushes
/// are two batches; a device's own rows are never its delivery; and a device whose previous
/// pull is older than a minute (back from the background: `with_conn` backdates it) is timing
/// its absence, and is not counted. M14.26.
#[tokio::test]
async fn w21_delivery_counts_new_batches_to_online_devices() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = caught_up(&hub).await;
    assert_eq!(hub.metrics.delivery.read().all.count, 0, "a device's FIRST pull is no delivery (it had no previous one)");

    a.edit_text(x, "one", 10_000);
    a.sync(&hub).await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    b.pull(&hub).await;
    assert_eq!(b.text(x), "one");
    let d = hub.metrics.delivery.read();
    assert_eq!(d.all.count, 1, "one push, one batch: {d:?}");
    assert!((100..5_000).contains(&d.all.median_ms), "timed from the commit: {d:?}");

    a.pull(&hub).await;
    assert_eq!(hub.metrics.delivery.read().all.count, 1, "the mac pulling its own row is not a delivery");

    a.edit_text(x, "two", 11_000);
    a.sync(&hub).await;
    tokio::time::sleep(Duration::from_millis(5)).await;
    a.edit_text(x, "three", 12_000);
    a.sync(&hub).await;
    b.pull(&hub).await;
    assert_eq!(b.text(x), "three");
    assert_eq!(hub.metrics.delivery.read().all.count, 3, "two pushes before the pull: two batches");

    a.edit_text(x, "four", 13_000);
    a.sync(&hub).await;
    hub.with_conn(|c| c.execute("UPDATE devices SET last_pull_at = last_pull_at - 61000 WHERE device_id = 'ipad'", []).unwrap())
        .await;
    b.pull(&hub).await;
    assert_eq!(b.text(x), "four", "the page itself is served as ever");
    let d = hub.metrics.delivery.read();
    assert_eq!(d.all.count, 3, "a device back after more than a minute is not counted: {d:?}");
    assert_eq!((d.woken.count, d.clamped), (0, 0));
}

/// A backlog after a long gap counts on NO page: page 1 is out by the gap (the device's
/// previous pull is two hours old), and pages 2+ — whose previous pull is page 1, milliseconds
/// ago — by `server_ts >= prev`, since every row of the backlog was committed before it.
/// Revision 1's filter let a backlog's hours-old rows straight into p99. M14.26.
#[tokio::test]
async fn w21b_a_backlog_after_a_long_gap_is_not_counted_on_any_page() {
    let hub = Hub::new().await;
    let (mut a, mut b, _x) = caught_up(&hub).await;
    for i in 0..2_100 {
        a.create(&format!("backlog {i}"));
    }
    a.sync(&hub).await;
    // The backlog is an hour old, and the iPad last looked two hours ago.
    hub.with_conn(|c| {
        c.execute("UPDATE oplog SET server_ts = server_ts - 3600000 WHERE device_id = 'mac'", []).unwrap();
        c.execute("UPDATE devices SET last_pull_at = last_pull_at - 7200000 WHERE device_id = 'ipad'", []).unwrap();
    })
    .await;
    b.pull(&hub).await;
    assert_eq!(b.pull_page_bytes.len(), 2, "a backlog of two pages");
    assert_eq!(b.cursor, hub.latest_seq().await);
    let d = hub.metrics.delivery.read();
    assert_eq!(d.all.count, 0, "a backlog counted on some page: {d:?}");
}

/// The first pull of a device with no previous one — never seen (no `devices` row), only ever
/// pushed (a row with a NULL `last_pull_at`), or whose first push was HELD (the 428's upsert
/// made its row) — answers 200 and counts nothing. A plain `query_row(…)?` of the previous
/// pull would have failed each of them with a 500: the join path where August failed. M14.31.
#[tokio::test]
async fn w21c_the_first_pull_of_an_unknown_or_push_only_device_answers_and_counts_nothing() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    for i in 0..60 {
        a.create(&format!("node {i}"));
    }
    a.sync(&hub).await;
    let pull_at = |id: &'static str| {
        hub.with_conn(move |c| {
            c.query_row("SELECT last_pull_at FROM devices WHERE device_id = ?1", [id], |r| r.get::<_, Option<i64>>(0))
                .unwrap()
        })
    };

    assert!(hub.device_row("stranger").await.is_none());
    let r = hub.raw_changes(0, "stranger").await;
    assert_eq!(r.status, 200, "a device never seen: {}", r.json);

    let mut p = Device::new("pusher");
    p.create("pushed, never pulled");
    assert!(!p.push(&hub).await.is_empty());
    assert_eq!(pull_at("pusher").await, None, "a push-only device's row");
    let r = hub.raw_changes(0, "pusher").await;
    assert_eq!(r.status, 200, "a push-only device: {}", r.json);

    let ids: Vec<Uuid> = hub
        .with_conn(|c| {
            let mut st = c.prepare("SELECT id FROM nodes WHERE deleted = 0").unwrap();
            st.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|s| s.unwrap().parse().unwrap()).collect()
        })
        .await;
    let body = serde_json::to_value(PushRequest {
        protocol_version: PROTOCOL_VERSION,
        device_id: "held".into(),
        ops: ids.iter().map(|id| WireOp::Delete { id: *id, deleted_at: now_ms() }).collect(),
        template_ops: vec![],
    })
    .unwrap();
    assert_eq!(hub.raw_push(&body, false).await.status, 428, "the mass delete is held");
    assert!(hub.device_row("held").await.unwrap().held_deletes > 0);
    assert_eq!(pull_at("held").await, None, "the held push's upsert made a row with no pull");
    let r = hub.raw_changes(0, "held").await;
    assert_eq!(r.status, 200, "a device whose first push was held: {}", r.json);

    let d = hub.metrics.delivery.read();
    assert_eq!((d.all.count, d.clamped), (0, 0), "{d:?}");
}

/// A batch whose commit lies AFTER the pull that hands it over — the hub's clock stepped back
/// between them — is observed as 0 (the first bucket), never as a negative or wrapped age, and
/// counted in `delivery.clamped`.
#[tokio::test]
async fn w21d_a_clock_step_is_clamped_and_counted() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = caught_up(&hub).await;
    a.edit_text(x, "stamped ten minutes ahead", 10_000);
    a.sync(&hub).await;
    hub.with_conn(|c| c.execute("UPDATE oplog SET server_ts = server_ts + 600000 WHERE seq = (SELECT MAX(seq) FROM oplog)", []).unwrap())
        .await;
    b.pull(&hub).await;
    let d = hub.metrics.delivery.read();
    assert_eq!((d.all.count, d.clamped), (1, 1), "{d:?}");
    assert_eq!(d.all.buckets, vec![[1, 1]], "observed as 0");
}

/// §4.3.2: a delivery counts only rows filed under NEITHER the puller NOR `"server"` — so the
/// `"server"` rows a device's OWN push caused (w4's cascade tombstone for a child it never saw)
/// are not its delivery, though the cascade woke it a moment before (D14.5) and it pulls them at
/// once. Counted, they would be a ~0 ms batch in `delivery` AND in `delivery.woken` (the wake
/// was just noted), flattering gate 6's "after a wake" reading.
#[tokio::test(start_paused = true)]
async fn w21e_server_rows_its_own_push_caused_are_not_its_delivery() {
    let hub = Hub::new().await;
    let mut a = Device::new("mac");
    let mut b = Device::new("ipad");
    let p = a.create("parent");
    a.sync(&hub).await;
    b.sync(&hub).await;
    a.create_child("a child the iPad never saw", p, 3_000);
    a.sync(&hub).await;
    b.cursor = hub.latest_seq().await;
    let cursor = b.cursor;
    let held = hub.spawn_wait(cursor, "ipad", Some(50));
    hub.until_held("ipad").await;
    b.delete_subtree(p, 4_000);
    b.push(&hub).await;
    assert_eq!(answered(held, 60).await.json["changed"], true, "the cascade woke it (w4)");
    assert_eq!(hub.live().woken, 1);
    let filers: Vec<String> = hub
        .with_conn(|c| {
            let mut st = c.prepare("SELECT device_id FROM oplog WHERE seq > ?1 ORDER BY seq").unwrap();
            st.query_map([cursor], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        })
        .await;
    assert_eq!(filers, ["ipad", "server"], "the iPad's delete, then the hub's cascade");
    b.pull(&hub).await;
    assert_eq!(b.cursor, hub.latest_seq().await, "the pull handed both rows over");
    let d = hub.metrics.delivery.read();
    assert_eq!((d.all.count, d.woken.count), (0, 0), "its own push's cascade counted as a delivery: {d:?}");
}

/// `delivery.woken_*` is the deliveries a wake caused: a pull made within 10 s of a wait
/// answered `changed` to that device. The same device's pull 11 s after the wake counts in
/// `batches` only.
#[tokio::test(start_paused = true)]
async fn w22_a_pull_after_a_wake_counts_as_woken() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = caught_up(&hub).await;
    let held = hub.spawn_wait(b.cursor, "ipad", Some(50));
    hub.until_held("ipad").await;
    a.edit_text(x, "rings the iPad", 10_000);
    a.sync(&hub).await;
    assert_eq!(answered(held, 60).await.json["changed"], true);
    tokio::time::sleep(Duration::from_secs(2)).await;
    b.pull(&hub).await;
    let d = hub.metrics.delivery.read();
    assert_eq!((d.all.count, d.woken.count), (1, 1), "{d:?}");

    a.edit_text(x, "found by a poll", 11_000);
    a.sync(&hub).await;
    tokio::time::sleep(Duration::from_secs(9)).await;
    b.pull(&hub).await;
    assert_eq!(b.text(x), "found by a poll");
    let d = hub.metrics.delivery.read();
    assert_eq!((d.all.count, d.woken.count), (2, 1), "11 s after the wake: no wake's delivery: {d:?}");
}

/// §4.1.4: a wait answered AT ARRIVAL (`immediate`: a foreign row already past the cursor —
/// a commit that landed between a cycle's end and the re-arm, common while editing) is a wake
/// too: it notes the device as woken, so the pull it causes counts in `delivery.woken`.
#[tokio::test(start_paused = true)]
async fn w22b_a_pull_after_an_immediate_answer_counts_as_woken() {
    let hub = Hub::new().await;
    let (mut a, mut b, x) = caught_up(&hub).await;
    a.edit_text(x, "already past the iPad's cursor", 10_000);
    a.sync(&hub).await;
    let r = hub.raw_wait(b.cursor, "ipad", Some(50)).await;
    assert_eq!(r.json["changed"], true, "{}", r.json);
    let c = hub.live();
    assert_eq!((c.immediate, c.woken), (1, 0), "answered at arrival, not woken by a commit");
    tokio::time::sleep(Duration::from_secs(2)).await;
    b.pull(&hub).await;
    assert_eq!(b.text(x), "already past the iPad's cursor");
    let d = hub.metrics.delivery.read();
    assert_eq!((d.all.count, d.woken.count), (1, 1), "the pull an immediate answer caused is a wake's delivery: {d:?}");
}

/// `live.wake_*` is the hub's own share of a wake: from the push's COMMIT to the woken hold's
/// answer — not from the hold's arrival (a hold entered at 0 and woken by a push at 3 s is a
/// 1 ms wake, never 3 s), and including whatever the answer waited for after the commit (a
/// check held 2 s by the hub mutex is a 2 s wake).
#[tokio::test(start_paused = true)]
async fn w23_the_wake_is_timed_from_the_commit() {
    let hub = Hub::new().await;
    let (mut a, b, x) = caught_up(&hub).await;
    let held = hub.spawn_wait(b.cursor, "ipad", Some(50));
    hub.until_held("ipad").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    a.edit_text(x, "pushed at three seconds", 10_000);
    a.sync(&hub).await;
    assert_eq!(answered(held, 60).await.json["changed"], true);
    assert_eq!(hub.metrics.live.wake.read().buckets, vec![[1, 1]], "timed from the hold's arrival, not the commit");

    let cursor = hub.latest_seq().await;
    let held = hub.spawn_wait(cursor, "ipad", Some(50));
    hub.until_held("ipad").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    {
        // A foreign row commits and is published while the hub stays busy for 2 s after it.
        let busy = hub.inner.lock().await;
        let seq = busy.with_conn(|c| {
            c.execute(
                "INSERT INTO oplog (device_id, node_id, op, payload, server_ts)
                 SELECT device_id, node_id, op, payload, server_ts FROM oplog WHERE seq = ?1",
                [cursor],
            )
            .unwrap();
            c.last_insert_rowid()
        });
        hub.live.publish(seq);
        tokio::time::sleep(Duration::from_secs(2)).await;
        drop(busy);
    }
    assert_eq!(answered(held, 60).await.json["changed"], true);
    let w = hub.metrics.live.wake.read();
    assert_eq!(w.buckets, vec![[1, 1], [2_000, 1]], "{w:?}");
    assert_eq!((w.median_ms, w.p99_ms, hub.live().woken), (1, 2_000, 2));
}

/// D14.2: every changes page and every health answer names `liveWait: 50`, asked or not —
/// and on a page it is the LAST key, so the page is v0.2.0's bytes with `,"liveWait":50`
/// before the closing brace (compat cell 3 compares exactly that).
#[tokio::test]
async fn w18_pages_and_health_name_live_wait() {
    let hub = Hub::new().await;
    let (_a, _b, _x) = caught_up(&hub).await;
    for since in [0, 1] {
        let page = hub.raw_changes(since, "watcher").await;
        assert_eq!(page.json["liveWait"], 50);
        assert!(page.text.ends_with(r#","liveWait":50}"#), "liveWait is not the page's last key: {}", page.text);
        assert_eq!(page.text.matches("liveWait").count(), 1);
    }
    let h = hub.raw_health(Some(harness::BEARER)).await;
    assert_eq!(h.json["liveWait"], 50);
    let gone = hub.raw_changes(9_999, "watcher").await;
    assert_eq!(gone.status, 410);
    assert!(gone.json.get("liveWait").is_none(), "an error body names no capability");
}

/// Less `liveWait`, a page is exactly v1's key set — the keys v0.2.0 writes for that page.
#[tokio::test]
async fn w19_without_live_wait_a_page_is_v1s_key_set() {
    let hub = Hub::new().await;
    let (_a, _b, _x) = caught_up(&hub).await;
    let page = hub.raw_changes(0, "watcher").await;
    let old: serde_json::Value = serde_json::from_str(&page.text.replace(r#","liveWait":50"#, "")).unwrap();
    assert_eq!(keys(&old), sorted(&["protocolVersion", "ops", "latestSeq", "hubId", "restoreGen"]));
    let mut with = sorted(&["protocolVersion", "ops", "latestSeq", "hubId", "restoreGen"]);
    with.push("liveWait".into());
    with.sort();
    assert_eq!(keys(&page.json), with);
    let h = hub.raw_health(Some(harness::BEARER)).await;
    let mut old_health = keys(&h.json);
    old_health.retain(|k| k != "liveWait");
    assert_eq!(
        old_health,
        sorted(&["protocolVersion", "latestSeq", "liveNodes", "tombstones", "liveTemplates", "templateTombstones",
                 "fieldSet", "hubId", "restoreGen", "uptime", "perDevice"])
    );
}

/// D14.8: `close()` (SIGINT) ends every hold at once with a 503 — the graceful drain never
/// waits up to 50 s for one.
#[tokio::test(start_paused = true)]
async fn w24_shutdown_ends_every_hold_at_once() {
    let hub = Hub::new().await;
    let holds: Vec<_> = ["mac", "ipad", "iphone"].iter().map(|d| hub.spawn_wait(0, d, Some(50))).collect();
    for d in ["mac", "ipad", "iphone"] {
        hub.until_held(d).await;
    }
    let start = Instant::now();
    hub.live.close();
    for h in holds {
        let r = answered(h, 120).await;
        assert_eq!(r.status, 503);
        assert_eq!(r.json, serde_json::json!({"protocolVersion": 1, "error": "the hub is restarting"}));
        assert_eq!(r.cache, "no-store");
    }
    assert_eq!(Instant::now() - start, Duration::ZERO);
    let c = hub.live();
    assert_eq!((c.closed, c.held_now, c.timed_out), (3, 0, 0));
}

/// A wait is read-only: it neither clears a WRITE failure `/health` names (a read succeeds on
/// a full disk while every pull and push fails) nor records one of its own — its errors are
/// answered as `/v1/health`'s are, never through the data routes' answer. M14.29.
#[tokio::test]
async fn w25_a_wait_never_clears_a_write_failure() {
    let (hub, dir) = hub_on_disk("waiterr").await;
    // A read failure of the wait's own: answered 500, and NOT recorded.
    hub.with_conn(|c| c.execute_batch("ALTER TABLE oplog RENAME TO oplog_away;").unwrap()).await;
    let r = hub.raw_wait(0, "mac", Some(1)).await;
    assert_eq!((r.status, r.json["error"].as_str()), (500, Some("internal error")));
    assert_eq!(r.cache, "no-store");
    hub.with_conn(|c| c.execute_batch("ALTER TABLE oplog_away RENAME TO oplog;").unwrap()).await;
    let h = hub.raw_status("/health", &[]).await;
    assert_eq!(h.json["database"], "ok", "a wait's read failure is not a 'last write failed'");
    // A write failure, recorded by a pull; then a wait answered 200 leaves it standing.
    hub.with_conn(|c| {
        c.execute_batch(
            "CREATE TRIGGER broken BEFORE INSERT ON devices WHEN NEW.device_id = 'broken'
               BEGIN SELECT RAISE(ABORT, 'disk on fire'); END;",
        )
        .unwrap()
    })
    .await;
    assert_eq!(hub.raw_changes(0, "broken").await.status, 500);
    assert_eq!(hub.raw_status("/health", &[]).await.json["database"], "error");
    let r = hub.raw_wait(-1, "broken", Some(1)).await;
    assert_eq!((r.status, r.json["changed"].as_bool()), (200, Some(true)));
    let h = hub.raw_status("/health", &[]).await;
    assert_eq!(h.json["database"], "error", "a wait cleared the write failure");
    // Any DATA route that succeeds still clears it, as before.
    assert_eq!(hub.raw_changes(0, "mac").await.status, 200);
    assert_eq!(hub.raw_status("/health", &[]).await.json["database"], "ok");
    let _ = std::fs::remove_dir_all(dir);
}

/// A wait arriving AFTER `close()` — on a keep-alive connection hyper still serves — answers
/// 503 at once: `close()` stores its value even with no hold subscribed, and each hold reads
/// it right after subscribing.
#[tokio::test(start_paused = true)]
async fn w26_a_wait_arriving_after_close_answers_503_at_once() {
    let hub = Hub::new().await;
    hub.live.close();
    let start = Instant::now();
    let r = answered(hub.spawn_wait(0, "ipad", Some(50)), 120).await;
    assert_eq!(Instant::now() - start, Duration::ZERO, "held after close");
    assert_eq!((r.status, r.json["error"].as_str()), (503, Some("the hub is restarting")));
    let c = hub.live();
    assert_eq!((c.closed, c.held_now), (1, 0));
}

/// The wait names its device: absent, empty and the reserved `"server"` are refused 400, as is
/// a query that does not parse — each an ErrorResponse with `protocolVersion`, never a hold.
#[tokio::test]
async fn a_wait_names_its_device_or_is_refused() {
    let hub = Hub::new().await;
    for q in ["since=0", "since=0&device=", "since=0&device=server", "since=x&device=mac", "device=mac&wait=-5"] {
        let r = hub.raw_wait_q(q).await;
        assert_eq!(r.status, 400, "{q}");
        assert_eq!(r.json["protocolVersion"], 1, "{q}: {}", r.json);
        assert!(r.json["error"].is_string(), "{q}");
        assert_eq!(r.cache, "no-store");
    }
    assert_eq!(hub.live().waits, 0);
}
