/**
 * Analytics aggregator - processes raw session data into hierarchical analytics
 * Uses core MetricDelta type from src/metrics/types.ts
 */

import type {
  SessionAnalytics,
  BranchAnalytics,
  ProjectAnalytics,
  RootAnalytics,
  ModelStats,
  ToolStats,
  LanguageStats,
  FileOperationSummary,
  NamedInvocationStats,
} from './types.js';
import type { MetricDelta } from '../../../agents/core/metrics/types.js';
import type { RawSessionData } from './data-loader.js';
import { normalizeModelName } from '@/utils/model-normalizer.js';

import { UNKNOWN_LABEL } from '@/utils/unknown-label.js';

/** Label used when a session has no project or branch. */
export { UNKNOWN_LABEL };

/**
 * Aggregates raw session data into hierarchical analytics
 */
/** A delta counts as a turn unless a processor explicitly marked it as non-turn supplement activity. */
function countTurns(deltas: MetricDelta[]): number {
  return deltas.filter((d) => d.isTurn !== false).length;
}

export class AnalyticsAggregator {
  private static shouldNormalizeModels = true;

  /**
   * Process raw sessions into root analytics
   */
  static aggregate(
    rawSessions: RawSessionData[],
    normalizeModels = true,
    keepSessionIds?: Set<string>
  ): RootAnalytics {
    this.shouldNormalizeModels = normalizeModels;

    // An analytics "session" is one that did measurable work. Sessions that were started but
    // recorded no deltas (no turns/tools/files) are noise — exclude them up front so they never
    // inflate the headline count or add an empty branch bucket. EXCEPTION: a zero-delta session
    // that still carries cost (its metrics file is empty but a correlated agent log has real
    // token usage) did real work — keepSessionIds lets the caller retain those so their cost is
    // not silently dropped from the report.
    const activeSessions = rawSessions.filter(
      raw => (raw.deltas && raw.deltas.length > 0) || keepSessionIds?.has(raw.sessionId)
    );

    // Build session analytics first
    const sessions = activeSessions
      .map(raw => this.buildSessionAnalytics(raw))
      .filter((s): s is SessionAnalytics => s !== null);

    // Group deltas by project → branch across ALL sessions, tracking which sessions
    // contributed to each branch. We key the contributing set on the session's own id
    // (the same id buildSessionAnalytics produces) rather than delta.sessionId so the
    // branch → session join is reliable.
    const projectBranchDeltas = new Map<string, Map<string, MetricDelta[]>>();
    const projectBranchSessions = new Map<string, Map<string, Set<string>>>();

    const ensureBranch = (projectPath: string, branchName: string): void => {
      if (!projectBranchDeltas.has(projectPath)) {
        projectBranchDeltas.set(projectPath, new Map());
        projectBranchSessions.set(projectPath, new Map());
      }
      const branchMap = projectBranchDeltas.get(projectPath)!;
      const sessionMap = projectBranchSessions.get(projectPath)!;
      if (!branchMap.has(branchName)) {
        branchMap.set(branchName, []);
        sessionMap.set(branchName, new Set());
      }
    };

    // Collect all deltas grouped by project and branch
    for (const raw of activeSessions) {
      if (!raw.startEvent) continue;
      const projectPath = raw.startEvent.data.workingDirectory || UNKNOWN_LABEL;

      // A kept-but-deltaless session (zero metrics, real cost) still needs a home so it is
      // counted and its cost surfaces. It has no branch, so it sits under Unknown.
      if (raw.deltas.length === 0) {
        ensureBranch(projectPath, UNKNOWN_LABEL);
        projectBranchSessions.get(projectPath)!.get(UNKNOWN_LABEL)!.add(raw.sessionId);
        continue;
      }

      // Group deltas from this session by branch
      for (const delta of raw.deltas) {
        const branchName = delta.gitBranch || UNKNOWN_LABEL;
        ensureBranch(projectPath, branchName);
        projectBranchDeltas.get(projectPath)!.get(branchName)!.push(delta);
        projectBranchSessions.get(projectPath)!.get(branchName)!.add(raw.sessionId);
      }
    }

    // Build project → branch hierarchy from aggregated deltas
    const projectsMap = new Map<string, ProjectAnalytics>();

    for (const [projectPath, branchMap] of projectBranchDeltas) {
      // Get or create project
      if (!projectsMap.has(projectPath)) {
        projectsMap.set(projectPath, {
          projectPath,
          branches: [],
          totalSessions: 0,
          totalDuration: 0,
          totalTurns: 0,
          totalFileOperations: 0,
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
          totalLinesModified: 0,
          netLinesChanged: 0,
          totalToolCalls: 0,
          successfulToolCalls: 0,
          failedToolCalls: 0,
          toolSuccessRate: 0,
          models: [],
          tools: [],
          languages: [],
          formats: []
        });
      }

      const project = projectsMap.get(projectPath)!;

      const sessionMap = projectBranchSessions.get(projectPath)!;

      // Create branch analytics from aggregated deltas
      for (const [branchName, deltas] of branchMap) {
        // Only the sessions that actually contributed to THIS branch — not every session
        // in the project. (Filtering by project alone put every session under every branch,
        // collapsing the whole project onto branch[0] downstream.)
        const branchSessionIds = sessionMap.get(branchName)!;
        const contributingSessions = sessions.filter(session =>
          session.workingDirectory === projectPath && branchSessionIds.has(session.sessionId)
        );

        const branch: BranchAnalytics = {
          branchName,
          sessions: contributingSessions, // Sessions that contributed to this branch
          totalSessions: branchSessionIds.size, // Count unique sessions on this branch
          totalDuration: 0, // Will be calculated from sessions
          totalTurns: countTurns(deltas),
          totalFileOperations: 0,
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
          totalLinesModified: 0,
          netLinesChanged: 0,
          totalToolCalls: 0,
          successfulToolCalls: 0,
          failedToolCalls: 0,
          toolSuccessRate: 0,
          models: [],
          tools: [],
          languages: [],
          formats: []
        };

        // Aggregate branch metrics from deltas
        this.aggregateBranchFromDeltas(branch, deltas);

        project.branches.push(branch);
      }
    }

    // Aggregate project stats from branches
    for (const project of projectsMap.values()) {
      this.aggregateProject(project);
    }

    // Build root analytics
    const projects = Array.from(projectsMap.values());
    const root: RootAnalytics = {
      projects,
      totalSessions: 0,
      totalDuration: 0,
      totalTurns: 0,
      totalFileOperations: 0,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      totalLinesModified: 0,
      netLinesChanged: 0,
      totalToolCalls: 0,
      successfulToolCalls: 0,
      failedToolCalls: 0,
      toolSuccessRate: 0,
      models: [],
      tools: [],
      languages: [],
      formats: []
    };

    this.aggregateRoot(root);

    return root;
  }

