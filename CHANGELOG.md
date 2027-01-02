# Changelog

All notable changes to **Lumen TeX** will be documented in this file.

## [1.5.1] - 2027-01-02

### Added
- **Built-in Editor Text Zoom** (`50%–250%`, persisted across tabs via `orca.storage`): zoom Visual and Code text independently of Orca's host zoom via **trackpad pinch / `Ctrl+Wheel` / `Cmd+Wheel`** over the editor, a compact **Text size (`−` / `100%` / `+`)** control in the **`⋯`** menu, and Command Palette commands (**Editor: Zoom in**, **Editor: Zoom out**, **Editor: Reset zoom**). Leaves `Cmd+`/`Cmd−`/`Cmd+0` to Orca so both compose cleanly, and works in popped-out Orca tab windows where Orca does not yet forward `editor.typography.changed`. All 11 locales translated. No new plugin permissions.

### Fixed
- Orca typography sync (`applyTypography`) now honors Orca's full `8–32px` editor font-size range instead of clipping to `10–28px`.
- Pixel `lineHeight` values sent by Orca (`>= 8px`) are now converted to a unitless ratio against `fontSize` instead of being clamped to `2.4×`, so custom line heights scale cleanly with Visual headings and text zoom.
- Visual mode `.cm-rt-math-preview` boxes now scale with host typography and editor text zoom, and CodeMirror views re-measure immediately after typography or zoom changes.

## [1.5.0] - 2026-12-31

### Added
- **Your own API keys** (`worker/chat/api.ts`): Anthropic, OpenAI, Gemini, OpenRouter and local Ollama in the Assistant's provider picker, with streaming, Stop, token counts, model lists fetched from each provider, and effort where the list states it. A key editor in the panel adds, replaces and removes keys (Orca plugin secrets). API use is billed by the provider, and no billed provider or model is ever chosen for you. No new plugin permissions.
- **Slash commands** `/shorten`, `/formal`, `/explain`, `/cite`, `/fix`, listed when you type `/`, also as chips.

### Fixed
- Stopping Codex before it answers gives it five seconds to save a refreshed login. A run that reports a tool is killed at once.
- Apply and Edit no longer pick another copy of a short selection.
- Long replies are stopped after five minutes of silence (30 minutes in total), not five minutes in total.
- Many large context chips no longer make the message "too large".
- Unsaved writing instructions are kept when the box is closed.
- Fix counts errors past the first 100, names the main file among those to save, and no longer loses the rebuild it is waiting for while you type.
- Undoing a suggestion removes its Review entry instead of leaving it orphaned; redo brings it back.

## [1.4.2] - 2026-12-31

### Added
- **Assistant panel, Fix mode (`src/chat/fix.ts`, `worker/tex/fix-report.ts`)**: compiles the text in the editor, sends the errors, log excerpt, build setup and affected `.tex` / `.bib` files, applies the fix (**Write directly** or **Suggest first**), recompiles and checks, for at most three rounds. Each step is listed; **Stop** ends it; one **Revert** takes back every round. **Why does this fail?** and **Review my TeX setup** only explain.
- **Fix never recompiles unread AI text while shell escape could run**: it changes nothing if the shell-escape or project-`latexmkrc` setting is on, or if the engine log shows shell escape enabled, and it stops if a build leaves no log. Edits that add file-writing or code-running TeX (`\write18`, `\openout`, `filecontents`, `\directlua`, `\csname`, `^^`, …) or that would switch the paper to LuaLaTeX are refused. **Edit** mode refuses them too while either setting is on.
- **LuaLaTeX papers**: Lua can write project files even with shell escape off. The check above is a list of names there, not a sandbox.
- All 11 locales translated. No new plugin permissions.

### Changed
- **With shell escape off, Lumen's engine command replaces the one in your `latexmkrc`** (local and SSH, all builds): `$pdflatex` / `$xelatex` / `$lualatex` lines, including their flags and wrappers, no longer apply. Before, such a line could run commands although the setting was off. Turn the shell-escape or project-`latexmkrc` setting on to use yours.

## [1.4.1] - 2026-12-31

