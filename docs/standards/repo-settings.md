<!-- synced from n3ary/standards@92b4bf7 on 2026-12-28 -->
<!-- do not edit locally; run scripts/vendor-standards.mjs to update -->

# Repo settings

GitHub-side configuration that every n3ary repo must apply at the org level. Cross-repo so settings stay in lockstep — if one repo drifts, the next person to onboard a new repo will copy the wrong template.

## Branch protection on `main`

Apply the following protection to every repo's `main` branch. PR-only access to `main`, with the same rules for admins as for anyone else.

| Setting | Value | Why |
|---|---|---|
| Require linear history | on | Forces squash or rebase merges; matches the merge strategy below. |
| Require conversation resolution | on | Stops PRs from merging with unresolved review threads. |
| Dismiss stale pull request approvals on new commits | on | A re-pushed change invalidates prior approval. |
| Allow force pushes | off | No rewriting of `main` history. |
| Allow deletions | off | No deleting `main`. |
| Enforce admins | on | Admins follow the same rules as everyone else. No "emergency override" path — fix the workflow, don't bypass it. |
| Required approving reviews | 0 | Default for solo maintainer. Bump to 1+ when a second maintainer joins; flip `require_code_owner_reviews` to on if/when a `CODEOWNERS` file lands. |
| Required status checks | per-repo | Whatever the repo's CI already runs (`validate`, shared `/ ASCII-only check`, shared `/ Standards drift check` for repos that use the shared workflows). For repos with no CI, leave empty. |

