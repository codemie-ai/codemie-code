/**
 * The system-proxy dispatcher for a process that rarely fetches anything but a loopback address (a hook).
 *
 * `installSystemProxyDispatcher()` needs the `undici` package (a third of a megabyte of code to load and run before the
 * first request); `codemie hook` runs on every agent tool call and talks to the local daemon on loopback, which the
 * dispatcher always sends direct. So `fetch` is wrapped instead: a plain-http loopback request goes straight to Node's own
 * `fetch`, and the first request to anywhere else installs the dispatcher (and removes the wrapper) before it runs.
 */

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/** Whether `input` is a plain-http request to a loopback host: the system-proxy dispatcher sends those direct, with no TLS option to apply. */
function isPlainLoopback(input: Parameters<typeof fetch>[0]): boolean {
  try {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

let installed = false;

/** Installs the system-proxy dispatcher on the first `fetch` that is not a plain-http loopback request; once per process. */
export function installSystemProxyDispatcherLazily(): void {
  if (installed) return;
  installed = true;
  const nativeFetch = globalThis.fetch;
  const lazyFetch: typeof fetch = async (input, init) => {
    if (!isPlainLoopback(input)) {
      globalThis.fetch = nativeFetch;
      const { installSystemProxyDispatcher } = await import('./system-proxy-dispatcher.js');
      installSystemProxyDispatcher();
    }
    return nativeFetch(input, init);
  };
  globalThis.fetch = lazyFetch;
}
