/**
 * Name of the proxy daemon's state file in the CodeMie home folder. Shared by the daemon manager (CLI
 * layer), which writes it, and by the pruning of version folders (utils), which must not import that layer.
 */
export const PROXY_DAEMON_STATE_FILE = 'proxy-daemon.json';
