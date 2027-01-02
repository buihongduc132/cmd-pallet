# Deploy + sync chain — cmd / skill change → live everywhere

## Rule (user 2026-12-10, HARD)
> "all changes must always commit and push all changes and deployed and merge to main branch immediately so new cmd will take affect."
> "current deployment must always be able to deploy to these: -- all bhd-* machine ; -- sync slack emoji -- sync slack-dashboard emoji -- sync claude emoji."

A cmd or skill change is NOT done until every sink below shows it. Branch-only / local-only commit = not live; open PR = NOT done: merge your own PR. Checks + any required review / verify gate pass → merge + deploy + sync = user's standing consent, NEVER ask (words + limits: `cli-agent-cmd/cmds/pi/to-pi-cmd.md` ## Ship). Run + before/after table = cmd `vendor-omo-cmd-rollout`.

## Chain
```
edit cmd (cli-agent-cmd) / skill (cli-agent-skills) ─► commit ─► push origin main
   ├─► bhd-* hosts: cmd-pallet-sync.timer (3 min) pulls ~/.cache/cmd-pallet/{repo,skills-repo} = live
   ├─► Slack emoji: cmd (reconcile-cmd-pallet-emoji) + skill (reconcile-cli-skill-emoji) ─► commit skill inventory + images
   ├─► slack-dashboard + sigil emoji (sync-emoji.py) ─► #slack-board refreshes its own cache from Slack
   └─► Claude Code auto completion (reconcile-claude-cli-emoji + ansible fleet)
```

## Steps
1. Commit + push to `main` of https://github.com/buihongduc132/cli-agent-cmd.
   - Local main ahead of origin with foreign lanes → do NOT push it. Worktree from `origin/main`, cherry-pick own commit, `git push origin HEAD:main`.
   - Foreign dirty hunks in same file → stage own blob only (`git hash-object -w` + `git update-index --cacheinfo`).
   - Gate before push: `python3 scripts/validate_scopes.py` = 0 issues; `doctor.py <cmd>` Failed 0.
   - Repo gates `git commit` (R-05) → `mise run git-commit -- <args>`.
2. Every bhd-* host (find: `tailscale status | grep bhd-`): `cmd-pallet-sync.timer` pulls `origin/main` of both repos into `~/.cache/cmd-pallet/{repo,skills-repo}` each 3 min + refreshes AGY/Grok/Qoder catalogs. Now, not in 3 min → `systemctl --user start cmd-pallet-sync.service`.
   - Live path (verified 2026-12-31, all online hosts): `~/.pi/agent/prompts` → `~/.cache/cmd-pallet/repo/cmds/pi`; `~/.agents/skills/<name>` → `~/.cache/cmd-pallet/skills-repo/skills/active/<name>`. Same for `~/.pi/agent/cmd-family` → `repo/cmd-family`, `~/.pi/agent/skills` → `skills-repo/skills`. Link to a work checkout (`~/Documents/Projects/bhd/…`) = stale host → repoint to the cache. The pi ladder keeps such a link (pi-plugins ≥ `18208e5b`); dev + staging stages link to the checkout, that is normal.
   - Proof: `git -C ~/.cache/cmd-pallet/repo rev-parse HEAD` = `git ls-remote origin refs/heads/main` (same for `skills-repo`); `ls ~/.pi/agent/prompts/<new-cmd>.md`.
   - Host has no timer → enable it, do not merge by hand. Offline / unreachable host → name it in report; cmds + skills catch up by its sync timer. Claude emoji data has no timer: rerun step 5 (Claude emoji) when the host is back.
   - Work checkouts (main4 `/data/c4t/dev/bhd/cli-agent-cmd`, others `~/Documents/Projects/bhd/cli-agent-cmd`) feed no agent. Merge there = optional; gotchas below apply.
3. Slack emoji, on a host with `~/.config/slackcli/workspaces.json` (bhd-main2, bhd-main4), in an `origin/main` worktree of https://github.com/buihongduc132/slack-configuration:
   - `export CLI_AGENT_CMD_REPO=~/.cache/cmd-pallet/repo CLI_AGENT_SKILLS_REPO=~/.cache/cmd-pallet/skills-repo`. Because: without them the scripts read the host's work checkout, which can be behind.
   - cmd: `python3 scripts/gen-cmd-pallet-emoji.py` → `python3 scripts/reconcile-cmd-pallet-emoji.py dry-run` → `apply`.
   - skill: `python3 scripts/reconcile-cli-skill-emoji.py regenerate-config` → `generate-images` → `dry-run` → `apply`.
   - `--prune` only when both sources are 0 behind origin AND `dry-run --prune` lists only names this change removes. Else add only.
   - Commit + push `flow/as-code/workspace/emoji-cli-skill.yml` + new `assets/emoji/cli-skill/*.png` (explicit paths; not the canary image). `emoji-cmd-pallet.yml` = gitignored since `fd96f2d`, nothing to commit.
   - Proof: `dry-run` → `Would add: 0`. `Would remove: 0` without `--prune` proves nothing: it is always 0.
