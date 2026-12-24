# EPMCDME-16981 - reproduction evidence

Date: 2026-11-30. Reproduced by: Sergey Grigorash. Environment: macOS (arm64), Node v26.13.1, npm 11.20.0, repo `fix/EPMCDME-16981-uninstall-verify-removal` @ `be468cb0` (main), `@codemieai/code` 0.17.3, run from the dev checkout (`node bin/codemie.js`).

## Conclusion

**The bug is reproduced.** With only OpenCode V2 (`@opencode/cli`) installed, `codemie uninstall opencode` prints two success lines and exits 0, but the package, both shims (`opencode`, `opencode2`) and the `codemie list` entries are all still there.

## What was proven

| # | Finding | Proof |
|---|---|---|
| 1 | `codemie uninstall opencode` reports success (exit 0) although nothing was removed. Two success lines are printed: `opencode-ai uninstalled successfully` (npm layer) and `OpenCode CLI uninstalled successfully` (CLI layer). | `repro-run.txt`, step 3 |
| 2 | After the "successful" uninstall `@opencode/cli@2.0.0-repro`, the `opencode` and `opencode2` shims are still in the npm prefix, and `command -v opencode` still resolves. | step 4 |
| 3 | `codemie list` still shows both `OpenCode CLI` and `OpenCode ACP` as installed after the uninstall. | step 4 |
| 4 | The root cause in the ticket holds: `npm uninstall -g opencode-ai` (hard-coded `metadata.npmPackage`) exits 0 for a package that is not installed. | step 3 vs step 4 |
| 5 | A post-check by the hard-coded package name would NOT catch this: `npm ls -g opencode-ai` exits 1 ("not installed") both before and after, while `@opencode/cli` is present. The check has to look at the binary or at the actual package. | steps 2 and 4, `npm ls` exit codes |

## Reproduction

Run `evidence/repro.sh` from the repo root after `npm run build`. It uses a throwaway npm prefix, npm cache and HOME; the real npm packages and `~/.codemie` are not touched. OpenCode V2 is stood in for by a local fake package `@opencode/cli` (bins `opencode` and `opencode2`). Full sanitized transcript: `repro-run.txt`. Interactive run (`repro.sh --live`, macOS, VS Code terminal): `01-uninstall-reports-success-but-v2-remains.png` shows the success lines with exit code 0, `opencode` still on PATH, `@opencode/cli@2.0.0-repro` still listed by `npm ls -g`, and `codemie list` still reporting OpenCode CLI as installed. The screenshot is cropped to the command output.

## Not verified

- The real `@opencode/cli` package from the registry was not used; the stand-in reproduces the name mismatch, which is the cause described in the ticket. The version string shown by `codemie list` comes from the stand-in.
- Windows shims (`opencode.cmd`, `opencode2.cmd`) from the ticket were not tried; this run was on macOS.
- Whether `codemie uninstall opencode-acp` fails the same way was not run (both entries share the `opencode` binary).

## Side effects

None outside the sandbox (temporary directory under `$TMPDIR`, safe to delete).
