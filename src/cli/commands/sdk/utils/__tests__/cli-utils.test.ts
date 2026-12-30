import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { ApiError } from "codemie-sdk";
import { handleSdkError, getSdkClient, isGenericNetworkFailure, SIGN_IN_MESSAGE } from "../cli-utils.js";
import { ConfigLoader } from "@/utils/config.js";
import { getAuthenticatedClient } from "@/utils/auth.js";
import { ConfigurationError, SignInRequiredError } from "@/utils/errors.js";
import {
  recordNetworkError,
  takeNetworkError,
  clearNetworkError,
} from "@/utils/network-error-capture.js";

vi.mock("@/utils/auth.js", () => ({ getAuthenticatedClient: vi.fn() }));
vi.mock("@/utils/config.js", () => ({ ConfigLoader: { load: vi.fn() } }));

function run(error: unknown): string {
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  handleSdkError(error, "test assistant");
  return errors.join("\n");
}

beforeEach(() => clearNetworkError());
afterEach(() => vi.restoreAllMocks());

describe("handleSdkError", () => {
  it("shows the re-auth hint for ApiError with statusCode 401", () => {
    expect(run(new ApiError("Unauthorized", 401))).toContain("Authorization error");
  });

  it("reports the captured network error code instead of the generic HTTP 500", () => {
    recordNetworkError(Object.assign(new Error("Maximum number of redirects exceeded"), {
      code: "ERR_FR_TOO_MANY_REDIRECTS",
    }));
    const out = run(new ApiError("HTTP 500 error", 500, {}));
    expect(out).toContain("ERR_FR_TOO_MANY_REDIRECTS");
    expect(out).not.toContain("HTTP 500");
  });

  it("keeps the generic message when nothing was recorded", () => {
    expect(run(new ApiError("HTTP 500 error", 500, {}))).toContain("API error: HTTP 500 error");
  });

  it("leaves a 500 with a real body unchanged", () => {
    recordNetworkError(Object.assign(new Error("x"), { code: "ECONNRESET" }));
    const out = run(new ApiError("boom", 500, { data: "x" }));
    expect(out).toContain("API error: boom");
    expect(out).not.toContain("ECONNRESET");
  });

  it("does not leak URLs or tokens from the recorded message", () => {
    recordNetworkError(Object.assign(new Error("failed https://host/x?token=abc123 now"), {
      code: "ERR_BAD_REQUEST",
    }));
    const out = run(new ApiError("HTTP 500 error", 500, {}));
    expect(out).toContain("ERR_BAD_REQUEST");
    expect(out).not.toContain("https://host");
    expect(out).not.toContain("abc123");
  });
});

describe("isGenericNetworkFailure", () => {
  it("recognizes the old SDK shape: empty-body HTTP 500 with the generic message", () => {
    expect(isGenericNetworkFailure(new ApiError("HTTP 500 error", 500), 500)).toBe(true);
  });

  it("recognizes the hosted SDK shape: status 500, no headers, no body, transport message", () => {
    const error = new ApiError("Maximum number of redirects exceeded", 500, {}, undefined, undefined, undefined);
    expect(isGenericNetworkFailure(error, 500)).toBe(true);
  });

  it("rejects a real HTTP 500 response that carries headers or a body", () => {
    const withHeaders = new ApiError("boom", 500, {}, undefined, undefined, { "content-type": "text/plain" });
    const withBody = new ApiError("boom", 500, { message: "boom" }, undefined, { message: "boom" });
    expect(isGenericNetworkFailure(withHeaders, 500)).toBe(false);
    expect(isGenericNetworkFailure(withBody, 500)).toBe(false);
    expect(isGenericNetworkFailure(new ApiError("x", 502), 502)).toBe(false);
  });
});

