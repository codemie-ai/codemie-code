# Folder packing measurement (Task 6, PR-007 / Ruling R3)

Machine: Node v22.16.0, macOS arm64 (Darwin 27.2.0). The sandbox refused `sysctl`, so CPU model and RAM were not read. Code: `readDeployInput` and `buildArtifact` at commit 0ca46e0e (fflate async `zip`, `level: 6`), bundled with the repo's esbuild (there is no local tsx), checked against the live limits.
Command (scratch scripts gen.mjs and measure.ts, not committed): `node gen.mjs $TMPDIR/pack-measure/site<V> <V> && /usr/bin/time node measure.mjs $TMPDIR/pack-measure site<V>`. Peak RSS is `process.resourceUsage().maxRSS`, because the sandbox blocks `/usr/bin/time -l`; a 20 ms `rss` sampler agreed with it. Each case ran twice; the table gives the range.

How the data was chosen: 5000 files, about 500 MB, `index.html` at the root and the rest in 50 subfolders. Compressible files are JS-like text lines with varying numbers; incompressible files are `crypto.randomBytes`. Case B puts 500 files over fflate's 160000-byte threshold, where its async `zip` sends each file to its own worker.

| Case | Files | Input | Walk | Pack (wall) | CPU (user) | Peak RSS | Packed | Live-limit check |
|---|---|---|---|---|---|---|---|---|
| A: 5000 × 100 KiB, 50% random | 5000 | 488 MiB | 0.08–0.18 s | 8.7–8.9 s | 8.3 s | 1.22–1.30 GB | 281 MiB | refused: zip_bytes 104857600 |
| B: 4500 × 76 KiB + 500 × 300 KiB, 50% random | 5000 | 481 MiB | 0.08–0.42 s | 9.1–9.4 s | 28 s | **3.8–3.9 GB** | 323 MiB | refused: zip_bytes 104857600 |
| C: 5000 × 100 KiB, all text | 5000 | 488 MiB | 0.08 s | 7.6–8.2 s | 7.7 s | 0.85 GB | 73 MiB | passes |

Findings and concerns (packing was not redesigned in this task):
- Wall time is fine: under 10 s for the largest folder the limits allow.
- Peak RSS is a problem in case B. fflate's async `zip` starts one worker thread per file of 160000 bytes or more, all at once, with no pool, and copies each file into its worker. 500 such files took the process to about 3.9 GB. A real build with many images or bundles over 156 KiB is in this case. Without the workers (cases A and C), RSS is still 1.7–2.7 times the input, because all file buffers and the output stay in memory.
- In cases A and C, `zip()` deflates every file under 160000 bytes synchronously inside the call, so the event loop is blocked for about 8 s. During that time a spinner freezes and SIGINT/SIGTERM handlers do not run (relevant to Task 8's interrupt handling).
- With 50% incompressible content, about 500 MB packs to 281–323 MiB, over zip_bytes (100 MiB). That refusal comes only after packing, so the time and memory above are already spent. Only well-compressible folders near the expanded_bytes limit pass (case C).
- Possible fixes for a later task: fflate's streaming `Zip` with `ZipDeflate`, reading and adding one file at a time; or a small worker pool; or `level: 0` for formats that are already compressed (png, jpg, woff2).

## After R7 (sequential streaming)
Same data and method (cases B and C regenerated under $TMPDIR, deleted afterwards); packing is fflate `Zip` with one file read, deflated and emitted at a time (`AsyncZipDeflate` from 160000 bytes, else `ZipDeflate`), `setImmediate` between files. Heartbeat: a 50 ms `setInterval` during `buildArtifact`; the gap is the longest observed interval. Two runs each.
| Case | Pack (wall) | CPU (user) | Peak RSS | Packed | Max heartbeat gap |
|---|---|---|---|---|---|
| B: 500 files >=160000 B, 50% random | 22.9-27.1 s (was 9.1-9.4 s) | 32-36 s | 0.74-0.76 GB (was 3.8-3.9 GB) | 264 MiB (was 323 MiB, different random data) | 55-57 ms (loop stayed responsive) |
| C: all text | 8.5-9.0 s (was 7.6-8.2 s) | 9.8-10 s | 0.28 GB (was 0.85 GB) | 58 MiB | 52-53 ms |
Cost: case B takes about 2.5x longer, because each large file goes through its own worker one after another (no overlap). Peak RSS dropped 5x, and the event loop no longer blocks (it was blocked about 8 s).
