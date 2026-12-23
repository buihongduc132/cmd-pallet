# Deploy + sync chain — cmd change → live everywhere

## Rule (user 2026-12-10, HARD)
> "all changes must always commit and push all changes and deployed and merge to main branch immediately so new cmd will take affect."
> "current deployment must always be able to deploy to these: -- all bhd-* machine ; -- sync slack emoji -- sync slack-dashboard emoji -- sync claude emoji."

A cmd change is NOT done until all 5 sinks below show it. Branch-only / local-only commit = not live.

## Chain
```
edit cmd (cli-agent-cmd) ─► commit ─► push origin main ─┬─► bhd-* hosts: git merge origin/main (prompts symlink = live)
                                                        ├─► Slack cmd-pallet emoji (gen + reconcile --prune)
                                                        ├─► slack-dashboard emoji (sync-emoji.py emoji.yml)
                                                        └─► Claude CLI emoji plugin (reconcile + ansible fleet)
```

## Steps
1. Commit + push to `main` of https://github.com/buihongduc132/cli-agent-cmd.
   - Local main ahead of origin with foreign lanes → do NOT push it. Worktree from `origin/main`, cherry-pick own commit, `git push origin HEAD:main`.
   - Foreign dirty hunks in same file → stage own blob only (`git hash-object -w` + `git update-index --cacheinfo`).
   - Gate before push: `python3 scripts/validate_scopes.py` = 0 issues; `doctor.py <cmd>` Failed 0.
   - Repo gates `git commit` (R-05) → `mise run git-commit -- <args>`.
2. Deploy to every bhd-* host: `git -C <clone> fetch && git -C <clone> merge --no-edit origin/main`.
   - Clone: main4 `/data/c4t/dev/bhd/cli-agent-cmd`; others `~/Documents/Projects/bhd/cli-agent-cmd`. `~/.pi/agent/prompts` → `cmds/pi` symlink, so merge = live.
   - Hosts: `tailscale status | grep bhd-`. Unreachable host → list it in report, retry later.
   - Untracked file blocks merge → `git show origin/main:<f> | cmp - <f>`; identical → move aside to `/tmp/<bak>/`, merge.
   - Conflict with host-local unpushed commits → resolve as union, re-run validate + doctor, unstage foreign dirty files, commit locally. Call out unpushed host commits.
   - Proof: `ls ~/.pi/agent/prompts/<new-cmd>.md` on each host; `git rev-list --left-right --count origin/main...HEAD` → left = 0.
   - main4 extra: `cmd-pallet-sync.timer` (3 min) refreshes `~/.cache/cmd-pallet/repo` + AGY/Grok/Qoder catalogs from origin/main automatically.
3. Slack cmd-pallet emoji — on the host with `~/.config/slackcli/workspaces.json` (bhd-main2), repo https://github.com/buihongduc132/slack-configuration:
   - `python3 scripts/gen-cmd-pallet-emoji.py` → `python3 scripts/reconcile-cmd-pallet-emoji.py apply --prune`.
   - Proof: `reconcile-cmd-pallet-emoji.py dry-run` → `Would add: 0` `Would remove: 0`.
4. slack-dashboard emoji: `python3 scripts/sync-emoji.py --list flow/as-code/workspace/emoji.yml` (+ `emoji-cc-sigils.yml`, `emoji-sg-sigils.yml`). Proof: `added: 0 skipped/problem: 0` on rerun.
5. Claude emoji: `python3 scripts/reconcile-claude-cli-emoji.py apply` → `ansible-playbook -i claude-emoji/ansible/hosts.yaml claude-emoji/ansible/deploy.yaml`.
   - Proof: dry-run `puts=0`; PLAY RECAP `failed=0 unreachable=0` per host; `grep -c <emoji-name> ~/.agents/skills/slack-emoji-autocomplete/hooks/emoji-data.ts` > 0.
6. Steps 3-5 = one loop in `scripts/emoji-sync-daemon.sh` (pm2 `emoji-sync`, 600 s). Daemon stopped → run steps by hand, then restart daemon.

## Gotchas (lessons 2026-12-10)
- (2026-12-23) Host has STAGED foreign files + local commits → `git merge` refuses (non-ff needs a clean index). Do NOT stash or unstage. Build the merge in a temp worktree (`git worktree add --detach $T HEAD; git -C $T merge origin/main`), then in the clone `git merge --ff-only <that sha>`: staged files stay byte-identical when origin does not touch them. Proven on bhd-main2.
- Shared host clone (main4) has OTHER live lanes committing / `pull --rebase` on local main → NEVER move `refs/heads/main` by hand (update-ref / reset). HEAD may be detached mid-rebase; you clobber their branch. Host busy → skip it, report, let the lane merge.
- Plumbing merge: `git merge-tree --write-tree` exits 1 on conflict; piping to `head` hides it → check exit code unpiped; grep tree for `<<<<<<<` before commit-tree.
- zsh does NOT word-split `$VAR` in `for f in $FILES` → run such loops under `bash -c`.
- `git stash` blocked by git-guard on cmd repo → do not stash foreign dirty files; merge only when the merge touches no dirty path.
- (2026-12-18) Bare `git fetch -q` under `timeout` can fail SILENTLY → stale `origin/main`, push rejected. Use `git fetch origin main` and confirm with `git ls-remote origin refs/heads/main`.
- (2026-12-18) Union-merge (`git merge-file --union`) of family yml / scopes.yml leaves DUPLICATE keys; `yaml.safe_load` hides them (last wins). Check with a strict duplicate-key loader, then fix `members_count` via `validate_scopes.py`.

## Known gaps (2026-12-10)
- pm2 `emoji-sync` on bhd-main2 = stopped; its slack-configuration checkout is 324 commits behind origin.
- `slackcli` not on non-interactive ssh PATH → use reconcile dry-run as proof.
- bhd-main, bhd-main3, bhd-mac1: ssh timeout; bhd-yoga: no DNS.

## Related threads
- Trigger: https://dy-swarm.slack.com/archives/C0C3ZSV856Z/p1796886809449579?thread_ts=1796886809.034729
- main4 emoji daemon not running: https://dy-swarm.slack.com/archives/C0C2DHC1FEU/p1796242049536079?thread_ts=1796237338.174299
- Emoji groups verifier (361 live): https://dy-swarm.slack.com/archives/C0C2DHC1FEU/p1790075885639359?thread_ts=1790014501.289629
- Possibly related (not read): https://dy-swarm.slack.com/archives/C0C2DHC1FEU/p1790880636585859?thread_ts=1790879961.356279

## Canonical copy
cmd-side twin: `cli-agent-cmd/cmds/pi/_references/to-pi-cmd/deploy-sync-chain.md` (read by `to-pi-cmd` Ship step). Change one → change both.