  /**
   * Build session analytics from raw records (using MetricDelta)
   */
  private static buildSessionAnalytics(raw: RawSessionData): SessionAnalytics | null {
    const startEvent = raw.startEvent;
    const endEvent = raw.endEvent;
    const deltas = raw.deltas;

    if (!startEvent) {
      return null;
    }

    // Dominant branch: where this session did the most work. Used as the single branch
    // label on the flat report record so multi-branch sessions are attributed to the
    // branch they actually worked on (not whichever one iterates first downstream).
    const branchCounts = new Map<string, number>();
    let primaryBranch = UNKNOWN_LABEL;
    let primaryBranchN = 0;
    for (const delta of deltas) {
      const b = delta.gitBranch || UNKNOWN_LABEL;
      const n = (branchCounts.get(b) ?? 0) + 1;
      branchCounts.set(b, n);
      if (n > primaryBranchN) {
        primaryBranchN = n;
        primaryBranch = b;
      }
    }

    // Build model distribution from MetricDelta.models
    const modelCounts = new Map<string, number>();
    for (const delta of deltas) {
      if (delta.models) {
        for (const model of delta.models) {
          const modelName = this.shouldNormalizeModels ? normalizeModelName(model) : model;
          modelCounts.set(modelName, (modelCounts.get(modelName) || 0) + 1);
        }
      }
    }
    const totalModelCalls = Array.from(modelCounts.values()).reduce((sum, count) => sum + count, 0);
    const models: ModelStats[] = Array.from(modelCounts.entries())
      .map(([model, calls]) => ({
        model,
        calls,
        percentage: totalModelCalls > 0 ? (calls / totalModelCalls) * 100 : 0
      }))
      .sort((a, b) => b.calls - a.calls);

    // Build tool usage stats from MetricDelta.toolStatus
    const toolCounts = new Map<string, { success: number; failure: number }>();
    for (const delta of deltas) {
      if (delta.toolStatus) {
        for (const [toolName, status] of Object.entries(delta.toolStatus)) {
          if (!toolCounts.has(toolName)) {
            toolCounts.set(toolName, { success: 0, failure: 0 });
          }
          const counts = toolCounts.get(toolName)!;
          counts.success += status.success;
          counts.failure += status.failure;
        }
      }
    }

    const tools: ToolStats[] = Array.from(toolCounts.entries())
      .map(([toolName, counts]) => {
        const total = counts.success + counts.failure;
        return {
          toolName,
          totalCalls: total,
          successCount: counts.success,
          failureCount: counts.failure,
          successRate: total > 0 ? (counts.success / total) * 100 : 0
        };
      })
      .sort((a, b) => b.totalCalls - a.totalCalls);

    // Build file operation summaries from MetricDelta.fileOperations
    const fileOps = new Map<string, FileOperationSummary>();
    // Change-metric breakdown: distinct paths by op type (reads/glob/grep excluded).
    const writtenPaths = new Set<string>();
    const editedPaths = new Set<string>();
    const changedPaths = new Set<string>();
    for (const delta of deltas) {
      if (delta.fileOperations) {
        for (const fileOp of delta.fileOperations) {
          if (!fileOp.path) continue;

          if (fileOp.type === 'write') {
            writtenPaths.add(fileOp.path);
            changedPaths.add(fileOp.path);
          } else if (fileOp.type === 'edit') {
            editedPaths.add(fileOp.path);
            changedPaths.add(fileOp.path);
          }

          if (!fileOps.has(fileOp.path)) {
            fileOps.set(fileOp.path, {
              filePath: fileOp.path,
              operationCount: 0,
              linesAdded: 0,
              linesRemoved: 0,
              linesModified: 0,
              netLinesChanged: 0
            });
          }

          const summary = fileOps.get(fileOp.path)!;
          summary.operationCount++;
          summary.linesAdded += fileOp.linesAdded || 0;
          summary.linesRemoved += fileOp.linesRemoved || 0;
          summary.linesModified += fileOp.linesModified || 0;
          summary.netLinesChanged += (fileOp.linesAdded || 0) - (fileOp.linesRemoved || 0);
        }
      }
    }

    // Build language stats from FileOperation.language
    const languageCounts = new Map<string, { created: number; modified: number; lines: number }>();
    const totalLines = Array.from(fileOps.values()).reduce((sum, f) => sum + f.linesAdded, 0) || 1;

    for (const delta of deltas) {
      if (delta.fileOperations) {
        for (const fileOp of delta.fileOperations) {
          if (!fileOp.language) continue;

          const lang = fileOp.language;
          if (!languageCounts.has(lang)) {
            languageCounts.set(lang, { created: 0, modified: 0, lines: 0 });
          }

          const counts = languageCounts.get(lang)!;
          if (fileOp.type === 'write') {
            counts.created++;
          } else if (fileOp.type === 'edit') {
            counts.modified++;
          }
          counts.lines += fileOp.linesAdded || 0;
        }
      }
    }

    const languages: LanguageStats[] = Array.from(languageCounts.entries())
      .map(([language, counts]) => ({
        language,
        filesCreated: counts.created,
        filesModified: counts.modified,
        linesAdded: counts.lines,
        linesRemoved: 0,
        percentage: totalLines > 0 ? (counts.lines / totalLines) * 100 : 0
      }))
      .sort((a, b) => b.linesAdded - a.linesAdded);

    // Build format stats from FileOperation.format
    const formatCounts = new Map<string, { created: number; modified: number; lines: number }>();

    for (const delta of deltas) {
      if (delta.fileOperations) {
        for (const fileOp of delta.fileOperations) {
          if (!fileOp.format) continue;

          const fmt = fileOp.format;
          if (!formatCounts.has(fmt)) {
            formatCounts.set(fmt, { created: 0, modified: 0, lines: 0 });
          }

          const counts = formatCounts.get(fmt)!;
          if (fileOp.type === 'write') {
            counts.created++;
          } else if (fileOp.type === 'edit') {
            counts.modified++;
          }
          counts.lines += fileOp.linesAdded || 0;
        }
      }
    }

    const formats: LanguageStats[] = Array.from(formatCounts.entries())
      .map(([language, counts]) => ({
        language,
        filesCreated: counts.created,
        filesModified: counts.modified,
        linesAdded: counts.lines,
        linesRemoved: 0,
        percentage: totalLines > 0 ? (counts.lines / totalLines) * 100 : 0
      }))
      .sort((a, b) => b.linesAdded - a.linesAdded);

    // Calculate aggregated stats
    const fileOpsArray = Array.from(fileOps.values());
    const totalFileOperations = fileOpsArray.length;
    const totalLinesAdded = fileOpsArray.reduce((sum, f) => sum + f.linesAdded, 0);
    const totalLinesRemoved = fileOpsArray.reduce((sum, f) => sum + f.linesRemoved, 0);
    const totalLinesModified = fileOpsArray.reduce((sum, f) => sum + f.linesModified, 0);
    const netLinesChanged = totalLinesAdded - totalLinesRemoved;

    const totalToolCalls = tools.reduce((sum, t) => sum + t.totalCalls, 0);
    const successfulToolCalls = tools.reduce((sum, t) => sum + t.successCount, 0);
    const failedToolCalls = tools.reduce((sum, t) => sum + t.failureCount, 0);
    const toolSuccessRate = totalToolCalls > 0 ? (successfulToolCalls / totalToolCalls) * 100 : 0;

    // When the session has no end event (never marked completed), fall back to the timestamp
    // of its last recorded activity — NOT Date.now(), which would inflate duration to the time
    // since the session started (weeks/months for stale, never-completed sessions).
    const deltaTimestamps = deltas
      .map(d => (typeof d.timestamp === 'number' ? d.timestamp : Date.parse(String(d.timestamp))))
      .filter((t): t is number => Number.isFinite(t));
    const lastActivity = deltaTimestamps.length ? Math.max(...deltaTimestamps) : startEvent.data.startTime;
    const endTime = endEvent?.data.endTime ?? lastActivity;
    const duration = endEvent?.data.duration ?? Math.max(0, endTime - startEvent.data.startTime);

    return {
      sessionId: raw.sessionId,
      agentName: startEvent.agentName,
      provider: startEvent.data.provider,
      workingDirectory: startEvent.data.workingDirectory,
      title: this.deriveTitle(deltas),
      primaryBranch,
      startTime: startEvent.data.startTime,
      endTime,
      duration,
      totalTurns: countTurns(deltas),
      totalFileOperations,
      totalLinesAdded,
      totalLinesRemoved,
      totalLinesModified,
      netLinesChanged,
      filesChanged: changedPaths.size,
      filesWritten: writtenPaths.size,
      filesEdited: editedPaths.size,
      totalToolCalls,
      successfulToolCalls,
      failedToolCalls,
      toolSuccessRate,
      models,
      tools,
      files: fileOpsArray,
      languages,
      formats,
      skillInvocations: this.aggregateNamedInvocations(deltas, 'skillInvocations'),
      agentInvocations: this.aggregateNamedInvocations(deltas, 'agentInvocations'),
      commandInvocations: this.aggregateNamedInvocations(deltas, 'commandInvocations'),
      agentSessionFile: raw.agentSessionFile,
    };
  }

