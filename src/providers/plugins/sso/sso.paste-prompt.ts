/**
 * No-echo paste prompt for headless SSO login.
 *
 * Reads one line from a TTY without echoing it (the pasted value is a credential).
 * Fails fast without a TTY and is bounded by a deadline and an abort signal.
 * Error messages are fixed strings; pasted input is never included.
 */

import { StringDecoder } from 'node:string_decoder';
import { ConfigurationError } from '../../../utils/errors.js';
import { hasInteractiveTerminal, NO_TTY_MESSAGE } from '../../../utils/interactive.js';

export { NO_TTY_MESSAGE };

export interface PasteTokenOptions {
  deadlineMs: number;
  signal?: AbortSignal;
  /** Prompt text written to stdout (default asks for the pasted address/token) */
  message?: string;
}

export const TIMEOUT_MESSAGE = 'Timed out waiting for the pasted login token.';
export const ABORT_MESSAGE = 'Authentication cancelled by user';

/** Largest pasted line accepted. A real token or redirect URL is a few KB at most. */
const MAX_PASTE_LENGTH = 16 * 1024;
const INPUT_CLOSED_MESSAGE = 'Input closed before a login token was pasted.';
const PASTE_TOO_LONG_MESSAGE = 'Pasted input is too long. Copy only the login address and try again.';

/** Fail before touching the terminal: no TTY, or the signal already aborted. */
function assertCanPrompt(signal?: AbortSignal): void {
  if (!hasInteractiveTerminal()) {
    throw new ConfigurationError(NO_TTY_MESSAGE);
  }
  if (signal?.aborted) {
    throw new ConfigurationError(ABORT_MESSAGE);
  }
}

/** Escape sequences (arrow keys, function keys, bracketed-paste markers) are CSI `ESC [ ... final` or SS3 `ESC O x`. */
// eslint-disable-next-line no-control-regex -- matching the ESC byte is the purpose of this pattern
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|O[@-~])/g;
/** An escape sequence cut off at the end of a chunk. Held back and joined with the next chunk. */
// eslint-disable-next-line no-control-regex -- matching the ESC byte is the purpose of this pattern
const INCOMPLETE_ESCAPE_TAIL = /\u001b(?:\[[0-?]*[ -/]*|O)?$/;

/** The state carried between chunks: the paste so far and any unfinished escape sequence. */
interface PasteState {
  buffer: string;
  pendingEscape: string;
}

/**
 * Fold one chunk of terminal input into the paste state. Escape sequences are removed first so
 * an arrow key or bracketed-paste marker does not end up in the token, even when the terminal
 * splits it across two chunks. `outcome` is set when the line ends.
 */
function applyChunk(
  state: PasteState,
  chunk: string
): PasteState & { outcome?: 'abort' | 'submit' | 'too-long' } {
  const joined = state.pendingEscape + chunk;
  const tail = INCOMPLETE_ESCAPE_TAIL.exec(joined);
  const pendingEscape = tail ? tail[0] : '';
  const body = pendingEscape ? joined.slice(0, -pendingEscape.length) : joined;
  let next = state.buffer;
  for (const ch of body.replace(ESCAPE_SEQUENCE, '')) {
    if (ch === '\u0003' || ch === '\u0004') return { buffer: next, pendingEscape, outcome: 'abort' };
    if (ch === '\r' || ch === '\n') return { buffer: next, pendingEscape, outcome: 'submit' };
    if (ch === '\u007f' || ch === '\b') {
      next = next.slice(0, -1);
      continue;
    }
    if (ch < ' ') continue;
    next += ch;
    if (next.length > MAX_PASTE_LENGTH) return { buffer: '', pendingEscape: '', outcome: 'too-long' };
  }
  return { buffer: next, pendingEscape };
}

/**
 * Put the terminal into no-echo mode. Returns a function that restores the previous mode.
 * Runs before the timer and abort listener are registered, so a throw here leaves nothing behind.
 * The stream's encoding is never changed: chunks are decoded here, because Node has no API to
 * unset an encoding once set.
 */
function enterRawMode(): () => void {
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw ?? false;
  stdin.setRawMode(true);
  return () => {
    try {
      stdin.setRawMode(wasRaw);
    } catch {
      // terminal already gone
    }
  };
}

/** Attach the stdin listeners that drive one paste. detachStdin removes them again. */
function attachStdin(
  stdin: NodeJS.ReadStream,
  onData: (chunk: Buffer | string) => void,
  onEnd: () => void
): void {
  stdin.resume();
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdin.on('close', onEnd);
  stdin.on('error', onEnd);
}

function detachStdin(
  stdin: NodeJS.ReadStream,
  onData: (chunk: Buffer | string) => void,
  onEnd: () => void
): void {
  stdin.off('data', onData);
  stdin.off('end', onEnd);
  stdin.off('close', onEnd);
  stdin.off('error', onEnd);
}

/**
 * Read one pasted line from the terminal without echoing it.
 *
 * @throws ConfigurationError with NO_TTY_MESSAGE when stdin or stdout is not a TTY,
 *   with ABORT_MESSAGE when the signal is aborted or the user presses Ctrl+C,
 *   with TIMEOUT_MESSAGE when the deadline passes first, and with a fixed message when the
 *   pasted line exceeds MAX_PASTE_LENGTH.
 */
export async function promptForPastedToken(opts: PasteTokenOptions): Promise<string> {
  assertCanPrompt(opts.signal);
  const stdin = process.stdin;
  const wasStarted = stdin.readableFlowing === true;
  const restore = enterRawMode();

  return new Promise<string>((resolve, reject) => {
    let state: PasteState = { buffer: '', pendingEscape: '' };
    let timer: NodeJS.Timeout | undefined;
    const decoder = new StringDecoder('utf8');

    const finish = (done: () => void): void => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      detachStdin(stdin, onData, onEnd);
      restore();
      // Pause only when this prompt started the stream; a caller already reading keeps it flowing
      if (!wasStarted) stdin.pause();
      process.stdout.write('\n');
      done();
    };

    const onAbort = (): void => finish(() => reject(new ConfigurationError(ABORT_MESSAGE)));

    // Closed or failed stdin would otherwise leave the user waiting until the deadline
    const onEnd = (): void => finish(() => reject(new ConfigurationError(INPUT_CLOSED_MESSAGE)));

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const step = applyChunk(state, text);
      state = { buffer: step.buffer, pendingEscape: step.pendingEscape };
      if (step.outcome === 'abort') return finish(() => reject(new ConfigurationError(ABORT_MESSAGE)));
      if (step.outcome === 'too-long') return finish(() => reject(new ConfigurationError(PASTE_TOO_LONG_MESSAGE)));
      if (step.outcome === 'submit') return finish(() => resolve(state.buffer));
    };

    timer = setTimeout(
      () => finish(() => reject(new ConfigurationError(TIMEOUT_MESSAGE))),
      Math.max(0, opts.deadlineMs)
    );
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    process.stdout.write(opts.message ?? 'Paste the address from your browser (input is hidden): ');
    attachStdin(stdin, onData, onEnd);
  });
}
