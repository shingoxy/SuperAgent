import crypto from 'node:crypto';
import type {
  ConversationSummary,
  LiveActionSnapshot,
  ProjectStatus,
  ReportKind,
  TicketControlAction,
  TicketRecord,
  TicketStage,
} from './types.js';

export const TICKET_STAGES: readonly TicketStage[] = [
  'person/attention',
  'person/blocked',
  'person/review',
  'working/active',
  'working/queued',
  'idle',
  'completed',
  'stopped',
  'dropped',
];

export const STAGE_PRIORITY: Readonly<Record<TicketStage, number>> = {
  'person/attention': 0,
  'person/blocked': 1,
  'person/review': 2,
  'working/active': 3,
  'working/queued': 4,
  idle: 5,
  completed: 6,
  stopped: 7,
  dropped: 8,
};

export const PROJECT_STATUS_PRIORITY: Readonly<Record<ProjectStatus, number>> = {
  attention: 0,
  blocked: 1,
  stalled: 2,
  review: 3,
  working: 4,
  idle: 5,
};

const OPEN_STAGES: ReadonlySet<TicketStage> = new Set([
  'person/attention',
  'person/blocked',
  'person/review',
  'working/active',
  'working/queued',
  'idle',
]);

export function isValidStage(value: string): value is TicketStage {
  return (TICKET_STAGES as readonly string[]).includes(value);
}

export function isOpenStage(stage: TicketStage): boolean {
  return OPEN_STAGES.has(stage);
}

// 生成带前缀且大体按时间单调有序的实体 ID
export function createId(prefix: string): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}

export function deriveStageFromReportKind(kind: ReportKind): TicketStage {
  switch (kind) {
    case 'progress':
      return 'working/active';
    case 'waiting':
      return 'person/attention';
    case 'ready':
      return 'person/review';
    case 'blocked':
    case 'failed':
      return 'person/blocked';
    case 'dropped':
      return 'dropped';
  }
}

export function deriveStageFromControlAction(action: TicketControlAction): TicketStage | null {
  switch (action) {
    case 'approve':
      return 'completed';
    case 'stop':
      return 'stopped';
    case 'drop':
      return 'dropped';
    case 'requeue':
      return 'working/queued';
    case 'resume':
      return 'working/active';
    case 'review':
      return 'person/review';
    case 'pin':
    case 'unpin':
    case 'delete':
    case 'reaudit':
      return null;
  }
}

// 归并单个项目下的工单、活跃对话与实时动作快照，得到展示状态
export function computeProjectStatus(
  tickets: readonly TicketRecord[],
  activeConversations: readonly ConversationSummary[],
  snapshots: readonly LiveActionSnapshot[],
): ProjectStatus {
  const openTickets = tickets.filter((t) => isOpenStage(t.stage));

  if (openTickets.some((t) => t.stage === 'person/attention')) {
    return 'attention';
  }
  if (openTickets.some((t) => t.stage === 'person/blocked')) {
    return 'blocked';
  }
  if (snapshots.some((s) => s.isStalled)) {
    return 'stalled';
  }
  if (openTickets.some((t) => t.stage === 'person/review')) {
    return 'review';
  }
  if (
    openTickets.some((t) => t.stage === 'working/active' || t.stage === 'working/queued') ||
    activeConversations.length > 0
  ) {
    return 'working';
  }
  return 'idle';
}
