/**
 * The proxy diagnosis of a machine with a CodeMie backend: the `proxy` commands as remedies, the sign-in and delivery
 * sections, every display group, and the daemon described by its profile.
 */
import { renderHint } from '@/utils/hint.js';
import { readDaemonStatus, type DaemonState } from '../daemon-manager.js';
import { checkProxyHealth } from '../health-check.js';
import { collectDeliveryHealth, type DeliveryHealth } from '../delivery-health.js';
import { RELATED } from '@/cli/related-commands.js';
import { CLAUDE_OTLP_FLAG, COPILOT_OTLP_FLAG } from '../flag-list.js';
import { resumeNote } from '../analytics-hints.js';
import { deliverySections } from './delivery-sections.js';
import { PROXY_DOCTOR_GROUPS } from './groups.js';
import type { DoctorPlan, DoctorRemedies } from './plan.js';
import type { Sections } from './sections.js';
import { analyticsProjectFindings } from '../analytics-project-report.js';
import { projectSessionLines, renderSessionLines } from '../session-lines.js';

const connect = (flags?: string): string => (flags ? `codemie proxy connect ${flags}` : 'codemie proxy connect');

export const BACKEND_REMEDIES: DoctorRemedies = {
  connect,
  disconnect: (flags: string) => `codemie proxy disconnect ${flags}`,
  connectAnalytics: `${connect(CLAUDE_OTLP_FLAG)} (or ${COPILOT_OTLP_FLAG})`,
  start: 'codemie proxy start',
  restart: 'codemie proxy restart',
  reconnect: 'reconnect',
  resumeNote,
};

/** Delivery health of the running daemon, or `null` when it is stopped. */
async function collectStatusDelivery(): Promise<DeliveryHealth | null> {
  const { running, state } = await readDaemonStatus();
  if (!running || !state) {
    return null;
  }
  const health = await checkProxyHealth({ port: state.port, gatewayKey: state.gatewayKey, expectedPid: state.pid });
  return collectDeliveryHealth(state, health.analytics);
}

/**
 * The background destination (stored, not saved yet, or none) and what waits for it — sessions held for a login or for
 * consent, a running older daemon — as doctor sections, each fix as the section's hint.
 */
async function analyticsProjectSections(): Promise<Sections> {
  return (await analyticsProjectFindings()).map(({ level, message, fix }) => ({
    id: 'analytics-project',
    status: level === 'ok' ? 'ok' : 'warn',
    message,
    ...(fix ? { hint: renderHint(fix) } : {}),
  }));
}

/** Every session the queue still holds, one `sessions` line each, with the doctor-only details. Never rejects. */
async function sessionSections(): Promise<Sections> {
  const report = await projectSessionLines();
  return renderSessionLines(report, { doctor: true }).map((message) => ({ id: 'sessions' as const, status: 'info' as const, message }));
}

const NEXT_STEP_OUTCOME: Record<'stop' | 'status', { path: string; outcome?: string }> = {
  stop: { path: 'proxy stop' },
  status: { path: 'proxy status', outcome: 'stopped' },
};

export const backendDoctorPlan: DoctorPlan = {
  remedies: BACKEND_REMEDIES,
  // Loaded on use: the composition's module reads the health-check timeouts on load.
  authSections: async (state, reply, authProbe) =>
    (await import('./compose.js')).authSections(state, reply, authProbe, BACKEND_REMEDIES),
  deliverySections: (state, reply) => deliverySections(state, reply, () => backendDoctorPlan.sessionLines()),
  // `proxy status` prints the `analytics-project` sections only, so the session lines stay in the doctor
  extraSections: async () => [...(await analyticsProjectSections()), ...(await sessionSections())],
  analyticsProjectSections,
  groups: PROXY_DOCTOR_GROUPS,
  daemonLabel: (state: DaemonState) => `profile ${state.profile}`,
  nextSteps: (command) => {
    const { path, outcome } = NEXT_STEP_OUTCOME[command];
    const next = RELATED[path]?.next;
    const step = (outcome !== undefined ? next?.byOutcome?.[outcome] : undefined) ?? next?.default;
    return step ? [step] : [];
  },
  authProbe: (requested) => requested,
  statusLines: (state) => [
    `  Client keys: ${state.gatewayKey}.<client> — written by ${BACKEND_REMEDIES.connect()}`,
    `  Profile: ${state.profile}`,
  ],
  deliveryHealth: async ({ json }) =>
    json
      ? { json: await collectStatusDelivery(), lines: [] }
      : { lines: [renderHint({ reason: 'Delivery health', command: 'codemie proxy doctor' })] },
  sessionLines: projectSessionLines,
  noProfileRow: () => ({
    status: 'error',
    message: 'No configuration found',
    hint: renderHint({ reason: 'Not configured', command: 'codemie setup' }),
  }),
};
