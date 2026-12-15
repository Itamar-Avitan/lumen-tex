# Security Policy

## Scope

Lumen TeX runs as an Orca `trusted-worker` plugin (`worker/main.ts`) paired with an isolated editor frame (`editor/index.html`). Because the worker executes with your OS user account's permissions, its security boundary includes:

- Local and remote subprocess invocation (`latexmk`, `pdflatex`, `xelatex`, `lualatex`, `bibtex`, `biber`, `git`, `latexdiff`, `gh`, `ssh`, `python3`)
- Remote helper execution (`worker/transport/remote-helper.py`) and SSH `ControlPath` management
- Workspace path containment (`realpath` checks and symlink guards across project files, `% !TEX root`, and `.lumen-review/`)
- Credential handling (`orca.secrets` storage and ephemeral `GIT_ASKPASS` helpers; zero secret logging)
- Outbound HTTPS metadata resolution (`doi.org`, `api.crossref.org`, `export.arxiv.org`, `api2.openreview.net`) and local loopback Zotero/Better BibTeX (`127.0.0.1:23119`)

## Reporting a Vulnerability

If you discover a security issue in Lumen TeX, please report it privately rather than opening a public issue:

1. Use GitHub's **Private Vulnerability Reporting** ("Security → Advisories → Report a vulnerability") on [`Itamar-Avitan/lumen-tex`](https://github.com/Itamar-Avitan/lumen-tex), or contact the maintainer privately via GitHub.
2. Include the Lumen TeX version (`orca-plugin.json`), Orca version, OS/SSH setup, and minimal reproduction steps.
3. Please allow reasonable time to investigate and release a fix before public disclosure.
