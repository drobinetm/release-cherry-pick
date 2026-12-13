# Updating

```bash
release-cherry-pick update           # runs: pnpm add --global release-cherry-pick@latest --config.minimum-release-age=0
release-cherry-pick update --check   # only says whether a newer version is published
```

`update` installs with **pnpm** and passes `--config.minimum-release-age=0`: pnpm 12 holds back versions published less than a day ago, so without it `@latest` resolves to an older version right after a release, although `update` has just confirmed the newer one (the setting applies to that whole install, dependencies included; typing `pnpm add --global release-cherry-pick@latest` yourself keeps pnpm's own delay). It installs with **pnpm**, which does not run a dependency's install scripts unless you allow them, so it is the safer way to install a global CLI. If pnpm is not installed the command says so and stops (install it from https://pnpm.io/installation or with `corepack enable pnpm`); it never falls back to npm. If you installed the tool with npm, update it the same way you installed it: `npm install --global release-cherry-pick@latest`.

When a newer version is published, the tool prints one line on stderr (`Update available: release-cherry-pick 1.2.0 → 1.3.0`). The lookup is cached in `update-check.json` in the configuration directory and refreshed in the background at most once a day, so it never slows a command down. It stays quiet in CI, with `--json`, when stderr is not a terminal, and when `RELEASE_CHERRY_PICK_NO_UPDATE_CHECK=1` (or `NO_UPDATE_NOTIFIER=1`) is set. `RELEASE_CHERRY_PICK_REGISTRY` points the lookup at another npm registry. A local install is updated with `pnpm add release-cherry-pick@latest`; with `npx`, use `npx release-cherry-pick@latest`. What changed in each version is in [CHANGELOG.md](../CHANGELOG.md).

[← Back to the documentation index](README.md)