4. slack-dashboard + sigils: `python3 scripts/sync-emoji.py --list flow/as-code/workspace/<f>` for `emoji.yml`, `emoji-cc-sigils.yml`, `emoji-qox-sigils.yml`, `emoji-sg-sigils.yml`. Proof: `added: 0 skipped/problem: 0` on rerun. #slack-board proof: `GET /api/snapshot` → `slack_emoji[].name`.
5. Claude Code auto completion: `python3 scripts/reconcile-claude-cli-emoji.py apply` → `ansible-playbook -i claude-emoji/ansible/hosts.yaml claude-emoji/ansible/deploy.yaml` (inventory says bhd-main2 = local → run it there).
   - Proof: dry-run `puts=0`; PLAY RECAP `failed=0 unreachable=0` per host; `grep -c <emoji-name> ~/.agents/skills/slack-emoji-autocomplete/hooks/emoji-data.ts` > 0 on each host.
6. `scripts/emoji-sync-daemon.sh` (600 s loop) runs only: cmd emoji (`apply --prune`), cc / qox / sg sigils, gomuks, Claude Code data on its own host. It does NOT run skills, `emoji.yml`, commits or the ansible fleet, and no host runs it now (2026-12-31) → run steps 3-5 by hand.

## Gotchas (lessons 2026-12-10)
- (2026-12-31) `regenerate-config` adds names, never drops one: an old `emoji-cmd-pallet.yml` copied from another checkout brings dead names back. Start without the file, then read the `dry-run` list: names you do not expect → set `enabled: false` for them in the local file, apply the rest.
- (2026-12-31) Step 5 replaces the list: `dry-run` shows `-N` when the local inventory lacks live names. Merge the names of the present `emoji-data.ts` into the local inventory first → `-0`.
- (2026-12-31) Controller is not bhd-main2 → own inventory file: this host `ansible_connection: local`, the others over ssh.
- (2026-12-23) Host has STAGED foreign files + local commits → `git merge` refuses (non-ff needs a clean index). Do NOT stash or unstage. Build the merge in a temp worktree (`git worktree add --detach $T HEAD; git -C $T merge origin/main`), then in the clone `git merge --ff-only <that sha>`: staged files stay byte-identical when origin does not touch them. Proven on bhd-main2.
- Shared host clone (main4) has OTHER live lanes committing / `pull --rebase` on local main → NEVER move `refs/heads/main` by hand (update-ref / reset). HEAD may be detached mid-rebase; you clobber their branch. Host busy → skip it, report, let the lane merge.
- Plumbing merge: `git merge-tree --write-tree` exits 1 on conflict; piping to `head` hides it → check exit code unpiped; grep tree for `<<<<<<<` before commit-tree.
- zsh does NOT word-split `$VAR` in `for f in $FILES` → run such loops under `bash -c`.
- `git stash` blocked by git-guard on cmd repo → do not stash foreign dirty files; merge only when the merge touches no dirty path.
- (2026-12-18) Bare `git fetch -q` under `timeout` can fail SILENTLY → stale `origin/main`, push rejected. Use `git fetch origin main` and confirm with `git ls-remote origin refs/heads/main`.
- (2026-12-23) main2 `emoji-sync` daemon runs `apply --prune` from main2's LOCAL cli-agent-cmd checkout (`CMD_DIRS` hardcoded). main2 merge blocked (foreign lane WIP on incoming paths) → new cmd emoji added by hand get pruned within 600 s. Do NOT touch the WIP; add-only apply from an origin/main worktree (patched `CMD_DIRS`, no `--prune`) is temporary; real fix = main2 merges, then daemon converges.
- (2026-12-18) Union-merge (`git merge-file --union`) of family yml / scopes.yml leaves DUPLICATE keys; `yaml.safe_load` hides them (last wins). Check with a strict duplicate-key loader, then fix `members_count` via `validate_scopes.py`.

## Known gaps (2026-12-31)
- Emoji steps 3-5 have no timer: nothing enrols a new cmd / skill until someone runs this chain.
- `slackcli` not on non-interactive ssh PATH → use reconcile dry-run as proof.
- bhd-main, bhd-main3, bhd-mac1: offline.

## Related threads
- Trigger: https://dy-swarm.slack.com/archives/C0C3ZSV856Z/p1796886809449579?thread_ts=1796886809.034729
- main4 emoji daemon not running: https://dy-swarm.slack.com/archives/C0C2DHC1FEU/p1796242049536079?thread_ts=1796237338.174299
- Emoji groups verifier (361 live): https://dy-swarm.slack.com/archives/C0C2DHC1FEU/p1790075885639359?thread_ts=1790014501.289629
- Possibly related (not read): https://dy-swarm.slack.com/archives/C0C2DHC1FEU/p1790880636585859?thread_ts=1790879961.356279

## Canonical copy
cmd-side twin: `cli-agent-cmd/cmds/pi/_references/to-pi-cmd/deploy-sync-chain.md` (read by `to-pi-cmd` Ship step). Change one → change both.
