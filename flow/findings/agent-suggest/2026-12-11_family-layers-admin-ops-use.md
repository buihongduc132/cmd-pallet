# agent-suggest-cmd report — `<cmd-family>-{admin / ops / use}` layering

Mode: M2 self-read (existing families) + M1 guided (user layer definition [U2] in `cli-agent-cmd/cmds/pi/_references/agent-suggest/intention.md`).
Source thread: https://dy-swarm.slack.com/archives/C0C3ZSV856Z/p1796987900405999

## Learned
- [L1] 2-layer split already used 3x, names drift: `slack-goal-{management,use}`, `ppql-{management,use}`, `maus-group-{upsert,manage,use}` — evidence: `cmd-family/slack-goal.yml`, `ppql.yml`, `maus-context.yml`.
- [L2] 3-layer split exists as 3 separate families: `n8n-build` (≈admin) / `n8n-exe` (≈ops, live reconcile) / `n8n-use` (use as-is) — `cmd-family/n8n-*.yml` (user rename 2026-10-01).
- [L3] Context-level split: `maus-operate-context` (operator/admin: GitOps, ports, config) vs `maus-context` (user/consumer) — `cmd-family/maus-*.yml`.
- [L4] Admin-only families exist: `agent-admin`, `hindsight-management`, `as-ops`, `cloudflare` — no use layer needed.
- [L5] User rule for every split (verbatim): ppql "anything that is !task + !automation are consider as management"; slack-goal "Management will be how to config it ... use is how to invoke it".
- [L6] No written convention: each family picks its own suffix (`-management`, `-manage`, `-config`, `-operate`, `-build`, `-exe`) → agents cannot route by layer.

## Proposed tree
```
skill-cmd  (cmd-family/skill-cmd.yml)                               [update]
└── _references/to-pi-cmd/
    ├── family-layers.md      — NEW. Layer convention: admin = setup/config/management; ops = day-to-day     [new]
    │                           management work (only when evidence); use = end-user usage. Suffix
    │                           `<family>-admin|-ops|-use`; 2 vs 3 layer test; legacy-name map.
    └── family-handling.md    — add 1 pointer line → family-layers.md in Upsert checklist.            [update]

agent-suggest (cmd-family/agent-suggest.yml)                          [update]
└── agent-suggest-cmd.md      — step 6 reads family-layers.md instead of inline layer text (DRY).    [update]

Rename candidates (each = separate to-pi-cmd run, aliases keep old names):
├── slack-goal-management  → slack-goal-admin                                                        [rename?]
├── ppql-management        → ppql-admin                                                              [rename?]
├── maus-group-upsert      → maus-group-admin ; maus-group-manage → maus-group-ops                   [rename?]
├── maus-operate-context   → (keep) mark layer: admin in manifest                                    [update?]
└── n8n-build / n8n-exe / n8n-use → (keep, user-named) add `layer:` field admin / ops / use          [update?]
Manifest field (all layered families): `layer: admin|ops|use` per entry → routing by layer.          [new field]
```

## Open questions
- [Q1] Rename legacy `-management` → `-admin`, or keep old names + `layer:` field only?
- [Q2] n8n: merge 3 families into one `n8n` family with 3 layers, or keep 3 families (user-named)?
- [Q3] `layer:` manifest field: mandatory for all families or only layered ones?

Next: user revises → invoke cmd to-pi-cmd on revised tree.