  /**
   * Aggregate branch statistics directly from deltas
   * Used for branch-level aggregation across all sessions
   */
  private static aggregateBranchFromDeltas(branch: BranchAnalytics, deltas: MetricDelta[]): void {
    // Calculate duration from contributing sessions
    branch.totalDuration = branch.sessions.reduce((sum, s) => sum + s.duration, 0);

    // File operations and line counts
    const fileOps = new Map<string, { linesAdded: number; linesRemoved: number; linesModified: number }>();

    for (const delta of deltas) {
      if (delta.fileOperations) {
        for (const op of delta.fileOperations) {
          if (op.path) {
            const existing = fileOps.get(op.path) || { linesAdded: 0, linesRemoved: 0, linesModified: 0 };
            existing.linesAdded += op.linesAdded || 0;
            existing.linesRemoved += op.linesRemoved || 0;
            existing.linesModified += op.linesModified || 0;
            fileOps.set(op.path, existing);
          }
        }
      }
    }

    const fileOpsArray = Array.from(fileOps.values());
    branch.totalFileOperations = fileOpsArray.length;
    branch.totalLinesAdded = fileOpsArray.reduce((sum, f) => sum + f.linesAdded, 0);
    branch.totalLinesRemoved = fileOpsArray.reduce((sum, f) => sum + f.linesRemoved, 0);
    branch.totalLinesModified = fileOpsArray.reduce((sum, f) => sum + f.linesModified, 0);
    branch.netLinesChanged = branch.totalLinesAdded - branch.totalLinesRemoved;

    // Tool calls
    let totalToolCalls = 0;
    let successfulToolCalls = 0;
    let failedToolCalls = 0;

    for (const delta of deltas) {
      if (delta.tools) {
        for (const count of Object.values(delta.tools)) {
          totalToolCalls += count;
        }
      }
      if (delta.toolStatus) {
        for (const status of Object.values(delta.toolStatus)) {
          successfulToolCalls += status.success || 0;
          failedToolCalls += status.failure || 0;
        }
      }
    }

    branch.totalToolCalls = totalToolCalls;
    branch.successfulToolCalls = successfulToolCalls;
    branch.failedToolCalls = failedToolCalls;
    branch.toolSuccessRate = totalToolCalls > 0 ? (successfulToolCalls / totalToolCalls) * 100 : 0;

    // Models - aggregate from deltas
    const modelCounts = new Map<string, number>();
    for (const delta of deltas) {
      if (delta.models) {
        for (const model of delta.models) {
          const normalizedModel = this.shouldNormalizeModels ? normalizeModelName(model) : model;
          modelCounts.set(normalizedModel, (modelCounts.get(normalizedModel) || 0) + 1);
        }
      }
    }
    const totalModelCalls = Array.from(modelCounts.values()).reduce((sum, count) => sum + count, 0);
    branch.models = Array.from(modelCounts.entries()).map(([model, count]) => ({
      model,
      calls: count,
      percentage: totalModelCalls > 0 ? (count / totalModelCalls) * 100 : 0
    })).sort((a, b) => b.calls - a.calls);

    // Tools - aggregate from deltas
    const toolCounts = new Map<string, { total: number; success: number; failure: number }>();
    for (const delta of deltas) {
      if (delta.tools) {
        for (const [toolName, count] of Object.entries(delta.tools)) {
          const existing = toolCounts.get(toolName) || { total: 0, success: 0, failure: 0 };
          existing.total += count;
          toolCounts.set(toolName, existing);
        }
      }
      if (delta.toolStatus) {
        for (const [toolName, status] of Object.entries(delta.toolStatus)) {
          const existing = toolCounts.get(toolName) || { total: 0, success: 0, failure: 0 };
          existing.success += status.success || 0;
          existing.failure += status.failure || 0;
          toolCounts.set(toolName, existing);
        }
      }
    }
    branch.tools = Array.from(toolCounts.entries()).map(([toolName, counts]) => ({
      toolName,
      totalCalls: counts.total,
      successCount: counts.success,
      failureCount: counts.failure,
      successRate: counts.total > 0 ? (counts.success / counts.total) * 100 : 0
    })).sort((a, b) => b.totalCalls - a.totalCalls);

    // Languages and formats - aggregate from file operations
    const languageCounts = new Map<string, {
      filesCreated: Set<string>;
      filesModified: Set<string>;
      linesAdded: number;
      linesRemoved: number;
    }>();
    const formatCounts = new Map<string, {
      filesCreated: Set<string>;
      filesModified: Set<string>;
      linesAdded: number;
      linesRemoved: number;
    }>();

    // Track file operations per language/format
    for (const delta of deltas) {
      if (delta.fileOperations) {
        for (const op of delta.fileOperations) {
          if (op.language) {
            const existing = languageCounts.get(op.language) || {
              filesCreated: new Set(),
              filesModified: new Set(),
              linesAdded: 0,
              linesRemoved: 0
            };

            if (op.type === 'write' && op.path) {
              existing.filesCreated.add(op.path);
            } else if (op.type === 'edit' && op.path) {
              existing.filesModified.add(op.path);
            }

            existing.linesAdded += op.linesAdded || 0;
            existing.linesRemoved += op.linesRemoved || 0;
            languageCounts.set(op.language, existing);
          }

          if (op.format) {
            const existing = formatCounts.get(op.format) || {
              filesCreated: new Set(),
              filesModified: new Set(),
              linesAdded: 0,
              linesRemoved: 0
            };

            if (op.type === 'write' && op.path) {
              existing.filesCreated.add(op.path);
            } else if (op.type === 'edit' && op.path) {
              existing.filesModified.add(op.path);
            }

            existing.linesAdded += op.linesAdded || 0;
            existing.linesRemoved += op.linesRemoved || 0;
            formatCounts.set(op.format, existing);
          }
        }
      }
    }

    const totalLinesForLang = Array.from(languageCounts.values()).reduce((sum, l) => sum + l.linesAdded, 0);
    branch.languages = Array.from(languageCounts.entries()).map(([language, data]) => ({
      language,
      filesCreated: data.filesCreated.size,
      filesModified: data.filesModified.size,
      linesAdded: data.linesAdded,
      linesRemoved: data.linesRemoved,
      percentage: totalLinesForLang > 0 ? (data.linesAdded / totalLinesForLang) * 100 : 0
    })).sort((a, b) => b.linesAdded - a.linesAdded);

    const totalLinesForFormat = Array.from(formatCounts.values()).reduce((sum, l) => sum + l.linesAdded, 0);
    branch.formats = Array.from(formatCounts.entries()).map(([format, data]) => ({
      language: format,
      filesCreated: data.filesCreated.size,
      filesModified: data.filesModified.size,
      linesAdded: data.linesAdded,
      linesRemoved: data.linesRemoved,
      percentage: totalLinesForFormat > 0 ? (data.linesAdded / totalLinesForFormat) * 100 : 0
    })).sort((a, b) => b.linesAdded - a.linesAdded);
  }

