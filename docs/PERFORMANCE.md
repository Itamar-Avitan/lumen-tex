# Lumen TeX Performance Baseline & Optimization Report

This document tracks reproducible performance benchmarks for Lumen TeX using `scripts/bench-perf.mjs` (strictly synthetic fixtures generated in `os.tmpdir()` and cleaned up on exit; zero user files, hostnames, IPs, or credentials).

- **Benchmark command**: `node scripts/bench-perf.mjs` (`N = 5` timed trials after `1` warmup trial per metric; quantiles via linear interpolation)
- **Baseline commit**: `cd04a3d` (`v1.2.7`, unmodified)
- **Environment**: macOS (`darwin-arm64`), Node `v26.12.0`, TeX Live 2025 (`pdflatex`, `latexmk` 4.86a), Python Playwright + headless Chromium `1248`

---

## Baseline Results (Unmodified `cd04a3d`)

### 1. Worker, Editor Analysis, Git & Simulated SSH (`node scripts/bench-perf.mjs`)

| Benchmark | min (ms) | p50 (ms) | p95 (ms) | max (ms) | Notes |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `editor.analyze.small_150L_5eq` | 0.442 | 0.464 | 0.643 | 0.684 | Full `analyze()` on 150 lines / 5 eqs |
| `editor.cm6_edit_10chars.small_150L_5eq` | 3.757 | 3.783 | 4.040 | 4.098 | 10 CM6 single-char inserts via `analysisField` |
| `editor.analyze.medium_1500L_60eq` | 2.308 | 2.517 | 2.573 | 2.585 | Full `analyze()` on 1,500 lines / 60 eqs |
| `editor.cm6_edit_10chars.medium_1500L_60eq` | 34.674 | 35.420 | 38.033 | 38.253 | 10 CM6 single-char inserts (~3.5 ms/keystroke) |
| `editor.analyze.large_5000L_250eq` | 7.026 | 7.633 | 9.101 | 9.462 | Full `analyze()` on 5,000 lines / 250 eqs |
| `editor.cm6_edit_10chars.large_5000L_250eq` | 115.607 | **119.572** | 120.128 | 120.238 | 10 CM6 single-char inserts (~12.0 ms/keystroke in `analysisField` alone) |
| `synctex.parse_40p` | 1.885 | 2.212 | 2.608 | 2.653 | Parse dense 40-page `.synctex` (~9,600 records) |
| `synctex.forward_20x_40p` | 0.337 | 0.443 | 1.093 | 1.240 | 20 forward lookups across 40 pages |
| `synctex.inverse_20x_40p` | 0.289 | 0.321 | 0.324 | 0.325 | 20 inverse lookups across 40 pages |
| `project.scan_medium_6tex_150bib` | 7.849 | 7.952 | 8.372 | 8.397 | `scanProject` on 6 `.tex` files + 150 `.bib` entries |
| `project.scan_large_12tex_1000bib` | 149.505 | **152.903** | 155.942 | 156.391 | `scanProject` on 12 `.tex` files + 1,000 `.bib` entries |
| `local.staging_buildWorkDir_35files_1overlay` | 17.311 | 17.601 | 25.389 | 26.823 | `syncOverlayDir` + `buildWorkDir` + `scanTex` + `inputsDigest` (stub TeX) |
| `local.latexmk_initial_cold` | 655.416 | 657.173 | 666.837 | 668.584 | Real `latexmk` + `pdflatex` cold build |
| `local.latexmk_unsaved_edit` | 409.479 | **412.504** | 414.814 | 414.974 | Real `latexmk` with 1 unsaved overlay (`workDir`) |
| `local.latexmk_unsaved_to_saved_transition` | 406.957 | **409.405** | 414.528 | 415.499 | Content-identical save clearing overlay triggers `latexmk -g` rebuild |
| `local.latexmk_saved_incremental_edit` | 246.938 | **248.187** | 251.922 | 252.505 | Direct saved-file incremental `latexmk` rebuild (no `-g`) |
| `collab.local_probe` | 17.063 | 17.596 | 19.727 | 19.824 | `LocalCollabBackend.probe()` in sandboxed git repo |
| `ssh_0ms.stat_inputs_x10` | 781.663 | **784.140** | 789.232 | 789.772 | 10x `statInputsWithReview` via fake `ssh` + real `remote-helper.py` (0 ms RTT) |
| `ssh_0ms.read_6_tex_seq` | 469.803 | 471.677 | 472.488 | 472.502 | 6 sequential `statAndReadTex` calls (0 ms RTT) |
| `ssh_0ms.compile_150kb_plus_scan` | 440.895 | 482.698 | 486.045 | 486.527 | `compileDocument` (150 KB PDF) + `scanProject` (0 ms RTT) |
| `ssh_0ms.compile_pdf500kb` | 381.318 | 387.957 | 389.330 | 389.464 | `compileDocument` returning 500 KB `pdfB64` (0 ms RTT) |
| `ssh_25ms.stat_inputs_x10` | 1092.119 | **1101.603** | 1105.141 | 1105.867 | 10x `statInputsWithReview` with 25 ms simulated RTT |
| `ssh_25ms.read_6_tex_seq` | 649.883 | **657.148** | 660.135 | 660.607 | 6 sequential `statAndReadTex` calls with 25 ms simulated RTT |
| `ssh_25ms.compile_150kb_plus_scan` | 549.012 | **553.175** | 559.429 | 559.925 | `compileDocument` (150 KB PDF) + `scanProject` with 25 ms RTT |
| `ssh_25ms.compile_pdf500kb` | 403.406 | 422.855 | 425.291 | 425.719 | `compileDocument` returning 500 KB `pdfB64` with 25 ms RTT |

