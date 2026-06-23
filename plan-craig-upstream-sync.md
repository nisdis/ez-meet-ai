# Plan: Sync `ez-meet-ai` with Craig upstream & maintain Dino changes as a rebased stack

## Context

`ez-meet-ai` is a fork of **CraigChat/craig** (the craig.chat Discord recorder; `package.json` name is still `craig`). The Dino Recorder product adds AI hooks, a live‑STT pipeline, postprocessing, and Docker/compose wiring on top.

The current sync method is **broken/messy**:

- There is **no `upstream` remote** configured — only `origin` (`github.com/nisdis/ez-meet-ai`).
- Past upstream syncs were done by **cherry‑picking** Craig commits onto the feature branch. This created **duplicate commits with new hashes** (e.g. Craig `29c5fc1` → branch `d3b7ac1`, same message/content). As a result the merge‑base between `master` and the work branch is frozen at `01a5505` (Oct 31 2025) and git reports a bogus 20/34 divergence.
- 8 of those cherry‑picked upstream commits (dysnomia/davey bumps, voice‑test, yarn.lock) did **not** match by patch‑id, so a naive `git rebase master` would replay and re‑conflict on them.
- Local `master` is a clean Craig mirror but stale at `29c5fc1` (Feb 14 2026) — **3 upstream commits behind**.
- Working tree is **dirty** (`docker-compose.yml`, 36/36 lines) and must be dealt with before any rebase.

**Goal:** establish a proper `upstream` remote, refresh the mirror, and reduce Dino's changes to a **clean linear stack of ~15 real custom commits rebased on top of `upstream/master`** as a new canonical branch `dino-main`. Then document a repeatable sync workflow so future Craig updates are a one‑command rebase, not a cherry‑pick mess.

## Key facts (already verified)

