# Releasing

Releases are automated by `.github/workflows/release.yml`: pushing a tag `vX.Y.Z` runs all tests, publishes
`agencheck` to npm (with provenance) and to PyPI, then creates a GitHub Release from `CHANGELOG.md`.

## One-time setup

1. **npm**: sign in at npmjs.com (enable 2FA) → Access Tokens → *Generate New Token* → **Granular**, with
   read/write on packages. In GitHub: repo → Settings → Secrets and variables → Actions → New secret
   `NPM_TOKEN`. (For the very first publish the package doesn't exist yet, so give the token "all packages";
   narrow it to `agencheck` afterwards.)
2. **PyPI**: sign in at pypi.org (enable 2FA) → Your account → Publishing → *Add a new pending publisher*:
   PyPI project `agencheck`, owner `karnikkhanwilkar`, repository `agencheck`, workflow `release.yml`,
   environment `pypi`. In GitHub: Settings → Environments → New environment `pypi`. No PyPI token is stored;
   GitHub proves its identity to PyPI with OIDC ("trusted publishing").

## Each release

1. Bump the version in `packages/agencheck/package.json`, `packages/agencheck/src/version.ts`,
   `packages/sdk-python/pyproject.toml` and `packages/sdk-python/agencheck/__init__.py` (+ `engine/runner.py` VERSION).
2. Move "Unreleased" notes in `CHANGELOG.md` under the new version heading.
3. Commit, then tag and push:
   ```bash
   git tag v0.2.1 && git push origin main --tags
   ```
The workflow refuses to publish if the tag doesn't match both package versions.

npm and PyPI versions are permanent: a published version can never be re-uploaded, even after unpublishing.
