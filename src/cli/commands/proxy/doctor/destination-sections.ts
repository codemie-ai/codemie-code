/**
 * The doctor findings of the machine's background destination: on a machine whose destination is the local folder,
 * its collection's own rows and session lines under the section id `local`; else the analytics-project findings and
 * the session lines.
 */
import { localHint } from '@/cli/commands/shared/analytics-collection/local-hint.js';
import { backgroundCollection } from '@/cli/commands/shared/analytics-collection/resolve.js';
import type { AnalyticsCollection } from '@/cli/commands/shared/analytics-collection/types.js';
import { analyticsProjectSections, printAnalyticsProjectSections } from '../analytics-project-report.js';
import { projectSessionLines, renderSessionLines } from '../session-lines.js';
import { errorText, guarded, type Sections } from './sections.js';

export type LocalDoctor = Required<Pick<AnalyticsCollection, 'doctorSections' | 'sessionLines'>>;

/** The machine's collection when it has its own doctor rows and session lines; else none. */
export async function localDoctorOf(): Promise<LocalDoctor | null> {
  const { doctorSections, sessionLines } = await backgroundCollection();
  return doctorSections && sessionLines ? { doctorSections, sessionLines } : null;
}

/** The local collection's rows and session lines as `local` sections. */
async function localSections(local: LocalDoctor): Promise<Sections> {
  const rows = (await local.doctorSections()).flatMap((section) => section.rows);
  return [
    ...rows.map(({ status, message, hint }) => ({ id: 'local' as const, status, message, ...(hint !== undefined && { hint }) })),
    ...(await local.sessionLines()).map((message) => ({ id: 'local' as const, status: 'info' as const, message })),
  ];
}

/** The local doctor, or none; a collection that cannot be resolved is an error section and the backend's report. */
export async function guardedLocal(sections: Sections): Promise<LocalDoctor | null> {
  try {
    return await localDoctorOf();
  } catch (error) {
    sections.push({ id: 'local', status: 'error', message: `The background destination could not be read: ${errorText(error)}` });
    return null;
  }
}

/** The `local` sections of the local doctor; a failure is one error section. */
export function localFindings(local: LocalDoctor): Promise<Sections> {
  return guarded('local', 'Local analytics', () => localSections(local));
}

/** Every session the queue still holds, one `sessions` line each, with the doctor-only details. Never rejects. */
async function sessionSections(): Promise<Sections> {
  const report = await projectSessionLines();
  return renderSessionLines(report, { doctor: true }).map((message) => ({ id: 'sessions' as const, status: 'info' as const, message }));
}

/** The findings of the destination: the local doctor's sections, else the analytics project's and the session lines. */
export async function destinationFindings(local: LocalDoctor | null): Promise<Sections> {
  return local ? localFindings(local) : [...(await analyticsProjectSections()), ...(await sessionSections())];
}

/** The hints of a local-folder machine: every `proxy connect` step names the lead's install line instead. */
export function withLocalHints(sections: Sections): Sections {
  return sections.map((section) => (section.hint === undefined ? section : { ...section, hint: localHint(section.hint) }));
}

/** Prints the local doctor's `local` sections; `false`, nothing printed, on a machine with no local doctor. */
export async function printLocalFindings(indent: string): Promise<boolean> {
  const local = await localDoctorOf();
  if (!local) return false;
  printAnalyticsProjectSections(await localFindings(local), indent, 'local');
  return true;
}

/**
 * Prints the `local` sections of a composition already run, on a machine whose collection has its own doctor rows;
 * `false`, nothing printed, on any other.
 */
export async function printLocalSections(sections: Sections, indent: string): Promise<boolean> {
  if (!(await backgroundCollection()).doctorSections) return false;
  printAnalyticsProjectSections(sections, indent, 'local');
  return true;
}
