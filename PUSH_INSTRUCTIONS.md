# Pushing this repository to GitHub

The repository is complete and committed locally. It could not be pushed from the
build environment for a permissions reason worth stating precisely, because the
symptom is misleading.

## What happened

The GitHub connector authenticates correctly as `Rabidue` and the GitHub API even
*reports* full permissions on the repository:

```json
{ "admin": true, "maintain": true, "push": true, "triage": true, "pull": true }
```

But every write is refused:

```
git push                        → remote: Permission to Rabidue/wco-ai.git denied (403)
PUT /repos/.../contents/probe   → "Resource not accessible by integration" (403)
```

Those two facts are not contradictory. The `permissions` block describes what the
**user account** can do. The push is made with the **GitHub App installation
token**, which is granted read-only `contents`. The token's OAuth scope list is
empty (`x-oauth-scopes:` is blank), which is the giveaway.

So this is not a stale credential, and reconnecting does not fix it. The
installation's permission has to be widened.

## Option A — push it yourself (about 30 seconds)

A git bundle containing the complete history was delivered alongside this file.

```bash
git clone wco-ai-repo.bundle wco-ai
cd wco-ai
git remote set-url origin https://github.com/Rabidue/wco-ai.git
git push -u origin main
```

GitHub Actions will pick up `.github/workflows/ci.yml` immediately and run the
typecheck, build, test, and benchmark-reproduction jobs.

## Option B — grant write access, then it can be pushed for you

1. Visit <https://github.com/settings/installations>
2. Choose the Manus app
3. Under **Permissions**, set **Contents** to **Read and write**
4. Under **Repository access**, confirm `wco-ai` is included
5. Save, then ask for the push to be retried

## Verifying the push landed correctly

```bash
# 40 files, one commit
git ls-files | wc -l
git log --oneline

# The suite must reproduce from a clean clone
pnpm install
pnpm build
pnpm test          # 114 tests
pnpm bench         # regenerates the published numbers
pnpm bench:verify  # rejects internally inconsistent results
```