### 2. Browser Frame Responsiveness (Headless Chromium, 1,500-Line Doc + 12-Page PDF)

| Metric | min | p50 | p95 | max | mean | Notes |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `typing_20chars_visual_ms` | 153.302 ms | **165.839 ms** | 180.267 ms | 183.647 ms | 166.704 ms | 20 sequential keystrokes in Visual mode + rAF settle |
| `mode_toggle_roundtrip_ms` | 130.363 ms | 133.708 ms | 147.058 ms | 149.573 ms | 136.757 ms | Code -> Visual -> Code roundtrip + rAF settle |
| `pdf_zoom_burst_12ticks_ms` | 360.203 ms | **363.330 ms** | 381.846 ms | 382.449 ms | 369.213 ms | 12 rapid `ctrlKey+wheel` ticks on `.lt-pdf-viewer` |
| `pdf_zoom_burst_canvas_churn_avg` | — | — | — | — | **4.60** | Canvas DOM re-creations per 12-tick zoom burst |

### 3. Read-Only Live Remote Host Reference Check

- Measured separately via read-only OpenSSH `ControlMaster` `python3` ping against a reachable remote Linux host:
  - Cold `ControlMaster` connect: **1,540.3 ms**
  - Warmed `ControlMaster` per-RPC spawn: **261.6 ms p50** (range **259.3–265.0 ms**, `n = 5`)
- Confirms that spawning a new `ssh` + `python3` process per RPC dominates remote interactive latency (~260 ms/RPC even on a warm multiplexed socket, compounding to >1.5 s across 6 sequential file reads or repeated `stat_inputs` polls).

---

## Literature & Systems Engineering Grounding

The targeted M1/M2 optimizations address the measured bottlenecks above using established editor, build-system, and transport principles:

