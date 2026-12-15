# Contributing to Lumen TeX

Thank you for your interest in contributing to **Lumen TeX**! Contributions — bug reports, UX improvements, translations, documentation, and pull requests — are welcome.

---

## Development Setup

### Prerequisites
- **Node.js 20+** and `npm`
- **Orca** (`>= 1.4.248`) with the `orca` CLI available on your `PATH`
- **Python 3** (used by `worker/transport/remote-helper.py` on remote SSH workspaces)
- A local or remote **TeX distribution** (`pdflatex` / `xelatex` / `lualatex`, optional `latexmk`, `dvisvgm`, `latexdiff`) for end-to-end compilation testing

### Clone, Install, and Load in Dev Mode

```bash
git clone https://github.com/Itamar-Avitan/lumen-tex.git
cd lumen-tex
npm ci
npm run build
orca plugin dev load .
```

During active development:
- Run `npm run watch` to rebuild the editor bundle (`editor/app.js` and `editor/chunks/`) automatically on save.
- Reload the plugin worker in Orca with `orca plugin dev reload .` (first load requires `--approve <fingerprint>` as printed by Orca).
- Stream worker logs with `orca plugin logs itamar-avitan.lumen-tex`.

---

## Repository Layout

```text
lumen-tex/
├── orca-plugin.json           # Plugin manifest (v2, trusted-worker, capabilities, settings)
├── src/                       # Editor frame (isolated browser bundle → editor/app.js + editor/chunks/)
│   ├── main.ts                # Frame entry point and RPC wiring
│   ├── protocol.ts            # Shared typed RPC & event schemas
│   ├── merge.ts               # Agent-safe 3-way line merge
│   ├── controllers/           # File session, build sync, review/collab controllers
│   ├── editor/                # CodeMirror 6 extensions (Visual mode, review, suggest, completions)
│   └── ui/                    # Toolbar, PDF pane, File Sidebar, Review Rail, wizards, drawers
├── worker/                    # Trusted Node.js worker (runs in Orca plugin host)
│   ├── main.ts                # Worker entry point & session lifecycle
│   ├── files.ts               # Workspace-bounded file, folder, image & tree-prefs I/O
│   ├── tex/                   # Compile, SyncTeX, preflight, project scanner, preamble cache
│   ├── bib/                   # Citation resolver (DOI/arXiv/OpenReview) & local Zotero BBT
│   ├── review/                # Conflict-free per-item `.lumen-review/` storage v2 & healing
│   ├── collab/                # Auto-detected 3-tier collab (Personal / Overleaf Git / GitHub PR)
│   └── transport/             # LocalTransport, SshTransport, and zero-install remote-helper.py
├── scripts/
│   ├── build.mjs              # esbuild bundler (editor/app.js + editor/chunks/)
│   ├── test-editor.mjs        # Editor & pure-module unit test runner
│   └── visual-review.mjs      # Optional Playwright visual QA harness
└── docs/
    ├── ARCHITECTURE.md        # System architecture & data flow
    ├── AI_AGENT_WORKFLOW.md   # Researcher + AI agent workflow guide
    └── RELEASING.md           # Tagging, GitHub beta, and Orca Plugin Store release process
```

---

## Running Checks & Tests

Before opening a pull request, run the full local check suite:

```bash
# 1. TypeScript typecheck (with Orca types and standalone CI config) & Python syntax check
npm run typecheck
npm run typecheck:ci
python3 -B -c "import ast; ast.parse(open('worker/transport/remote-helper.py').read())"

# 2. Build the editor bundle (and verify deterministic output)
npm run build

# 3. Run all worker + editor tests (isolated git config avoids host credential prompts)
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never npm test

# 4. Validate the Orca plugin manifest & static checks
orca plugin validate .
orca plugin check .
```

If you changed editor UI, layout, or CSS (`src/ui/`, `editor/editor.css`), also run the headless visual check if Playwright is installed:

```bash
node scripts/visual-review.mjs
```

> **Note on committed build artifacts:** `editor/app.js` and `editor/chunks/` are checked into Git so Orca can install Lumen TeX directly from GitHub tags without running a build step on the user's machine. Always run `npm run build` and commit the updated bundle files whenever you change anything under `src/` or `editor/`.

---

## Core Engineering & Security Invariants

Please preserve these invariants in all pull requests:

1. **Workspace confinement & no symlink escapes:** Every file read, write, create, move, or delete (both in `worker/files.ts` and `worker/transport/remote-helper.py`) must verify canonical `realpath` containment inside the workspace root and reject sensitive files (`.env`, private keys, credentials) and protected directories (`.git`, `.orca`, `.lumen`, `.lumen-review`).
2. **No shell interpolation:** Always spawn external tools (`latexmk`, `pdflatex`, `git`, `gh`, `ssh`, etc.) with `shell: false` and explicit argument arrays. Never pass user-controlled strings to a shell.
3. **Never touch `shell-escape` by default:** Keep `-no-shell-escape` enforced unless the user explicitly opts in via settings.
4. **No secret leaks:** Never write tokens into `.git/config`, remote URLs, or logs. Pass Git credentials ephemerally via `GIT_ASKPASS` with `-c credential.helper=` so host keychains are never polluted.
5. **Clean-room & third-party compliance:** Do not copy proprietary or copyleft code. Keep integrations strictly to documented public protocols (e.g., official Git bridges, documented REST/GraphQL APIs). Any new third-party dependency must have a permissive license compatible with MIT and be recorded in [`THIRD_PARTY_LICENSES.txt`](THIRD_PARTY_LICENSES.txt).
6. **Zero telemetry:** Do not add analytics, crash reporters, or background network pings. All outbound requests must be strictly opt-in or triggered by explicit user action.
7. **Capability stability:** Avoid adding new entries to `capabilities`, `commands`, or `execution` in `orca-plugin.json` unless strictly required — expanding permissions forces every existing user to re-approve on `orca plugin update`.

---

## Pull Request Checklist

- [ ] Focused, well-scoped change with unit tests covering happy paths and edge/security cases.
- [ ] `npm run typecheck`, `npm run build`, `npm test`, `orca plugin validate .`, and `orca plugin check .` all pass.
- [ ] No personal paths, real hostnames, API tokens, or test scratch files in the diff.
- [ ] Updated `README.md`, `CHANGELOG.md`, or `docs/` if user-facing behavior or settings changed.
- [ ] New source files include the `// SPDX-License-Identifier: MIT` header.

---

## Reporting Bugs & Security Issues

- **Bugs & feature requests:** Open a GitHub Issue with your OS, Orca version, TeX distribution (local or SSH), and minimal reproduction steps.
- **Security vulnerabilities:** Please follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue.