describe("network error store", () => {
  it("clears on read", () => {
    recordNetworkError(Object.assign(new Error("x"), { code: "ECONNRESET" }));
    expect(takeNetworkError()?.code).toBe("ECONNRESET");
    expect(takeNetworkError()).toBeUndefined();
  });

  it("ignores errors that carry a response", () => {
    recordNetworkError(Object.assign(new Error("x"), { code: "ERR_BAD_RESPONSE", response: { status: 500 } }));
    expect(takeNetworkError()).toBeUndefined();
  });
});

describe("stale capture", () => {
  it("does not attach an unread capture to a later real empty-body 500", () => {
    recordNetworkError(Object.assign(new Error("x"), { code: "ECONNRESET" }));
    clearNetworkError(); // what the adapter does at the start of the next request
    expect(run(new ApiError("HTTP 500 error", 500, {}))).toContain("API error: HTTP 500 error");
  });
});

describe("getSdkClient", () => {
  const stdinTTY = process.stdin.isTTY;
  const envKeys = ["CODEMIE_AGENT", "CODEMIE_NO_PROMPTS"] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const config = { provider: "x" };

  beforeEach(() => {
    process.stdin.isTTY = true;
    for (const k of envKeys) delete process.env[k];
    vi.mocked(ConfigLoader.load).mockResolvedValue(config as never);
    vi.mocked(getAuthenticatedClient).mockReset();
  });

  afterEach(() => {
    process.stdin.isTTY = stdinTTY;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("passes nonInteractive: true when an agent launched the run, even on a TTY", async () => {
    process.env.CODEMIE_AGENT = "claude";
    vi.mocked(getAuthenticatedClient).mockResolvedValue({} as never);
    await getSdkClient();
    expect(getAuthenticatedClient).toHaveBeenCalledWith(config, { nonInteractive: true, quiet: true });
  });

  it("passes nonInteractive: false on a TTY with CODEMIE_NO_PROMPTS=0 and no agent", async () => {
    process.env.CODEMIE_NO_PROMPTS = "0";
    vi.mocked(getAuthenticatedClient).mockResolvedValue({} as never);
    await getSdkClient();
    expect(getAuthenticatedClient).toHaveBeenCalledWith(config, { nonInteractive: false, quiet: false });
  });

  it.each([
    ["SSO authentication required. Run codemie setup", "missing"],
    ["Authentication expired. Re-login", "expired"],
  ] as const)("prints the sign-in message once and exits 1 on %s", async (message, reason) => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.mocked(getAuthenticatedClient).mockRejectedValue(new SignInRequiredError(message, reason));
    await expect(getSdkClient()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(SIGN_IN_MESSAGE);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it.each(["missing", "expired"] as const)("fails quietly on a TTY with %s sign-in when forced noninteractive", async (reason) => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.mocked(getAuthenticatedClient).mockRejectedValue(new SignInRequiredError("Sign-in required", reason));

    await getSdkClient({ nonInteractive: true });

    expect(getAuthenticatedClient).toHaveBeenCalledWith(config, { nonInteractive: true, quiet: true });
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(SIGN_IN_MESSAGE));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("matches the sign-in case by its class, not by the wording", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.mocked(getAuthenticatedClient).mockRejectedValue(new ConfigurationError("Authentication expired. Re-login"));
    await getSdkClient();
    expect(errors[0]).toContain("Authentication expired. Re-login");
    expect(errors[0]).not.toContain(SIGN_IN_MESSAGE);
  });

  it("puts one error document on stdout first with json", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: unknown) => void logs.push(String(m)));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.mocked(getAuthenticatedClient).mockRejectedValue(new SignInRequiredError("Authentication expired. Re-login", "expired"));
    await getSdkClient({ json: true });
    expect(getAuthenticatedClient).toHaveBeenCalledWith(config, { nonInteractive: false, quiet: false });
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toEqual({ status: "error", error: SIGN_IN_MESSAGE });
  });

  it("prints any other client-build error and exits 1", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.mocked(getAuthenticatedClient).mockRejectedValue(new ConfigurationError("bad base url"));
    await getSdkClient();
    expect(errors.join("\n")).toContain("bad base url");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