1. **Ropes / Piece Trees & Avoiding $O(N)$ Flat-String Materialization** — Boehm, Atkinson, & Plass (1995), *"Ropes: an Alternative to Strings"*, *Software—Practice and Experience*. CodeMirror 6 maintains `state.doc` as a balanced B-tree `Text` rope. Calling `doc.toString()`, running full-document `prepareMath()` across off-screen equations, and re-running word-count regexes on every keystroke/cursor move turns $O(\log N)$ edits into $O(N)$ allocations (`editor.cm6_edit_10chars.large_5000L_250eq`: 119.6 ms). Caching `PreparedMath` across unchanged constructs and debouncing word stats preserves rope efficiency.
2. **Incremental Build Dependency Preservation Across Staging Transitions** — `latexmk` `.fdb_latexmk` / `.fls` tracking & `mylatexformat` precompiled `.fmt` preambles. Flipping `cwdDir` / `overlayFiles` in `.lumen-compile-meta-*.json` forces `latexmk -g` on saved/unsaved transitions (`409.4 ms` vs `248.2 ms` incremental, magnifying to multi-second penalties on large papers). Tracking overlay content hashes cleanly avoids spurious `-g` rebuilds while still invalidating stale PDFs on reverts.
3. **Batching & Persistent Multiplexed Transport over High-RTT Links** — Tridgell & Mackerras (1996/1999), *"The rsync algorithm"*; OpenSSH `ControlMaster`. Eliminating per-RPC `python3 -c` + `compile()` startup for fast metadata/read ops and batching sequential file reads (`read_files`) cuts multi-roundtrip latency (`ssh_25ms.stat_inputs_x10`: 1,101.6 ms; `ssh_25ms.read_6_tex_seq`: 657.1 ms; live remote warm RPC ~262 ms/call).
4. **Input Coalescing & Progressive Rendering** — PDF.js canvas/textLayer architecture. Coalescing `ctrlKey+wheel` zoom bursts (CSS preview + single debounced canvas re-render) eliminates the `4.6x` canvas churn and frame drops during pinch-zoom (`pdf_zoom_burst_12ticks_ms`: 363.3 ms).

---

## Post-Optimization Results

Measured after integrating M1 (client/editor/PDF) and M2 (worker/TeX/SyncTeX/Collab/SSH) changes and rebuilding `editor/app.js`, `editor/chunks/*`, and `worker/bundle.mjs` (`830,083` bytes / `810.6 KB`) with the unmodified `scripts/bench-perf.mjs` (`N = 5` trials after `1` warmup).

### 1. Worker, Editor Analysis, Git & Simulated SSH (`node scripts/bench-perf.mjs`)

| Benchmark | Before p50 (ms) | After p50 (ms) | Delta (p50) | Before p95 (ms) | After p95 (ms) | Delta (p95) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `editor.analyze.small_150L_5eq` | 0.464 | 0.459 | -1.1% | 0.643 | 0.551 | -14.3% |
| `editor.cm6_edit_10chars.small_150L_5eq` | 3.783 | 4.047 | +7.0% | 4.040 | 4.623 | +14.4% |
| `editor.analyze.medium_1500L_60eq` | 2.517 | 2.405 | -4.4% | 2.573 | 2.624 | +2.0% |
| `editor.cm6_edit_10chars.medium_1500L_60eq` | 35.420 | 37.987 | +7.2% | 38.033 | 38.931 | +2.4% |
| `editor.analyze.large_5000L_250eq` | 7.633 | 7.849 | +2.8% | 9.101 | 7.885 | -13.4% |
| `editor.cm6_edit_10chars.large_5000L_250eq` | 119.572 | 118.000 | -1.3% | 120.128 | 123.170 | +2.5% |
| `synctex.parse_40p` | 2.212 | 2.060 | -6.9% | 2.608 | 2.993 | +14.8% |
| `synctex.forward_20x_40p` | 0.443 | **0.185** | **-58.2% (2.39x)** | 1.093 | **0.213** | **-80.5%** |
| `synctex.inverse_20x_40p` | 0.321 | 0.334 | +4.0% | 0.324 | 0.336 | +3.7% |
| `project.scan_medium_6tex_150bib` | 7.952 | **3.585** | **-54.9% (2.22x)** | 8.372 | **4.825** | **-42.4%** |
| `project.scan_large_12tex_1000bib` | 152.903 | **8.342** | **-94.5% (18.33x)** | 155.942 | **9.132** | **-94.1%** |
| `local.staging_buildWorkDir_35files_1overlay` | 17.601 | 22.250 | +26.4% | 25.389 | 23.349 | -8.0% |
| `local.latexmk_initial_cold` | 657.173 | 735.624 | +11.9% | 666.837 | 775.305 | +16.3% |
| `local.latexmk_unsaved_edit` | 412.504 | 438.477 | +6.3% | 414.814 | 456.567 | +10.1% |
| `local.latexmk_unsaved_to_saved_transition` | 409.405 | 430.995 | +5.3% | 414.528 | 470.234 | +13.4% |
| `local.latexmk_saved_incremental_edit` | 248.187 | 258.091 | +4.0% | 251.922 | 322.731 | +28.1% |
| `collab.local_probe` | 17.596 | **9.322** | **-47.0% (1.89x)** | 19.727 | **9.912** | **-49.8%** |
| `ssh_0ms.stat_inputs_x10` | 784.140 | **2.965** | **-99.6% (264.5x)** | 789.232 | **3.027** | **-99.6%** |
| `ssh_0ms.read_6_tex_seq` | 471.677 | **1.807** | **-99.6% (261.0x)** | 472.488 | **1.861** | **-99.6%** |
| `ssh_0ms.compile_150kb_plus_scan` | 482.698 | **396.431** | **-17.9% (1.22x)** | 486.045 | **406.226** | **-16.4%** |
| `ssh_0ms.compile_pdf500kb` | 387.957 | 387.858 | 0.0% | 389.330 | 389.658 | +0.1% |
| `ssh_25ms.stat_inputs_x10` | 1101.603 | **3.530** | **-99.7% (312.1x)** | 1105.141 | **4.248** | **-99.6%** |
| `ssh_25ms.read_6_tex_seq` | 657.148 | **2.044** | **-99.7% (321.5x)** | 660.135 | **2.212** | **-99.7%** |
| `ssh_25ms.compile_150kb_plus_scan` | 553.175 | **433.397** | **-21.7% (1.28x)** | 559.429 | **436.423** | **-22.0%** |
| `ssh_25ms.compile_pdf500kb` | 422.855 | 422.163 | -0.2% | 425.291 | 426.262 | +0.2% |

