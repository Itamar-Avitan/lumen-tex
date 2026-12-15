# Changelog

All notable changes to **Lumen TeX** will be documented in this file.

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
