# Lumen TeX Setup Guide

This guide covers installing **Lumen TeX** in Orca and setting up the local or remote tools you need for compiling PDFs, Visual PDF Diff, GitHub PR reviews, and Zotero citations.

---

## 1. Install the Plugin in Orca

```bash
orca plugin install Itamar-Avitan/lumen-tex
```

On first install, Orca shows Lumen TeX's requested permissions and prints an exact `--approve <fingerprint>` command to confirm.

To update later whenever a new release is tagged:

```bash
orca plugin update itamar-avitan.lumen-tex
```

> **Good to know:** Visual mode (rendered KaTeX math, inline tables, formatting toolbar, Review Rail, and Cite Anything) works **immediately with zero TeX installed**. You only need a TeX distribution (either locally **or** on a remote SSH server) to compile PDFs and run SyncTeX.

---

## 2. What's Required vs. Optional

| Tool | Needed for | Required? |
| --- | --- | --- |
| **TeX engine** (`pdflatex`, `xelatex`, or `lualatex`) | Compiling PDFs & SyncTeX (local **or** on your SSH server) | Required for PDF builds |
| **`latexmk`** | Faster automatic multi-pass + BibTeX/Biber builds *(falls back to direct multi-pass if missing)* | Recommended |
| **`dvisvgm`** | Inline TikZ/PGF SVG previews in Visual mode | Optional |
| **`latexdiff`** / **`git-latexdiff`** | Visual PDF Diff between Git commits | Optional |
| **`gh` (GitHub CLI)** | Shared GitHub PR review thread & suggestion sync | Optional |
| **`python3`** *(on SSH host only)* | Zero-install remote SSH compilation & SyncTeX | Only on SSH servers |
| **Zotero + Better BibTeX** | Picking citations directly from local Zotero (`127.0.0.1:23119`) | Optional |
| **`claude`**, **`codex`** or **`agy`** signed in, your own API key, or **Ollama** | The [Assistant panel](../README.md#assistant-panel-chat-edit-and-fix) (`⌥⇧L` / `Alt+Shift+L`), on the computer running Orca | Optional |

---

## 3. Pick Your Compilation Setup

### Option A: Remote SSH Lab Server (Zero Local TeX Needed!)

If your papers live on a Linux server or GPU box with TeX Live already installed, you do **not** need to install TeX on your laptop at all:

1. Make sure you can SSH to your server without an interactive password prompt (e.g. via SSH keys configured in `~/.ssh/config`).
2. Confirm the server has `python3` and a TeX engine:
   ```bash
   ssh your-server "command -v python3 pdflatex latexmk"
   ```
3. **Opt in to remote SSH compilation:** Remote SSH compilation is **off by default** (`remoteCompile: false`). Enable **`Remote · Compile on remote SSH host`** in Lumen TeX settings (or click **Configure Remote SSH…** in the editor) to allow Lumen TeX to read `~/.ssh/config`, open SSH connections for your focused or mapped remote workspace, and cache its helper script in remote `~/.cache/lumen-tex/`.
4. Open your remote SSH or paired workspace in Orca and click any `.tex` file. If Orca's host name doesn't match your `~/.ssh/config` alias, set **`Remote · Host SSH map`** (`remoteHostMap`) in Lumen TeX settings, for example:
   ```json
   { "lab-gpu": "my-ssh-alias" }
   ```

---

### Option B: macOS (Local Compilation)

**Option B1 — Lightweight (~100 MB, fastest install): BasicTeX + Homebrew**

```bash
brew install --cask basictex
eval "$(/usr/libexec/path_helper)"
sudo tlmgr update --self
sudo tlmgr install latexmk collection-latexextra collection-fontsrecommended biblatex biber dvisvgm
```

*(Install additional packages anytime with `sudo tlmgr install <package>`, or if you write ML/science papers regularly with many venue templates, Option B2 below avoids ever hunting for missing `.sty` packages.)*

**Option B2 — Complete (~5 GB, everything pre-installed): Full MacTeX**

```bash
brew install --cask mactex
eval "$(/usr/libexec/path_helper)"
```

**Optional macOS extras (GitHub PR sync + Visual PDF Diff):**

```bash
brew install gh latexdiff
```

---

### Option C: Ubuntu / Debian Linux (Local or SSH Server)

**Recommended academic bundle (covers NeurIPS/ICML/ICLR/IEEE/ACL templates, BibTeX/Biber, TikZ, and PDF Diff):**

```bash
sudo apt-get update
sudo apt-get install -y \
  texlive-latex-recommended \
  texlive-latex-extra \
  texlive-fonts-recommended \
  texlive-science \
  texlive-bibtex-extra \
  latexmk \
  biber \
  latexdiff \
  python3
```

*(Need XeLaTeX/LuaLaTeX for Unicode fonts? Add `texlive-xetex texlive-luatex`. Want everything? Install `texlive-full`.)*

**Optional GitHub CLI (`gh`) on Ubuntu/Debian:**

Follow the official [GitHub CLI Linux install instructions](https://github.com/cli/cli/blob/trunk/docs/install_linux.md), then run `gh auth login`.

---

### Option D: Windows (Local Compilation)

**MiKTeX (recommended on Windows — installs missing LaTeX packages on demand):**

```powershell
winget install MiKTeX.MiKTeX
```

> During MiKTeX setup (or in **MiKTeX Console -> Settings**), set **"Install missing packages on-the-fly"** to **Always** so compiles don't pause waiting for a dialog. If you also want `latexmk`, install Strawberry Perl (`winget install StrawberryPerl.StrawberryPerl`) — otherwise Lumen TeX automatically runs `pdflatex`/`xelatex` + `bibtex`/`biber` directly without needing Perl.

**Optional Windows GitHub CLI:**

```powershell
winget install GitHub.cli
```

---

## 4. Optional Integrations

### GitHub + Overleaf Dual-Remote Sync
You can keep a single local paper repo synced with **both** GitHub (or a lab SSH Git server as `origin`) **and** Overleaf (`overleaf`):
1. Switch between **Auto / Git** (`origin`) and **Overleaf** (`overleaf`) anytime from the collaboration pill in the toolbar. Lumen TeX automatically detects whether Overleaf uses `main` or `master`.
2. Click **Ignore rules…** in the collaboration popover to manage:
   - **Shared (`.gitignore`)** — classic LaTeX build artifacts, OS junk, etc. (ignored on both remotes).
   - **Local only (`.git/info/exclude`)** — private ignores for your machine only.
   - **Overleaf only (`.overleafignore`)** — keep `.lumen-review/`, `.github/`, and scripts tracked on GitHub while automatically excluding them from Overleaf pushes (and preserving them untouched when pulling Overleaf edits back).
3. Click **Push** to select uncommitted files and **Commit & Push** in one step, or click **Merge** when branches diverge to pick **Smart Merge**, **Use Overleaf as Truth**, or resolve conflicts hunk-by-hunk.

### GitHub PR Review Sync (`gh`)
1. Install `gh` (above) and sign in once:
   ```bash
   gh auth login
   ```
2. Open any `.tex` file inside a Git repo with a GitHub remote. Click the collaboration pill in Lumen TeX's toolbar to link or create a PR and sync review comments/suggestions.

### Local Zotero + Better BibTeX
1. Install [Zotero](https://www.zotero.org/) and the [Better BibTeX for Zotero](https://retorque.re/zotero-better-bibtex/) plugin.
2. Keep Zotero running in the background. Lumen TeX automatically detects Better BibTeX on `127.0.0.1:23119` (completely silent when Zotero is closed) and lets you pick references straight into your `.bib` file from `\cite{` or the Command Palette (`Mod+Shift+P`).

### Custom Venue Page Limits
Lumen TeX auto-detects page budgets for major venues (NeurIPS, ICML, ICLR, CVPR, ACL, Nature, etc.). To override for a camera-ready extra page or workshop limit:
- **Right-click the venue gauge ring** in the toolbar to adjust it per project, or
- Add a magic comment near the top of your main `.tex` file:
  ```tex
  % !LUMEN budget = 10 pages
  ```

---

## 5. Quick Troubleshooting

- **"TeX engine not found" after installing MacTeX / BasicTeX:**
  Restart Orca so it picks up `/Library/TeX/texbin` on `PATH`, or set **`Advanced · Extra TeX bin folder`** (`texBinDir`) in Lumen TeX settings to `/Library/TeX/texbin` (macOS) or your TeX Live `bin/` directory (Linux/Windows).
- **Missing `.sty` package error (e.g. `File 'algorithm2e.sty' not found`):**
  Click the error in the **Errors & Warnings** drawer or install the missing TeX package (`sudo tlmgr install <pkg>` on TeX Live/MacTeX, or `apt-get install texlive-science` / `texlive-latex-extra` on Ubuntu).
- **Packages like `minted` require `-shell-escape`:**
  Lumen TeX keeps `-no-shell-escape` enabled by default for security. For trusted local/remote documents that need `minted`, enable **`Build · Allow shell escape`** (`shellEscape`) in Lumen TeX settings.
- **Check live plugin logs:**
  ```bash
  orca plugin logs itamar-avitan.lumen-tex
  ```
