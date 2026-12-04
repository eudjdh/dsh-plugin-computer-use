# Releasing

The plugin is distributed **through GitHub releases only**. It is not published to
npm: the name `dsh-computer-use-windows` is already taken on the public registry
by an unrelated project, so `package.json` keeps `"private": true` and the
`name` stays as-is for the loader row.

Users install from the repository URL (or a release tarball):

```
dsh plugin --profile <profile> add https://github.com/eudjdh/dsh-plugin-computer-use
```

## Before you tag

- [ ] `npm test` passes (core unit tests; no dependencies to install).
- [ ] `npm run test:e2e` passes on Windows with a real desktop session.
- [ ] `./diagnose.cmd` still produces a clean report on Windows 11.
- [ ] `npm pack --dry-run` lists every runtime file — check `backend/`, `src/`,
      `skill/`, `locale/`, `cordis.patch.yml`, `index.js`, `icon.svg`,
      `LICENSE`, `CHANGELOG.md`. The tarball is the install artifact, so a file
      missing here is a file missing at runtime.
- [ ] Version bumped in `package.json` **and** in `backend/backend.ps1`
      (`$script:Version`) and the `"version"` field of its `ready` line.
- [ ] `CHANGELOG.md` has an entry for the version, with a date.
- [ ] `locale/en.json` and `locale/zh.json` still describe the shipped behaviour
      (they are the Plugin Manager listing text).
- [ ] `docs/DETAIL.md` and `docs/DETAIL.zh.md` exist — `meta.detail` points at
      them, and a missing file silently falls back to this README.

## Tag and publish

```powershell
git add -A
git commit -m "release: v0.1.1"
git tag -a v0.1.1 -m "v0.1.1"
git push origin main --tags
```

Then create the GitHub release and attach the tarball:

```powershell
$env:npm_config_cache = "$env:TEMP\npm-cache"
npm pack
gh release create v0.1.1 .\dsh-computer-use-windows-0.1.1.tgz --title "v0.1.1" --notes-file .\docs\RELEASE-NOTES.md
```

Without the `gh` CLI, create the release in the web UI and upload the `.tgz`
produced by `npm pack`.

## After publishing

- [ ] Install from the release into a **fresh profile** and confirm the row
      activates (`application: applied`, not `restart-required`).
- [ ] Open a new session, run `windows` then `observe`, and confirm the tool and
      the `computer-use-windows` skill are both visible.
- [ ] Confirm the Plugin Manager shows the title, description, icon and detail
      text in both English and Chinese.

## What is deliberately not shipped

- `diagnose-report.*` and `diagnose-shots/` — local machine data, gitignored.
- `research/` — Linux study scripts; the conclusions live in `docs/PLAN.md`.
- `test/` — kept out of the tarball to keep installs small; run it from the
  checkout.

## Known packaging quirks

- `os: ["win32"]` makes installs on macOS/Linux fail fast instead of registering
  a tool that can never work on that machine.
- `engines.dsh` gates the install on a compatible Harness; bump it only after
  checking the plugin against the new release.
- `backend/web/server.mjs` is an experimental CDP backend (see its README) and is
  **not** wired into the `computer` tool.
