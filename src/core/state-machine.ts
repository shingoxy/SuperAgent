import crypto from 'node:crypto';
import type {
  AttentionRecord,
  AttentionUrgency,
  AuditRecord,
  ConversationSummary,
  LiveActionSnapshot,
  ProjectAttentionAssessment,
  ProjectDeckCard,
  ProjectInfo,
  ProjectPipelineSteps,
  ProjectStatus,
  ProjectSummaryPacket,
  ReportKind,
  ReportRecord,
  SuperAgentActionItem,
  SuperAgentBrief,
  TicketControlAction,
  TicketRecord,
  TicketStage,
  TurnDigest,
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
    case 'deep_audit':
    case 'ack':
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

// 双轨汇总门禁判定：区分「Worker 主动汇总」「自动汇聚汇总」与「未齐备拦截」
export function evaluateSummaryPacket(input: {
  readonly ticket: TicketRecord | null;
  readonly status: ProjectStatus;
  readonly reports: readonly ReportRecord[];
  readonly liveSnapshot: LiveActionSnapshot | null;
  readonly recentConversation: ConversationSummary | null;
}): ProjectSummaryPacket {
  const { ticket, status, reports, liveSnapshot, recentConversation } = input;
  const deliverableWorkerReport = reports.find(
    (r) =>
      r.source === 'worker_tool' &&
      (r.kind === 'ready' || r.kind === 'waiting' || r.kind === 'blocked'),
  );

  if (deliverableWorkerReport) {
    return {
      ready: true,
      source: 'worker_report',
      title: ticket?.title ?? 'Worker 交付汇总',
      summary: deliverableWorkerReport.summary,
      verifiedOffline: deliverableWorkerReport.verifiedOffline,
      pendingExternal: deliverableWorkerReport.pendingExternal,
      nextStep: deliverableWorkerReport.nextStep,
      generatedAt: deliverableWorkerReport.createdAt,
      blockedReason: null,
    };
  }

  // 执行中或静默卡死尚未收敛出汇报时，严格拦截在独立审核门禁之外
  if (status === 'working' || status === 'stalled') {
    const progressRpt = reports.find((r) => r.source === 'worker_tool' && r.kind === 'progress');
    return {
      ready: false,
      source: 'none',
      title: ticket?.title ?? recentConversation?.title ?? '执行阶段',
      summary: progressRpt?.summary ?? liveSnapshot?.summary ?? '正在执行中，尚未产出阶段汇总包',
      verifiedOffline: progressRpt?.verifiedOffline ?? [],
      pendingExternal: progressRpt?.pendingExternal ?? [],
      nextStep: progressRpt?.nextStep ?? null,
      generatedAt: null,
      blockedReason:
        status === 'stalled'
          ? '会话静默阻塞中，未生成完整汇总，暂不移交审核官'
          : '子 Agent 仍在执行中，汇出交付汇总包后才可送审',
    };
  }

  const stopReport = reports.find(
    (r) => r.source === 'stop_hook' && (r.kind === 'ready' || r.kind === 'blocked'),
  );
  if (stopReport) {
    return {
      ready: true,
      source: 'auto_summary',
      title: ticket?.title ?? recentConversation?.title ?? '自动汇聚汇总',
      summary: stopReport.summary,
      verifiedOffline: stopReport.verifiedOffline,
      pendingExternal:
        stopReport.pendingExternal.length > 0
          ? stopReport.pendingExternal
          : ['普通/兜底会话自动汇聚：建议对拍核验后确认外部实机项'],
      nextStep: stopReport.nextStep,
      generatedAt: stopReport.createdAt,
      blockedReason: null,
    };
  }

  const hasFinishedConv = Boolean(
    recentConversation &&
      !recentConversation.notFullyIdle &&
      (recentConversation.preview.trim() || recentConversation.title.trim()),
  );
  if (hasFinishedConv && recentConversation) {
    return {
      ready: true,
      source: 'auto_summary',
      title: ticket?.title ?? (recentConversation.title || '近期对话自动汇总'),
      summary: recentConversation.preview.trim() || recentConversation.title.trim(),
      verifiedOffline: [],
      pendingExternal: ['未调用 worker_report：由控制面基于末轮对话自动汇聚，待审核官对拍轨迹'],
      nextStep: null,
      generatedAt: recentConversation.lastModifiedTime || null,
      blockedReason: null,
    };
  }

  return {
    ready: false,
    source: 'none',
    title: ticket?.title ?? '暂无汇总',
    summary: '当前暂无可供审核的阶段汇总包',
    verifiedOffline: [],
    pendingExternal: [],
    nextStep: null,
    generatedAt: null,
    blockedReason: '尚无活跃执行或近期对话产出汇总',
  };
}

// 计算项目卡片的 4 段式流转轨道（执行 -> 汇总 -> 送审 -> 核验）
export function computePipelineSteps(input: {
  readonly status: ProjectStatus;
  readonly summaryPacket: ProjectSummaryPacket;
  readonly latestAudit: AuditRecord | null;
  readonly ticket: TicketRecord | null;
}): ProjectPipelineSteps {
  const { status, summaryPacket, latestAudit, ticket } = input;
  if (status === 'idle' && !ticket && !summaryPacket.ready && !latestAudit) {
    return {
      execute: 'pending',
      summarize: 'pending',
      auditSubmit: 'pending',
      verified: 'pending',
    };
  }

  const execute =
    status === 'blocked' || status === 'stalled'
      ? 'blocked'
      : status === 'working'
        ? 'active'
        : 'done';

  const summarize = summaryPacket.ready
    ? 'done'
    : execute === 'done'
      ? 'active'
      : 'pending';

  const auditSubmit =
    latestAudit || ticket?.stage === 'completed'
      ? 'done'
      : summaryPacket.ready
        ? 'active'
        : 'pending';

  let verified: ProjectPipelineSteps['verified'] = 'pending';
  if (latestAudit) {
    if (latestAudit.verdict === 'contradiction' || latestAudit.verdict === 'failed') {
      verified = 'blocked';
    } else if (latestAudit.verdict === 'incomplete') {
      verified = 'active';
    } else {
      verified = 'done';
    }
  } else if (ticket?.stage === 'completed') {
    verified = 'done';
  }

  return { execute, summarize, auditSubmit, verified };
}

export const URGENCY_PRIORITY: Readonly<Record<AttentionUrgency, number>> = {
  critical: 0,
  high: 1,
  normal: 2,
  none: 3,
};

// SuperAgent 自动研判单个项目是否需要人工关注并生成高亮建议
export function assessProjectForSuperAgent(input: {
  readonly status: ProjectStatus;
  readonly ticket: TicketRecord | null;
  readonly pendingAttention: AttentionRecord | null;
  readonly summaryPacket: ProjectSummaryPacket;
  readonly latestAudit: AuditRecord | null;
  readonly liveSnapshot: LiveActionSnapshot | null;
  readonly heartbeatOverdue: boolean;
  readonly secondsSinceWorkerReport: number | null;
  readonly turnDigest?: TurnDigest | null;
}): ProjectAttentionAssessment {
  const {
    status,
    ticket,
    pendingAttention,
    summaryPacket,
    latestAudit,
    liveSnapshot,
    heartbeatOverdue,
    secondsSinceWorkerReport,
    turnDigest,
  } = input;

  const isRuleAudit = latestAudit
    ? latestAudit.auditTier
      ? latestAudit.auditTier !== 'deep_ai'
      : latestAudit.notes.includes('[自动对拍')
    : false;
  const auditStage = latestAudit
    ? isRuleAudit
      ? ('auto_audited' as const)
      : ('deep_audited' as const)
    : summaryPacket.ready
      ? ('awaiting_audit' as const)
      : ('not_ready' as const);
  const auditStageLabel =
    auditStage === 'auto_audited'
      ? 'Auditor 已自动对拍'
      : auditStage === 'deep_audited'
        ? 'Auditor 已深度复核'
        : auditStage === 'awaiting_audit'
          ? '待 Auditor 审核'
          : '未送审（执行中/门禁拦截）';

  const makeEscalated = (
    urgency: ProjectAttentionAssessment['urgency'],
    reasonCode: ProjectAttentionAssessment['reasonCode'],
    reasonLabel: string,
    actionPrompt: string,
  ): ProjectAttentionAssessment => ({
    highlighted: true,
    urgency,
    reasonCode,
    reasonLabel,
    actionPrompt,
    triageSummary: `SuperAgent 初筛后升级：${actionPrompt}`,
    auditStage,
    auditStageLabel,
  });

  if (pendingAttention || status === 'attention') {
    return makeEscalated(
      'critical',
      'attention_pending',
      '待拍板',
      pendingAttention
        ? `需要你拍板：「${pendingAttention.question}」`
        : '子 Agent 正在等待你做关键分支决策',
    );
  }

  if (status === 'stalled') {
    const sec = liveSnapshot?.silentSeconds ?? 0;
    return makeEscalated(
      'critical',
      'stalled_approval',
      '静默卡死',
      `已静默 ${sec}s，疑似卡在命令行审批弹窗或等待人工确认`,
    );
  }

  if (latestAudit && (latestAudit.verdict === 'contradiction' || latestAudit.verdict === 'failed')) {
    return makeEscalated(
      'critical',
      'audit_contradiction',
      latestAudit.verdict === 'contradiction' ? '审核矛盾' : '审核失败',
      latestAudit.verdict === 'contradiction'
        ? '独立审核官发现「口头声明与轨迹证据矛盾」，请核查后打回或重跑'
        : '独立审核官确认关键命令失败，需要人工处置',
    );
  }

  if (status === 'blocked') {
    return makeEscalated(
      'high',
      'blocked_error',
      '受阻报错',
      '项目执行受阻或出现报错步骤，请检查详情并决定下一步',
    );
  }

  if (heartbeatOverdue) {
    const min = Math.max(1, Math.round((secondsSinceWorkerReport ?? 300) / 60));
    return makeEscalated(
      'high',
      'report_overdue',
      '汇报逾期',
      `已约 ${min} 分钟未收到子 Agent 定时进度汇报（worker_report），建议巡检或催报`,
    );
  }

  if (turnDigest && !turnDigest.acknowledged && turnDigest.needsUserAction) {
    return makeEscalated(
      'high',
      'attention_pending',
      '待你确认',
      turnDigest.actionNeeded || '本轮已输出结论，等待你拍板或回复',
    );
  }

  // 普通无工单对话且本轮无待确认提问、对拍已通过/只读：由 SuperAgent 消化，不再高亮为告警
  if (
    !ticket &&
    status === 'review' &&
    !turnDigest?.needsUserAction &&
    (latestAudit?.verdict === 'pass_offline' || latestAudit?.verdict === 'info_only')
  ) {
    const recovered = turnDigest?.recoveredErrorCount ?? 0;
    return {
      highlighted: false,
      urgency: 'none',
      reasonCode: 'none',
      reasonLabel: '已完成 · 已初筛',
      actionPrompt: '',
      triageSummary:
        recovered > 0
          ? `SuperAgent 已过滤：过程中 ${recovered} 处中间报错已在后续步骤修复并通过验证，无需你介入`
          : 'SuperAgent 已初筛无阻断异常，Auditor 已自动对拍通过；无需紧急处理，可随时点「已阅确认」归档',
      auditStage,
      auditStageLabel,
    };
  }

  if (status === 'review' || ticket?.stage === 'person/review') {
    return makeEscalated(
      'normal',
      'ready_for_acceptance',
      '待你验收',
      turnDigest && !turnDigest.acknowledged && turnDigest.whatGenerated
        ? `${turnDigest.whatGenerated}（${latestAudit?.verdict ?? '已汇总'}）`
        : latestAudit
          ? `独立审核已完成（${latestAudit.verdict}），请确认外部待验项并批准收口`
          : '已递交阶段汇总，待触发对拍审核并最终验收',
    );
  }

  if (summaryPacket.ready && !latestAudit && status !== 'idle') {
    return makeEscalated(
      'normal',
      'summary_awaiting_audit',
      '汇总待审',
      '已形成阶段汇总包，可交由右侧独立审核官交叉对拍',
    );
  }

  const recovered = turnDigest?.recoveredErrorCount ?? 0;
  return {
    highlighted: false,
    urgency: 'none',
    reasonCode: 'none',
    reasonLabel: status === 'working' ? '执行中' : '空闲',
    actionPrompt: '',
    triageSummary:
      status === 'working'
        ? 'SuperAgent 持续盯盘中：子会话正常推进，暂无需你介入'
        : recovered > 0
          ? `SuperAgent 已过滤：上轮过程中 ${recovered} 处中间报错已修复并通过，当前空闲`
          : 'SuperAgent 巡检无异常待办，当前空闲',
    auditStage,
    auditStageLabel,
  };
}

// 汇聚所有项目进度研判，生成顶层 SuperAgent 全局纪要与待处理高亮清单
export function buildSuperAgentBrief(cards: readonly ProjectDeckCard[]): SuperAgentBrief {
  const actionItems: SuperAgentActionItem[] = [];
  const auditBlockedProjects: string[] = [];
  let auditInboxCount = 0;
  let overdueCount = 0;

  for (const card of cards) {
    if (card.heartbeatOverdue) overdueCount += 1;

    if (
      !card.summaryPacket.ready &&
      (card.status === 'working' || card.status === 'stalled' || card.status === 'blocked')
    ) {
      auditBlockedProjects.push(card.project.name);
    }

    if (card.summaryPacket.ready && !card.latestAudit && card.status !== 'idle') {
      auditInboxCount += 1;
    }

    if (card.attentionAssessment.highlighted) {
      const convId =
        card.activeConversations[0]?.conversationId ??
        card.recentConversations[0]?.conversationId ??
        null;
      actionItems.push({
        projectId: card.project.id,
        projectName: card.project.name,
        ticketId: card.activeTicket?.id ?? null,
        conversationId: convId,
        urgency: card.attentionAssessment.urgency,
        reasonCode: card.attentionAssessment.reasonCode,
        reasonLabel: card.attentionAssessment.reasonLabel,
        actionPrompt: card.attentionAssessment.actionPrompt,
        summary: card.summaryPacket.summary || card.liveSnapshots[0]?.summary || '',
      });
    }
  }

  actionItems.sort(
    (a, b) => URGENCY_PRIORITY[a.urgency] - URGENCY_PRIORITY[b.urgency],
  );

  const urgentCount = actionItems.filter(
    (x) => x.urgency === 'critical' || x.urgency === 'high',
  ).length;
  const workingCount = cards.filter((c) => c.status === 'working').length;
  const idleCount = cards.filter((c) => c.status === 'idle').length;

  let headline: string;
  if (actionItems.length === 0 && workingCount === 0) {
    headline = `全部 ${cards.length} 个项目当前运行平稳，暂无需要你处理的事项。`;
  } else if (urgentCount > 0) {
    headline = `有 ${urgentCount} 项高优异常/拍板需要你立即处理，另有 ${auditInboxCount} 份汇总待审核、${workingCount} 个项目执行中。`;
  } else {
    headline = `当前有 ${actionItems.length} 项待确认或待审核，${workingCount} 个项目正在执行中（${idleCount} 个空闲）。`;
  }

  const subheadline =
    auditBlockedProjects.length > 0
      ? `门禁拦截：${auditBlockedProjects.map((n) => `「${n}」`).join('、')} 尚未产出阶段汇总，暂不进入独立审核。`
      : `各活跃项目进度受控，已出汇总项目均已对齐独立审核官视野。`;

  return {
    headline,
    subheadline,
    actionItems,
    auditInboxCount,
    auditBlockedProjects,
    overdueCount,
  };
}
