//! The Project Tracker's derivation (decisions D3, D4 and D5 of the Project Tracker plan):
//! from a node set, the projects → stages → phases that COUNT, with their numbers, and each
//! node's EFFECTIVE role. One pure function, `derive`, says all of it.
//!
//! It is written twice — here, and `src/lib/tracker.ts` in the frontend — and both are
//! pinned to one language-neutral fixture, `fixtures/tracker_cases.json` (`fixtures.rs`
//! runs it here). Change both or neither, and the fixture first.
//!
//! THE RULES (D3), read off a node's own flag (`NodeRec::tracker_role`), its kind and its
//! place, never enforced on a write:
//!   * a PROJECT is a ROOT node (`parent` null) flagged `project`;
//!   * a STAGE is a direct child of a project, flagged `stage`;
//!   * a PHASE is a direct child of a stage whose kind is not a divider (`line`) and whose
//!     flag is not `notPhase` — whatever other flag it carries: a `project` or `stage`
//!     flag on a stage's child is dormant there, and the node is a phase;
//!   * nothing else is anything. A phase's children are nothing, flagged or not.
//!
//! A flag where its rule does not hold — a project flag on a non-root, a stage flag
//! outside a project, a `notPhase` flag anywhere but on a stage's child — is DORMANT: it
//! stays on the node, counts for nothing, and counts again if the node moves back. Only a
//! phase is limited by kind: D3 names no kind for a project or a stage, so a divider
//! flagged one counts (whether the ⋯ menu offers the flag on a divider is the menu's call).
//!
//! NUMBERING (D4): STAGE n is the stage's place among its project's stages, top to bottom;
//! PHASE n restarts at 1 in every stage. A child that is not a stage (or not a phase)
//! takes no number, so demoting, deleting or moving one away closes the numbers up.
//! Projects are not numbered; they come in root order. "Top to bottom" is the store's
//! sibling order, `sibling_order` (position, then the uuid's BYTES — for canonical uuid
//! strings the same order as the strings, which is what the frontend's mirror compares).
//! `derive` sorts every list it reads itself, so a source may hand them over in any order.
//!
//! COMPLETION (D5) is each phase's own `is_completed`, carried as it is. Nothing here hides
//! a completed node, and completion never changes a role or a number.
//!
//! COST. `derive` reads the roots list, the children of each project and the children of
//! each stage — never deeper, and never a phase's subtree: O(roots + those lists), however
//! many nodes sit below them (an outline can hold 11k, and the store runs this on local
//! commits). `Overlay` reads the state a transaction started from at the same cost, so a
//! commit can diff the two with `Tracker::newly_tracked` (D6's bold).

use crate::model::{sibling_order, NodeKind, NodeRec, TrackerRole};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// What `derive` reads: a node's record, and a parent's child list.
pub trait TrackerSource {
    /// The node's record, if it exists.
    fn node(&self, id: Uuid) -> Option<&NodeRec>;
    /// The ids of exactly the nodes whose record names `parent` — the roots for `None` —
    /// in ANY order: `derive` sorts them itself.
    fn children(&self, parent: Option<Uuid>) -> Cow<'_, [Uuid]>;
}

/// What a node IS in the tracker, as derived. Absent for every node that is none of the
/// three, dormant flags included.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EffectiveRole {
    Project,
    /// STAGE `number` of `project`.
    Stage { project: Uuid, number: u32 },
    /// PHASE `number` of `stage`, in `project`.
    Phase { project: Uuid, stage: Uuid, number: u32 },
}

impl EffectiveRole {
    pub fn kind(self) -> RoleKind {
        match self {
            Self::Project => RoleKind::Project,
            Self::Stage { .. } => RoleKind::Stage,
            Self::Phase { .. } => RoleKind::Phase,
        }
    }
}

/// An effective role without its place and number — what D6 compares across a commit.
/// Serialized as the fixture spells it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RoleKind {
    Project,
    Stage,
    Phase,
}

/// A project, with its stages in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedProject {
    pub id: Uuid,
    pub stages: Vec<TrackedStage>,
}

/// A stage, numbered from 1 within its project, with its phases in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedStage {
    pub id: Uuid,
    pub number: u32,
    pub phases: Vec<TrackedPhase>,
}

/// A phase, numbered from 1 within its stage, and its own completion (D5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedPhase {
    pub id: Uuid,
    pub number: u32,
    pub is_completed: bool,
}