  /**
   * Aggregate branch statistics from sessions (legacy method, no longer used)
   */
  private static aggregateBranch(branch: BranchAnalytics): void {
    branch.totalSessions = branch.sessions.length;
    branch.totalDuration = branch.sessions.reduce((sum, s) => sum + s.duration, 0);
    branch.totalTurns = branch.sessions.reduce((sum, s) => sum + s.totalTurns, 0);
    branch.totalFileOperations = branch.sessions.reduce((sum, s) => sum + s.totalFileOperations, 0);
    branch.totalLinesAdded = branch.sessions.reduce((sum, s) => sum + s.totalLinesAdded, 0);
    branch.totalLinesRemoved = branch.sessions.reduce((sum, s) => sum + s.totalLinesRemoved, 0);
    branch.totalLinesModified = branch.sessions.reduce((sum, s) => sum + s.totalLinesModified, 0);
    branch.netLinesChanged = branch.sessions.reduce((sum, s) => sum + s.netLinesChanged, 0);
    branch.totalToolCalls = branch.sessions.reduce((sum, s) => sum + s.totalToolCalls, 0);
    branch.successfulToolCalls = branch.sessions.reduce((sum, s) => sum + s.successfulToolCalls, 0);
    branch.failedToolCalls = branch.sessions.reduce((sum, s) => sum + s.failedToolCalls, 0);
    branch.toolSuccessRate = branch.totalToolCalls > 0 ? (branch.successfulToolCalls / branch.totalToolCalls) * 100 : 0;

    // Aggregate models
    branch.models = this.aggregateModels(branch.sessions.flatMap(s => s.models));

    // Aggregate tools
    branch.tools = this.aggregateTools(branch.sessions.flatMap(s => s.tools));

    // Aggregate languages
    branch.languages = this.aggregateLanguages(branch.sessions.flatMap(s => s.languages));

    // Aggregate formats
    branch.formats = this.aggregateLanguages(branch.sessions.flatMap(s => s.formats));
  }

