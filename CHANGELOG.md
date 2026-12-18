# Changelog

All notable changes to **Lumen TeX** will be documented in this file.

## [1.1.0] - 2026-12-18

### Added
- **Sync & Merge + Interactive Conflict Resolver**: Added a **Merge** button (switching to **Resolve conflicts** when a merge/cherry-pick is active) in the collaboration popover and Overleaf drawer, a pre-merge preview modal with 3 strategies (**Smart Merge**, **Use Overleaf/Remote as Truth**, **Keep Local as Truth**), safe selective replacement of overlapping uncommitted edits (preserving unrelated dirty files), and a per-file / per-hunk conflict resolver (`Use Remote`, `Keep Local`, `Keep Both`, inline `Edit`, `Abort Merge`, and `Apply & Complete Merge`).
- **Commit & Push in Push Preflight**: Surfaces uncommitted working-tree files (`M`/`U`/`D`/`A`/`R`) in the collaboration popover and Push Preflight dialog with per-file checkboxes, quick **Ignore** actions, an auto-generated editable commit message, and one-click **Commit & Push** (plus **Commit only** / **Push committed only**), cleanly committing staged `git rm --cached` deletions via an isolated temporary index without disturbing unselected staged files.
- **3-Scope Ignore Rules Manager & Per-Remote `.overleafignore`**: Added a searchable Ignore Rules modal with classic presets (LaTeX build artifacts, Compiled PDFs, Lumen Review data, OS & editor junk, GitHub metadata, Scripts/notebooks), a project file/folder picker, custom pattern chips, one-click **Stop tracking in Git (keep files on disk)** (`git rm --cached`), and **Overleaf-only filtering (`.overleafignore`)** that keeps `.lumen-review/` and repo tooling tracked on GitHub while pushing a clean paper-only tree to Overleaf and preserving excluded files on 3-way Overleaf pulls (local & SSH parity).

### Fixed
- **Dual-Remote & Overleaf `main`-Branch Sync**: Fixed collaboration override targeting so **Overleaf** mode targets the Overleaf remote (not `origin`), **Auto / Git** mode never forces Overleaf rules onto `origin`, overriding to Overleaf without an Overleaf remote enters `needs-setup` cleanly, and Overleaf remotes using `main` (instead of `master`) are detected dynamically via `refs/remotes` (with automatic fetch-and-retry on first pull).
- **Orca Community Store Manifest Hygiene**: Removed the deprecated `publisher` field from `orca-plugin.json` (derived automatically from the GitHub owner on Orca `>=1.4.246`) and flushed pending primary-buffer edits before Push Preflight.

## [1.0.0] - 2026-12-15

### Added
- **Unified Visual + Code Editing**: Single-buffer CodeMirror 6 Visual ↔ Code mode (`Alt+Shift+V`) with KaTeX math, inline tables, TikZ/SVG rendering, and preserved cursor, scroll, and undo history.
- **Project Files Explorer (`Categories` | `Folders`)**: Dual-view sidebar with real nested folder browsing, workspace-bounded create/rename/move/drag-and-drop/delete (local & SSH), per-project **Hide / Unhide** rules (collapsible `Hidden` drawer + automatic Preflight `unused-figure` suppression), and optional user-defined **Custom Groups** in Categories mode.
- **Review Rail & Track Changes**: Line-aligned margin Review Rail, Suggesting mode (`Alt+Shift+S`), per-item `.lumen-review/` Storage v2 with optimistic concurrency and recursive conflict healing, and `changes`-package markup export/import.
- **3-Tier Collaboration**: Personal (private `.git/info/exclude`), Overleaf (official Git Bridge via `git.overleaf.com`, `orca.secrets`, and ephemeral `GIT_ASKPASS`), and Shared GitHub PRs (`gh` CLI integration and serialized outbox).
- **Local & Remote SSH Parity**: Direct remote compilation on SSH and Orca paired `runtime:` hosts via a SHA-256-cached zero-install Python 3 helper (`worker/transport/remote-helper.py`), with incremental builds, in-memory SyncTeX, and `git-latexdiff` Visual PDF Diff.
- **Researcher & AI-on-Papers Suite**: Cite Anything (DOI, arXiv, OpenReview), optional local Zotero / Better BibTeX (`127.0.0.1:23119`), Upgraded Figure & Float Peek (image + KaTeX caption + SyncTeX crop fallback), Ask an Agent (`Mod+Shift+A` + 1-click diagnostic fix), Smart Paste Chip, Venue Budget Gauge, Preflight & Anonymity Guard, Command & Symbol Palette (`Mod+Shift+P`), Keyboard Shortcuts Sheet (`Mod+Shift+/`), and First-Run Welcome card.
- **Labs (Experimental)**: Agent Edit Lens, Live Results Bridge (`% !LUMEN results = ...`), Beamer Slide Strip & Presenter, and Layout Diff Flash.

### Security & Cleanup
- **Removed `overleaf_session2` web-thread scraper**: Removed all unofficial Overleaf session-cookie fetching code, settings, RPCs, and UI; retained only Overleaf's official Git Bridge and offline `changes` markup import, plus a one-time startup cleanup (`orca.secrets.delete('overleaf_session2')`) and defensive log redaction.
- **Subprocess & Path Hardening**: Opaque `ltxfmt-<sha16>` preamble cache IDs, explicit `-no-shell-escape` / `-shell-escape`, leading-`-` filename guards, process-group cancellation (`killpg`) on compile abort, `realpath` workspace containment, symlink-safe `.lumen-review/` writes, and idempotent-only SSH retries.
- **Cross-Platform Shortcuts & Accessibility**: Resolved OS/CodeMirror shortcut collisions (`Alt+Shift+V/S/F`, `Mod+Shift+P`, `Mod+Shift+/`, `Mod+Alt+4`, `F8` / `Shift+F8`), WCAG AA contrast (`--lt-warn: #9a5b00`), `:focus-visible` rings, `forced-colors` track-change cues, and `prefers-reduced-motion` support.
