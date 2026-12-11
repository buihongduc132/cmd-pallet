# agent-suggest (learn): philosophy / higher-order directions — bhd-notes
Mode M2 (self-read). Read-only; no cmd/skill/manifest written.
Source: Slack #bhd-notes (C0C1KJ3T2KD), 322 top-level msgs + 270 threads / 6403 replies, 2026-09-14 → 2026-12-10, read via `slackcli conversations read`. Base URL https://dy-swarm.slack.com/archives/C0C1KJ3T2KD/p<ts-without-dot>.

## Key finding
- Keywords philosophy / higher-order / metacognition / double-loop / meta-prompt: 0 hits in channel (all msgs + replies). The channel does NOT hold the 2026-12-03 meta-family directions (those live in `_references/meta/intention.md`).
- What the channel DOES hold: repeated "structural root cause, not patch" directions = the operational form of higher-order thinking (WHY a class of bug exists, what drives it). Posted under the user account (U09342855FW); some posts are bot-relayed under same token, so only short imperative posts are counted as user words.

## Learned [L1-n]
- [L1] "What is structurely INCORRECT / BAD / AGAINST bad practice in OUR implementation cause all of these bugs. HOW to structure the implementation / code to ELIMINATE them. NOT monkey patch , but fixing from the root cause ; Do we need any extra fields" — 2 (09-21, 09-22) — p1789972143904989, p1790077118145779. Result both times: ONE defect class (3 calc engines; cadence not a first-class field) -> single-brain refactor plan (flow/plans/calc-recalc-single-brain, p1790161539613029).
- [L2] Fan-out audit by lane (calc / FX / split-brain git archaeology / docs+guards), read-only, then consolidated report "3-5 line summary | WIP, not found | notes" + "max 10 lines ROOT CAUSE and how to COMPLETELY fix" — 1 explicit + reused in 09-22 — p1789972143904989 (replies: "delegate sub agents (cli agent agy)... fans them out, multiple in parallel").
- [L3] "lots of card invoice KEEP regressed again and again" / "recurrently we are putting both OT and timesheet into 1 dashboard. This is incorrect" — 2 (09-20, 09-21) — p1789932636298769, p1790000624244679 (asks cmd-pallet/10-plans-declarative). Recurrence = trigger to climb from instance to class.
- [L4] Theater test: "is it having recent activities? ... exact feature these are fixing, it is related to the functionalities or theatering. How many test do they added and do these theater as well?" — 2 (09-14) — p1789412961342679, p1789414038480549. Judge work by what it drives (user function), not by artifacts.
- [L5] Separate concerns: "2 separate works: refactor (migrate) ; bug fix (RED)" + "ALL code 100% migrated first... 1 unify way of calc run" — 1 (09-24) — p1790251276773509 (thread p1790250487636719).
- [L6] Seek the contradiction class, not instances: "this is exactly the kind of findings that we are trying to find — things that could end up in deadlock / unexpected behavior / 2 rules stating contradict things. Follow this kind of finding. Create assumption / decide later. Current TBD." — 1 (09-30) — CF-003 post p1790747575176199; challenges CF-001/002/004/005 ("What contradict here? WHAT 0 rows, what 1 row?") show user tests the stated cause.
- [L7] Anti-deflection: "what the fuck is the kind of cunning ... Why the FUCK keep deflecting?" ("MERGED" vs "NOT DEPLOYED") — 1 (09-15) — p1789436041578709. Definition of done = literal user outcome.
- [L8] Unify naming/taxonomy as governing layer: "Each of these <thing>:<thing> ARE the gramma. UNIFY them. It is multiple level. ... 1 single file" — 1 (09-20) — p1789894094666649.
- [L9] Meta-failure of agents codified 11-11 (BAD-BEHAVIOR NP-01..NP-24: input-as-outcome, meta-work over engineering, false done) — 8 posts — p1794413146833739..p1794413196564899; already became skill `non-progress` + family non-progress. Not a new target.
- [L10] Anti-pattern guard from the user: "A missing precondition that produces a green exit code" lesson (fail-closed) — agent-authored (not user) — p1790135338396409; example of cause-class naming, evidence only.

## Overlap inventory (UPDATE candidates, not new)
- `meta` family (meta-thinking, meta-building, meta-prompt) — covers generic hoi(X) climb; lacks a bug/regression-class "what drives it" recipe. 
- `20-troubleshoot-recurrence-problem` — recurrence -> deepest root cause + eliminate (ANGRY). Covers ~70% of L1+L3. 
- `10-troubleshoot-from-symptom`, `audit-flipflop-classes`, `thinking-scope-resistance`, `philosophy` (testing only), `dy-brain-to-philosophy`, `to-higher-order-jd` (failures -> JD instance of meta-building).

## Proposed tree
- Option A (recommended): NO new family. 2 updates + 1 optional new cmd.
```
meta  (cmd-family/meta.yml)                         [update]
├── meta-building.md — add worked axis X=cause: "instance -> defect class -> governing structure (field/single owner/gate)". Uses L1,L3,L5 as examples.            [update]
└── _references/meta/cause-ladder.md — 1 ref: ladder instance -> class -> structural cause -> eliminating structure; "extra field/single source" checklist; evidence L1.   [new ref]
20-troubleshoot-recurrence-problem.md — add step "fan-out lanes (code / data-flow / split-brain archaeology / docs+guards) + report shape [L2]"; link to cause-ladder.   [update]
philosophy  (cmd-family/philosophy.yml)             [update only if user wants domain beyond testing]
└── philosophy-<domain>.md — e.g. philosophy-calculation (single-brain, idempotent, no derive-then-patch) harvested from the calc refactor; only on user OK.  [new, optional]
```
- Option B (only if user wants a dedicated entry): single cmd `cause-structural` — arg=<bugs/thread links>; steps: read problems -> name defect class -> fan-out read-only lanes -> report (3-5 line summary | WIP not found | notes; <=10 line root cause + complete fix; extra fields?). Overlaps 20-troubleshoot-recurrence-problem >=70% -> prefer A.
- Layers admin/ops/use: NO evidence (no managed system) -> not proposed.

## Open questions [Q1-n]
- [Q1] The directions you meant (philosophy / higher-order / meta-prompt) are not in bhd-notes; they sit in 2026-12-03 sessions (meta intention). Point at another channel/thread/session, or accept L1-L8 as the target?
- [Q2] Option A (extend meta-building + recurrence cmd) or B (new `cause-structural` cmd)?
- [Q3] Add `philosophy-<domain>` for calc/idempotency philosophy from the beet calc refactor, or keep it in repo flow/philosophy of beet-orches?
- [Q4] Should L4 (theater test) and L7 (anti-deflection) go to `non-progress` instead (already its domain)? Suggested: yes, no new node.

## Next
User revises -> invoke cmd `to-pi-cmd` on revised tree.