### Added
- **Assistant panel, Edit mode (`src/chat/edits.ts`, `src/chat/apply-edits.ts`, `src/ui/assistant-panel.ts`)**: A **Chat / Edit** switch in the panel header. In Edit mode the current file is attached, and the reply's SEARCH/REPLACE edits are applied by Lumen, either as **Suggest first** (tracked suggestions under the agent's name in the Review rail) or **Write directly** (highlighted, one `⌘Z` per file, and **Revert** for the whole reply). A reply is applied all or nothing; only files sent whole can be edited. Edits can target `.tex` and `.bib` files.
- **Antigravity (`agy`)** joins Claude Code and Codex, running with a throwaway home, an empty tool list and a hook that denies every tool call (`worker/chat/agy.ts`). Only checked agy versions (1.6.7) run, with auto-update off.
- **Separate Provider, Model and Effort pickers**, with the last model and effort remembered per provider and project.
- **Your own writing instructions**: an **Instructions** button in the panel (also in the Command Palette), sent with every request in all projects; `~/.config/lumen-tex/assistant-instructions.md` is used too when present.
- All 11 locales translated. No new plugin permissions.

## [1.4.0] - 2026-12-31

### Added
- **Assistant panel, Chat mode (`src/ui/assistant-panel.ts`, `src/chat/prompt.ts`, `worker/chat/`)**: A terminal-style panel along the bottom of the editor (`⌥⇧L` / `Alt+Shift+L`, drag to resize, collapses to one input line, lies over the editor on short windows). Chat with your installed **Claude Code** or **Codex** using your existing sign-in, with a model and effort picker remembered per project, streaming replies and **Stop**. Removable context chips (Selection, Section, Errors, `.bib`) plus `@section`, `@file`, `@errors`, `@cite`, `@outline`. Suggested rewrites arrive as cards with **Copy**, **Insert at cursor** and **Apply** (one `⌘Z` undoes it; Apply refuses if the text changed). Chat never changes a file on its own. Multi-turn history is saved per project; all 11 locales translated.
- Both CLIs run with **no tools** and without your hooks, plugins, skills, `CLAUDE.md` / `AGENTS.md` or MCP servers, from an empty temporary folder. No new plugin permissions. Codex sends each message whole rather than token by token. Replies count against your Claude or ChatGPT plan.

## [1.3.2] - 2026-12-31

### Added
- **Quiet mode: hide errors inside the writing area (`src/editor/diagnostics.ts`, `src/ui/toolbar.ts`, `src/main.ts`, `src/controllers/commands.ts`)**: A new eye-off toggle sits right next to the **Issues** button on the editor bar (also in the `⋯` menu and the Command Palette). While it is on, the editor shows no error/warning line shading, red/amber underlines, gutter dots or error hover popups, so unfinished placeholders stop distracting you. Nothing is lost: the Issues badge count, status pill and the Errors drawer keep listing every error and warning. The choice is remembered per project and applies to every open tab; all 11 locales translated.

## [1.3.1] - 2026-12-31

