# Lumen TeX

**Write LaTeX the way you think: rendered math as you type, a live PDF beside you, and one keystroke back to the raw source.**

Lumen TeX is a unified single-window LaTeX authoring, review, and remote-compile plugin for **Orca** (MIT License).

![Lumen TeX split editor, live PDF preview and Assistant panel](assets/cover.png)

---

## Built On

Lumen TeX stands on the shoulders of two MIT-licensed open-source projects:

- **[`wooseungw/rich-tex-editor`](https://github.com/wooseungw/rich-tex-editor)** *(MIT, © 2026 Seungwoo Woo)* — CodeMirror 6 single-buffer Visual mode, agent-safe 3-way line merge, LaTeX completions, inline previews, and document-language terms.
- **[`shakedm100/orca-latex-preview`](https://github.com/shakedm100/orca-latex-preview)** *(MIT, © 2026 Shaked M.)* — Native Orca LaTeX compilation pipeline, bidirectional SyncTeX, project/preamble discovery, and the co-developed remote SSH compilation transport.

See [`THIRD_PARTY_LICENSES.txt`](THIRD_PARTY_LICENSES.txt) for full license texts and notices (including `pdf.js`, CodeMirror 6, and KaTeX / KaTeX OFL 1.1 fonts).

---

## Install & Requirements

### Install in Orca
Install **Lumen TeX** (`itamar-avitan.lumen-tex`) directly from GitHub or via the Orca Plugin Directory:

```bash
orca plugin install Itamar-Avitan/lumen-tex
```

Orca prints the requested capabilities and a content-bound `--approve <fingerprint>` command on first install. Future updates (`orca plugin update itamar-avitan.lumen-tex`) keep your approval automatically unless permissions expand.

- Opens `.tex`, `.ltx`, and `.latex` files directly in the Lumen TeX custom editor (`editor/index.html`).
- Secondary project files (`.bib`, `.sty`, `.cls`, `.bst`) open in-window in Code mode through the **Project Files** sidebar with live overlay builds and draft recovery.

### Quick Setup & Requirements

> Visual editing (rendered KaTeX math, tables, Review Rail, Cite Anything) works **immediately with zero TeX installed**. To compile PDFs and run SyncTeX, you need a TeX engine either **on your remote SSH server** or **locally**:

- **Remote SSH server (zero local TeX needed):** Just open your SSH / paired Orca workspace — only `python3` and `pdflatex`/`xelatex` are needed on the server (no server-side plugin install).
- **macOS (local):**
  ```bash
  # Full MacTeX (~5 GB, everything included) — or use `basictex` (~100 MB) for a lighter install:
  brew install --cask mactex
  brew install gh latexdiff   # optional: GitHub PR sync & Visual PDF Diff
  ```
- **Ubuntu / Debian Linux (local or SSH server):**
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended \
    texlive-science texlive-bibtex-extra latexmk biber latexdiff python3
  ```
- **Windows (local):**
  ```powershell
  winget install MiKTeX.MiKTeX
  winget install GitHub.cli   # optional: GitHub PR sync
  ```
- **Optional tools:** `latexmk` (fast multi-pass; falls back to direct multi-pass if absent), `dvisvgm` (inline TikZ SVGs in Visual mode), `latexdiff` / `git-latexdiff` (Visual PDF Diff), `gh` (GitHub PR review sync), and **Zotero + Better BibTeX** running locally (`127.0.0.1:23119`, completely silent when offline).

See [`docs/SETUP.md`](docs/SETUP.md) for the complete setup & troubleshooting guide (including BasicTeX packages, MiKTeX auto-install, SSH `~/.ssh/config`, and PATH setup).

---

## Key Features

- **Unified Visual + Code Editing & Code Folding**: Switch between rendered inline KaTeX math, tables, and TikZ SVGs (**Visual**) and raw LaTeX (**Code**) on a single CodeMirror 6 buffer with preserved cursor, scroll position, undo history, LaTeX-aware prose spellcheck (suppressing commands, math, comments, and verbatim blocks in both modes), and collapsible `\part`..`\subsubsection` / `\begin{env}...\end{env}` code folding.
- **First-Class Toolbar, Formatting & Symbol/Table Helpers**: Direct toolbar access to **Files**, **Errors**, **Review**, **Cite**, and **Ask Agent**, persistent live word & character counts, an interactive LaTeX **Symbol Picker**, and a visual **Table Size** grid helper (`booktabs`).
- **In-House Multi-File Tabs & Project Outline Sidebar (`Files | Outline`)**: Open multiple `.tex`, `.bib`, `.sty`, and `.cls` files side-by-side inside the Lumen TeX tab strip (`+` quick-open picker, dirty indicators, Save & Close / Discard prompt, right-click menu, and per-project persistence), plus the **Files** (`Categories` with Custom Groups or nested **Folders**, drag-and-drop, create/rename/delete locally and over SSH, and **Hide / Unhide** rules) and **Outline** (active section tracking, word counts, reading time, proportional bars, page spans, and error/review heatmap badges) sidebar.
- **Fast Live Auto-Compile, Optional Draft Mode & Remote SSH Speedups**: Warm live edits use direct single-pass compilation (`fastLiveCompile`, default on) with precompiled `.fmt` preambles (~2.2x faster than full `latexmk` startup while keeping explicit `Compile`, cold builds, and `.bib`/`.sty` edits on full `latexmk`), optional **Fast Draft Mode** renders figures as zero-line-shift bounding boxes (pausing remote `uploadPdf` so draft PDFs never overwrite your repo), and opt-in SSH workspaces reuse persistent `ControlMaster` stdio sessions (260x+ faster metadata/file reads) plus object-aligned delta PDF transfer (>99% wire reduction on figure-heavy papers).
- **Curated Templates, Multi-File Paper Scaffold & Submission Bundle Export (`.zip`)**: Start papers cleanly with 5 self-contained CC0-1.0 starters (**Article**, **Beamer**, **2-Col Conference**, **IEEEtran**, **Academic / Rebuttal Letter**) or a full **Multi-File Paper Project** scaffold (`main.tex`, `sections/intro.tex`, `references.bib`) via **New from Template…**, and export arXiv / camera-ready `.zip` packages with comment stripping, unreferenced-figure exclusion, and `.bbl` inclusion via **Export Submission Bundle (`.zip`)…**.
- **Live PDF Preview (`2-Up`, `Fit Page`) & Bidirectional SyncTeX**: Lazy `pdf.js` viewer with **2-Up spread**, **Fit page** / **Fit width**, viewport-centered zoom, Home/Reset view, in-PDF search, forward (`Mod-Shift-J`) and double-click inverse SyncTeX, **PDF Reader Modes** (`Auto`, `Paper`, `Sepia`, `Night`, `Smart-Dark`), and `git-latexdiff` **Visual PDF Diff**.
- **Line-Aligned Review Rail & Track Changes**: Scroll-synced margin **Review Rail** with comment threads, suggested edits, **Suggesting mode**, single-click accept/reject hunks across multi-file projects, and `changes`-package markup export/import (`\added`, `\deleted`, `\replaced`, `\comment`).
- **Upgraded Figure & Float Peek**: Hover `\ref`, `\eqref`, or `\cite` to inspect figure images, KaTeX-rendered captions, or SyncTeX PDF crops (for tables, TikZ, algorithms, and equations), and click (`F12` / `Mod+Click`) to jump straight to `\label` or target files.
- **Unified Citation Picker & Cite Anything**: Open the **Insert Citation** modal from the toolbar, Selection Pill, context menu, or Command Palette to search project `.bib` keys, run free-text Crossref paper searches and add results with one click, resolve DOIs, `doi.org` URLs, arXiv IDs/URLs, or OpenReview URLs via `doi.org`, Crossref, arXiv, and OpenReview, or pick from optional local Zotero / Better BibTeX (`127.0.0.1:23119`).
- **Deterministic Quick-Fixes & Actionable SSH Setup**: One-click compiler quick-fixes for missing `\usepackage{...}`, `-shell-escape`, `tlmgr` terminal installation, and citation lookup, plus an interactive **Configure SSH Compile** setup dialog when authoring without local TeX.
- **Smart Paste Chip**: One-click non-modal conversion when pasting Markdown, CSV/TSV/Markdown tables (with optional `booktabs`), URLs, or citation identifiers, plus drag-and-drop / pasted image uploads into `figures/`.
- **Venue Budget Gauge & Preflight Guard**: Live page and word budget gauges (`ICML`, `NeurIPS`, `ICLR`, `CVPR`, `ECCV`, `ACL`, `AAAI`, `IEEEtran`, `acmart`, `LNCS`, `JMLR`, `Nature`, `Science`, `RevTeX`, `PNAS`, and `% !LUMEN budget = ...`) plus preflight & double-blind anonymity checks (`??`, missing files, unused `.bib` entries, and author/metadata leaks).
- **Assistant panel (Chat, Edit and Fix)**: Press `⌥⇧L` (`Alt+Shift+L`) for a terminal-style panel along the bottom, using your installed **Claude Code**, **Codex** or **Antigravity** sign-in, your own **Anthropic**, **OpenAI**, **Gemini** or **OpenRouter** API key, or a local **Ollama**. Type `/shorten`, `/formal`, `/explain`, `/cite` or `/fix`. Pick provider, model and effort, see and remove the context before sending (Selection, Section, Errors, `.bib`; type `@section`, `@file`, `@errors`, `@cite`, `@outline`). **Chat** gives rewrites you **Copy**, **Insert** or **Apply**; **Edit** changes your files, either written directly (one undo, **Revert**) or as suggestions to accept or reject; **Fix** repairs a failing build and recompiles to check it. Works for SSH projects because the CLI or API call runs on your computer and receives only the text the editor sends. See [Assistant panel](#assistant-panel-chat-edit-and-fix).
- **Command & Symbol Palette + Shortcuts Sheet**: Press `Mod-Shift-P` to reach every command and LaTeX symbol, or `Mod-Shift-/` (`?` in palette) for the interactive shortcuts sheet.

### Labs (Experimental Features)

Experimental workflows can be toggled in Settings:

- **Labs · Agent Edit Lens**: Highlights lines modified by external tools or AI agents (via `agent.tool.after`) with per-hunk **Keep / Revert** controls and 3-way line merge.
- **Labs · Live Results Bridge**: Add `% !LUMEN results = metrics.json` (JSON/CSV/TSV) to generate a virtual `lumen-results.tex` overlay defining `\res{key}` without dirtying your Git working tree.
- **Labs · Beamer Slide Strip & Presenter**: Slide navigator strip and presenter view when editing `\documentclass{beamer}`.
- **Labs · Layout Diff Flash**: Briefly highlights changed PDF text spans and float page movements after each successful rebuild.

---

## 3-Tier Collaboration Walkthroughs

Lumen TeX automatically classifies your workspace (override anytime in the Collaboration Wizard) and stores review items atomically in `.lumen-review/` (`threads/`, `replies/`, `suggestions/`, `manifest.json`) with conflict healing:

1. **Personal** *(no remote)*
   - Review threads and suggested edits stay in `.lumen-review/` and are kept untracked locally via `.git/info/exclude`.
2. **Overleaf** *(official Git Bridge)*
   - Connect your Overleaf project's Git remote (`https://git.overleaf.com/<projectId>`) in the Collaboration Wizard (including **1-click Git initialization** when no `.git` repo exists yet and **in-wizard Overleaf Git token setup**). Works standalone or alongside a GitHub/SSH `origin` remote, automatically detecting whether Overleaf uses `main` or `master`.
   - Store your Overleaf Git Authentication Token in **Orca's encrypted plugin secret store** (`orca.secrets`); Lumen passes it ephemerally to `git` via `GIT_ASKPASS` (never written into `.git/config` or URLs).
   - **Commit & Push, Sync & Merge, and Interactive Conflict Resolver**: commit selected modified files directly inside the Push Preflight dialog; merge diverged branches with **Smart Merge**, **Use Overleaf/Remote as Truth**, or **Keep Local as Truth**, and resolve any same-line conflicts hunk-by-hunk (or hand-edit the final text) in-editor.
   - **3-Scope Ignore Rules Manager**: manage **Shared (`.gitignore`)**, **Local only (`.git/info/exclude`)**, and **Overleaf only (`.overleafignore`)** rules using classic LaTeX/OS/review presets or a project file picker — keeping `.lumen-review/`, `.github/`, and scripts tracked on GitHub while automatically stripping them from Overleaf pushes (and preserving them untouched when pulling Overleaf edits back).
   - *Note*: Lumen TeX contains no Overleaf source code. Overleaf integration uses only Overleaf's documented Git integration.
3. **Shared Git / GitHub PR**
   - Link or create a GitHub PR via the `gh` CLI, publish review comments/suggestions through a serialized outbox queue, and keep `.lumen-review/` synced with collaborators in Git.

---

## AI-on-Papers Workflow

Collaborate with Claude, Codex, Gemini, or any Orca terminal agent without losing unsaved prose:

- **Ask an Agent (`Mod-Shift-A`)** or **Ask Agent to Fix** on any compiler error/warning: sends a structured prompt to your chosen terminal or launches a new agent session **only when you click it**, instructing the agent to write proposed edits to `.lumen/agent-suggestions/<id>.json` for 1-click Accept/Reject in the Review Rail.
- **Agent-Safe 3-Way Merge + Agent Edit Lens**: direct disk edits by agents merge line-by-line against your unsaved Visual-mode buffers cleanly.

See [`docs/AI_AGENT_WORKFLOW.md`](docs/AI_AGENT_WORKFLOW.md) for the complete researcher + agent guide.

### Assistant panel (Chat, Edit and Fix)

- **Needs** `claude` (signed in with `claude auth login`), `codex` (`codex login`) or `agy` (`agy login`) installed on the computer running Orca. Verified with Claude Code 2.1.358, codex-cli 0.180.0 and agy 1.6.7. Other agy versions are refused until checked, and Lumen turns off agy's auto-update for its runs. Windows `.cmd` installs are not found yet.
- **Your own API key** (optional, instead of a CLI): press **API keys** in the panel header, or pick a provider marked "add key". **API use is billed by the provider**, separately from any chat subscription. Keys are stored in Orca's plugin secrets; the panel can add, replace and remove them but never shows one again. Each key is sent only to its provider's fixed HTTPS host, in a header; redirects are refused and there is no custom base URL.
  - Model lists come from the provider. OpenAI's list does not say what a model is, so Lumen leaves out non-chat ids by name and lists the newest first.
  - **Nothing billed is chosen for you:** pick the model yourself the first time. Lumen never switches to an API provider on its own (for example when a CLI is not found). Ollama, being local, keeps a default.
  - **Effort** is offered only where the model list states it: Anthropic, OpenRouter and Ollama. Not for OpenAI or Gemini.
  - A reply cut off by the model's length limit is marked as failed and is never applied.
- **Ollama** (local, no key): used when it answers on `127.0.0.1:11434`. Lumen asks for a context window that holds the message and tells Ollama not to cut it silently.
- **Commands:** `/shorten` and `/formal` rewrite the selection or section, `/explain` explains it, `/cite` sends your `.bib` and says (in Chat, also when you were in Edit) where citations are needed (it is told never to invent keys), `/fix` runs Fix. Type `/` for the list, or click a chip.
- **Chat** never changes a file on its own.
- **Edit** attaches the current file (and `.bib` files when cited). The model answers with SEARCH/REPLACE blocks that Lumen applies itself. **Suggest first** adds them as tracked suggestions under the agent's name in the Review rail (changes that touch are accepted or rejected together, and if they cannot be saved to Review the edit is taken back out); **Write directly** writes them into the editor, with one `⌘Z` per file and a **Revert** button for the whole reply. Files other than the main one stay unsaved until you save them, as if you had typed.
- **Fix** compiles what is in the editor, sends the errors, parts of the build log, the engine and bibliography setup and the affected `.tex` / `.bib` files, applies the answer the same way Edit does, then recompiles and checks, for at most three rounds. It stops early when a round does not reduce the errors or an edit is refused, and one **Revert** takes back all rounds (with **Suggest first**, accept or reject in Review). It saves no files itself (it names the ones to save), installs nothing and changes no settings. **Why does this fail?** and **Review my TeX setup** only explain.
- **Fix and shell escape:** Fix changes nothing when shell escape could run: the setting or the project-`latexmkrc` setting is on, or the engine log shows it enabled. While both are off, Lumen passes its own engine command to `latexmk`, so a `latexmkrc` cannot turn shell escape back on. If a build leaves no log, Fix stops and shows the first problem. It refuses edits that add file-writing or code-running TeX, or that would switch the paper to LuaLaTeX; Edit does the same while either setting is on.
- **LuaLaTeX papers:** Lua can write project files even with shell escape off. On a paper already compiled with LuaLaTeX, the edit check is only a list of names, not a sandbox, so read what Fix changed (or use **Suggest first**, knowing suggested text is compiled before you accept it).
- **All or nothing:** if any block's text is missing, occurs twice, changed after sending, or holds a pending suggestion, nothing is applied and the panel says which and why. Only files sent whole can be edited; files are never created or deleted; a stopped or failed reply is never applied.
- **No tools, none of your setup:** API calls offer the model no tools. Each CLI reply runs headless from an empty temporary folder without your hooks, plugins, skills, `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` or MCP servers, and a reply that tries to use a tool is stopped. Claude and Codex get no tools at all. Codex runs with a temporary `CODEX_HOME` that links to your `auth.json` (a sign-in kept only in the OS keychain is not picked up).
- **Antigravity** has no "no tools" switch. It runs with a temporary `HOME` that links only to your sign-in, as an agent with an empty tool list (one tool for listing background tasks remains declared), behind a hook that denies every tool call.
- **Switching Orca tabs stops a running reply** (the question and what had arrived are kept, marked Stopped).
- **What is sent:** your message, the chips you can see, earlier turns of this chat and your writing instructions, to the provider of the model you picked. A CLI reply counts against your plan; an API reply is billed by the provider.
- History (most recent turns, up to 48 KB) is kept per project in the plugin's storage; **Clear chat** removes it.

### Your own writing instructions

Press **Instructions** in the Assistant header (or run "Your writing instructions" from the Command Palette) and type how you want text written. It is kept once for all your projects and sent with every Chat, Edit and Fix request. If `~/.config/lumen-tex/assistant-instructions.md` exists, it is used too (first, within the same 20,000 characters); Lumen reads it and never changes it. Lumen's own output format rules take priority.

---

## Keyboard Shortcuts

All shortcuts follow platform conventions automatically (`Mod` = `⌘` on macOS, `Ctrl` on Windows/Linux):

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Compile PDF | `⌘↵` | `Ctrl+Enter` |
| Save file | `⌘S` | `Ctrl+S` |
| Toggle PDF preview | `⌘\` | `Ctrl+\` |
| Toggle Visual ↔ Code mode (`.tex`) | `⌥⇧V` | `Alt+Shift+V` |
| Toggle Suggesting mode (`.tex`) | `⌥⇧S` | `Alt+Shift+S` |
| Toggle Focus mode | `⌥⇧F` | `Alt+Shift+F` |
| Open Command & Symbol Palette | `⇧⌘P` | `Ctrl+Shift+P` |
| Keyboard Shortcuts Sheet | `⇧⌘/` | `Ctrl+Shift+/` |
| SyncTeX forward to PDF | `⇧⌘J` | `Ctrl+Shift+J` |
| Add review comment | `⇧⌘C` | `Ctrl+Shift+C` |
| Add suggested edit | `⇧⌘E` | `Ctrl+Shift+E` |
| Next / Previous error or warning | `F8` / `⇧F8` | `F8` / `Shift+F8` |
| Next / Previous review item | `⌥F8` / `⇧⌥F8` | `Alt+F8` / `Shift+Alt+F8` |
| Ask an Agent | `⇧⌘A` | `Ctrl+Shift+A` |
| Toggle Assistant panel | `⌥⇧L` | `Alt+Shift+L` |
| Insert inline math (`$...$`) | `⌥⌘4` | `Ctrl+Alt+4` |
| Insert display math (`\[...\]`) | `⇧⌘M` | `Ctrl+Shift+M` |
| Bold / Italic / Underline / Emph / Link | `⌘B` / `⌘I` / `⌘U` / `⌘E` / `⌘K` | `Ctrl+B` / `Ctrl+I` / `Ctrl+U` / `Ctrl+E` / `Ctrl+K` |
| Find and replace | `⌘F` | `Ctrl+F` |
| Jump to definition (or `Mod+Click`) | `F12` | `F12` |

---

## Permissions & Data

Lumen TeX is a `trusted-worker` plugin (`main: worker/bundle.mjs` in `orca-plugin.json`, bundled from `worker/main.ts`) paired with an isolated custom editor (`editor/index.html` for `.tex`, `.ltx`, `.latex`).

| Orca Capability / Boundary | Why Lumen TeX Needs It |
| --- | --- |
| `workspace:read` | Read open projects, workspaces (names, branches, paths, SSH/paired host details), and agent status (`agent.status.changed`, `agent.tool.after`). |
| `workspace:write` | Open Jump-to-Definition / SyncTeX target files in Orca (`editor.open`) and focus terminals for Ask an Agent. |
| `storage:own` | Store build caches, per-project UI layout, Assistant chat history and writing instructions, first-run dismissal state, and crash-recovery drafts in the plugin's own storage folder. |
| `settings:own` | Read and save Lumen TeX settings. |
| `secrets:own` | Store and read your Overleaf Git Bridge token and, if you add them, your Assistant API keys in **Orca's encrypted plugin secret store**. |
| `notifications:show` | Show build status notifications and malformed agent-suggestion warnings. |
| `agent:read` | Receive agent status and tool-edit notifications for Agent Edit Lens. |
| `agent:launch` | Start an agent session **only when you explicitly click Ask an Agent** (never automatic). |
| `terminal:send` | Send a structured prompt to your chosen terminal **only when you explicitly click Ask an Agent** (never automatic). |
| **Trusted worker processes** | Runs in a separate Node.js process (`worker/main.ts`, bundled into `worker/bundle.mjs`) with your user account's permissions. Spawns external tools (`latexmk`, `pdflatex`, `xelatex`, `lualatex`, `bibtex`, `biber`, `kpsewhich`, `dvisvgm`, `git`, `latexdiff`, `git-latexdiff`, `gh`, `claude` / `codex` / `agy` for the Assistant panel, only when you open it or send a message, `orca` CLI for explicit Ask-an-Agent / model discovery / paired-environment workspace & `tlmgr` dispatch, and — **only when you explicitly opt in to `remoteCompile`** — `ssh` + `python3` on remote SSH hosts) with `shell: false`. |
| **External filesystem reads/writes** | Outside the plugin's own storage and your open workspace: **Local caches** written to `~/.cache/lumen-tex/` on Linux (`$XDG_CACHE_HOME/lumen-tex/`), `~/Library/Caches/lumen-tex/` on macOS, or `%LOCALAPPDATA%\lumen-tex\` on Windows (build artifacts, overlays, precompiled preambles, and TikZ/picture SVG caches), plus short-lived temp directories and OpenSSH `ControlPath` sockets under the OS temp dir. **Remote SSH (opt-in only, `remoteCompile` defaults to `false`):** when explicitly enabled, reads `~/.ssh/config` (and its `Include`d files) to resolve SSH connection options for your focused or `remoteHostMap`-configured workspace, and uploads/executes a SHA-256-verified helper script at remote `~/.cache/lumen-tex/helper-<sha>.py` alongside remote `~/.cache/lumen-tex/remote-builds/` and `~/.cache/lumen-tex/remote-locks/`. Over an established `ControlMaster` connection, fast bounded metadata/read/git operations may reuse a persistent stdio session running that same `helper-<sha>.py` (with an in-memory `.bib` parse cache, SHA-256 overlay cache tracking, and SHA-256-verified object-aligned PDF delta transfer, adding zero new remote disk files), while long-running compile and diff operations remain isolated one-shot processes. Lumen TeX **never** reads Orca's private profile database or internal config files. |
| **Network endpoints** | **Zero telemetry.** Outbound requests happen only for active features: your model provider through `claude` / `codex` / `agy` when you send an Assistant message (and for Antigravity, its model list); `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com` and `openrouter.ai` only for a provider whose key you added (model list and your messages); `127.0.0.1:11434` (local Ollama, probed when the Assistant panel lists models); `doi.org`, `api.crossref.org`, `export.arxiv.org`, `api2.openreview.net` (when you resolve a citation); `127.0.0.1:23119` (optional local Zotero / Better BibTeX probe); `github.com` / GHE via `gh` (when `githubSync` is on; can be disabled); `git.overleaf.com` (only when you configure Overleaf Git Bridge). |
| **Workspace files created** | When used: `.lumen-review/` (review threads/suggestions), `.lumen/agent-suggestions/` (agent proposals), `.gitignore` / `.git/info/exclude` / `.overleafignore` (when saved in Ignore Rules), and cached `lumen-results.tex` virtual overlays. |

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for architecture details and [`SECURITY.md`](SECURITY.md) for vulnerability reporting.

---

## Contributing & Releasing

Contributions are welcome! See [`CONTRIBUTING.md`](CONTRIBUTING.md) for development setup, test commands, and security invariants, and [`docs/RELEASING.md`](docs/RELEASING.md) for tagging GitHub releases and publishing updates to the Orca Plugin Store.

---

## Trademarks & Non-Affiliation

> Overleaf is a trademark of Digital Science UK Ltd. GitHub is a trademark of GitHub, Inc. TeX is a trademark of the American Mathematical Society. Zotero is a trademark of the Corporation for Digital Scholarship. Lumen TeX is an independent open-source project and is not affiliated with, sponsored by, or endorsed by any of them.

## License

MIT License — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_LICENSES.txt`](THIRD_PARTY_LICENSES.txt).