### 2. Browser Frame Responsiveness (Headless Chromium, 1,500-Line Doc + 12-Page PDF)

| Metric | Before p50 | After p50 | Delta (p50) | Before p95 | After p95 | Delta (p95) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `typing_20chars_visual_ms` | 165.839 ms | **134.160 ms** | **-19.1%** | 180.267 ms | **150.147 ms** | **-16.7%** |
| `mode_toggle_roundtrip_ms` | 133.708 ms | 150.066 ms | +12.2% | 147.058 ms | 150.089 ms | +2.1% |
| `pdf_zoom_burst_12ticks_ms` | 363.330 ms | **348.073 ms** | **-4.2%** | 381.846 ms | **364.956 ms** | **-4.4%** |
| `pdf_zoom_burst_canvas_churn_avg` | 4.60 | 4.60 | 0.0% | — | — | — |

---

### 3. Optimization-by-Optimization Analysis (`L1`–`L10`)

- **L1 (`src/editor/analysis.ts`)**: `analyze(text, prev)` now caches `PreparedMath` entries across edits (`unnumbered` and `numbered` equation maps in a `WeakMap<Analysis, MathCacheState>`), avoiding re-running `prepareMath()` on unchanged equations. On the Node-only microbenchmark (`editor.cm6_edit_10chars.large_5000L_250eq`), time remained ~`118.0 ms` (~11.8 ms/edit vs 119.6 ms) because `scan(text)`, `extractMacros(text)`, and `doc.toString()` over 5,000 lines still dominate pure analysis time when KaTeX DOM rendering is not active.
- **L2 (`src/controllers/editor-wiring.ts`, `src/main.ts`, `src/controllers/file-session.ts`)**: Replaced synchronous per-keystroke & per-cursor-move `updateWordStats()` calls with `scheduleWordStatsUpdate(180ms)` gated on `docChanged`, debounced `docSession.change()` (`60ms`) with a `flushPendingPrimaryChange()` hook on flush/unload, and avoided redundant `doc.toString()` calls during dirty-flag checks. Combined with L1, end-to-end Chromium Visual-mode typing (`typing_20chars_visual_ms`) improved from **`165.8 ms` to `134.2 ms` (-19.1%)**.
- **L3 (`worker/tex/compile.ts`, `worker/transport/remote-helper.py`)**: Removed `cwdDir` and `overlayFiles` from the `latexmk -g` (`forceRebuild`) cache key, added `.fdb_latexmk`/`.fls` path prefix normalization across `workDir`/`rootDir` transitions, and tracked per-overlay SHA-256 hashes so content-identical saves never pass `-g` while reverts to older disk mtimes still trigger fresh rebuilds (`worker/tex/security-compile.test.ts`). On the tiny 3-line synthetic fixture (`local.latexmk_unsaved_to_saved_transition`), total wall time stayed ~`431 ms` because writing the saved file updates disk mtime/inode, so `latexmk` still executes a single incremental `pdflatex` pass (~200 ms) + Perl startup; the `-g` avoidance payoff is on multi-pass/bibliography/TikZ documents where `-g` forces full multi-pass rebuilds.
- **L4 (`worker/transport/local.ts`)**: Parallelized `syncOverlayDir` pruning/writes and `buildWorkDir` directory staging via `Promise.all` with `overlayBuffers` reuse and `scanTex` caching. On a warm 35-file local SSD fixture (`local.staging_buildWorkDir_35files_1overlay`), `p95` improved (`25.4 ms -> 23.3 ms`), while `p50` (`17.6 ms -> 22.3 ms`) reflects `Buffer.compare` / `Promise.all` overhead on small fast-SSD trees (trading a few ms locally for parallel wins on larger/cloud-synced trees).
- **L5 (`worker/tex/project.ts`, `worker/transport/ssh.ts`, `worker/transport/remote-helper.py`)**: Added LRU `.bib` parse caching keyed by `(mtimeNs, size)` on disk and exact text on overlays, plus overlay SHA-256 caching between `SshTransport.compileDocument` and `scanProject`. Large project scanning (`project.scan_large_12tex_1000bib`) dropped from **`152.9 ms` to `8.3 ms` (18.3x faster, -94.5%)**, and medium scanning (`project.scan_medium_6tex_150bib`) dropped **2.2x (-54.9%)**.
- **L6 (`src/controllers/editor-wiring.ts`, `src/main.ts`)**: Added 4-way bounded concurrency pipelining for `uploadLargeText` (`latex.text`) and `fetchPdfFromWorker` (`latex.chunk`), Buffer-backed base64 decoding where available, and per-file `pushedSecKeys` SHA tracking in `main.ts` so unchanged secondary files are not re-uploaded on primary edits.
- **L7 (`src/ui/pdf-pane.ts`)**: Coalesced `ctrlKey`/`metaKey` wheel-zoom bursts behind a 95 ms timer with immediate CSS `transform: scale(...)` visual preview, and deferred `runLayoutDiffFlash` to `requestIdleCallback`/`setTimeout(0)` so initial PDF paint is unblocked. `pdf_zoom_burst_12ticks_ms` improved from **`363.3 ms` to `348.1 ms` (-4.2%)**; `pdf_zoom_burst_canvas_churn_avg` stayed `4.60` because the 12-page PDF renders ~4–5 visible page canvases once when the single debounced zoom commits (while providing immediate CSS-scaled preview during rapid ticks).
- **L8 (`worker/tex/synctex.ts`)**: Replaced linear `tagIdx.lines` scan in `forwardOnParsed` with binary search, cutting `synctex.forward_20x_40p` from **`0.443 ms` to `0.185 ms` (2.39x faster, -58.2%; p95 -80.5%)**, and eliminated $O(N^2)$ `measured.some(...)` in `inverseOnParsed` with a single-pass `minInnerRw` precomputation.
- **L9 (`worker/transport/ssh-connection.ts`, `worker/transport/ssh.ts`, `worker/transport/remote-helper.py`, `worker/main.ts`, `worker/collab/sync.ts`)**: Introduced `PersistentSshClient` for `FAST_PERSISTENT_OPS` over established OpenSSH `ControlMaster` connections (reusing `~/.cache/lumen-tex/helper-<sha>.py` in a persistent stdio loop with 60 s idle TTL, zero new remote disk files, and automatic fallback to one-shot `runSshHelper`), while keeping `compile` and `git_diff` on isolated one-shot cancellable processes. Also batched `pollRemoteInputs` via `read_files` and `collabPushPreflight` line counting via `git_count_lines_batch` (`git cat-file --batch`).
  - **Measured speedup & caveat**: `ssh_0ms.stat_inputs_x10` dropped from **`784.1 ms` to `2.97 ms` (264x)**, `ssh_0ms.read_6_tex_seq` from **`471.7 ms` to `1.81 ms` (261x)**, and `ssh_25ms.compile_150kb_plus_scan` from **`553.2 ms` to `433.4 ms` (-21.7%)**. Note that in the synthetic `fake-ssh.py` harness, simulated `25 ms` RTT is slept once per `ssh` process spawn rather than per stdio JSON line, so `ssh_25ms.stat_inputs_x10` (`3.53 ms`) isolates process/Python startup elimination (~78 ms/call on local loopback, ~260 ms/call against the M0 live remote host baseline); over a real `25 ms`-RTT network, 10 sequential persistent RPCs still pay `10 x 25 ms = ~250 ms` of wire RTT (vs `~1,100–2,600 ms` with per-RPC `ssh`+`python3` spawns), while batched `read_files` / `git_count_lines_batch` pay 1 RTT total.