  /**
   * Aggregate project statistics from branches
   */
  private static aggregateProject(project: ProjectAnalytics): void {
    // Sessions and duration are session-level, so a session that touched multiple branches
    // must be counted ONCE for the project (summing per-branch would double-count it).
    // Turns / tools / lines are delta-level and partitioned across branches, so summing is correct.
    const uniqueSessions = new Map<string, SessionAnalytics>();
    for (const b of project.branches) {
      for (const s of b.sessions) {
        uniqueSessions.set(s.sessionId, s);
      }
    }
    const sessions = Array.from(uniqueSessions.values());
    project.totalSessions = sessions.length;
    project.totalDuration = sessions.reduce((sum, s) => sum + s.duration, 0);
    project.totalTurns = project.branches.reduce((sum, b) => sum + b.totalTurns, 0);
    project.totalFileOperations = project.branches.reduce((sum, b) => sum + b.totalFileOperations, 0);
    project.totalLinesAdded = project.branches.reduce((sum, b) => sum + b.totalLinesAdded, 0);
    project.totalLinesRemoved = project.branches.reduce((sum, b) => sum + b.totalLinesRemoved, 0);
    project.totalLinesModified = project.branches.reduce((sum, b) => sum + b.totalLinesModified, 0);
    project.netLinesChanged = project.branches.reduce((sum, b) => sum + b.netLinesChanged, 0);
    project.totalToolCalls = project.branches.reduce((sum, b) => sum + b.totalToolCalls, 0);
    project.successfulToolCalls = project.branches.reduce((sum, b) => sum + b.successfulToolCalls, 0);
    project.failedToolCalls = project.branches.reduce((sum, b) => sum + b.failedToolCalls, 0);
    project.toolSuccessRate = project.totalToolCalls > 0 ? (project.successfulToolCalls / project.totalToolCalls) * 100 : 0;

    // Aggregate models
    project.models = this.aggregateModels(project.branches.flatMap(b => b.models));

    // Aggregate tools
    project.tools = this.aggregateTools(project.branches.flatMap(b => b.tools));

    // Aggregate languages
    project.languages = this.aggregateLanguages(project.branches.flatMap(b => b.languages));

    // Aggregate formats
    project.formats = this.aggregateLanguages(project.branches.flatMap(b => b.formats));
  }