/// `derive`'s answer: the tree, in root order, and every tracked node's effective role.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Tracker {
    pub projects: Vec<TrackedProject>,
    roles: HashMap<Uuid, EffectiveRole>,
}

impl Tracker {
    /// `id`'s effective role; `None` for a node that is not a project, stage or phase —
    /// one with a dormant flag included — and for an id the source did not hold.
    pub fn role(&self, id: Uuid) -> Option<EffectiveRole> {
        self.roles.get(&id).copied()
    }

    /// No project counts. (D9: the pane is drawn only while one does.)
    pub fn is_empty(&self) -> bool {
        self.projects.is_empty()
    }

    /// Every tracked node in document order: each project, then each of its stages
    /// followed by that stage's phases.
    pub fn ids(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.projects.iter().flat_map(|p| {
            std::iter::once(p.id).chain(
                p.stages
                    .iter()
                    .flat_map(|s| std::iter::once(s.id).chain(s.phases.iter().map(|ph| ph.id))),
            )
        })
    }

    /// The nodes that are NEWLY a project, stage or phase here compared with `before`, in
    /// document order — what D6 bolds after a local gesture: a promotion, the children
    /// that become phases when their parent is made a stage, a node created, moved or
    /// indented into a stage, the stages and phases a re-promoted project wakes. A node
    /// that keeps its kind and only changes its place or number (a phase moved to another
    /// stage, a stage renumbered) is not new, so an un-bolded one stays un-bolded. Reads
    /// only this tracker's nodes.
    pub fn newly_tracked(&self, before: &Tracker) -> Vec<Uuid> {
        self.ids()
            .filter(|id| before.role(*id).map(EffectiveRole::kind) != self.role(*id).map(EffectiveRole::kind))
            .collect()
    }
}

/// THE derivation (D3, D4, D5); the module comment states its rules and its cost.
pub fn derive<S: TrackerSource + ?Sized>(src: &S) -> Tracker {
    let mut out = Tracker::default();
    for p in ordered(src, None) {
        if p.tracker_role != Some(TrackerRole::Project) {
            continue;
        }
        out.roles.insert(p.id, EffectiveRole::Project);
        let mut stages = Vec::new();
        for s in ordered(src, Some(p.id)) {
            if s.tracker_role != Some(TrackerRole::Stage) {
                continue;
            }
            let number = stages.len() as u32 + 1;
            out.roles.insert(s.id, EffectiveRole::Stage { project: p.id, number });
            let mut phases = Vec::new();
            for ph in ordered(src, Some(s.id)) {
                if ph.kind == NodeKind::Line || ph.tracker_role == Some(TrackerRole::NotPhase) {
                    continue;
                }
                let number = phases.len() as u32 + 1;
                out.roles.insert(ph.id, EffectiveRole::Phase { project: p.id, stage: s.id, number });
                phases.push(TrackedPhase { id: ph.id, number, is_completed: ph.is_completed });
            }
            stages.push(TrackedStage { id: s.id, number, phases });
        }
        out.projects.push(TrackedProject { id: p.id, stages });
    }
    out
}

/// `parent`'s children in sibling order (a listed id with no record is skipped).
fn ordered<S: TrackerSource + ?Sized>(src: &S, parent: Option<Uuid>) -> Vec<&NodeRec> {
    let mut v: Vec<&NodeRec> = src.children(parent).iter().filter_map(|id| src.node(*id)).collect();
    v.sort_by(|a, b| sibling_order(a, b));
    v
}

/// A plain owned node set with a child index — for the fixture, tests and any caller
/// that has records but no store.
#[derive(Debug, Clone, Default)]
pub struct NodeSet {
    nodes: HashMap<Uuid, NodeRec>,
    children: HashMap<Option<Uuid>, Vec<Uuid>>,
}

impl NodeSet {
    /// A later record with the same id replaces an earlier one.
    pub fn new(nodes: impl IntoIterator<Item = NodeRec>) -> Self {
        let mut set = NodeSet::default();
        for rec in nodes {
            set.insert(rec);
        }
        set
    }

    pub fn insert(&mut self, rec: NodeRec) {
        let id = rec.id;
        if let Some(old) = self.nodes.insert(id, rec) {
            if let Some(list) = self.children.get_mut(&old.parent) {
                list.retain(|x| *x != id);
            }
        }
        let parent = self.nodes[&id].parent;
        self.children.entry(parent).or_default().push(id);
    }

    pub fn get(&self, id: Uuid) -> Option<&NodeRec> {
        self.nodes.get(&id)
    }
}

