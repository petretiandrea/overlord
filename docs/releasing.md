# Releasing

Releases are automatic. Every push to `main` runs `semantic-release`, which reads the commit
subjects since the last `vX.Y.Z` tag.

| Commit subject                              | Release |
| ------------------------------------------- | ------- |
| `fix: ...`                                  | patch   |
| `feat: ...`                                 | minor   |
| `feat!: ...` or a `BREAKING CHANGE:` footer | major   |
| `docs:`, `chore:`, `ci:`, `test:`, `refactor:` | none |

Pull requests are squash-merged, so the **PR title** is the commit subject. The `PR title` check
rejects titles that are not Conventional Commits.

When there is a release, the workflow:

1. runs `node deploy/bump-version.mjs <version>`, which updates `package.json`,
   `package-lock.json`, `charts/overlord/Chart.yaml` and the pinned image tags (ADR 0014);
2. commits that as `chore(release): <version> [skip ci]`, tags it `v<version>` and publishes a
   GitHub Release with the generated notes;
3. starts `release.yml` on the tag, which builds the controller and agent images for amd64 and
   arm64 on native runners and pushes the Helm chart as an OCI artifact to GHCR.

A published version is immutable: `release.yml` refuses to overwrite an existing image or chart.
Do not move or recreate a tag by hand; fix forward with a new commit instead.