### Added
- **Clickable Edit, Indent & LaTeX Tools Bar (`src/ui/toolbar.ts`, `src/editor/latex-edit.ts`, `src/ui/icons.ts`, `editor/editor.css`)**: Added a compact Edit Tools cluster right beside the formatting bar (and kept visible in **Code** mode too!) with a 1-click **`%` Toggle Comment** button (`⌘/`), a 1-click **Smart Auto-Indent & `\item`** ON/OFF toggle button, and a **`{ } ▾` Edit & Format menu** showing every editing shortcut inline (`⌘/`, `⌘]`, `⌘[`, `⌥⌘\`, `⌥⌘E`, `⌥⌘T`, Bullet/Numbered lists, Move/Duplicate/Delete line).
- **Smart LaTeX Auto-Indentation & Auto-`\item` (`src/editor/latex-edit.ts`, `src/editor/setup.ts`)**: Toggleable LaTeX `indentService` that indents inside `\begin{...}` environments (keeping `\begin{document}` flat and verbatim blocks untouched), auto-dedents `\end{...}` while typing, automatically inserts `\item ` (or `\item[] ` in `description`) on `Enter` inside lists with double-`Enter` empty-`\item` exit and `⇧Enter` plain-line escape, plus **Re-indent Selection / Environment (`⌥⌘\`)**, **Wrap in `\begin{…}…\end{…}` (`⌥⌘E`)** with mirrored multi-cursor editing, **Align Table `&` Columns (`⌥⌘T`)**, and a non-Latin/Hebrew physical-key fallback for `⌘/`.
- **Complete Shortcut Discoverability (`src/shortcuts.ts`, `src/ui/shortcuts-modal.ts`, `src/controllers/commands.ts`, `src/editor/selection-actions.ts`, `src/i18n/*.ts`)**: Added an **Edit & Indent** group to the Shortcuts Sheet (`⇧⌘/`), all edit/indent/LaTeX commands to the Command Palette (`⇧⌘P`), editing actions to the right-click context menu, wired `⌥⇧V` / `⌥⇧S` mode toggles, removed the stale `Mod-Shift-L` collision so `⇧⌘L` selects all matches, and translated all new UI labels across all 11 locales.
- **Customizable Citation & DOI Paste Settings (`src/latex/cite-format.ts`, `src/controllers/editor-wiring.ts`, `orca-plugin.json`)**: Added Orca Settings for `Citations · Pasted DOI / arXiv / OpenReview action` (`wrap` / `key-only` / `bib-only`), `Citations · Default citation command` (`\cite`, `\citep`, `\citet`, `\citealp`, `\parencite`, `\textcite`, `\autocite`, bare key, or custom wrapper), and `Citations · Custom citation wrapper`.
- **Instant Resume Across Tab Switches (`worker/main.ts`, `src/controllers/layout.ts`, `src/ui/pdf-pane.ts`, `src/main.ts`)**: Extended warm worker build linger (`60s -> 15 min`, capped at 6 idle builds LRU), added zero-SSH warm-build matching in `latex.attach` to skip workspace scans and immediately stream cached PDFs on tab return, persisted and restored `Visual`/`Code` mode, `Smart Auto-Indent`, PDF visibility, split ratio, Review Notes state, primary `main.tex` cursor + scroll position, and exact PDF page/scroll/zoom place without flashing the Welcome card.

### Fixed
- **Prevented double-wrapped `\citep{\cite{key}}` (`src/latex/cite-format.ts`, `src/controllers/editor-wiring.ts`)**: Pasting a DOI/arXiv/OpenReview link or inserting from Cite Modal/Zotero inside any existing `\cite…{…}` command now detects the enclosing braces automatically and inserts only the bare BibTeX key (adding `, ` when appending after an existing key).
- **Stopped Errors & Warnings drawer from persistently popping open while typing (`src/controllers/build-sync.ts`, `src/main.ts`, `orca-plugin.json`)**: Added `Build · Auto-open Errors drawer on failed compile` defaulting to `false` so unfinished placeholders never steal editor space; clicking **Issues** now always switches directly to the Issues tab.

## [1.3.0] - 2026-12-23

### Added
- **In-House Multi-File Tabs (`src/ui/file-tabs.ts`, `src/controllers/file-session.ts`, `src/main.ts`)**: Open multiple `.tex`, `.bib`, `.sty`, and `.cls` files simultaneously inside the Lumen TeX editor strip with a pinned primary tab, closable secondary tabs, automatic parent-folder disambiguation on colliding basenames, dirty-state dot indicators, a Save & Close / Discard prompt for unsaved tabs, right-click menu (`Close tab`, `Close other tabs`, `Open in Orca tab`), `+` quick-open file picker, wheel horizontal scroll, ARIA `tablist` keyboard navigation, and per-project persistence (`openTabs`).
- **Fast Live Auto-Compile (`fastLiveCompile`, default `true`) (`worker/tex/compile.ts`, `worker/transport/remote-helper.py`, `worker/main.ts`)**: Warm live edit auto-compiles bypass `latexmk` Perl startup when `.aux` already exists and no `.bib`/`.sty`/`.cls` file changed — invoking the TeX engine directly with the cached `.fmt` preamble while still checking `computeBibFingerprint` and `needsRerun` (**2.22x faster**, `436.8 ms -> 196.9 ms` p50 on real TeX Live). Explicit Compile (`⌘↵`), cold builds, and bibliography/style edits continue running full `latexmk`.
- **Optional Fast Draft Mode (`draftMode`, default `false`) (`worker/transport/pdf-delta.ts`, `src/ui/toolbar.ts`, `src/controllers/commands.ts`, `src/main.ts`)**: Toggleable from the overflow (`⋯`) menu, Command Palette, or Orca Settings; injects `\PassOptionsToPackage{draft}{graphicx}` directly before `\documentclass` on the exact same line (zero line-number shift for SyncTeX and diagnostics) with an isolated `.fmt` preamble cache, clickable amber **Draft** badge in the toolbar, and strict `uploadPdf` gating so draft PDFs never overwrite the remote repository PDF.
- **Object-Aligned SSH PDF Delta Transfer (`worker/transport/pdf-delta.ts`, `worker/transport/ssh.ts`, `worker/transport/remote-helper.py`)**: Splits compiled PDFs along `endobj` boundaries (sub-chunking large figure objects relative to object start so figures of any size stay shift-invariant across text edits), sends zlib-compressed misses plus chunk ID recipes over SSH (**99.92%** wire reduction on a 2 MB multi-figure PDF in `20.3 ms`), verifies full SHA-256 end-to-end, and falls back to full PDF transfer automatically on any cache miss or mismatch.
- **Persistent SSH Multiplexed Helper & Performance Suite (`worker/transport/ssh-connection.ts`, `worker/tex/project.ts`, `worker/tex/synctex.ts`, `worker/collab/backend.ts`, `scripts/bench-perf.mjs`, `docs/PERFORMANCE.md`)**:
  - Persistent stdio loop over established OpenSSH `ControlMaster` connections for fast bounded metadata/read/git ops (**260x–320x faster** repeated remote `stat_inputs` / file reads, plus batched `read_files` and `git_count_lines_batch`).
  - LRU `.bib` parse cache (**18.3x faster** large multi-file project scans, `152.9 ms -> 8.3 ms` p50).
  - Binary-search SyncTeX forward lookup (**2.39x faster**, `-80.5%` p95).
  - `LocalCollabBackend.probe()` consolidated via `git status --porcelain=v2 --branch -z` (**1.89x faster**).
  - `PreparedMath` caching across edits + debounced word stats & document sync (**-19.1%** end-to-end Visual-mode typing latency), coalesced PDF pinch-zoom preview, 4-way pipelined large-text/PDF RPC transfer, and `latexmk -g` avoidance on content-identical saves.

### Fixed
- **3-Pane LaTeX ↔ Review Notes ↔ PDF Sizing & Line Wrapping (`src/ui/review-rail.ts`, `src/controllers/layout.ts`, `editor/editor.css`)**: Lowered the narrow-collapse threshold (`640px -> 490px`) and minimum editor reserve (`420px -> 300px`), auto-clamped inline Review Rail width smoothly without snapping shut mid-drag, added an always-visible expand button in narrow strip mode (with Escape collapse), and fixed `.lt-editor-host .cm-editor` flex containment + Visual-mode `.cm-content` / `.cm-rt-math-block` width rules so Review Notes stay visible, resizable, and completely overlap-free right beside both LaTeX and PDF.
- **UI/UX Hardening Across Panels, Shortcuts, Focus Mode, & Git Sync (`src/main.ts`, `src/controllers/commands.ts`, `src/ui/review-drawer.ts`, `src/ui/collab-badge.ts`, `src/ui/ask-agent.ts`, `src/ui/cite-modal.ts`, `src/ui/portal.ts`)**: Enforced Diagnostics/Review drawer mutual exclusion at full height, suppressed global editor shortcuts behind open modals, wired Focus Mode live word counts & Escape exit, added keyboard resize + `blur` drag recovery on split/rail resizers, guarded rapid double-clicks on Git/Overleaf actions with inline Pull/Merge recovery & expired-preflight refresh, auto-dismissed competing floating popups, synced clean buffers on window focus/visibility, and disabled empty Ask-Agent submits.

## [1.2.7] - 2026-12-23

### Fixed
- **Eliminated false full-document “Changed on disk” highlight on initial file open (`src/editor/setup.ts`, `src/main.ts`)**: Added `opts?: { skipLens?: boolean }` to `replaceText()` and passed `{ skipLens: true }` when hydrating the initial document from Orca at boot, so Agent Edit Lens only highlights real external or agent edits that happen after the file is opened.
- **Show `↑`/`↓` ahead/behind counts on the GitHub toolbar pill (`src/ui/collab-badge.ts`)**: Displays unpushed (`↑`) and unpulled (`↓`) commit counts right on the GitHub status badge whenever non-zero, matching Overleaf and generic Git badges.

## [1.2.6] - 2026-12-23

### Added
- **Paired remote environment support for Ask an Agent and `tlmgr` (`worker/agent/ask.ts`, `worker/main.ts`)**: Ask an Agent now discovers running chat/terminal sessions, installed agents, and available models/efforts on the active paired Orca environment via `--environment <envId>` (`shell: false`), displays a host badge in the modal header, and dispatches launches/messages (`orca agent launch`, `orca agent send`, `orca terminal send`) and package installs (`orca terminal create`) directly on the remote host instead of failing with `no workspace has this id`.
- **Live Model & Reasoning Effort pickers in Ask an Agent (`src/ui/ask-agent.ts`, `src/i18n/*.ts`)**: When launching a new agent, users can choose from live host-reported models and reasoning efforts (with automatic default-model resolution when overriding effort alone, per-host session memory, and full 11-locale parity).

### Fixed
- **Remote secondary-file Save no longer times out Orca `editor.flush` (`src/main.ts`, `src/controllers/file-session.ts`, `src/controllers/commands.ts`)**: `editor.flush` now awaits only the primary document session while triggering dirty secondary-file saves (`references.bib`, chapters, etc.) asynchronously, skips no-op saves when clean (`ifDirty: true`), deduplicates concurrent `Mod-S` + `editor.flush` triggers, and runs post-save overlay sync in the background — eliminating false `Couldn't save the latest changes from Lumen TeX.` / `Failed to save the file` banners on remote SSH workspaces.

## [1.2.5] - 2026-12-23

### Changed
- **Plain regular paste by default (`Cmd+V` / `Ctrl+V`)**: Text pasted into the editor now always inserts raw plain text by default instead of silently rewriting it (pasted image files like screenshots continue saving into `figures/`).
- **Opt-in Smart Paste action pill & right-click conversion (`.tex` files only)**: After pasting a table (TSV/CSV/Markdown), Markdown block, DOI/arXiv/OpenReview citation ID, or plain URL inside a `.tex` file, Lumen TeX shows a non-intrusive, dismissible action pill at the bottom of the editor pane to convert the pasted range in one undoable click (`Cmd+Z` restores plain text). Selecting matching text in a `.tex` file and right-clicking also exposes the same **Convert** action directly in the context menu.

### Fixed
- **Prevented BibTeX, JSON, LaTeX, and prose from being misclassified as CSV tables (`src/latex/paste-transforms.ts`)**: Added BibTeX entry/field guards (`isBibtexPaste`), raw LaTeX guards, uniform column-count checks, trailing-comma/unbalanced-brace rejection, and non-`.tex` file guards so pasting `@article{...}` entries into `references.bib` (or `.tex`) is never rewritten as a LaTeX table.

## [1.2.4] - 2026-12-22

### Fixed
- **Scrollable Review Drawer dialogs & pinned Commit & Push footer (`src/ui/review-drawer.ts`, `editor/editor.css`)**: Converted `.lt-drawer-dialog-host` into a full-drawer overlay (`position: absolute; inset: 0`) with a dedicated pinned header (`.lt-drawer-dialog-head`), independently scrollable body (`.lt-drawer-dialog-body`), and pinned bottom footer (`.lt-drawer-dialog-footer`) for both Push Preflight and GitHub Publish dialogs. Action buttons (**Cancel**, **Commit only**, **Commit & Push**) now stay visible and reachable at every viewport height regardless of how many uncommitted files are listed, clear of bottom-right host overlay controls, and `Cmd/Ctrl+Enter` in the commit message input triggers **Commit & Push**.

## [1.2.3] - 2026-12-20

### Added
- **Actionable Remote SSH opt-in card**: Opening a remote `.tex` file while `remoteCompile` is off (the default) now renders a clean opt-in card in the PDF pane with a 1-click **Enable Remote SSH Compile** CTA (which explicitly enables `remoteCompile` and immediately attaches/compiles) and a **Configure Remote SSH…** shortcut to `SshSetupModal`, plus automatic re-attach if `remoteCompile` is turned on in Orca Settings.

### Fixed
- **Paired-environment focused workspace matching (`worker/main.ts`)**: Normalized paired-environment worktree IDs (`environment:<envId>:<wtId>`) and embedded `::/path` IDs when matching `workspace.readContext`, eliminating redundant multi-worktree SSH scans on paired remote hosts; also enforced the same `remoteCompile` opt-in and no-fanout guard in `tex.locate`.
- **Strict JSON RPC payloads**: Stripped `undefined` own properties across all editor-to-worker `orca.plugin.request` calls (`stripUndefinedDeep`, `getLoc`, `ImageStore`, `PictureStore`, `review-wiring`, `editor-wiring`, `template-export`, `layout`), resolving `Error: input: Invalid input` failures on strict JSON schema validation when loading figures, pictures, reviews, or agent/GitHub actions.
- **Boot-time SSH race in `ImageStore`**: Gated `ImageStore` / `PictureStore` lookups while `latex.attach` is in flight (`beginAttach()` / `finishAttach()`), preventing premature `tex.locate` timeouts and duplicate SSH work on remote hosts.
- **Resilient remote attach & collaboration chip detection**: Parallelized post-attach hydration (`tex.tools`, `project.listFiles`, `project.getTreePrefs`, `review.load`, `collab.detect`) via `Promise.allSettled` with 45s SSH-safe timeouts and automatic 1-shot retry on transient `collab.detect` errors so Overleaf/GitHub collaboration status reliably appears on remote workspaces.

## [1.2.2] - 2026-12-20

### Changed
- **Cover image**: Updated `assets/cover.png` to use strictly placeholder author and reference names (`A. Author`, `B. Coauthor`, `C. Researcher`).

## [1.2.1] - 2026-12-20

### Security & Store Compliance
- **Removed Orca private profile database/file reads**: Removed all direct reads of Orca's `profile-state.db`, `orca-data.json`, and `orca-profile-index.json` (and the `node:sqlite` import) from `worker/transport/ssh-resolve.ts`.
- **Explicit opt-in Remote SSH compilation**: Changed `remoteCompile` default from `true` to `false` in `orca-plugin.json` and `worker/main.ts`, gated `SshTransport` creation strictly on `remoteCompile === true`, and removed automatic SSH fan-out across unrelated remote workspaces during file lookup (`locate()`).
- **External filesystem disclosure**: Documented all local and opt-in remote external filesystem reads/writes (`~/.cache/lumen-tex` / OS cache dirs, `~/.ssh/config` after opt-in, and remote `~/.cache/lumen-tex/helper-*.py`, `remote-builds/`, `remote-locks/`) under **Permissions & Data** in `README.md`.

### Fixed
- **Toolbar layout & visual clarity**: Reorganized into a clean 2-tier layout (calm Top Studio Bar for document mode, collaboration, and build controls; aligned Editor Action Sub-Bar for `Files`, `Issues`, `Review`, Visual formatting, `Cite`, and `Ask Agent`) with container-query responsive compaction and zero-overlap guarantees across narrow and wide panes; gave the Symbol Picker a distinct `Ω` icon (vs `Σ` for Inline Math); hid the duplicate `"Compiling..."` status pill while compiling.

## [1.2.0] - 2026-12-20

### Added
- **5 Curated Templates, Multi-File Paper Project & `New from Template…` Modal**: Added self-contained CC0-1.0 starters (`templates/article.tex`, `beamer.tex`, `conference.tex`, `ieee.tex`, `letter.tex`) and a **Multi-File Paper Project** scaffold (`main.tex`, `sections/intro.tex`, `references.bib`) exposed through Orca's New File menu and an accessible in-editor template picker modal (`createTemplateModal`) supporting new file creation, scaffold creation, or insertion into an empty buffer.
- **Submission / arXiv Bundle Export (`.zip`)**: Added pure-Node `.zip` archive generation (`worker/bundle-export.ts` + `src/ui/bundle-modal.ts`) with comment stripping (preserving `\%`, magic comments, `\url`/`\href`/`\verb`, and verbatim environments), unreferenced figure exclusion, compiled `.bbl` inclusion, and chunked `orca.files.saveAs` delivery.
- **Left-Sidebar `Files | Outline` Tabs & LaTeX Code Folding**: Added an integrated `Outline` tab with active-section highlight, word counts, reading time (`~N min`), proportional section bars, page spans, and error/review/agent heatmaps alongside `foldGutter` + `latexFoldService` (`\part`..`\subsubsection` and `\begin{env}...\end{env}`).
- **First-Class Toolbar Controls, Persistent Word Stats & Helpers**: Promoted **Files**, **Errors**, **Review**, **Cite**, and **Ask Agent** to top-level toolbar controls; added persistent word/character stats (`wordStatsPill`), interactive **Symbol Picker** popover, visual **Table Size** grid helper (`booktabs`), and `2-Up` / `Fit page` PDF viewer modes.
- **Unified Citation Picker, Crossref Search & Actionable Remote SSH Setup**: Added `createCiteModal` (live `.bib` search, free-text Crossref paper search with one-click Add & Cite, DOI/arXiv/OpenReview resolver, optional Zotero probe/picker) and `createSshSetupModal` (step-by-step remote SSH compile setup, `remoteCompile` toggle, copyable tool check command, and live tool re-check).
- **1-Click Git Init & In-Wizard Overleaf Token Setup**: Added 1-click Git initialization (`git init`) and direct Overleaf Git token storage inside the Collaboration Wizard (`collab.addRemote` with `initGit: true` and frame-side `orca.secrets.set('overleaf_git_token', ...)`).
- **Deterministic Compiler Quick-Fixes & Extended Venue Limits**: Added deterministic quick-fixes (`\usepackage{...}`, `-shell-escape`, `tlmgr` terminal launch, citation lookup), `unused-bib-entry` preflight detection, and `IEEEtran`, `acmart`, `LNCS`, and `JMLR` presets in `VENUE_LIMITS`.
- **LaTeX-Aware Prose Spellcheck & Full 11-Locale Parity**: Added `spellcheck` setting and toggle with non-prose suppression in both Visual and Code modes, plus complete 11-locale translation and `uiText()` placeholder parity enforced across all of `src/`.

### Fixed
- **Orca API, Lifecycle & Multi-File Session Hardening**: Restored `orca.plugin.on` subscriptions (`build.changed`, `review.changed`, `collab.changed`, `agent.edited`, `results.changed`), `editor.readTypography` + `editor.typography.changed`, `editor.flush`, `pagehide` cleanup, and `file-session` / `build-sync` / `review-collab` race-hardened controllers (preserving secondary-file edits across switches and supporting multi-file tracked changes).
- **Page-Based Venue Budgets, Folding & Shortcut Hygiene**: Passed `totalPages`, `pageHeightPt`, and SyncTeX `bodyEndHit` to `computeVenueBudgetStatus` so page-limited venues render live gauges; fixed stateful regex loop in `latexFoldService` on unclosed `\begin{env}`; separated `F8`/`Shift-F8` (diagnostics) from `Alt-F8`/`Shift-Alt-F8` (review items); and eliminated `Mod-Shift-K` conflict with CodeMirror `deleteLine`.
- **Standards & Bundle Hygiene**: Bundled worker into `worker/bundle.mjs` (< 1 MiB) via `scripts/build.mjs`, staged clean plugin verification (`scripts/verify-plugin.mjs`), replaced `'invalid_location'` with `'invalid_params'`, stripped KaTeX `.woff`/`.ttf` entries in favor of `.woff2`, and wired `--lt-font-size`/`--lt-line-height` typography variables.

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