API quirk worth knowing: branch protection is **PUT** only (not PATCH). The payload also requires `required_status_checks` in the body — pass `null` to disable. See the [GitHub REST API docs](https://docs.github.com/en/rest/branches/branch-protection).

### Repos that deliberately require no status checks

`n3ary/branding` requires **no** status checks on `main`. Its PR checks still run and stay visible on the PR (`ASCII-only`, plus a `validate` job that type-checks, builds the assets and verifies the artefacts); they simply do not block the merge.

This is a deliberate exception, recorded here so it does not read as drift the next time someone audits branch protection across the org. It is also the weakest protection in the org, and it is worth revisiting if `branding` ever grows a deploy that consumes `main` directly or a package that gets published from it.

## Merge strategy

Configured in repo settings → General → Pull Requests.

| Setting | Value | Why |
|---|---|---|
| Allow squash merging | on | Default merge method. |
| Allow rebase merging | on | Optional fast-forward path. |
| Allow merge commits | **off** | With linear history enforced, merge commits can no longer create a non-linear graph — but the button still shows. Off makes the UI match the intent. |
| Always suggest updating pull request branches | on | Reduces conflicts when the base branch advances; pairs with linear history. |
| Automatically delete head branches | on | Keeps the branch list clean. |
| Allow auto-merge | on | Lets CI repos auto-merge PRs when checks pass. |

## Merge queue

Repos whose `main` has required status checks run a **merge queue**. A PR is not merged directly: it is added to the queue, GitHub builds it on top of the latest `main`, and the required checks re-run on that merged state before anything lands.

This replaces the manual "merge one, rebase the rest, wait for checks" loop that strict branch protection forces on a busy repo.

| Setting | Value |
|---|---|
| Ruleset | repository ruleset, target `branch`, condition `~DEFAULT_BRANCH`, rule `merge_queue` |
| Merge method | squash |
| Grouping strategy | ALLGREEN |
| Build concurrency | 5 |
| Min entries to merge | 1 |

Two things must be true, and the drift check enforces the second:

- **Every required workflow must trigger on `merge_group` as well as `pull_request`.** A check that never reports in the merge group stalls the entry until it times out, which reads as "the queue is broken" rather than "this workflow is missing a trigger".
- **Workflows must not assume PR-only context.** `github.head_ref` and `github.base_ref` are empty under `merge_group`; checkouts should fall back to `github.ref_name` (the queue branch) and diffs to `origin/main`.

Practical consequences:

- A PR does not need an up-to-date head branch to enter the queue, so there is no reason to rebase a PR just because `main` moved.
- `gh pr merge --auto --squash` is rejected, because the queue owns the merge method. Use `gh pr merge --auto`.
- Merge queues are available in any public repository owned by an organization, so this works on the Free plan.

## Dependabot

Free on public repos; org sits on the Free plan.

| Setting | Value |
|---|---|
| Dependabot alerts (vulnerability alerts) | on |
| Dependabot security updates | on |
| Dependabot version updates (`.github/dependabot.yml`) | on |

`dependabot.yml` shape — every repo that has npm dependencies (i.e. has a `package.json`) and every repo that has GitHub Actions (i.e. has `.github/workflows/*.yml`) gets the following:

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      npm-minor-patch:
        patterns:
          - '*'
        update-types:
          - minor
          - patch

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      github-actions:
        patterns:
          - '*'
        update-types:
          - minor
          - patch
```

**Why grouped.** Every npm bump rewrites `pnpm-lock.yaml`, so a repo with ten open Dependabot PRs turns into ten rounds of "merge one, rebase the rest, wait for checks" under strict branch protection. One grouped PR per ecosystem per week collapses that to a single PR per repo.

Two things deliberately stay out of the group:

- **Major updates**, so each one still gets an individual review.
- **Security updates**, because Dependabot only applies `groups` to version updates.

The trade-off is that one bad bump in the group blocks the rest of the group until it is fixed or excluded. That is the intended behaviour: CI validates the group as a whole, and a red group is a real signal.

For repos without a `package.json` (e.g. the static `n3ary/website`, the `n3ary/branding` assets repo, `n3ary/actions` reusable workflows), drop the `npm` block and keep only the `github-actions` block.

`dependabot.yml` is per-repo and is **not** vendored by the sync workflow — the shared `/ Standards drift check` verifies the standard file itself, not the per-repo config. Each repo's `dependabot.yml` is its own responsibility.

### Merging Dependabot PRs

- **Never click "Update branch" on a Dependabot PR**, and never call `PUT /repos/{owner}/{repo}/pulls/{n}/update-branch` on one. The merge commit makes Dependabot treat the branch as edited by a human, and from then on it refuses to rebase it: *"Looks like this PR has been edited by someone other than Dependabot"*. The PR can then only be rescued with `@dependabot recreate` (which discards the edits) or by rebuilding the branch by hand.
- When a Dependabot branch has to catch up with `main`, comment **`@dependabot rebase`**, but only while the branch is untouched, so this has to happen *instead of* updating the branch, not after. Dependabot rewrites the lockfile itself, which is always correct; a hand-merged lockfile is not.
- Enable auto-merge (`gh pr merge --auto --squash`) rather than merging by hand. With 0 required reviews and grouped updates, a whole sweep is then unattended.
- A green PR that will not merge is almost always just behind `main`: strict branch protection requires an up-to-date branch. Rebase it, do not update it.

## Cross-repo policy drift check

`dependabot.yml` and the pnpm policy keys cannot be vendored: their contents differ per repo (which ecosystems exist, which registries are needed, which packages are overridden). So they are checked instead of copied.

`scripts/check-policy.mjs` in `n3ary/standards` reads every repo in `scripts/policy-repos.json` through the GitHub API and asserts the invariants that must hold everywhere:

- a `dependabot.yml` exists whenever the repo has a `package.json` or workflows, with an entry per ecosystem it actually has;
- every update entry groups minor and patch updates;
- repos that depend on `@n3ary/*` resolve that scope through the `github-npm` registry entry, and set `trustPolicy: off` (their tarballs are re-signed on publish, so pnpm's live re-verification disagrees with the lockfile for a while after every publish);
- every `pnpm-workspace.yaml` has an `allowBuilds:` block.

The `[check] cross-repo policy drift` workflow runs it weekly, on manual dispatch, and whenever the checker itself changes. Drift opens (or comments on) an issue in `n3ary/standards`; it does not open PRs in the drifting repo, because the fix is usually a judgement call about that repo's setup.

Run it locally with `node scripts/check-policy.mjs` (needs `gh auth`), or against one repo with `node scripts/check-policy.mjs n3ary/app`.

## Secret scanning

Free for public repos; off for private without GHAS.

| Setting | Value |
|---|---|
| Secret scanning | on |
| Push protection | off (requires GitHub Advanced Security — paid) |

## Applying these settings

The branch protection, merge strategy, and Dependabot / secret scanning toggles are not vendored — each repo opts in via the GitHub API or repo settings UI. The bootstrap sequence for a new repo:

1. Create the repo.
2. Apply the branch protection from the table above (`PUT /repos/{owner}/{repo}/branches/main/protection`).
3. Apply the merge strategy from the table above (`PATCH /repos/{owner}/{repo}` with `delete_branch_on_merge`, `allow_squash_merge`, `allow_rebase_merge`, `allow_merge_commit: false`, `allow_auto_merge: true`, `allow_update_branch: true`).
4. Drop `.github/dependabot.yml` (per the ecosystem rule) and commit it.
5. Enable Dependabot alerts + security updates + secret scanning on the repo (`PATCH /repos/{owner}/{repo}` with `security_and_analysis.*`).

## Anti-patterns

- **Disabling `enforce_admins`** to "fix something quickly" — fixes the symptom, creates a footgun for next time. The right move is to fix the workflow that's blocking you.
- **Allowing merge commits** "just for this one PR" — the inconsistency lingers and the UI shows the wrong button. Squash or rebase; nothing else.
- **Pushing `dependabot.yml` only to repos with `package.json`** — repos with reusable workflows still need `github-actions` ecosystem updates; `actions/checkout` etc. age.
- **Enabling push protection on the Free plan** — the toggle is greyed out at the repo level, but a misclick at the org-level GHAS page will try to bill you. Don't.
- **Skipping the `github-actions` ecosystem on a static repo** — even a pure-HTML repo with `.github/workflows/*.yml` needs Dependabot to bump its `uses:` refs.

## Cross-refs

- [agent-worktrees.md](agent-worktrees.md) — agent-specific workflow rules ("always open a PR", "no direct push to main"); its settings table now points here.
- [version-management.md](version-management.md) — `package.json#version` bumping rules, unrelated to GitHub settings but often the reason a PR pipeline runs.
