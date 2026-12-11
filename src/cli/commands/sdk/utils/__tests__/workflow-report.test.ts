import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ApiError, ContractValidationError } from "codemie-sdk";
import {
  apiErrorText,
  toReport,
  renderReport,
  sanitizeText,
  type WorkflowReport,
} from "../workflow-report.js";

function report(over: Partial<WorkflowReport> = {}): WorkflowReport {
  return { errors: [], warnings: [], coverage: null, warnings_truncated: 0, ...over };
}

describe("renderReport", () => {
  it("renders a consumer_slot warning in the UI wording, labelled WARNING", () => {
    const lines = renderReport(
      report({
        warnings: [
          { kind: "consumer_slot", assistant_ref: "helper", tool_name: "jira", credential_type: "Jira" },
        ],
      }),
    );
    expect(lines.join("\n")).toContain(
      "WARNING Assistant 'helper': jira (Jira) will use each user's own integration",
    );
  });

  it("labels UNVERIFIED differently from WARNING and prints unknown outcomes as the label", () => {
    const text = renderReport(
      report({
        warnings: [
          { outcome: "UNVERIFIED", message: "a" },
          { outcome: "WARNING", message: "b" },
          { outcome: "CUSTOM", message: "c" },
        ],
      }),
    ).join("\n");
    expect(text).toContain("UNVERIFIED a");
    expect(text).toContain("WARNING b");
    expect(text).toContain("CUSTOM c");
  });

  it("prints tool_access_owner_integration message and step id as WARNING", () => {
    const text = renderReport(
      report({ warnings: [{ kind: "tool_access_owner_integration", message: "owner", step_id: "s1" }] }),
    ).join("\n");
    expect(text).toContain("WARNING");
    expect(text).toContain("owner");
    expect(text).toContain("s1");
  });

  it("renders error fields, omitted count and coverage", () => {
    const text = renderReport(
      report({
        errors: [{ state_id: "st1", path: "a.b", config_line: 7, message: "bad", details: "more" }],
        warnings_truncated: 3,
        coverage: { validated_states: 2, total_states: 4, uncovered_state_ids: ["x", "y"] },
      }),
    ).join("\n");
    expect(text).toContain("st1");
    expect(text).toContain("a.b");
    expect(text).toContain("7");
    expect(text.indexOf("bad")).toBeLessThan(text.indexOf("more"));
    expect(text).toContain("3");
    expect(text).toContain("2 of 4");
    expect(text).toContain("x, y");
  });

  it("renders a message-only error and omits coverage when absent", () => {
    const lines = renderReport(report({ errors: [{ message: "unparsable" }] }));
    expect(lines.join("\n")).toContain("unparsable");
    expect(lines.join("\n")).not.toContain(" of ");
  });

  it("strips ESC and C0 characters from server text", () => {
    const text = renderReport(
      report({ errors: [{ message: "bad\u001b[31m red\u0007\u0000x", state_id: "s\u0001" }] }),
    ).join("\n");
    expect([...text].some((c) => c.charCodeAt(0) < 32 && c !== "\n")).toBe(false);
    expect(text).toContain("bad[31m redx");
    expect(sanitizeText("a\u001bb")).toBe("ab");
    expect(sanitizeText("line1\n  line2\r\n\tline3")).toBe("line1   line2 line3");
    expect(sanitizeText("a\u009b31mb\u0085")).toBe("a31mb");
  });
});

describe("toReport", () => {
  it("maps a 400 ApiError with details.errors to all errors", () => {
    const err = new ApiError("bad", 400, {}, undefined, {
      error: { message: "outer", details: { errors: [{ message: "e1" }, { message: "e2" }] } },
    });
    expect(toReport(err)?.errors.map((e) => e.message)).toEqual(["e1", "e2"]);
  });

  it("falls back to details.message, details text, then error message", () => {
    const m = (body: unknown) =>
      toReport(new ApiError("exc", 400, {}, undefined, body))?.errors.map((e) => e.message);
    expect(m({ error: { message: "o", details: { message: "dm" } } })).toEqual(["dm"]);
    expect(m({ error: { message: "o", details: "dt" } })).toEqual(["dt"]);
    expect(m({ error: { message: "o" } })).toEqual(["o"]);
    expect(m(undefined)).toEqual(["exc"]);
  });

  it("uses ContractValidationError fields", () => {
    const err = new ContractValidationError("x", {
      errors: [{ message: "c1" }],
      warnings: [{ message: "w" }],
      coverage: null,
      warnings_truncated: 2,
    });
    const r = toReport(err);
    expect(r?.errors).toEqual([{ message: "c1" }]);
    expect(r?.warnings).toHaveLength(1);
    expect(r?.warnings_truncated).toBe(2);
  });

  it("returns undefined for 401, 5xx and plain errors", () => {
    expect(toReport(new ApiError("u", 401))).toBeUndefined();
    expect(toReport(new ApiError("s", 500))).toBeUndefined();
    expect(toReport(new Error("plain"))).toBeUndefined();
  });
});

describe("apiErrorText", () => {
  const long = "x".repeat(2000);

  it("caps a structured-body message", () => {
    const text = apiErrorText(new ApiError(long, 404, {}, undefined, { error: { message: long } }));
    expect(text).toBe(`${"x".repeat(500)}...`);
  });

  it("caps a string body and keeps the status prefix", () => {
    const text = apiErrorText(new ApiError("m", 502, long));
    expect(text).toBe(`HTTP 502 error: ${"x".repeat(500)}...`);
  });

  it("strips control characters from a message", () => {
    expect(apiErrorText(new ApiError("a\u001b[31mb\nc", 404, {}, undefined, {}))).toBe("a[31mb c");
  });
});

describe("emitJson", () => {
  it("delivers a 200 KB report through a pipe complete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-report-"));
    try {
      const outfile = join(dir, "report.cjs");
      await build({
        entryPoints: [fileURLToPath(new URL("../workflow-report.ts", import.meta.url))],
        outfile,
        format: "cjs",
        platform: "node",
        bundle: true,
        logLevel: "silent",
      });
      const script = `const { emitJson } = require(${JSON.stringify(outfile)});
        emitJson({ blob: "x".repeat(200 * 1024) });
        process.exitCode = 0;`;
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script], {
          stdio: ["ignore", "pipe", "inherit"],
          cwd: process.cwd(),
        });
        const chunks: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => {
          chunks.push(c);
        });
        child.on("error", reject);
        child.on("close", () => resolve(Buffer.concat(chunks).toString()));
      });
      expect((JSON.parse(out) as { blob: string }).blob).toHaveLength(200 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
