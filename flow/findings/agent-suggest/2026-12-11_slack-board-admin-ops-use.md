# agent-suggest: slack-board admin / ops / use (2026-12-11)
Mode: M2 self-read (+ M1 for user words in slack-dash intention). Read-only; no cmd/skill/manifest written.

## Learned
- [L1] Use layer exists, 6 cmds, ~16 refs, 1 script (curl wrapper). Evidence: `~/.pi/agent/cmd-family/slack-dash.yml`; intention U0-U23 (Slack #slack-board C0CQMF7UH16 thread 1796814139.588929).
- [L2] Existing family mixes layers: `-use` (CRUD/search/views) = USE; `-autotag`, `-link`, `-link-recent`, `-status` = day-to-day ticket management = OPS. No ADMIN member. Evidence: yml entries.
- [L3] Ops pattern "bulk-curate tickets": user words "Clear all: slack-board tasks created by workflow / by JIra INtegration Plus / by Rovo; move it to archive for me." (thread 1796762188.853989); "Tag + link ... Then move all of it slack-board ticket to the current correct state, most of the are WIP already (anything that is deploy then mark as DONE)" (thread 1796715755.133459). Count 2. Covered partly by autotag/status; bulk archive/cleanup by source has NO cmd.
- [L4] Ops pattern "enroll threads": add `:slack-dashboard:` to unmarked roots, skip `:skull:`, last 72h. User: "enroll ALL slack thread that not :skull: during last 72 hours". Tool: `python -m ingest.enroll [--hours 72] [--channel C..] [--apply]` (dry run default). Modes `SLACK_BOARD_ENROLL=all|optin`. Evidence: slack-board USAGE.md, flow/intentions/2026-12-06_enroll-all-channels.md. No cmd.
- [L5] Ops pattern "auto rules": emoji->topic rules + match->transition rules via `save_emoji_rule`/`preview_emoji_rule`; user "configuration page to config auto thing ... if match then transition ticket". Evidence: intentions/2026-12-09_auto-rules.md, API.md. No cmd.
- [L6] Admin = deploy: `ops/deploy/deploy.sh` only (never hand-roll `docker run`); builds image at HEAD, recreates container on bhd-main4 :8794, tailscale serve :18795, proof = `/healthz` sha == HEAD. Lesson L1 (lost PORT env, migration race). Evidence: deploy.sh, AGENTS.md, location.md.
- [L7] Admin = Slack app + tokens: Consul KV `creds/slack/dy-swarm/app-slack-dashboard/{bot,user,app}_token`; READ scopes + `reactions:write emoji:read`; Socket Mode events; WRITE token = slackcli `slack-manager` user (`SLACK_WRITE_TOKEN_KEY`); missing user_token = exit 2 in enroll=all. Evidence: SETUP.md, USAGE.md env table.
- [L8] Admin = env/config knobs: `SLACK_CHANNELS`, `SLACK_BOARD_WRITE_CHANNELS` (live C0C1KJ3T2KD), `SLACK_BOARD_ENROLL`, `SLACK_BOARD_IGNORE_CHANNELS` (`__*`), `SYNC_INTERVAL`, `MARK_USERS`. Backups: back up `app.db`; `slack.db` rebuildable. uid 10001 volume. Evidence: USAGE.md, SETUP.md, deploy.sh.
- [L9] Admin = hooks: external plugin repo `/data/c4t/apps/slack-board/hooks-root/hooks`, `hooks.env` secret (`SLACK_BOARD_HOOK_SECRET`, 600), validate (`python -m hooks.cli validate`), healthz `.hooks`, audit file rotation, umask/o+rx gotcha (L6), no client-trusted headers (L5). Evidence: docs/HOOKS.md, _STATE.example.md, lessons_learn/hooks/*. User: "hooks stay separate ... another gitops repository". Intention 2026-12-10_hooks.md.
- [L10] Admin = emoji sync: the status/mark emoji (`:slack-dashboard-<status>:`) and sigil lists synced by `slack-configuration` `scripts/sync-emoji.py --list flow/as-code/workspace/emoji.yml` (+ cc/sg sigils); proof `added: 0 skipped/problem: 0`. Daemon `emoji-sync` (pm2, 600s) was stopped on bhd-main2. User: "sync slack-dashboard emoji". Evidence: cmd-pallet flow/guides/2026-12-10_deploy-sync-chain.md steps 4+6, known gaps.
- [L11] Admin test/ops discipline: pytest via pueue group `slack-board:py` / `slack-board:test` (max 4); `python3 web/build.py` builds UI; lessons: pueue `sh -c` hang (L3), live proof by abw read-only after deploy (many `docs(proof)` commits). Evidence: AGENTS.md, git log.
- [L12] Use pattern: read ticket board = health -> snapshot/jq -> hash URL; slack-write routes (`create_ticket`, `post_reply`, `forward`) are irreversible, need `X-Slack-Board: 1`, write LAST (lesson L2). Two-phase ticket creation + ticket-number + forward/copy-link are new USE features not in refs (api.md pinned to sha 13da6e3, live is newer). Evidence: intentions 2026-12-10_two-phase-ticket-creation, _ticket-number, _conversation-copy-forward.
- [L13] Staleness: `api.md` says 8 statuses, USAGE.md/user say Backlog+Planning (10 statuses, 2026-12-09 backlog-planning); `/api/view_threads`, `/api/forward`, typed links, app-card fields not in refs. Evidence: git log, intentions.

## Proposed tree
slack-board  (cmd-family/slack-board.yml)   [RENAME of slack-dash.yml; keep slack-dash-* as aliases]
├── slack-board-context.md    — TOC + invariants + layer router (admin/ops/use) + location; replaces slack-dash-context   [update+rename]
├── ADMIN (management / setup)
│   ├── slack-board-admin-deploy.md  — run `ops/deploy/deploy.sh`, healthz sha proof, rollback, hooks validate; never hand-roll docker. [new] (L6,L9,L11)
│   ├── slack-board-admin-slack-app.md — Slack app scopes, Consul tokens, READ/WRITE token, Socket Mode, enroll mode, allow-lists, ignore patterns. [new] (L7,L8)
│   ├── slack-board-admin-emoji.md — sync `:slack-dashboard*:` emoji via slack-configuration sync-emoji; daemon state; proof 0/0. [new] (L10)
│   └── slack-board-admin-hooks.md — hooks repo, secret, validate, audit rotation, perms gotchas. [new, could fold into admin-deploy] (L9)
├── OPS (day-to-day ticket management)
│   ├── slack-board-ops-autotag.md — feat+layer tags + topics; = slack-dash-autotag   [rename]
│   ├── slack-board-ops-link.md — typed links; = slack-dash-link   [rename]
│   ├── slack-board-ops-link-recent.md — = slack-dash-link-recent (24h default)   [rename]
│   ├── slack-board-ops-status.md — wip/done moves, C2A lowestEnv; = slack-dash-status; add 10 statuses   [rename+update]
│   ├── slack-board-ops-enroll.md — dry-run then `--apply` enroll of recent unmarked threads, skip `:skull:`, window arg (72h default). [new] (L4)
│   ├── slack-board-ops-cleanup.md — bulk archive / untrack tickets by source (workflow, Jira+, Rovo, stale), dry-run list first. [new] (L3)
│   └── slack-board-ops-rules.md — emoji->topic + match->transition auto rules (list/preview/save). [new, low evidence] (L5)
├── USE (end-user usage)
│   ├── slack-board-use.md — health, search, read, ticket CRUD, tag/note/topic, saved views, create/reply/forward (Slack writes with guard); = slack-dash-use   [rename+update] (L12)
│   └── (views refs only: mindmap, topics, timeline, notify, search stay as refs)
└── _references/slack-board/ — move `_references/slack-dash/*`; ADD `admin-config.md` (env table), `statuses.md` (10 lifecycle), `slack-writes.md` (irreversible rules), `deploy.md`. Update `api.md` (sha, routes).

## Open questions
- [Q1] Rename family slack-dash -> slack-board? Repo/app is slack-board; user said both. Rename breaks 6 cmd names (keep aliases?) or keep `slack-dash` and only add `-admin`/`-ops-*`?
- [Q2] Split ops into one cmd per verb (above) or fewer: `-ops` with sub-verbs enroll/cleanup/rules?
- [Q3] Admin cmds are repo-specific (paths on bhd-main4, Consul keys): global cmds with remote repo URL only (current rule), or project-local cmds in slack-board repo?
- [Q4] Is `-ops-rules` and `-ops-cleanup` real repeat work? Only 2 / 1 thread evidence; drop until repeated?
- [Q5] Fold admin-emoji into existing cmd-pallet deploy-sync-chain ref (to-pi-cmd) to avoid duplicate facts?
- [Q6] Not read: Slack threads on Jira Integration+/Rovo cleanup result, `lifecycle` thread (12-11), past session recall (no hindsight run).

Next: user revises -> invoke cmd `to-pi-cmd` on revised tree.
