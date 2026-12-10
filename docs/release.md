# Releasing n8n-nodes-cosmos

How the release works:

1. Releases are published to npm by `.github/workflows/publish.yml`. The workflow runs when a version tag with `v` prefix (`v*.*.*`, e.g. `v0.1.0`, `v0.1.0-rc.0`) is pushed. The tag must equal `v` + the `version` in `package.json`; pre-releases (`-rc.N`) are published under the npm dist-tag `rc`, not `latest`.
2. The workflow runs `npm ci`, then `npm test`, then `npm run release`.
3. In CI, `n8n-node release` runs lint and build, then `npm publish` with `NPM_CONFIG_PROVENANCE=true`.

n8n requires provenance for community nodes from 1 May 2026 on.

The first release uses a short-lived npm token, because npm Trusted Publishing can only be set up on a package that already exists. Every later release uses Trusted Publishing (OIDC), and no token is stored anywhere.

## Prerequisites

- [ ] An npm account with **2FA enabled** (`npm profile get` shows `two-factor auth: auth-and-writes`).
- [ ] A GitHub account and the `gh` CLI (`gh auth status`).
- [ ] The package name is still free. `npm view n8n-nodes-cosmos` should return 404. If it is taken, rename the package (`n8n-nodes-cosmos-wallet`) in `package.json`, the codex file `nodes/Cosmos/Cosmos.node.json` (`node` field and documentation URLs) and the credential's `documentationUrl`.
- [ ] The testnet checklist ([testnet-checklist.md](testnet-checklist.md)) is signed off.
- [ ] Run `npm ci && npm test && npm run lint && npm run build` locally. All of them pass.

## 1. Create the public GitHub repo and push

`npm run release` only works on the branch **`main`**, with a clean working tree and an upstream. Merge the feature branch first.

```sh
cd n8n-nodes-cosmos
git checkout main            # create it if needed: git checkout -b main
git merge --ff-only feat/cosmos-node
gh repo create fragwuerdig/n8n-nodes-cosmos --public --source . --remote origin --push
```

Then, in the GitHub repo settings:

- Actions are enabled.
- Optional: protect `main` and require the CI workflow to pass.

## 2. Set repository metadata in package.json

npm checks provenance against `repository.url`. It must point to the exact GitHub repo that runs the workflow, or the publish is rejected.

```json
"homepage": "https://github.com/fragwuerdig/n8n-nodes-cosmos#readme",
"repository": {
  "type": "git",
  "url": "git+https://github.com/fragwuerdig/n8n-nodes-cosmos.git"
},
"bugs": {
  "url": "https://github.com/fragwuerdig/n8n-nodes-cosmos/issues"
}
```

Also replace `fragwuerdig` in the README's Docker example. Then commit and push:

```sh
npm run lint
git commit -am "chore: set repository metadata"
git push
```

## 3. Create a short-lived npm token (first release only)

On npmjs.com, go to **Access Tokens → Generate New Token → Granular Access Token**:

| Setting | Value |
|---|---|
| Name | `n8n-nodes-cosmos first publish` |
| Expiration | shortest possible (e.g. 7 days) |
| Packages and scopes | **Read and write**. Restrict it to `n8n-nodes-cosmos` if npm offers that before the package exists. Otherwise choose "All packages" and rely on the short expiry and early revocation. |
| Bypass two-factor authentication | **on**. CI cannot enter an OTP. |
| Organizations | no access |
| Allowed IP ranges | leave empty (GitHub runners have changing IPs) |

Notes:

- **Deadline:** npm plans to remove **direct publishing with bypass-2FA granular tokens around January 2027**. If it is already gone, look at the current npm docs for the first publish of a new package. That could be a "stage-only" token plus `npm stage publish` and 2FA approval, but that needs workflow changes.
- **Never store the token anywhere except the GitHub secret below.**

## 4. Add the NPM_TOKEN secret

