# Lumen TeX v1.0 Architecture

Lumen TeX runs as two coordinated contexts inside **Orca**: an isolated browser editor frame (`src/` → `editor/app.js` + lazy-loaded ESM chunks in `editor/chunks/`) and a trusted Node worker (`worker/main.ts`).

## 1. Single-Window Split & Compartment Isolation

- **Shell & Controllers (`src/main.ts`, `src/controllers/`)**: Mounts `Toolbar`, `EditorHost` (CodeMirror 6 + sibling `ReviewRail`), draggable split divider, collapsible `PdfPane` (`pdf.js`), collapsible `FileSidebar`, `DiagnosticsDrawer` (Issues + Preflight), and `ReviewDrawer` (Diff, GitHub PR, Overleaf). File switching/saving (`file-session.ts`), build/PDF version guards (`build-sync.ts`), and review/collab sync (`review-collab.ts`) are isolated into testable controllers with monotonic edit-generation and switch-epoch guards.
- **Primary vs. Secondary Buffers**: Orca opens `.tex`, `.ltx`, and `.latex` files directly in the custom editor (`src/sync.ts`). Secondary project files (`.tex`, `.bib`, `.sty`, `.cls`, `.bst`) can be opened in-window through the `FileSidebar` using per-file `EditorState` instances backed by `project.readFile` / `project.writeFile` with SHA-256 conflict detection and `orca.storage` draft recovery keyed by `(hostKey, workspaceId, projectDir, rel)`.
- **Code ↔ Visual Compartment Isolation (`src/editor/setup.ts`)**: Switching between Visual and Code reconfigures **only** `modeCompartment`, keeping document state, cursor selection, scroll offsets, undo history, `trackChangesExtensions`, `diagnosticsCompartment`, and `reviewCompartment` intact. Non-`.tex` files enforce Code mode at display time without overwriting the user's preferred `.tex` mode.
- **Canonical Project Identity (`worker/main.ts`)**: Builds, overlays, `opening` locks, file caches (`worker/files.ts`), and worker-to-frame events are keyed by `projectIdentityKey(hostKey, workspaceId, canonicalPath)` so identical paths across local and multiple SSH hosts never collide.

## 2. Review Storage v2 & Track Changes

- **Per-Item Storage (`worker/review/store-v2.ts`)**: Stores review threads (`.lumen-review/threads/<id>.json`), replies (`.lumen-review/replies/<tid>/<mid>.json`), suggestions (`.lumen-review/suggestions/<id>.json`), and `manifest.json` atomically with deterministic sorted keys and per-item optimistic concurrency (`expect` SHA-256 hashes + per-project mutex), plus recursive git conflict-marker healing (`worker/review/heal.ts`). All writes enforce `realpath` workspace containment and reject symlink segments (`worker/collab/backend.ts`).
- **Live Suggesting (`src/editor/track-changes.ts`)**: Uses CodeMirror 6 `transactionExtender` and `invertedEffects` so insertions/deletions made in Suggesting mode are undoable/redoable, synced to `.lumen-review/` via batched `review.apply` ops, and rendered as line-aligned cards in the sibling `ReviewRail` (`src/ui/review-rail.ts` + `src/editor/rail-layout.ts`).
- **`changes`-Package Markup (`worker/review/markup.ts`)**: Exports and imports standard `\added`, `\deleted`, `\replaced`, and `\comment` macros (with `\verb` masking and LaTeX special-character escaping) for offline collaboration.

## 3. Three-Tier Collaboration

- **Detection & Backend (`worker/collab/detect.ts`, `worker/collab/backend.ts`)**: Classifies projects into `personal` (no network remote), `overleaf` (Overleaf Git Bridge remote / `.lumen-overleaf.json`), or `shared` (GitHub / GitHub Enterprise / generic Git), respecting user overrides in `orca.storage`.
- **Credential Hygiene**: Remote URLs have embedded userinfo stripped before surfacing to the UI (`worker/collab/redact.ts`). Overleaf Git Bridge tokens (`overleaf_git_token`) live exclusively in `orca.secrets` (**Orca's encrypted plugin secret store**) and are supplied to `git` via ephemeral `GIT_ASKPASS` helpers (`worker/collab/askpass.ts`) with `GIT_TERMINAL_PROMPT=0` and `-c credential.helper=`, never via shell strings or RPC payloads.
- **Push Preflight & GitHub Outbox**: `collab.pushPreflight` warns before pushing private review sidecars or unresolved conflicts; `worker/collab/gh/outbox.ts` serializes `gh` API writes per PR with idempotency checks, commit re-batching, and persisted rate-limit cooldowns.

## 4. Local + SSH Transport Parity & Virtual Overlays

- **Transports (`worker/transport/local.ts`, `worker/transport/ssh.ts`, `worker/transport/remote-helper.py`)**: Both local execution and the SHA-256-cached remote Python 3 helper over multiplexed OpenSSH (`ssh-connection.ts`, `ssh-resolve.ts`) implement the same operations (`compileDocument`, `scanProject`, `statInputs`, `synctexForward`, `synctexInverse`, `review_tree_read`, `review_tree_write`, `git_sync`, `gh_exec`, `agent_suggestions_read/consume`).
- **Process-Group Cancellation & Safe Compilation**: Both local (`worker/tex/compile.ts`, `worker/tex/preamble.ts`) and remote (`remote-helper.py`) builds use opaque content-hashed preamble format IDs (`ltxfmt-<sha16>`), explicit `-no-shell-escape` / `-shell-escape`, leading-`-` filename guards (`./file`), and process-group cancellation (`killpg`) on abort or timeout.
- **Virtual Overlays (`worker/tex/results.ts`)**: `% !LUMEN results = <dataFile>` generates `lumen-results.tex` (`\res{key}`) strictly inside `build.virtualOverlays`, merged only at compile and scan time so `build.overlays`, `uploadPdf`, and `review.gitDiff` are never polluted.

## 5. Authoring, BibTeX/Zotero & Agent Extensions

- **Client Extensions (`src/editor/`, `src/ui/`, `src/latex/`)**: Platform-aware shortcut registry (`src/shortcuts.ts`), Command & Symbol Palette + `Mod-Shift-/` / `?` Shortcuts Sheet (`palette.ts`, `shortcuts-modal.ts`), Selection Pill & WAI-ARIA Context Menu (`selection-actions.ts`, `context-menu.ts`), F12/Mod-Click Jump Target (`jump-target.ts`), Figure & Float Peek (`diagnostics.ts` + `pdf-pane.ts` SyncTeX crop), Smart Paste Chip (`chip.ts`, `paste-transforms.ts`), Venue Budget (`venues.ts`), Focus Mode (`focus.ts`), plus **Labs** features (`agent-lens.ts`, `beamer-presenter.ts`, Layout Diff Flash).
- **Worker Services (`worker/bib/resolve.ts`, `worker/bib/zotero.ts`, `worker/tex/preflight.ts`, `worker/agent/`)**: Citation resolution over `https:` (doi.org, Crossref, arXiv, OpenReview), optional local Zotero / Better BibTeX integration (`127.0.0.1:23119`), include-closure preflight/anonymity audit, `agent.tool.after` hook tracking external AI edits (`agent.edited`), explicit terminal/agent prompting (`agent.ask`), and passive `.lumen/agent-suggestions/*.json` ingestion.
