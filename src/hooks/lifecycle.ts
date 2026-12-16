import fs from 'node:fs';
import path from 'node:path';
import { appendBridgeLog, sanitizeBridgeLogText, DEFAULT_BRIDGE_LOG_MAX_BYTES } from '../core/bridge-log.js';
import { openLedgerDb, type LedgerStore } from '../core/db.js';
import {
  getTranscriptPath,
  isDirectEntryModule,
  resolvePaths,
  type PathOverrides,
} from '../core/paths.js';
import { loadProjects, matchProjectByWorkspacePaths } from '../core/projects.js';
import { loadDeckSettings } from '../core/settings.js';
import { extractTurnDigestFromReply, readTailSummary } from '../core/transcript.js';
import type { ReportKind, ResolvedPaths, TicketStage } from '../core/types.js';

export interface HookPayload {
  readonly hookEventName?: string;
  readonly conversationId?: string;
  readonly workspacePaths?: readonly string[];
  readonly transcriptPath?: string;
  readonly modelName?: string;
  readonly lastUserInput?: string;
  readonly cwd?: string;
  readonly executionNum?: number;
  readonly terminationReason?: string;
  readonly error?: string;
  readonly fullyIdle?: boolean;
  readonly continuationActive?: boolean;
}

function appendHookLog(logPath: string, message: string): void {
  message = sanitizeBridgeLogText(message);
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size >= DEFAULT_BRIDGE_LOG_MAX_BYTES) {
      fs.renameSync(logPath, logPath + '.1');
    }
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    try {
      process.stderr.write(`[superagent-hook] ${message}\n`);
    } catch {
      // fail-open 原则下静默忽略日志写入失败
    }
  }
}

function resolveProjectIdForHook(
  paths: ResolvedPaths,
  assignedProjectId: string | undefined,
  workspacePaths: readonly string[],
): string | null {
  if (assignedProjectId) return assignedProjectId;
  if (workspacePaths.length === 0) return null;
  const projects = loadProjects(paths.projectsDir);
  return matchProjectByWorkspacePaths(projects, workspacePaths)?.id ?? null;
}

function deriveHookStopReportKind(payload: HookPayload): ReportKind {
  const reason = (payload.terminationReason ?? '').toUpperCase();
  if (reason === 'ERROR' || Boolean(payload.error?.trim())) return 'failed';
  if (reason === 'USER_CANCELED') return 'blocked';
  if (payload.fullyIdle === false) return 'progress';
  return 'ready';
}

function deriveConservativeTicketStage(
  currentStage: TicketStage,
  kind: ReportKind,
): TicketStage | null {
  // 不覆盖已人工拍板、已完成或已放弃状态，也不把待拍板错误降级
  if (
    currentStage === 'person/attention' ||
    currentStage === 'completed' ||
    currentStage === 'dropped' ||
    currentStage === 'stopped'
  ) {
    return null;
  }
  switch (kind) {
    case 'failed':
    case 'blocked':
      return 'person/blocked';
    case 'ready':
      return 'person/review';
    case 'progress':
      return 'working/active';
    default:
      return null;
  }
}