  /**
   * Aggregate root statistics from projects
   */
  private static aggregateRoot(root: RootAnalytics): void {
    root.totalSessions = root.projects.reduce((sum, p) => sum + p.totalSessions, 0);
    root.totalDuration = root.projects.reduce((sum, p) => sum + p.totalDuration, 0);
    root.totalTurns = root.projects.reduce((sum, p) => sum + p.totalTurns, 0);
    root.totalFileOperations = root.projects.reduce((sum, p) => sum + p.totalFileOperations, 0);
    root.totalLinesAdded = root.projects.reduce((sum, p) => sum + p.totalLinesAdded, 0);
    root.totalLinesRemoved = root.projects.reduce((sum, p) => sum + p.totalLinesRemoved, 0);
    root.totalLinesModified = root.projects.reduce((sum, p) => sum + p.totalLinesModified, 0);
    root.netLinesChanged = root.projects.reduce((sum, p) => sum + p.netLinesChanged, 0);
    root.totalToolCalls = root.projects.reduce((sum, p) => sum + p.totalToolCalls, 0);
    root.successfulToolCalls = root.projects.reduce((sum, p) => sum + p.successfulToolCalls, 0);
    root.failedToolCalls = root.projects.reduce((sum, p) => sum + p.failedToolCalls, 0);
    root.toolSuccessRate = root.totalToolCalls > 0 ? (root.successfulToolCalls / root.totalToolCalls) * 100 : 0;

    // Aggregate models
    root.models = this.aggregateModels(root.projects.flatMap(p => p.models));

    // Aggregate tools
    root.tools = this.aggregateTools(root.projects.flatMap(p => p.tools));

    // Aggregate languages
    root.languages = this.aggregateLanguages(root.projects.flatMap(p => p.languages));

    // Aggregate formats
    root.formats = this.aggregateLanguages(root.projects.flatMap(p => p.formats));
  }