- **Upstream:** `https://github.com/CraigChat/craig.git` (confirmed via merge commit `8c8efa9`).
- **Craig commits to pull in** (since local mirror tip `29c5fc1`):
  - `b03e1f5` (Feb 26) — add `at` and `lame` deps to `install.sh` (#291)
  - `431c389` (Jun 18) — encryption recovery warning
  - `a9d24a9` (Jun 23) — chore(bot): update davey
- **The 15 real Dino custom commits** (nisdis/Nisdis‑authored, in `utterance-capture`), oldest→newest — these are the ONLY commits to replay:
  1. `b41203c` Add AI hooks to stop meeting + docker compose
  2. `a7e1356` update gitignore
  3. `1dddb5b` Add AI hooks (fix conflicts re‑apply) — *candidate to squash with #1*
  4. `22d5bd1` Change local craig image version
  5. `2785f75` Add claude (CLAUDE.md / .claude)
  6. `034694f` add graphify-out/ to gitignore
  7. `10ef600` Add postprocessing script
  8. `77eb7a4` postprocessing speaker time
  9. `2db5e17` Remove duplicate createAISummary()
  10. `0428a4b` Update yarn.lock
  11. `8755058` pipeline and postprocessing changes
  12. `3499b5c` add env vars for live transcription to install.sh
  13. `3690002` Wire ez-meet-ai bot for live pipeline + drop legacy paths
  14. `6f16410` remove unused apps in install.sh/package.json
  15. `ca84b27` make participant talk-time propagate through the pipeline
- **All ~20 Snazzah‑authored commits on the work branch are duplicates of upstream and must be DROPPED** during the rebuild.
- **Custom file footprint** (low conflict surface; no upstream app dirs were deleted):
  `apps/bot/src/modules/recorder/{index,recording,postprocess,liveTranscript,speakingTimeline}.ts`, `apps/bot/src/commands/join.ts`, `apps/bot/src/modules/autorecord.ts`, `apps/bot/config/_default.js`, `apps/tasks/config/_default.js`, `apps/bot/package.json`, root `package.json`, `install.sh`, `dockerfile`, `docker-compose.yml`, `.dockerignore`, `.env.example`, `.gitignore`, `CLAUDE.md`, `.claude/settings.json`, `scripts/replay-live-stt.ts`, `yarn.lock`, `graphify-out/*`.
- **Likely conflict hotspots** during replay: `install.sh` (custom #12/#14 vs upstream `b03e1f5`), `package.json`, `yarn.lock`, `dockerfile`, config `_default.js` files.

## Decisions (confirmed with user)

- **Model:** rebase stack (linear, force‑push) — not merge.
- **Canonical branch:** new `dino-main`, replayed clean from `upstream/master`; retire `ez-meet`, `new-features`, `utterance-capture`.

---

## Implementation steps

### 0. Safety net (do this FIRST, before any git surgery)
- **Persist this plan into the repo** so it survives the session: copy it to `ez-meet-ai/plan-craig-upstream-sync.md` (per project convention plans live at the repo root, not `~/.claude/plans/`).
- **Keep `utterance-capture` completely untouched** — it is the fallback. All work happens on the new `dino-main` branch. Do not rebase, reset, or delete `utterance-capture` in this pass.
- Also create an explicit backup ref in case `utterance-capture` is ever moved: `git branch backup/utterance-capture-20260623 utterance-capture`.
- Commit or stash the dirty `docker-compose.yml`: `git stash push -m wip-compose docker-compose.yml` (re‑evaluate whether this change is wanted; fold into a custom commit on `dino-main` if so).

### 1. Wire up the upstream remote and refresh the mirror
```
git remote add upstream https://github.com/CraigChat/craig.git
git fetch upstream
git checkout master
git merge --ff-only upstream/master      # should fast-forward to a9d24a9
git push origin master                    # keep origin mirror current
```
If `--ff-only` fails, `master` has drifted — inspect before forcing.

### 2. Build the clean `dino-main` stack
Use an interactive rebase that replays **only** the 15 custom commits onto the refreshed upstream, dropping every Snazzah duplicate:
```
git checkout -b dino-main utterance-capture
git rebase -i --onto upstream/master 01a5505 dino-main
```
In the todo editor: **delete every `pick` line authored by Snazzah** (the ~20 duplicates), keep only the 15 nisdis/Nisdis lines listed above (preserve order). Optionally `squash` commit #3 (`1dddb5b`) into #1 (`b41203c`) and #2.

Fallback if the interactive rebase is unwieldy: branch fresh from upstream and cherry-pick:
```
git checkout -b dino-main upstream/master
git cherry-pick b41203c a7e1356 1dddb5b 22d5bd1 2785f75 034694f \
  10ef600 77eb7a4 2db5e17 0428a4b 8755058 3499b5c 3690002 6f16410 ca84b27
```

Resolve conflicts as they arise (expected in `install.sh`, `package.json`, `yarn.lock`, `dockerfile`, configs). For `yarn.lock` conflicts, prefer regenerating: `yarn install` then `git add yarn.lock`.

### 3. Verify the rebuilt branch
- `git log --oneline upstream/master..dino-main` → shows exactly the ~13–15 custom commits, **zero Snazzah commits**.
- `git diff upstream/master..dino-main --stat` → only the custom file footprint above is touched (sanity‑check nothing from Craig was clobbered).
- Build the bot to confirm nothing broke in the replay:
  `cd apps/bot && yarn install && yarn build` (and `yarn lint`).
- Bring up the stack: `docker compose -f docker-compose.dev.yml up` (or the project's compose) and confirm the bot records + the live pipeline still fires end‑to‑end.

### 4. Publish `dino-main` (do NOT delete anything yet)
```
git push -u origin dino-main
```
- **`utterance-capture`, `ez-meet`, `new-features` stay as-is** — they are the fallback. No branch deletion in this pass.
- Update the GitHub default branch to `dino-main` only after the user has verified it. `master` stays as the pristine Craig mirror.
- Retiring/archiving the old branches is a **separate, later, explicitly-confirmed** step once `dino-main` has proven itself in production.

### 5. Document the ongoing sync workflow
Add `ez-meet-ai/SYNCING.md` (and a short pointer in `ez-meet-ai/CLAUDE.md`) describing the **only** supported sync path — never cherry-pick upstream again:
```
# Routine Craig sync (run periodically)
git fetch upstream
git checkout master && git merge --ff-only upstream/master && git push origin master
git checkout dino-main
git rebase upstream/master        # replays the custom stack onto latest Craig
#   ...resolve conflicts (usually install.sh / package.json / yarn.lock)...
yarn install                      # if deps changed
git push --force-with-lease origin dino-main
```
Rules to document:
- `master` is a **read‑only mirror** of `upstream/master` — never commit Dino changes there.
- All Dino work lands on `dino-main` (or topic branches off it).
- **Never cherry-pick** upstream commits onto `dino-main`; always `rebase onto upstream/master`. (This is what caused the original mess.)
- Use `--force-with-lease`, never plain `--force`.
- After code changes, run `graphify update .` per project convention.

> Per project convention (`CLAUDE.md` / memory), also copy this plan to the repo root as `ez-meet-ai/plan-craig-upstream-sync.md` when execution begins (plan‑mode currently restricts edits to the `~/.claude/plans` file).

## Verification checklist
- [ ] `git remote -v` shows `upstream → CraigChat/craig`.
- [ ] `master` fast‑forwarded to `a9d24a9`; `origin/master` updated.
- [ ] `git log --oneline upstream/master..dino-main` = only custom commits, no Snazzah hashes.
- [ ] `git diff upstream/master..dino-main --stat` touches only the known custom footprint.
- [ ] `apps/bot` builds, lints, and runs; live‑STT pipeline works end‑to‑end via compose.
- [ ] `dino-main` pushed; old branches archived/deleted; `SYNCING.md` committed.
- [ ] A trial `git rebase upstream/master` on `dino-main` completes cleanly (i.e. future syncs are now one command).
