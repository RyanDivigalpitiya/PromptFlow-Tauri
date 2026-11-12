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

/// Auth is not optional, and a probe cannot tell which gate it failed.
#[tokio::test]
async fn every_endpoint_needs_both_credentials() {
    let hub = Hub::new().await;
    assert_eq!(hub.raw_health(None).await.status, 401, "no bearer at all");
    assert_eq!(
        hub.raw_health(Some("wrong-token")).await.status,
        401,
        "a wrong bearer is indistinguishable from a missing one"
    );
    assert_eq!(hub.raw_health(Some(harness::BEARER)).await.status, 200);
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
/// generation (FIELD_SETs 4 and 5).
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
    assert_eq!(keys(&page.json), ["hubId", "latestSeq", "ops", "protocolVersion", "restoreGen"]);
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
    assert_eq!(pf_sync_server::hub::Hub::mark_restored(&path).unwrap(), 1);
    let restored = Hub::on_disk(&path).await;
    assert_eq!(restored.raw_health(Some(harness::BEARER)).await.json["hubId"], id.as_str());
    assert_eq!(restored.raw_health(Some(harness::BEARER)).await.json["restoreGen"], 1);
    assert_eq!(restored.raw_push(&body, false).await.json["restoreGen"], 1);
    assert_eq!(restored.raw_changes(0, "ipad").await.json["restoreGen"], 1);
    assert_eq!(restored.raw_snapshot().await.json["restoreGen"], 1);
    drop(restored);
    assert_eq!(pf_sync_server::hub::Hub::mark_restored(&path).unwrap(), 2, "it counts");

    // A fresh database (a reset): a different hub.
    let fresh = Hub::new().await;
    let other = fresh.raw_health(Some(harness::BEARER)).await.json["hubId"].clone();
    assert!(other.is_string() && other != id.as_str(), "a reset hub must not pass for the old one: {other}");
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
            // The real client: every node its own delete, in uuid order, 21 to a push.
            _ => {
                let mut all: Vec<Uuid> = trees
                    .iter()
                    .flat_map(|(r, k)| std::iter::once(*r).chain(k.iter().copied()))
                    .collect();
                all.sort();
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