  /**
   * Aggregate model statistics
   */
  private static aggregateModels(models: ModelStats[]): ModelStats[] {
    const modelCounts = new Map<string, number>();

    for (const model of models) {
      modelCounts.set(model.model, (modelCounts.get(model.model) || 0) + model.calls);
    }

    const totalCalls = Array.from(modelCounts.values()).reduce((sum, count) => sum + count, 0);

    return Array.from(modelCounts.entries())
      .map(([model, calls]) => ({
        model,
        calls,
        percentage: totalCalls > 0 ? (calls / totalCalls) * 100 : 0
      }))
      .sort((a, b) => b.calls - a.calls);
  }

  /**
   * Aggregate tool statistics
   */
  private static aggregateTools(tools: ToolStats[]): ToolStats[] {
    const toolCounts = new Map<string, { success: number; failure: number }>();

    for (const tool of tools) {
      if (!toolCounts.has(tool.toolName)) {
        toolCounts.set(tool.toolName, { success: 0, failure: 0 });
      }

      const counts = toolCounts.get(tool.toolName)!;
      counts.success += tool.successCount;
      counts.failure += tool.failureCount;
    }

    return Array.from(toolCounts.entries())
      .map(([toolName, counts]) => {
        const total = counts.success + counts.failure;
        return {
          toolName,
          totalCalls: total,
          successCount: counts.success,
          failureCount: counts.failure,
          successRate: total > 0 ? (counts.success / total) * 100 : 0
        };
      })
      .sort((a, b) => b.totalCalls - a.totalCalls);
  }

