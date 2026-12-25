# Finding: reconcile already finalizes a hard-killed claude-acp record on cc83bd45

- Real process (real-process-check.md): stranded SIGKILL record b11cdf47 became completed_ with endTime and metrics 7 added / 2 removed at the next wrapper start.
- Test src/agents/plugins/claude/__tests__/claude-acp.hard-kill-reconcile.test.ts: GREEN on first valid run (2 passed) against unmodified production code; earlier failures were test-setup only (stubbed delivery did not rename, missing analytics credential mock, logger.isDebugMode missing, unstubbed fetch).
- Conclusion: no code defect in the reconcile path. Outcome is docs/QA instructions (a next start is required; the record stays active until then). No production change made; Tasks 2-5 not run pending user decision.
