# Agent guide

Notes for anyone (human or coding agent) changing or releasing this repository.

## Branches

`publish` is the release branch. Pull requests target `publish`, and releases are tagged on it.

## Release notes

Every release publishes this version's section of `CHANGELOG.md` as the GitHub Release body. The release workflow cuts that section out with `.github/scripts/extract-release-notes.sh` **before anything is published**, and the run fails when the section is missing, empty, or present more than once. There is no fallback text, so a release without notes does not go out.

- Write the section before you tag the release.
- Write user-facing changes only: what someone using the SDK will notice (new features, fixes, behaviour changes, required migrations). Leave out CI, refactoring and test-only changes.
- Use exactly the heading format below. The version in the heading must equal the version being released.
- `.github/scripts/extract-release-notes.sh` is shared by all Flashcat SDK repositories. Keep it byte-identical to the other copies; change it everywhere or not at all.

Heading: `## X.Y.Z`, without a `v` prefix.

## Releasing

`.github/workflows/publish-npm.yml`:

- **Push a `vX.Y.Z` tag** on a commit contained in `publish` → publishes the packages to npm via npm Trusted Publishing (OIDC in the `npm-publish` GitHub environment, which only admits `v*` tags — no `NPM_TOKEN` secret), then creates the GitHub Release.
- Each published package must declare `repository.url` (`https://github.com/flashcatcloud/fc-sdk-wechat-miniprogram`) and `repository.directory` in its `package.json` for npm provenance verification.
