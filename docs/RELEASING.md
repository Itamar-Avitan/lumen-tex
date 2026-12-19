# Releasing & Distributing Lumen TeX

Lumen TeX supports two distribution channels in Orca:
1. **Direct GitHub installs** (great for lab-mates, beta testers, and early adopters before or alongside Store publishing).
2. **Orca Community Plugin Store** (`stablyai/orca-community-plugins`).

> Note: `"private": true` in `package.json` only prevents accidental `npm publish`. Orca installs plugins from Git commits/tags or the Orca catalog, not npm.

---

## Pre-Release Verification Checklist

Run these checks from a clean working tree on `main` before tagging any release:

```bash
# 1. Bump version in BOTH orca-plugin.json and package.json (e.g. "1.0.1")
# 2. Update CHANGELOG.md

# 3. Rebuild bundled editor assets (committed for zero-build Orca installs)
npm run build
npm run typecheck
python3 -B -c "import ast; ast.parse(open('worker/transport/remote-helper.py').read())"

# 4. Run full worker + editor test suite
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never npm test

# 5. Validate Orca plugin manifest, static checks & clean packaged tree
orca plugin validate .
orca plugin check .
npm run verify:plugin

# 6. Confirm clean working tree
git status
```

---

## Stage 1: Publishing on GitHub (Direct Install & Updates)

### First Public Push & Tag

```bash
# Create the public GitHub repository (if not created yet), then push main + tag:
git remote add origin https://github.com/Itamar-Avitan/lumen-tex.git
git push -u origin main

git tag -a v1.0.0 -m "Lumen TeX v1.0.0"
git push origin v1.0.0
```

### How Users Install from GitHub

Anyone with Orca Desktop can install directly from the GitHub repository without waiting for Store listing:

```bash
orca plugin install Itamar-Avitan/lumen-tex
```

Because Lumen TeX runs a `trusted-worker`, Orca prints its requested capabilities, publisher (`itamar-avitan`), repository URL, and a content-bound `--approve <fingerprint>` command so the user can review and approve installation.

Without an explicit `@ref`, Orca automatically selects the newest `vX.Y.Z` tag and pins the exact commit.

### Pushing Updates to GitHub Users

1. Commit your changes (including rebuilt `editor/app.js` and `editor/chunks/`), bump `version` in `orca-plugin.json` and `package.json`, and update `CHANGELOG.md`.
2. Push `main` and create the next semver tag:
   ```bash
   git tag -a v1.0.1 -m "Lumen TeX v1.0.1"
   git push origin main v1.0.1
   ```
3. Users update with one command:
   ```bash
   orca plugin update itamar-avitan.lumen-tex
   ```
   - **Seamless updates:** As long as `capabilities`, `execution`, `commands`, `shortcuts`, and `panels` in `orca-plugin.json` do **not** expand and the repository URL does not change, Orca updates **without re-prompting for approval**.
   - **Permission-expanding updates:** If a release adds a new capability or command, Orca keeps the running version untouched and prints a new `--approve <fingerprint>` command for the user to opt in.

---

## Stage 2: Publishing & Updating in the Orca Community Plugin Store

The Orca Community Plugin Store (`stablyai/orca-community-plugins`) is **automatically indexed from GitHub** — no manual catalog pull request is needed.

### Initial Store Submission

1. Push the release commit and semver tag (`v1.1.0` or newer) to the public repository `https://github.com/Itamar-Avitan/lumen-tex`.
2. Add the GitHub repository topic **`orca-plugin`**:
   ```bash
   gh repo edit Itamar-Avitan/lumen-tex --add-topic orca-plugin
   ```
3. The automated catalog indexer discovers the `orca-plugin` topic, validates `orca-plugin.json` and the latest `vX.Y.Z` tag, and publishes `itamar-avitan.lumen-tex` to `stablyai/orca-community-plugins` (typically within an hour).
4. Once listed, users can discover Lumen TeX in Orca's Community Marketplace or install via:
   ```bash
   orca plugin install itamar-avitan.lumen-tex
   ```

> **Append-only tags:** `stablyai/orca-community-plugins` records every listed `<plugin id>@<version>` in `releases.lock.json`. Never move or delete an already-published version tag — always bump to a new semver version.

### Pushing Future Store Updates

Whenever you ship a new version (`v1.1.1`, `v1.2.0`, etc.):

1. Run the **Pre-Release Verification Checklist** above, commit, tag (`vX.Y.Z`), and push `main` + the tag to GitHub.
2. The catalog indexer picks up the new `vX.Y.Z` tag automatically.
3. Store users receive the update via `orca plugin update itamar-avitan.lumen-tex` (or `orca plugin update --all`) — automatically keeping their prior approval unless permissions expanded.

*(You can also inspect the exact pinned catalog entry offline anytime with `orca plugin release-entry .` on a committed `HEAD`.)*

---

## Versioning Guidelines (SemVer)

- **Patch (`1.0.x`):** Bug fixes, performance improvements, compatibility tweaks, localization updates — no new manifest capabilities.
- **Minor (`1.x.0`):** Backward-compatible features, new settings, UI polish.
- **Major (`x.0.0`):** Breaking workflow/storage changes or major capability expansions.