impl TrackerSource for NodeSet {
    fn node(&self, id: Uuid) -> Option<&NodeRec> {
        self.nodes.get(&id)
    }

    fn children(&self, parent: Option<Uuid>) -> Cow<'_, [Uuid]> {
        Cow::Borrowed(self.children.get(&parent).map_or(&[][..], |v| &v[..]))
    }
}

/// A source as it was BEFORE a transaction: `base` (the state after it) with each
/// touched node's before-image put back — `None` for a node the transaction created —
/// which is exactly the store's per-transaction `before` map. So a commit can derive both
/// sides and ask `Tracker::newly_tracked` what D6 bolds, without copying the outline.
///
/// Building one costs O(touched nodes); a child list no touched node lives in (before or
/// after) is the base's own, and one that a touched node does is rebuilt from the base's.
pub struct Overlay<'a, S: ?Sized> {
    base: &'a S,
    before: &'a HashMap<Uuid, Option<NodeRec>>,
    /// The parent lists a touched node lives in, before or after.
    dirty: HashSet<Option<Uuid>>,
    /// Touched nodes by the parent their before-image names.
    restored: HashMap<Option<Uuid>, Vec<Uuid>>,
}

impl<'a, S: TrackerSource + ?Sized> Overlay<'a, S> {
    pub fn new(base: &'a S, before: &'a HashMap<Uuid, Option<NodeRec>>) -> Self {
        let mut dirty = HashSet::new();
        let mut restored: HashMap<Option<Uuid>, Vec<Uuid>> = HashMap::new();
        for (id, image) in before {
            if let Some(now) = base.node(*id) {
                dirty.insert(now.parent);
            }
            if let Some(was) = image {
                dirty.insert(was.parent);
                restored.entry(was.parent).or_default().push(*id);
            }
        }
        Overlay { base, before, dirty, restored }
    }
}

