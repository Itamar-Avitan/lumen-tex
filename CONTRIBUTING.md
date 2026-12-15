# Contributing to Lumen TeX

Thank you for contributing to Lumen TeX!

## Prerequisites

- **Node.js** >= 20 and **npm**
- **Orca CLI** (`orca plugin validate`, `orca plugin check`, `orca plugin test`)
- Optional for full local TeX & visual checks: `pdflatex` / `latexmk`, `python3`, and Playwright Chromium

## Development Workflow

1. Install dependencies:
   ```sh
   npm ci
   ```
2. Make your edits in `src/`, `worker/`, or `editor/*.css`.
3. Rebuild the bundled editor assets (`editor/app.js` and `editor/chunks/`)—Orca loads these committed bundle files directly from disk:
   ```sh
   npm run build
   ```
4. Run typechecking, tests, and Orca manifest checks:
   ```sh
   npm run typecheck
   npm test
   orca plugin validate . --json
   orca plugin check . --json
   ```
5. Make sure `npm run build` leaves no uncommitted drift in `editor/app.js` or `editor/chunks/`, and never commit `__pycache__/`, `*.pyc`, or personal hostnames/credentials.

## Code Style & Licensing

- Lumen TeX is MIT-licensed (`LICENSE`).
- Keep derived attribution headers intact on files adapted from `wooseungw/rich-tex-editor` and `shakedm100/orca-latex-preview`.
- Translations for `doc` LaTeX headings live in `src/i18n/`; UI strings live in `src/i18n/en.ts`.