- **L10 (`worker/collab/backend.ts`)**: Consolidated `LocalCollabBackend.probe()` queries using `git status --porcelain=v2 --branch -z`, combined `git config --get-regexp`, and `git for-each-ref`, cutting `collab.local_probe` from **`17.6 ms` to `9.3 ms` (1.89x faster, -47.0%)**.

---

### 4. PDF Compile & Remote Delta Speedups (`v1.3.0` Additions)

Measured with `node scripts/bench-perf.mjs --no-browser` (`N = 5` trials after `1` warmup) on real TeX Live 2025 `pdflatex` / `latexmk` and a 2 MB synthetic multi-figure PDF (`32 x 64 KB` incompressible figure objects + edited page 1 text shifting all downstream PDF byte offsets):

| Benchmark | min | p50 | p95 | max | Comparison / Notes |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `local.latexmk_unsaved_edit` | 422.133 ms | 436.827 ms | 459.043 ms | 459.044 ms | Standard `latexmk` incremental unsaved overlay compile |
| `local.fast_direct_live_edit` | 196.095 ms | **196.939 ms** | **198.980 ms** | 199.022 ms | **-54.9% (2.22x faster)** via `fastLiveCompile` direct engine bypass (`.aux` present + cached `.fmt`, still runs `computeBibFingerprint` + `needsRerun`) |
| `ssh_delta.pdf_2mb_encode_reconstruct` | 20.255 ms | **20.295 ms** | 20.418 ms | 20.419 ms | Shift-invariant object-aligned CDC (`endobj`) encode + SHA-256 verified reconstruct on 2 MB PDF |
| `ssh_delta.pdf_2mb_wire_reduction_pct` | 99.92% | **99.92%** | 99.92% | 99.92% | Wire payload reduction over SSH when 1 text page changes in a figure-heavy 2 MB PDF |