impl<S: TrackerSource + ?Sized> TrackerSource for Overlay<'_, S> {
    fn node(&self, id: Uuid) -> Option<&NodeRec> {
        match self.before.get(&id) {
            Some(image) => image.as_ref(),
            None => self.base.node(id),
        }
    }

    fn children(&self, parent: Option<Uuid>) -> Cow<'_, [Uuid]> {
        if !self.dirty.contains(&parent) {
            return self.base.children(parent);
        }
        let mut ids: Vec<Uuid> = self
            .base
            .children(parent)
            .iter()
            .filter(|id| !self.before.contains_key(id))
            .copied()
            .collect();
        if let Some(back) = self.restored.get(&parent) {
            ids.extend(back);
        }
        Cow::Owned(ids)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{fixtures_dir, TrackerFile};
    use crate::model::GAP;
    use std::cell::RefCell;

    fn rec(id: u128, parent: Option<u128>, position: i64, role: Option<TrackerRole>) -> NodeRec {
        let mut r = NodeRec::new(String::new(), NodeKind::BulletPoint, parent.map(Uuid::from_u128), position);
        r.id = Uuid::from_u128(id);
        r.tracker_role = role;
        r
    }

    fn u(id: u128) -> Uuid {
        Uuid::from_u128(id)
    }

    fn cases() -> TrackerFile {
        let p = fixtures_dir().join("tracker_cases.json");
        serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap()
    }

    fn records(case: &crate::fixtures::TrackerCase) -> Vec<NodeRec> {
        case.nodes.iter().map(|n| n.to_rec()).collect()
    }

    /// The `Overlay` reads exactly the state before a transaction, for every fixture case
    /// and three shapes of transaction: one that deleted everything, one that moved every
    /// node to the roots with its flag cleared, and one that created a node in each list.
    #[test]
    fn an_overlay_reads_the_state_before_the_transaction() {
        for case in cases().cases {
            let recs = records(&case);
            let want = derive(&NodeSet::new(recs.clone()));
            let images: HashMap<Uuid, Option<NodeRec>> =
                recs.iter().map(|r| (r.id, Some(r.clone()))).collect();

            let deleted = NodeSet::default();
            assert_eq!(derive(&Overlay::new(&deleted, &images)), want, "{}: after a delete-all", case.name);

            let flattened = NodeSet::new(recs.iter().enumerate().map(|(i, r)| {
                let mut r = r.clone();
                r.parent = None;
                r.position = -(i as i64) * GAP;
                r.tracker_role = Some(TrackerRole::Project);
                r
            }));
            assert_eq!(derive(&Overlay::new(&flattened, &images)), want, "{}: after a flatten", case.name);

            let mut grown = NodeSet::new(recs.clone());
            let mut created = HashMap::new();
            for (i, parent) in std::iter::once(None).chain(recs.iter().map(|r| Some(r.id))).enumerate() {
                let mut n = rec(0xC0DE_0000 + i as u128, None, 0, Some(TrackerRole::Stage));
                n.parent = parent;
                created.insert(n.id, None);
                grown.insert(n);
            }
            assert_eq!(derive(&Overlay::new(&grown, &created)), want, "{}: after creating a node in every list", case.name);
        }
    }

    /// The fixture's dormant / restored pair as one transaction: the store's before map for
    /// the move back is the moved nodes' images from the dormant case.
    #[test]
    fn the_move_back_wakes_the_dormant_stage_and_project() {
        let file = cases();
        let find = |prefix: &str| file.cases.iter().find(|c| c.name.starts_with(prefix)).expect(prefix);
        let away = records(find("dormant:"));
        let back = records(find("restored:"));
        let after = NodeSet::new(back.clone());
        let images: HashMap<Uuid, Option<NodeRec>> = away
            .iter()
            .filter(|r| back.iter().any(|b| b.id == r.id && b.parent != r.parent))
            .map(|r| (r.id, Some(r.clone())))
            .collect();
        assert_eq!(images.len(), 2, "the pair moves exactly two nodes");
        let before = derive(&Overlay::new(&after, &images));
        assert_eq!(before, derive(&NodeSet::new(away)));
        let now = derive(&after);
        // The woken stage and its phases, the woken project and everything under it; the
        // stage after the woken one was already a stage, so it is not new (only renumbered).
        let woken: Vec<Uuid> = now.newly_tracked(&before);
        let stage = now.projects[0].stages[1].id;
        let project = now.projects[1].id;
        let mut want = vec![stage];
        want.extend(now.projects[0].stages[1].phases.iter().map(|p| p.id));
        want.extend(now.ids().skip_while(|id| *id != project));
        assert_eq!(woken, want);
        assert!(!woken.contains(&now.projects[0].stages[2].id));
    }

    const P: u128 = 0x100;
    const S1: u128 = 0x110;
    const S2: u128 = 0x120;

    /// A project with two stages: S1 holds phases 0x111, 0x112; S2 holds 0x121; and a
    /// plain child 0x130 with children 0x131, a divider 0x132 and a notPhase 0x133.
    fn outline() -> Vec<NodeRec> {
        let mut v = vec![
            rec(P, None, 0, Some(TrackerRole::Project)),
            rec(S1, Some(P), GAP, Some(TrackerRole::Stage)),
            rec(0x111, Some(S1), GAP, None),
            rec(0x112, Some(S1), 2 * GAP, None),
            rec(S2, Some(P), 2 * GAP, Some(TrackerRole::Stage)),
            rec(0x121, Some(S2), GAP, None),
            rec(0x130, Some(P), 3 * GAP, None),
            rec(0x131, Some(0x130), GAP, None),
            rec(0x132, Some(0x130), 2 * GAP, None),
            rec(0x133, Some(0x130), 3 * GAP, Some(TrackerRole::NotPhase)),
        ];
        v[8].kind = NodeKind::Line;
        v
    }

    /// One local commit, as the store will run it: `edit` changes the outline, every node
    /// it touched has its before-image recorded, and the commit diffs the two sides.
    fn commit(edit: impl FnOnce(&mut Vec<NodeRec>)) -> (Tracker, Vec<Uuid>) {
        let old = outline();
        let mut new = old.clone();
        edit(&mut new);
        let mut before: HashMap<Uuid, Option<NodeRec>> = HashMap::new();
        for r in &new {
            match old.iter().find(|o| o.id == r.id) {
                Some(o) if o == r => {}
                Some(o) => {
                    before.insert(r.id, Some(o.clone()));
                }
                None => {
                    before.insert(r.id, None);
                }
            }
        }
        let after = NodeSet::new(new);
        let then = derive(&Overlay::new(&after, &before));
        assert_eq!(then, derive(&NodeSet::new(old)), "the overlay reads the old outline");
        let now = derive(&after);
        let newly = now.newly_tracked(&then);
        (now, newly)
    }

    fn at(v: &mut [NodeRec], id: u128) -> &mut NodeRec {
        v.iter_mut().find(|r| r.id == u(id)).unwrap()
    }

    #[test]
    fn a_promotion_to_stage_makes_its_children_phases_and_all_of_them_are_new() {
        let (now, newly) = commit(|v| at(v, 0x130).tracker_role = Some(TrackerRole::Stage));
        // The divider and the notPhase child are not phases, so they are not new either.
        assert_eq!(newly, vec![u(0x130), u(0x131)]);
        assert_eq!(now.role(u(0x130)), Some(EffectiveRole::Stage { project: u(P), number: 3 }));
    }

    #[test]
    fn a_node_created_or_moved_into_a_stage_is_new_but_one_moved_between_stages_is_not() {
        let (_, newly) = commit(|v| v.push(rec(0x999, Some(S2), 2 * GAP, None)));
        assert_eq!(newly, vec![u(0x999)]);
        let (_, newly) = commit(|v| {
            let n = at(v, 0x131);
            n.parent = Some(u(S2));
            n.position = 0;
        });
        assert_eq!(newly, vec![u(0x131)]);
        // A phase moved to another stage keeps its kind: nothing to bold, even though it,
        // and the phase it left behind, are renumbered.
        let (now, newly) = commit(|v| {
            let n = at(v, 0x111);
            n.parent = Some(u(S2));
            n.position = 0;
        });
        assert_eq!(newly, Vec::<Uuid>::new());
        assert_eq!(now.role(u(0x112)), Some(EffectiveRole::Phase { project: u(P), stage: u(S1), number: 1 }));
    }

    #[test]
    fn a_demotion_or_a_completion_makes_nothing_new() {
        let (now, newly) = commit(|v| at(v, S1).tracker_role = None);
        assert!(newly.is_empty());
        // D4: the numbers close up.
        assert_eq!(now.role(u(S2)), Some(EffectiveRole::Stage { project: u(P), number: 1 }));
        assert_eq!(now.role(u(0x111)), None);
        let (_, newly) = commit(|v| at(v, 0x111).is_completed = true);
        assert!(newly.is_empty());
    }

    #[test]
    fn re_promoting_a_project_wakes_its_stages_and_phases() {
        // Before: the project flag cleared; after: set again — the stage flags under it
        // were dormant all along and count again.
        let old = {
            let mut v = outline();
            v[0].tracker_role = None;
            v
        };
        let then = derive(&NodeSet::new(old));
        assert!(then.is_empty());
        let now = derive(&NodeSet::new(outline()));
        assert_eq!(
            now.newly_tracked(&then),
            [P, S1, 0x111, 0x112, S2, 0x121].map(u).to_vec()
        );
    }

    /// A source that records what `derive` asked it for.
    struct Spy {
        set: NodeSet,
        nodes: RefCell<HashSet<Uuid>>,
        lists: RefCell<HashSet<Option<Uuid>>>,
    }

    impl TrackerSource for Spy {
        fn node(&self, id: Uuid) -> Option<&NodeRec> {
            self.nodes.borrow_mut().insert(id);
            self.set.node(id)
        }
        fn children(&self, parent: Option<Uuid>) -> Cow<'_, [Uuid]> {
            self.lists.borrow_mut().insert(parent);
            self.set.children(parent)
        }
    }

    /// The cost bound: `derive` reads the roots, each project's children and each stage's
    /// children, and nothing else — not a plain root's subtree (here 2,000 nodes), not a
    /// phase's children, not what sits under a project's plain child.
    #[test]
    fn derive_reads_only_the_roots_the_projects_children_and_the_stages_children() {
        let mut recs = outline();
        recs.push(rec(0x200, None, GAP, None));
        for i in 0..1000u128 {
            recs.push(rec(0x10_000 + i, Some(0x200), i as i64, None));
            recs.push(rec(0x20_000 + i, Some(0x10_000 + i), 0, Some(TrackerRole::Stage)));
        }
        recs.push(rec(0x1110, Some(0x111), 0, None));
        let spy = Spy { set: NodeSet::new(recs), nodes: RefCell::default(), lists: RefCell::default() };
        let t = derive(&spy);
        assert_eq!(t.projects.len(), 1);
        let lists = spy.lists.into_inner();
        assert_eq!(lists, HashSet::from([None, Some(u(P)), Some(u(S1)), Some(u(S2))]));
        let read = spy.nodes.into_inner();
        let want: HashSet<Uuid> = [P, 0x200, S1, S2, 0x130, 0x111, 0x112, 0x121].map(u).into();
        assert_eq!(read, want);
    }
}