```sh
gh secret set NPM_TOKEN --repo fragwuerdig/n8n-nodes-cosmos
# paste the token when prompted
```

Or use GitHub → Settings → Secrets and variables → Actions → New repository secret → `NPM_TOKEN`.

This is "Option B" in the header of `publish.yml`. The workflow writes the token to npm's config only when the secret is set.

## 5. Tag the release with `npm run release`

```sh
git checkout main && git pull
export GITHUB_TOKEN=$(gh auth token)   # lets release-it create the GitHub release
npm run release
```

`n8n-node release` runs release-it locally. It:

1. Checks the branch (`main`), the clean tree, the upstream, and that there are new commits.
2. Runs `npm run lint && npm run build`.
3. Asks for the version. For the first release, keep **0.1.0**: choose the current version or "Other" and enter `0.1.0`. Choosing "patch" would make it 0.1.1.
4. **Regenerates `CHANGELOG.md` with `npx auto-changelog -p`** from the git history (commit messages and tags). Any hand-written content in that file is overwritten. That is why `CHANGELOG.md` only holds a short header. Write meaningful commit messages, because they become the changelog.
5. Commits, tags `v0.1.0` (tag format from `.release-it.json`), pushes, and creates a GitHub release.

It does **not** publish locally. Never run `npm publish` or `npm run release -- --publish` yourself: a local publish has no provenance, and `prepublishOnly` blocks plain `npm publish` anyway.

The pushed tag starts **Publish** in GitHub Actions. Watch it:

```sh
gh run watch --repo fragwuerdig/n8n-nodes-cosmos
```

Then check the result:

- [ ] `npm view n8n-nodes-cosmos version` shows `0.1.0`.
- [ ] The npm package page shows a **Provenance** badge that links to this repo, commit and `publish.yml`.
- [ ] `npm audit signatures`, run in a project that depends on the package, reports a verified attestation.

## 6. Switch to Trusted Publishing and delete the token

1. On npmjs.com, open the package's **Settings → Trusted Publisher → GitHub Actions** and enter:
   - Organization or user: `fragwuerdig`
   - Repository: `n8n-nodes-cosmos`
   - Workflow filename: `publish.yml`
   - Environment: empty
2. Delete the secret: `gh secret delete NPM_TOKEN --repo fragwuerdig/n8n-nodes-cosmos`.
3. **Revoke the token** on npmjs.com → Access Tokens.
4. In the package's **Settings → Publishing access**, choose **"Require two-factor authentication and disallow tokens"**. Trusted Publishing keeps working, because the setting only affects token logins.
5. Cut the next release soon, e.g. a docs-only patch. That checks the OIDC path works without the secret. npm expects a new trusted publisher configuration to complete its first publish within about 2 days.

Trusted Publishing needs npm CLI ≥ 11.5.1 and Node ≥ 22.14 on the runner. `publish.yml` uses `node-version: 'lts/*'`, which meets both. Provenance is generated automatically for public repos.

## Updates (every later release)

1. Merge your changes into `main`. CI must be green.
2. Run `export GITHUB_TOKEN=$(gh auth token) && npm run release`, and choose patch, minor or major. Use a pre-1.0 minor for breaking changes in credential fields or output.
3. The tag push publishes through Trusted Publishing with provenance. No secrets are needed.
4. Users update in different ways:
   - **n8n UI install:** Settings → Community Nodes → Update. In queue mode, update the workers too.
   - **Custom Docker image:** rebuild with the new `COSMOS_VERSION` and redeploy the main instance and the workers.
5. Bad release: `npm deprecate n8n-nodes-cosmos@<version> "<reason>"`, then publish a fixed version. npm only allows unpublishing within 72 hours and only in limited cases, so don't rely on it.

Before every release, also:

- Re-check the preset gas prices and endpoints in `nodes/Cosmos/core/chains.ts` against chain-registry. The Terra 2 static price is used at runtime.
- Review the Dependabot PRs. The `@cosmjs` packages are pinned to an exact version and must be upgraded together.