  /**
   * Derive a human-readable session title from the first user prompt found in the deltas.
   * Strips command/system XML wrappers (keeping the command name + args text) so a slash-command
   * session reads like "/pm I have the presentation of PRD" rather than raw markup. Returns ''
   * when no prompt text is present (e.g. native sessions without a captured first message).
   */
  /** Injected boilerplate that is not a real user prompt — skipped when choosing a title. */
  private static readonly TITLE_NOISE: RegExp[] = [
    /^Caveat: The messages below were generated by the user while running local commands/i,
    /^\[Request interrupted/i,
    /^This session is being continued from a previous conversation/i,
    /^#\s*AGENTS\.md instructions/i,
  ];

  private static deriveTitle(deltas: MetricDelta[]): string {
    for (const delta of deltas) {
      const prompts = delta.userPrompts;
      if (!prompts) {
        continue;
      }
      for (const prompt of prompts) {
        const raw = prompt?.text;
        if (typeof raw !== 'string' || !raw) {
          continue;
        }
        const cleaned = raw
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
          .replace(/<command-message>[\s\S]*?<\/command-message>/gi, ' ')
          .replace(/<command-name>([\s\S]*?)<\/command-name>/gi, '$1 ')
          .replace(/<command-args>([\s\S]*?)<\/command-args>/gi, '$1 ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned && !this.TITLE_NOISE.some((re) => re.test(cleaned))) {
          return cleaned;
        }
      }
    }
    return '';
  }

  /**
   * Aggregate named invocations (skill names, agent subtypes, or command names) from deltas.
   * Returns entries sorted by totalCalls descending.
   */
  private static aggregateNamedInvocations(
    deltas: MetricDelta[],
    field: 'skillInvocations' | 'agentInvocations' | 'commandInvocations'
  ): NamedInvocationStats[] {
    const counts = new Map<string, number>();
    for (const delta of deltas) {
      const record = delta[field];
      if (record) {
        for (const [name, count] of Object.entries(record)) {
          counts.set(name, (counts.get(name) ?? 0) + count);
        }
      }
    }
    return Array.from(counts.entries())
      .map(([name, totalCalls]) => ({
        name,
        totalCalls,
        successCount: totalCalls,
        failureCount: 0,
      }))
      .sort((a, b) => b.totalCalls - a.totalCalls);
  }

  /**
   * Aggregate language/format statistics
   */
  private static aggregateLanguages(languages: LanguageStats[]): LanguageStats[] {
    const langCounts = new Map<string, { created: number; modified: number; lines: number }>();

    for (const lang of languages) {
      if (!langCounts.has(lang.language)) {
        langCounts.set(lang.language, { created: 0, modified: 0, lines: 0 });
      }

      const counts = langCounts.get(lang.language)!;
      counts.created += lang.filesCreated;
      counts.modified += lang.filesModified;
      counts.lines += lang.linesAdded;
    }

    const totalLines = Array.from(langCounts.values()).reduce((sum, c) => sum + c.lines, 0) || 1;

    return Array.from(langCounts.entries())
      .map(([language, counts]) => ({
        language,
        filesCreated: counts.created,
        filesModified: counts.modified,
        linesAdded: counts.lines,
        linesRemoved: 0,
        percentage: totalLines > 0 ? (counts.lines / totalLines) * 100 : 0
      }))
      .sort((a, b) => b.linesAdded - a.linesAdded);
  }
}
