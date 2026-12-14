import { renderHint } from '@/utils/hint.js';
import type { ClientTargetState } from '../client-targets.js';
import type { StartFailure } from '../daemon-process.js';
import { CONNECT_COMMAND, START_COMMAND, connectedTargets, type Sections } from './sections.js';

/**
 * The rows of a proxy with no state. A failed-start record (read only on a local-folder machine) is one error row naming
 * the start's time, reason and, when the record has one, its log, then the connected clients that need a running proxy
 * (`; set up to use it: <labels>`) when there are any, in place of every other row here.
 */
export function stoppedSections(nothingConnected: boolean, targets: ClientTargetState[] | null, failure: StartFailure | null): Sections {
  // Hook-based connectors start the proxy on their next event; every other connected target needs it running.
  const clients = connectedTargets(targets).filter((target) => !target.readHookInstall);
  const setUp = clients.length > 0 ? `; set up to use it: ${clients.map((c) => c.label).join(', ')}` : '';
  if (failure !== null) {
    return [{
      id: 'daemon',
      status: 'error',
      message: `Proxy failed to start at ${failure.at}: ${failure.reason}${failure.log !== undefined ? `. Log: ${failure.log}` : ''}${setUp}`,
      hint: renderHint({
        reason: 'the local proxy did not come up',
        action: `run: ${START_COMMAND} to try again, or codemie analytics sync uninstall to remove the local analytics`,
      }),
    }];
  }
  if (nothingConnected) {
    return [{
      id: 'daemon',
      status: 'info',
      message: 'Proxy is not running',
      hint: renderHint({ reason: 'nothing is connected to the proxy', command: CONNECT_COMMAND }),
    }];
  }
  const startHint = renderHint({ reason: 'the proxy is stopped', command: START_COMMAND });
  return clients.length > 0
    ? [{
      id: 'daemon',
      status: 'error',
      message: `Proxy is not running${setUp}`,
      hint: startHint,
    }]
    : [{
      id: 'daemon',
      status: 'warn',
      message: 'Proxy is not running; analytics hooks start it on their next event',
      hint: startHint,
    }];
}
