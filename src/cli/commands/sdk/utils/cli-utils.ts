import { readFile } from "node:fs/promises";
import chalk from "chalk";
import type { CodeMieClient } from "codemie-sdk";
import { ApiError } from "codemie-sdk";
import { ConfigLoader } from "@/utils/config.js";
import { getAuthenticatedClient } from "@/utils/auth.js";
import { ConfigurationError, SignInRequiredError } from "@/utils/errors.js";
import { logger } from "@/utils/logger.js";
import { sanitizeLogArgs } from "@/utils/security.js";
import { takeNetworkError } from "@/utils/network-error-capture.js";
import { canPromptUser } from "@/utils/interactive.js";
import { apiErrorText } from "./workflow-report.js";
import z, { ZodError } from "zod";

export const SIGN_IN_MESSAGE =
  'CodeMie sign-in required: there is no session, or it expired. Run "codemie profile login" (or "codemie setup") and try again.';

/**
 * Get an authenticated CodeMie SDK client. Set `nonInteractive` to suppress
 * prompts and client status lines even on a TTY. A missing or expired session
 * produces a sign-in message on stderr and exits 1. Set `json` to also emit a
 * `{ status: "error", error }` document on stdout for client-init failures.
 */
export async function getSdkClient(
  options: { json?: boolean; nonInteractive?: boolean } = {},
): Promise<CodeMieClient> {
  try {
    const config = await ConfigLoader.load();
    const nonInteractive = options.nonInteractive === true || !canPromptUser();
    return await getAuthenticatedClient(config, { nonInteractive, quiet: nonInteractive });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.debug("SDK client build failed", ...sanitizeLogArgs({ error: msg }));
    const signIn = error instanceof SignInRequiredError;
    if (options.json) outputJson({ status: "error", error: signIn ? SIGN_IN_MESSAGE : msg });
    console.error(chalk.red(signIn ? SIGN_IN_MESSAGE : `❌ ${msg}`));
    return process.exit(1);
  }
}

/**
 * Parse --data flag value: inline JSON string only
 */
export async function parseDataInput(
  dataFlag: string | undefined,
): Promise<unknown> {
  if (!dataFlag) {
    throw new ConfigurationError('No data provided. Use --data \'{"key":"value"}\'');
  }

  try {
    return JSON.parse(dataFlag);
  } catch {
    throw new ConfigurationError(`Invalid JSON passed to --data. Check syntax near the beginning of the string.`);
  }
}

/**
 * Parse --json flag value: path to JSON file
 */
export async function parseJsonFileInput(
  jsonFlag: string | undefined,
): Promise<unknown> {
  if (!jsonFlag) {
    throw new ConfigurationError("No JSON file provided. Use --json path/to/file.json");
  }

  const content = await readFile(jsonFlag, "utf-8");
  return JSON.parse(content);
}

/**
 * Parse data from either --data (inline JSON string) or --json (file path)
 * They are mutually exclusive
 */
export async function parseDataOrJsonFile(
  dataFlag: string | undefined,
  jsonFlag: string | undefined,
): Promise<unknown> {
  if (dataFlag && jsonFlag) {
    throw new ConfigurationError(
      "Cannot use both --data and --json. Use --data for inline JSON string or --json for JSON file path.",
    );
  }

  if (!dataFlag && !jsonFlag) {
    throw new ConfigurationError(
      'Either --data or --json is required. Use --data \'{"key":"value"}\' or --json path/to/file.json',
    );
  }

  if (dataFlag) {
    return parseDataInput(dataFlag);
  }

  return parseJsonFileInput(jsonFlag);
}

/**
 * Output data as formatted JSON
 */
export function outputJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

/**
 * True when the SDK reports a failure that never produced an HTTP response.
 * Old SDK: empty-body "HTTP 500 error". Hosted SDK: status 500 carrying the transport
 * message, with no response headers and no body (a real response always has headers).
 */
export function isGenericNetworkFailure(error: ApiError, status: number | undefined): boolean {
  if (status !== 500) {
    return false;
  }
  const isEmpty = (value: unknown): boolean => value === undefined || value === null
    || (typeof value === "object" && Object.keys(value).length === 0);
  if (!isEmpty(error.response)) {
    return false;
  }
  if (error.message === "HTTP 500 error") {
    return true;
  }
  const { headers, body } = error as ApiError & { headers?: unknown; body?: unknown };
  return headers === undefined && isEmpty(body);
}

/** What `handleSdkError` prints for a failure: red lines, then an optional dim hint. */
export interface SdkErrorDescription {
  lines: string[];
  hint?: string;
}

/**
 * Describe an SDK failure without printing it. Reads (and so consumes) the network error captured for
 * the failed request, so describe a failure once.
 */
export function describeSdkError(error: unknown, operation: string): SdkErrorDescription {
  const msg = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError) {
    const status = error.statusCode ?? (error as ApiError & { status?: number }).status;
    if (status === 401 || status === 403) {
      return {
        lines: [`❌ Authorization error: You do not have permission to ${operation}.`],
        hint: '   Run "codemie setup" to re-authenticate if your session expired.',
      };
    }
    if (status === 404) {
      return { lines: [`❌ Not found: The requested resource does not exist.`] };
    }
    if (isGenericNetworkFailure(error, status)) {
      const network = takeNetworkError();
      const detail = network ? `${network.code}${network.message ? `: ${network.message}` : ""}` : apiErrorText(error);
      return { lines: [`❌ API error: ${detail}`] };
    }
    return { lines: [`❌ API error: ${apiErrorText(error)}`] };
  }
  if (error instanceof ZodError) {
    return { lines: [`❌ Operation failed:`, z.prettifyError(error)] };
  }
  return { lines: [`❌ ${msg}`] };
}

/** The description as one plain sentence, for a JSON `error` field. */
export function sdkErrorText(described: SdkErrorDescription): string {
  return [...described.lines, described.hint ?? ""]
    .map((line) => line.replace(/^❌\s*/, "").trim())
    .filter(Boolean)
    .join(" ");
}

/**
 * Print an SDK failure and exit 1. With `json`, one `{ status: "error", error }` document goes to stdout
 * first, so a caller reading stdout always gets a result.
 */
export function handleSdkError(error: unknown, operation: string, options: { json?: boolean } = {}): never {
  const msg = error instanceof Error ? error.message : String(error);
  logger.error("SDK operation failed", ...sanitizeLogArgs({ operation, error: msg }));
  const described = describeSdkError(error, operation);
  if (options.json) outputJson({ status: "error", error: sdkErrorText(described) });
  for (const line of described.lines) console.error(chalk.red(line));
  if (described.hint) console.error(chalk.dim(described.hint));
  process.exit(1);
}

/**
 * Read a single string property safely from an unknown API response
 */
export function getResponseMessage(response: unknown): string {
  if (response && typeof response === "object" && "message" in response) {
    return String((response as Record<string, unknown>).message);
  }
  return "Done.";
}

/**
 * Parse --config flag value: path to a YAML file
 */
export async function parseConfigInput(
  configFlag: string | undefined,
): Promise<string> {
  if (!configFlag) {
    throw new ConfigurationError(
      "No config provided. Use --config path/to/file.yaml",
    );
  }

  const content = await readFile(configFlag, "utf-8");
  return content;
}