// 处理单条生命周期 Hook 事件；严格 fail-open，永远返回 {}
export function handleHookEvent(
  payload: HookPayload,
  paths: ResolvedPaths,
  opts: { readonly busyTimeoutMs?: number } = {},
): Record<string, never> {
  const eventName = payload.hookEventName?.trim();
  const conversationId = payload.conversationId?.trim();
  if (!eventName || !conversationId) {
    return {};
  }

  let store: LedgerStore | null = null;
  try {
    const settings = loadDeckSettings(paths);
    store = openLedgerDb(settings.activeDbPath, {
      hook: true, busyTimeoutMs: opts.busyTimeoutMs ?? 800,
    });
    const assignment = store.getAssignmentByConversation(conversationId);
    const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const projectId = resolveProjectIdForHook(paths, assignment?.projectId, workspacePaths);

    if (eventName === 'SessionStart') {
      store.insertActivityEvent(conversationId, projectId, 'session_start', {
        modelName: payload.modelName ?? null,
        workspacePaths,
        cwd: payload.cwd ?? null,
      });

      if (assignment) {
        store.updateAssignmentStatus(conversationId, 'running');
        const ticket = store.getTicket(assignment.ticketId);
        if (ticket && (ticket.stage === 'working/queued' || ticket.stage === 'idle')) {
          store.updateTicketStage(ticket.id, 'working/active');
        }
      }
      return {};
    }

    if (eventName === 'Stop') {
      const txPath =
        payload.transcriptPath?.trim() || getTranscriptPath(paths.brainDir, conversationId);
      const tail = payload.fullyIdle !== false ? readTailSummary(txPath, 32_768) : null;
      const digest =
        tail?.lastAssistantReply
          ? extractTurnDigestFromReply(tail.lastAssistantReply)
          : null;

      store.insertActivityEvent(conversationId, projectId, 'stop', {
        terminationReason: payload.terminationReason ?? '',
        error: payload.error ?? '',
        fullyIdle: payload.fullyIdle ?? true,
        executionNum: payload.executionNum ?? 0,
        continuationActive: payload.continuationActive ?? false,
        ...(digest
          ? {
              summary: digest.whatGenerated,
              actionNeeded: digest.actionNeeded,
              needsUserAction: digest.needsUserAction,
            }
          : {}),
      });

      if (!assignment) {
        return {};
      }

      const kind = deriveHookStopReportKind(payload);
      const nextAssignmentStatus =
        kind === 'failed'
          ? 'failed'
          : kind === 'progress'
            ? 'running'
            : 'idle';
      store.updateAssignmentStatus(conversationId, nextAssignmentStatus, {
        ended: kind === 'failed',
      });

      // 检查本轮自最近一次 session_start 或 assignment 启动以来是否已有显式 worker_report
      const lastStart = store.raw.prepare(
        "SELECT MAX(created_at) AS ts FROM activity_events WHERE conversation_id=? AND event_type='session_start'",
      ).get(conversationId)?.ts;
      const sinceIso = typeof lastStart === 'string' && lastStart > assignment.startedAt ? lastStart : assignment.startedAt;

      if (!store.hasWorkerToolReportAfter(conversationId, sinceIso)) {
        const safeTail = tail ?? readTailSummary(txPath, 65_536);
        const reasonLabel = payload.terminationReason?.trim() || 'NO_TOOL_CALL';

        let summary: string;
        if (payload.error?.trim()) {
          summary = `[Stop Hook] 执行异常 (${reasonLabel}): ${payload.error.trim().slice(0, 160)}`;
        } else if (payload.fullyIdle === false) {
          summary = `[Stop Hook] 轮次暂停但后台任务仍在运行 (${reasonLabel})`;
        } else if (safeTail.lastError) {
          summary = `[Stop Hook] 尾部步骤报错 (${reasonLabel}): ${safeTail.lastError.slice(0, 160)}`;
        } else if (safeTail.lastAssistantReply) {
          summary = `[Stop Hook] 轮次结束 (${reasonLabel})：${safeTail.lastAssistantReply.slice(0, 180)}`;
        } else {
          summary = `[Stop Hook] 轮次结束 (${reasonLabel})`;
        }

        store.insertReport({
          ticketId: assignment.ticketId,
          assignmentId: assignment.id,
          conversationId,
          kind,
          summary,
          verifiedOffline: [],
          pendingExternal: [],
          source: 'stop_hook',
        });

        const ticket = store.getTicket(assignment.ticketId);
        if (ticket) {
          const nextStage = deriveConservativeTicketStage(ticket.stage, kind);
          if (nextStage) {
            store.updateTicketStage(ticket.id, nextStage);
          }
        }
      }
      return {};
    }

    return {};
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendHookLog(paths.hookLogPath, `Hook ${eventName} 失败已降级放行: ${msg}`);
    appendBridgeLog(paths.dataDir, {
      level: 'error',
      source: 'hook',
      event: `hook_${eventName}_fail_open`,
      detail: msg,
    });
    return {};
  } finally {
    try {
      store?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

// 解析原始 stdin 字符串并执行 Hook（保证不抛异常、固定返回 {}）
export function handleHookStdinText(
  rawText: string,
  overrides: PathOverrides = {},
): Record<string, never> {
  const paths = resolvePaths(overrides);
  if (!rawText.trim()) return {};
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      appendHookLog(paths.hookLogPath, 'Hook stdin 不是 JSON 对象，已忽略');
      return {};
    }
    return handleHookEvent(parsed as HookPayload, paths);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendHookLog(paths.hookLogPath, `Hook stdin JSON 解析失败: ${msg}`);
    appendBridgeLog(paths.dataDir, {
      level: 'warn',
      source: 'hook',
      event: 'hook_stdin_parse_fail_open',
      detail: msg,
    });
    return {};
  }
}

if (isDirectEntryModule(import.meta.url)) {
  let chunks = '';
  try {
    chunks = fs.readFileSync(0, 'utf8');
  } catch {
    chunks = '';
  }
  const output = handleHookStdinText(chunks);
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}
