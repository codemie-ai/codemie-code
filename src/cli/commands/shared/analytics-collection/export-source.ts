/**
 * The export source of the analytics folder: the OTLP files of `~/.codemie/analytics/sessions` beside the JSON report.
 * The local collection delivers it; a backend machine with an old folder delivers it too.
 */
import { OtlpFolderSource } from '../../analytics/sync/otlp-file-builder.js';
import { ReportSource } from '../../analytics/sync/report-builder.js';
import { errorMessage } from '../../analytics/sync/redact.js';
import type { ExportSource, SyncFiles, SyncReport } from '../../analytics/sync/types.js';

/**
 * The files of a run of the analytics folder's delivery, in either mode: the OTLP files of the analytics folder first, the JSON report last, both built
 * for the run's input; `null` when neither has anything. A build that throws holds the other's files back only when
 * those are none:
 * - the folder throws, a report is built — the report alone, with a warning that names the failure and keeps the
 *   run's marker; no report — the folder's error is the run's;
 * - the report throws, the folder built some file — the folder's files alone, the folder's `warning` and then the
 *   same kind of warning; the folder built nothing, or threw too — the report's error is the run's;
 * - neither throws — the folder's files and the report.
 * Every answer carries the folder's `warning` and `leftOut`; with nothing to deliver and either of them set the answer
 * is an empty list that carries them, not `null`. The one run where they are not seen: the folder built no file and
 * the report throws — the report's error is the run's.
 */
export class FolderReportSource implements ExportSource {
  constructor(
    private readonly folder: ExportSource = new OtlpFolderSource(),
    private readonly report: ExportSource = new ReportSource()
  ) {}

  async build(input: Parameters<ExportSource['build']>[0]): Promise<SyncFiles | null> {
    let folderFiles: SyncFiles = [];
    let folderError: unknown;
    try {
      folderFiles = (await this.folder.build(input)) ?? [];
    } catch (err) {
      folderError = err;
    }
    const leftOut = folderFiles.leftOut === undefined ? {} : { leftOut: folderFiles.leftOut };
    const folderWarning = folderFiles.warning === undefined ? {} : { warning: folderFiles.warning };
    let reportFiles: SyncReport[] = [];
    try {
      reportFiles = (await this.report.build(input)) ?? [];
    } catch (err) {
      if (folderError !== undefined || folderFiles.length === 0) throw err;
      const reportWarning = `JSON report not built, the marker stays and the next run tries it again: ${errorMessage(err)}`;
      return Object.assign([...folderFiles], {
        warning: [folderFiles.warning, reportWarning].filter((part) => part !== undefined).join('; '),
        ...leftOut,
      });
    }
    if (folderError !== undefined) {
      if (reportFiles.length === 0) throw folderError;
      return Object.assign([...reportFiles], {
        warning: `OTLP files not built, the marker stays and the next run tries them again: ${errorMessage(folderError)}`,
      });
    }
    const files = [...folderFiles, ...reportFiles];
    if (files.length === 0 && folderFiles.leftOut === undefined && folderFiles.warning === undefined) return null;
    return Object.assign(files, folderWarning, leftOut);
  }
}
