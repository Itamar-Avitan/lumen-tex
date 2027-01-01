# Collaborating with AI Agents on LaTeX Papers

Lumen TeX is designed so researchers and AI coding agents (Claude, Codex, Gemini, or any terminal agent running in Orca) can work on the same manuscript without overwriting your unsaved thoughts or silently altering your prose.

---

## 1. Three Safe Ways to Co-Author with Agents

The [Assistant panel](../README.md#assistant-panel-chat-edit-and-fix) (C) stays inside the editor; A and B use agents in Orca terminals.

### A. Explicit "Ask an Agent" (`Mod-Shift-A` / Diagnostic Fix)
1. **On prose or equations**: Select any LaTeX span and click **Ask Agent** in the Selection Pill (or press `⇧⌘A` on macOS / `Ctrl+Shift+A` on Windows & Linux).
2. **On compiler errors**: Open the **Errors Drawer** (or hover a red underline in the editor) and click **Ask Agent to Fix**. Lumen pre-fills the prompt with the file, line context, and compiler message.
3. Choose either an already-open Orca terminal or launch a fresh agent session.
4. Lumen sends a structured prompt instructing the agent **not** to edit `.tex` or `.bib` files directly, and instead to write proposed replacements as JSON to `.lumen/agent-suggestions/<requestId>.json`.
5. Incoming suggestions automatically populate as **Suggested Edits** in your margin **Review Rail**, where you can inspect the diff and click **Accept** or **Reject** (every accepted edit is a single undoable CodeMirror transaction).

### B. Direct Agent File Edits (Labs: Agent Edit Lens + 3-Way Merge)
When an agent edits a `.tex` file directly on disk (locally or over SSH):
- **Agent-safe 3-way line merge**: If you have unsaved edits in the same file, Lumen automatically merges non-overlapping line changes and preserves your cursor and undo stack. True same-line conflicts are wrapped in `%` conflict markers so your PDF keeps compiling while you resolve them.
- **Agent Edit Lens (Labs)**: Via Orca's `agent.tool.after` hook, Lumen highlights lines touched by an agent in the gutter/margin and gives you **Keep** or **Revert** controls on each hunk. You can toggle this in Settings (`Labs · Agent Edit Lens`).

### C. The Assistant panel (`⌥⇧L` / `Alt+Shift+L`)
A panel along the bottom of the editor, using your installed Claude Code, Codex or Antigravity sign-in, your own API key, or a local Ollama.
- **Chat** never changes a file; you **Copy**, **Insert** or **Apply** what you like.
- **Edit** changes the text, either as tracked suggestions in the Review Rail (**Suggest first**) or directly, with one **Revert** (**Write directly**).
- **Fix** repairs a failing build and recompiles to check it.

Requirements, what is sent and the safety limits are in the [README](../README.md#assistant-panel-chat-edit-and-fix).

---

## 2. Keeping Numbers Honest: Live Results Bridge (Labs)

Stop copy-pasting accuracy numbers and p-values from Python scripts into LaTeX tables:

1. Add a magic comment near the top of your main `.tex` file pointing to a JSON, CSV, or TSV file in your workspace:
   ```latex
   % !LUMEN results = results/metrics.json
   ```
2. Reference any metric with `\res{key}` (with autocomplete in Visual and Code modes):
   ```latex
   Our model achieves \res{test.accuracy}\% ($p = \res{test.pvalue}$).
   ```
3. Lumen generates `lumen-results.tex` as a **virtual overlay** at compile and scan time—your repository stays clean, and when your experiment script updates `results/metrics.json`, the next compile updates every `\res{...}` value automatically.

---

## 3. Fast Citation Grounding: Cite Anything & Zotero

- **Cite Anything**: Paste a DOI, `https://doi.org/...`, arXiv ID/URL, or OpenReview URL (or run **Cite Anything** from the Command Palette) to fetch verified BibTeX from Crossref, arXiv, or OpenReview, deduplicate by key/DOI/title, and append to your active `.bib` file.
- **Zotero / Better BibTeX (`127.0.0.1:23119`)**: If Zotero is running locally with Better BibTeX, typing `\cite{` offers **Pick & Cite from Zotero** directly inside the completion list (or via Command Palette), and you can sync a Zotero collection into your project `.bib` locally or over SSH.

---

## 4. Recommended Safety Habits

- **Turn on Suggesting mode (`⌥⇧S` / `Alt+Shift+S`)** when reviewing or polishing an agent-drafted section so your own revisions stay tracked.
- **Use Visual PDF Diff** (`Review Drawer → Diff`) before submitting or pushing to review every layout and phrasing change against `HEAD`.
- **Run Preflight & Anonymity Guard** (`Command Palette → Preflight`) before double-blind conference deadlines to catch unresolved `??` references, missing figures, author/institution leaks, and PDF metadata leaks.