- **Fast Single-Pass Live Auto-Compile (`fastLiveCompile`, default `true`)**: On warm live typing/edit auto-compiles where `.aux` already exists and no `.bib`/`.sty`/`.cls` file changed, bypasses Perl `latexmk` startup overhead and invokes the detected TeX engine directly with the precompiled `.fmt` preamble (still checking `computeBibFingerprint` and `needsRerun`). Explicit Compile (`⌘↵`), cold builds, and bibliography/style edits continue to run full `latexmk`.
- **Optional Fast Draft Mode (`draftMode`, default `false`)**: Injects `\PassOptionsToPackage{draft}{graphicx}` directly before `\documentclass` on the exact same line (zero line-number shift for SyncTeX/diagnostics), uses an isolated `.fmt` preamble cache key, and strictly holds remote `uploadPdf` while Draft Mode is active so placeholder-figure PDFs never overwrite the remote repository PDF.
- **Object-Aligned PDF Delta Transfer (`worker/transport/pdf-delta.ts`, `worker/transport/ssh.ts`, `worker/transport/remote-helper.py`)**: Splits compiled PDFs along `endobj` object boundaries (sub-chunking objects > 64 KB relative to object start so figures of any size remain shift-invariant), sends zlib-compressed misses + chunk ID recipes over SSH, verifies full SHA-256 end-to-end, and automatically falls back to full PDF transfer on any cache miss or verification mismatch.
