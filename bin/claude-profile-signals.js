// Signal pass-through of the stream relay: children run in their own groups, so the relay is their only source.
const DOUBLE_INTERRUPT_MS = 2000; // the wrapper's window
const BACKSTOP_MS = 30000; // above its 10 s kill, 2 s grace and session end
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

// Signals the whole process group of a child that has not exited yet.
function killGroup(child, signal) {
  if (!child?.process.pid || child.code !== undefined) return;
  try {
    process.kill(-child.process.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/**
 * Forwards signals to the current child of one session. A single SIGINT interrupts it, from the moment it exists,
 * or cancels the launch while there is no child yet; anything else, or a
 * second SIGINT, marks the session as shutting down. SIGQUIT goes to the child's whole group: the wrapper does
 * not handle it, so it would die alone and leave Claude running.
 *
 * @param {{ child?: object, switching: boolean, shutdown?: boolean }} state the session; `shutdown` is set here
 * @returns {{ receive: (signal: string) => void, dispose: () => void }} dispose stops a live child and
 *   removes every listener
 */
export function relaySignals(state) {
  let interruptedAt = -Infinity;
  let timer;
  const receive = (signal) => {
    const shutdown = signal !== 'SIGINT' || Date.now() - interruptedAt < DOUBLE_INTERRUPT_MS;
    if (signal === 'SIGINT') interruptedAt = Date.now();
    const child = state.child;
    if (shutdown) {
      state.shutdown = true;
      timer ??= setTimeout(() => killGroup(state.child, 'SIGKILL'), BACKSTOP_MS).unref();
    } else if (!child) {
      // Nothing runs yet: one interrupt cancels the pending launch, as it ends a plain claude start.
      state.shutdown = true;
      return;
    } else if (state.switching || state.shutdown || child.process.stdin.writableEnded) {
      return;
    }
    if (signal === 'SIGQUIT') killGroup(child, signal);
    else child?.process.kill(signal);
  };
  const atExit = () => killGroup(state.child, 'SIGTERM');
  for (const signal of SIGNALS) process.on(signal, receive);
  process.on('exit', atExit);
  const dispose = () => {
    atExit();
    clearTimeout(timer);
    for (const signal of SIGNALS) process.removeListener(signal, receive);
    process.removeListener('exit', atExit);
  };
  return { receive, dispose };
}
