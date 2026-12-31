import type {
  TeamMemoryDiagnosticStatus,
  TeamMemoryProjectPanelState,
  TeamMemoryUserConfig,
} from './team-memory-types.js';

// SuperAgent Deck 核心领域类型定义（第一期 M1-M5 共享契约）

export type TicketStage =
  | 'person/attention'
  | 'person/review'
  | 'person/blocked'
  | 'working/queued'
  | 'working/active'
  | 'idle'
  | 'completed'
  | 'dropped'
  | 'stopped';

export type AssignmentStatus = 'pending' | 'running' | 'idle' | 'ended' | 'failed';

export type ReportKind = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped';

export type ReportSource = 'worker_tool' | 'stop_hook' | 'audit';

export type AttentionStatus = 'pending' | 'resolved' | 'dismissed';

export type AuditVerdict =
  | 'pass_offline'
  | 'pass_with_pending'
  | 'info_only'
  | 'incomplete'
  | 'contradiction'
  | 'failed';

export type AuditTier = 'rule_auto' | 'manual_rule' | 'deep_ai';

export type DeepAuditStatus = 'none' | 'queued' | 'running' | 'completed' | 'failed';

export type AuditRecommendation = 'approve' | 'revise' | 'needs_human';

export type AuditRiskLevel = 'none' | 'low' | 'medium' | 'high';

export type AutoAuditPolicy = 'risk_based' | 'off' | 'all_code_changes';

export type RouteConfidence = 'high' | 'medium' | 'ambiguous' | 'none';

export interface AuditFinding {
  readonly severity: 'high' | 'medium' | 'low';
  readonly title: string;
  readonly filePath?: string;
  readonly evidence: string;
  readonly recommendation?: string;
}

export interface AuditRiskAssessment {
  readonly riskLevel: AuditRiskLevel;
  readonly riskScore: number;
  readonly riskReasons: readonly string[];
  readonly shouldAutoDeepAudit: boolean;
  readonly substantiveFiles: readonly string[];
  readonly moduleDirs: readonly string[];
}

export interface RouteCandidate {
  readonly projectId: string;
  readonly projectName: string;
  readonly score: number;
  readonly reasons: readonly string[];
  readonly activeConversationIds: readonly string[];
  readonly idleConversationIds: readonly string[];
  readonly runningCount: number;
  readonly openTicketCount: number;
  readonly safeIdleConversationId: string | null;
}

export interface RoutePlanResult {
  readonly query: string;
  readonly confidence: RouteConfidence;
  readonly ambiguityReason: string | null;
  readonly safeIdleConversationId: string | null;
  readonly candidates: readonly RouteCandidate[];
}

export type ActivityEventType =
  | 'session_start'
  | 'stop'
  | 'dispatch'
  | 'report'
  | 'attention'
  | 'audit'
  | 'chat';

export type MemoryKind =
  | 'project_brief'
  | 'decision'
  | 'constraint'
  | 'pitfall'
  | 'milestone'
  | 'user_note'
  | 'session_summary'
  | 'codex_rollout';

export type MemoryStatus = 'active' | 'superseded' | 'archived';

export type MemoryVerificationTier =
  | 'user_stated'
  | 'verified_offline'
  | 'verified_real_device'
  | 'inferred'
  | 'system_indexed';

export type MemorySourceType =
  | 'superagent'
  | 'user_deck'
  | 'antigravity_conv'
  | 'codex_v2'
  | 'audit';

export type ProjectStatus =
  | 'attention'
  | 'blocked'
  | 'stalled'
  | 'review'
  | 'working'
  | 'idle';

export type TicketControlAction =
  | 'approve'
  | 'stop'
  | 'drop'
  | 'requeue'
  | 'resume'
  | 'review'
  | 'pin'
  | 'unpin'
  | 'delete'
  | 'reaudit'
  | 'deep_audit'
  | 'ack';

export type DeckThemeMode = 'system' | 'ice' | 'space' | 'aurora';

export type MemoryConsentStatus = 'pending' | 'granted' | 'declined';

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly tier: 'alias' | 'catalog';
  readonly remainingPct?: number | null;
}

export interface RoleModelSettings {
  readonly superagent: string;
  readonly worker: string;
  readonly auditor: string;
}

export type AuditorCleanupPolicy = 'archive_then_delete' | 'archive_only' | 'off';

export interface DeckUserSettings {
  readonly autoTextSummary?: boolean;
  readonly summaryModel?: string;
  readonly summaryEnabledAt?: string | null;
  readonly visualAuditModel?: string | null;
  readonly autoVisualAuditForTickets?: boolean;
  readonly autoAuditProjectDirectTickets?: boolean;
  readonly authorizedMediaDirs?: readonly string[];
  readonly memoryConsent: MemoryConsentStatus;
  readonly memoryConsentAt: string | null;
  readonly memoryStorageDir: string | null;
  readonly activeDbPath: string;
  readonly defaultDbPath: string;
  readonly masterConversationId?: string | null;
  readonly autoLlmAudit?: boolean;
  readonly autoAuditPolicy?: AutoAuditPolicy;
  readonly maxAutoAuditsPerHour?: number;
  readonly watcherEnabled?: boolean;
  readonly auditorCleanupPolicy?: AuditorCleanupPolicy;
  readonly maxAutoReviseRounds?: number;
  readonly themeMode?: DeckThemeMode;
  readonly models: RoleModelSettings;
  readonly teamMemory?: TeamMemoryUserConfig;
}

export interface TurnDigest {
  readonly conversationId: string;
  readonly title: string;
  readonly whatGenerated: string;
  readonly actionNeeded: string;
  readonly needsUserAction: boolean;
  readonly modifiedFilesCount: number;
  readonly commandsCount: number;
  readonly recoveredErrorCount?: number;
  readonly finishedAt: string;
  readonly acknowledged: boolean;
}

export interface MessageAttachmentInput {
  readonly name: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly sizeBytes?: number;
}

export interface SavedAttachmentInfo {
  readonly name: string;
  readonly mimeType: string;
  readonly localPath: string;
  readonly fileUri: string;
  readonly isImage: boolean;
  readonly sizeBytes: number;
}

export interface ResolvedPaths {
  readonly dataDir: string;
  readonly superagentDbPath: string;
  readonly hookLogPath: string;
  readonly projectsDir: string;
  readonly summariesDbPath: string;
  readonly brainDir: string;
  readonly daemonDir: string;
  readonly codexMemoriesV2Dir: string;
}

export interface ProjectInfo {
  readonly id: string;
  readonly name: string;
  readonly folderPaths: readonly string[];
  readonly folderUris: readonly string[];
  readonly isSystem: boolean;
  readonly isOutsideProject: boolean;
  readonly sidecarId?: string;
}

export interface ConversationSummary {
  readonly conversationId: string;
  readonly title: string;
  readonly preview: string;
  readonly stepCount: number;
  readonly lastModifiedTime: string;
  readonly lastModifiedMs: number;
  readonly workspaceUris: readonly string[];
  readonly workspacePaths: readonly string[];
  readonly status: string;
  readonly source: string;
  readonly projectId: string;
  readonly agentName: string;
  readonly parentConversationId: string;
  readonly nestingDepth: number;
  readonly notFullyIdle: boolean;
  readonly killed: boolean;
  readonly lastUserInputTime: string;
  readonly lastUserInputMs: number;
  readonly lastUserInputStepIndex: number;
  readonly groupId: string;
}

export interface FtsHit {
  readonly conversationId: string;
  readonly title: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly lastModifiedTime: string;
  readonly lastModifiedMs: number;
  readonly stepCount: number;
  readonly snippet: string;
}

export interface TranscriptToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface TranscriptStep {
  readonly stepIndex: number;
  readonly source: string;
  readonly type: string;
  readonly status: string;
  readonly createdAt: string;
  readonly createdMs: number;
  readonly content?: string;
  readonly error?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly outputTokens?: number;
  readonly thinking?: string;
  readonly toolCalls?: readonly TranscriptToolCall[];
  readonly truncatedFields?: readonly string[];
}

export interface LiveActionSnapshot {
  readonly conversationId: string;
  readonly stepIndex: number;
  readonly stepType: string;
  readonly toolName: string | null;
  readonly summary: string;
  readonly status: string;
  readonly lastStepAt: string | null;
  readonly lastStepMs: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly model: string | null;
  readonly isStalled: boolean;
  readonly silentSeconds: number;
  readonly runtimeHint?: string;
  readonly backgroundSteps?: readonly number[];
}

export interface CommandEvidence {
  readonly stepIndex: number;
  readonly toolName: string;
  readonly command: string;
  readonly summary: string;
  readonly exitCode: number | null;
  readonly status: string;
  readonly isError: boolean;
  readonly truncated: boolean;
  readonly createdAt: string;
  readonly outputPreview: string;
}

export interface ErrorEvidence {
  readonly stepIndex: number;
  readonly toolName: string | null;
  readonly status: string;
  readonly message: string;
  readonly createdAt: string;
}

export interface AuditEvidence {
  readonly conversationId: string;
  readonly fileExists: boolean;
  readonly totalSteps: number;
  readonly lastStepIndex: number;
  readonly commands: readonly CommandEvidence[];
  readonly modifiedFiles: readonly string[];
  readonly errors: readonly ErrorEvidence[];
  readonly truncatedStepsCount: number;
  readonly lastUserInput: string;
  readonly lastAssistantReply: string;
  readonly claimRisks: readonly string[];
  readonly suggestedVerdict: AuditVerdict;
}

export interface TicketRecord {
  readonly accessMode?: 'read' | 'write';
  readonly dispatchState?: 'waiting' | 'sending' | 'issued';
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly goal: string;
  readonly stage: TicketStage;
  readonly priority: number;
  readonly pinned: boolean;
  readonly heartbeatIntervalSec: number;
  readonly activeAssignmentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AssignmentRecord {
  readonly id: string;
  readonly ticketId: string;
  readonly conversationId: string;
  readonly projectId: string;
  readonly status: AssignmentStatus;
  readonly startStepIndex?: number | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly lastHeartbeatAt: string | null;
}

export interface ReportRecord {
  readonly id: string;
  readonly ticketId: string;
  readonly assignmentId: string | null;
  readonly conversationId: string;
  readonly kind: ReportKind;
  readonly summary: string;
  readonly progressPct: number | null;
  readonly nextStep: string | null;
  readonly verifiedOffline: readonly string[];
  readonly pendingExternal: readonly string[];
  readonly source: ReportSource;
  readonly createdAt: string;
}

export interface AttentionRecord {
  readonly id: string;
  readonly ticketId: string;
  readonly conversationId: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly status: AttentionStatus;
  readonly resolution: string | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface AuditRecord {
  readonly id: string;
  readonly ticketId: string | null;
  readonly conversationId: string;
  readonly verdict: AuditVerdict;
  readonly evidence: AuditEvidence;
  readonly notes: string;
  readonly auditedAt: string;
  readonly auditTier?: AuditTier;
  readonly deepStatus?: DeepAuditStatus;
  readonly recommendation?: AuditRecommendation | null;
  readonly requirementSummary?: string | null;
  readonly auditorConversationId?: string | null;
  readonly riskLevel?: AuditRiskLevel;
  readonly riskScore?: number;
  readonly riskReasons?: readonly string[];
  readonly findings?: readonly AuditFinding[];
}

export type BridgeDirection = 'to_commander' | 'to_worker' | 'to_auditor';

export type BridgeDeliveryStatus = 'pending' | 'sent' | 'skipped' | 'suppressed' | 'failed';

export type BridgeTriggerType =
  | 'media_review'
  | 'audit_master_report'
  | 'attention_resolved'
  | 'worker_attention'
  | 'worker_stalled'
  | 'audit_high_risk'
  | 'worker_ready'
  | 'report_overdue'
  | 'deep_audit_dispatch'
  | 'direct_chat_sync'
  | 'audit_revise';

export interface AuditReviseStatus {
  readonly deliveryId: string;
  readonly auditId: string | null;
  readonly status: BridgeDeliveryStatus;
  readonly round: number;
  readonly maxRounds: number;
  readonly lastError: string | null;
  readonly updatedAt: string | null;
}

export type DispatchLinkKind = 'new' | 'reuse' | 'queued' | 'bound' | 'failed';

export type ChatReturnSyncState = 'idle' | 'syncing' | 'delivered' | 'pending_busy' | 'failed';

export interface BridgeDeliveryRecord {
  readonly id: string;
  readonly dedupeKey: string;
  readonly direction: BridgeDirection;
  readonly targetConversationId: string;
  readonly sourceTicketId: string | null;
  readonly sourceConversationId: string | null;
  readonly triggerType: BridgeTriggerType;
  readonly payloadText: string;
  readonly payloadPreview: string;
  readonly status: BridgeDeliveryStatus;
  readonly attemptCount: number;
  readonly nextRetryAt: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly sentAt: string | null;
}

export interface WatcherPolicy {
  readonly notifyWorkerOnResolve: boolean;
  readonly wakeOnAttention: boolean;
  readonly wakeOnStalled: boolean;
  readonly wakeOnAuditHighRisk: boolean;
  readonly wakeOnWorkerReady: boolean;
  readonly wakeOnReportOverdue: boolean;
  readonly coalesceWindowSec: number;
  readonly cooldownSec: number;
  readonly maxWakeupsPerHour: number;
  readonly pollIntervalSec: number;
}

export interface WatcherLease {
  readonly ownerPid: number;
  readonly instanceId: string;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

export interface DeckBridgeStatus {
  readonly enabled: boolean;
  readonly leaseHeld: boolean;
  readonly masterConversationId: string | null;
  readonly pendingCount: number;
  readonly failedCount: number;
  readonly sentLastHour: number;
  readonly maxWakeupsPerHour: number;
  readonly circuitOpen: boolean;
  readonly lastError: string | null;
}

export interface ActivityEventRecord {
  readonly id: number;
  readonly conversationId: string;
  readonly projectId: string | null;
  readonly eventType: ActivityEventType;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface TranscriptCursorRecord {
  readonly conversationId: string;
  readonly byteOffset: number;
  readonly fileSize: number;
  readonly mtimeMs: number;
  readonly lastStepIndex: number;
  readonly lastToolName: string | null;
  readonly lastToolSummary: string | null;
  readonly lastStepAt: string | null;
  readonly snapshot: LiveActionSnapshot | null;
}

export type SummarySource = 'worker_report' | 'auto_summary' | 'none';

export interface ProjectSummaryPacket {
  readonly ready: boolean;
  readonly source: SummarySource;
  readonly title: string;
  readonly summary: string;
  readonly verifiedOffline: readonly string[];
  readonly pendingExternal: readonly string[];
  readonly nextStep: string | null;
  readonly generatedAt: string | null;
  readonly blockedReason: string | null;
}

export type PipelineStepState = 'done' | 'active' | 'blocked' | 'pending';

export interface ProjectPipelineSteps {
  readonly execute: PipelineStepState;
  readonly summarize: PipelineStepState;
  readonly auditSubmit: PipelineStepState;
  readonly verified: PipelineStepState;
}

export type AttentionUrgency = 'critical' | 'high' | 'normal' | 'none';

export type UserActionReason =
  | 'attention_pending'
  | 'stalled_approval'
  | 'report_overdue'
  | 'audit_contradiction'
  | 'blocked_error'
  | 'ready_for_acceptance'
  | 'summary_awaiting_audit'
  | 'none';

export type AuditStage = 'not_ready' | 'awaiting_audit' | 'auto_audited' | 'deep_audited';

export interface ProjectAttentionAssessment {
  readonly highlighted: boolean;
  readonly urgency: AttentionUrgency;
  readonly reasonCode: UserActionReason;
  readonly reasonLabel: string;
  readonly actionPrompt: string;
  readonly triageSummary?: string;
  readonly auditStage?: AuditStage;
  readonly auditStageLabel?: string;
}

export interface SuperAgentActionItem {
  readonly projectId: string;
  readonly projectName: string;
  readonly ticketId: string | null;
  readonly conversationId: string | null;
  readonly urgency: AttentionUrgency;
  readonly reasonCode: UserActionReason;
  readonly reasonLabel: string;
  readonly actionPrompt: string;
  readonly summary: string;
}

export interface SuperAgentBrief {
  readonly headline: string;
  readonly subheadline: string;
  readonly actionItems: readonly SuperAgentActionItem[];
  readonly auditInboxCount: number;
  readonly auditBlockedProjects: readonly string[];
  readonly overdueCount: number;
}

export interface ProjectDeckCard {
  readonly project: ProjectInfo;
  readonly status: ProjectStatus;
  readonly pinned: boolean;
  readonly activeTicket: TicketRecord | null;
  readonly deepAuditRunning?: boolean;
  readonly reviseStatus?: AuditReviseStatus | null;
  readonly tickets: readonly TicketRecord[];
  /** 当前派发关系，避免前端按不同列表的顺序猜测会话。 */
  readonly ticketConversations?: readonly Pick<AssignmentRecord, 'ticketId' | 'conversationId'>[];
  readonly pendingAttention: AttentionRecord | null;
  readonly latestReport: ReportRecord | null;
  readonly latestAudit: AuditRecord | null;
  readonly activeConversations: readonly ConversationSummary[];
  readonly recentConversations: readonly ConversationSummary[];
  readonly liveSnapshots: readonly LiveActionSnapshot[];
  readonly lastActivityMs: number;
  readonly lastActivityAt: string | null;
  readonly summaryPacket: ProjectSummaryPacket;
  readonly pipelineSteps: ProjectPipelineSteps;
  readonly attentionAssessment: ProjectAttentionAssessment;
  readonly turnDigest?: TurnDigest | null;
  readonly lastWorkerReportAt: string | null;
  readonly secondsSinceWorkerReport: number | null;
  readonly heartbeatOverdue: boolean;
  readonly progressPct: number | null;
}

export interface DeckKpis {
  readonly attention: number;
  readonly blockedOrStalled: number;
  readonly review: number;
  readonly working: number;
  readonly idleProjects: number;
  readonly totalProjects: number;
  readonly activeConversations: number;
  readonly needsMyAction: number;
  readonly auditPending: number;
  readonly reportOverdue: number;
}

export interface ConversationDispatchLink {
  readonly ticketId: string | null;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly title: string;
  readonly targetConversationId: string | null;
  readonly mode: string | null;
  readonly stepIndex: number;
  readonly timestamp: string | null;
  readonly assignmentId?: string | null;
  readonly dispatchKind?: DispatchLinkKind | null;
  readonly error?: string | null;
  readonly sessionTitle?: string | null;
  readonly auditStatus?: AuditVerdict | 'running' | 'queued' | null;
}

export interface ConversationThreadSummary {
  readonly conversationId: string;
  readonly title: string;
  readonly role: 'superagent' | 'auditor' | 'project';
  readonly primaryProjectId: string | null;
  readonly primaryProjectName: string | null;
  readonly linkedProjectIds: readonly string[];
  readonly linkedProjectNames: readonly string[];
  readonly status: string;
  readonly isRunning: boolean;
  readonly stepCount: number;
  readonly lastModifiedTime: string;
  readonly lastModifiedMs: number;
  readonly preview: string;
  readonly dispatchedCount: number;
  readonly turnCount: number;
}

export interface ConversationProjectTag {
  readonly id: string;
  readonly name: string;
}

export interface ConversationMessageItem {
  readonly localMedia?: readonly { name: string; file?: string; kind: '视频' | '图片' }[];
  readonly truncated?: boolean;
  readonly totalChars?: number;
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'dispatch';
  readonly text: string;
  readonly stepIndex: number;
  readonly timestamp: string | null;
  readonly isIntermediate?: boolean;
  readonly toolStepsCount?: number;
  readonly intermediateNotes?: readonly string[];
  readonly projectTags?: readonly ConversationProjectTag[];
  readonly dispatchLink?: ConversationDispatchLink;
}

export interface ConversationThreadPayload {
  readonly conversationId: string;
  readonly title: string;
  readonly role: 'superagent' | 'auditor' | 'project';
  readonly primaryProjectId: string | null;
  readonly primaryProjectName: string | null;
  readonly linkedProjectIds: readonly string[];
  readonly linkedProjectNames: readonly string[];
  readonly isRunning: boolean;
  readonly fileExists: boolean;
  readonly turnCount: number;
  readonly messages: readonly ConversationMessageItem[];
  readonly dispatchLinks: readonly ConversationDispatchLink[];
}

export interface MediaItem {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly conversationId: string;
  readonly ticketId: string;
  readonly ticketTitle: string;
  readonly title: string;
  readonly mime: string;
  readonly bytes: number;
  readonly version: number;
  readonly state: 'pending' | 'approved' | 'revise' | 'reference' | 'candidate' | 'dismissed';
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly seconds: number | null;
  readonly note: string | null;
  readonly analysis: string | null;
  readonly delivery: BridgeDeliveryStatus | null;
  readonly precheck: BridgeDeliveryStatus | null;
}

export type LocalMediaAction = 'open' | 'reveal' | 'copy_path' | 'copy_file' | 'copy_image';

export type MediaRequest =
  | { action: 'list'; offset?: number; pendingOnly?: boolean; projectId?: string; ticketId?: string }
  | { action: 'discover' }
  | { action: 'read'; id: string; offset: number }
  | { action: 'openChat'; conversationId: string; messageId: string; index: number; name: string; op?: LocalMediaAction }
  | { action: 'local'; id: string; op: LocalMediaAction }
  | { action: 'thumbnail' | 'frames' | 'open' | 'precheck' | 'adopt' | 'dismiss'; id: string }
  | { action: 'approve' | 'revise'; id: string; note: string; seconds?: number };

export interface MediaResponse {
  readonly frames?: number[];
  readonly items?: MediaItem[];
  readonly more?: boolean;
  readonly data?: string;
  readonly delivery?: BridgeDeliveryStatus;
  readonly discovered?: number;
  readonly notice?: string;
}

export type DeliverableKind = 'image' | 'video' | 'document' | 'code' | 'artifact';
export type CompletionStatus = 'completed' | 'completed_with_pending' | 'partial' | 'needs_decision' | 'failed';
export type VisualSceneType = 'character' | 'graphic' | 'document';
export type DeliverableReviewStatus = 'pass' | 'warning' | 'defect' | 'visual_unavailable' | 'unreviewed';
export type TextResultDecision = 'approved' | 'rejected' | 'replied';

export interface StructuredResultDigest {
  readonly completionStatus: CompletionStatus;
  readonly headline: string;
  readonly completed: readonly string[];
  readonly pending: readonly string[];
  readonly nextDecision?: string | null;
  readonly decisionOptions?: readonly string[];
  readonly model?: string;
  readonly source: 'llm' | 'worker_report' | 'heuristic';
  readonly updatedAt?: string;
}

export interface DeliverableReviewIssue {
  readonly severity: 'high' | 'medium' | 'low';
  readonly location?: string;
  readonly detail: string;
  readonly suggestion?: string;
}

export interface DeliverableReviewRecord {
  readonly id: string;
  readonly resultId: string | null;
  readonly ticketId: string | null;
  readonly conversationId: string;
  readonly targetKey: string;
  readonly targetName: string;
  readonly kind: DeliverableKind;
  readonly sceneType: VisualSceneType;
  readonly status: DeliverableReviewStatus;
  readonly summary: string;
  readonly issues: readonly DeliverableReviewIssue[];
  readonly model: string | null;
  readonly auditorConversationId: string | null;
  readonly auditedAt: string;
}

export interface DeliverableItem {
  readonly key: string;
  readonly kind: DeliverableKind;
  readonly name: string;
  readonly path?: string;
  readonly attachmentIndex?: number;
  readonly mediaReviewId?: string;
  readonly mime?: string;
  readonly bytes?: number;
  readonly review?: DeliverableReviewRecord | null;
}

export interface TextResultAuditSummary {
  readonly id: string;
  readonly verdict: AuditVerdict;
  readonly recommendation?: AuditRecommendation | null;
  readonly auditTier?: AuditTier;
  readonly deepStatus?: DeepAuditStatus;
  readonly notes: string;
  readonly requirementSummary?: string | null;
  readonly auditedAt: string;
  readonly findings?: readonly AuditFinding[];
}

export interface DocPreviewPayload {
  readonly name: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly bytes: number;
}

export interface DeliveryDossierPayload {
  readonly item: TextResult;
  readonly deliverables: readonly DeliverableItem[];
  readonly currentAudit: AuditRecord | null;
  readonly auditHistory: readonly AuditRecord[];
  readonly audits: readonly AuditRecord[];
  readonly deliverableReviews: readonly DeliverableReviewRecord[];
  readonly summaries: readonly ResultSummary[];
  readonly mediaItems: readonly MediaItem[];
  readonly pendingAttention?: AttentionRecord | null;
  readonly isLatestTicketDelivery?: boolean;
  readonly pendingMediaCount?: number;
  readonly evidenceSummary?: {
    readonly fileExists: boolean;
    readonly modifiedFiles: readonly string[];
    readonly commandsTotal: number;
    readonly commandsFailed: number;
    readonly claimRisks: readonly string[];
    readonly suggestedVerdict: AuditVerdict;
  } | null;
}

export interface TextResult {
  attachments?: string[];
  legacyMedia?: boolean;
  id: string;
  projectId: string;
  projectName: string;
  conversationId: string;
  ticketId: string | null;
  ticketStage?: TicketStage | null;
  step: number;
  title: string;
  excerpt: string;
  chars: number;
  finishedAt: string;
  readAt: string | null;
  needsAction: boolean;
  decision?: TextResultDecision | null;
  decisionNote?: string | null;
  decidedAt?: string | null;
  completionStatus?: CompletionStatus;
  digest?: StructuredResultDigest | null;
  deliverables?: readonly DeliverableItem[];
  latestAudit?: TextResultAuditSummary | null;
  deliverableReviews?: readonly DeliverableReviewRecord[];
}
export interface ResultSummary {
  model: string;
  status: 'running' | 'ready' | 'failed';
  text: string;
  createdAt: string;
  structured?: StructuredResultDigest | null;
}
export interface ResultRequest {
  action: 'list' | 'read' | 'mark' | 'summarize' | 'follow' | 'thumbnail' | 'attachment' | 'local' | 'dossier' | 'read_doc' | 'audit' | 'decide';
  index?: number;
  docIndex?: number;
  fingerprint?: string;
  id?: string;
  projectId?: string;
  unread?: boolean;
  pendingDecision?: boolean;
  onlyTickets?: boolean;
  offset?: number;
  model?: string;
  auditModel?: string;
  visualOnly?: boolean;
  decision?: 'approve' | 'reject';
  note?: string;
  message?: string;
  op?: LocalMediaAction;
}
export interface ResultResponse {
  data?: string;
  unverified?: boolean;
  attachment?: { mime: string; bytes: number; fingerprint: string; unverified?: boolean };
  items?: TextResult[];
  more?: boolean;
  body?: string;
  summaries?: ResultSummary[];
  notice?: string;
  dossier?: DeliveryDossierPayload;
  docPreview?: DocPreviewPayload;
}
export interface DeckLiveState {
  readonly textInbox?: { unread: number; latest: TextResult[]; illustrated?: TextResult[] };
  readonly mediaPending?: {
    projectId: string;
    ticketId?: string;
    conversationId: string;
    images: number;
    videos: number;
    firstId: string;
    firstMime?: string;
    covers?: { id: string; mime: string; order: number }[];
  }[];
  readonly generatedAt: string;
  readonly viewHint?: 'global' | 'aux_pane' | 'inline';
  readonly runtimeEnv: {
    readonly hasLsAddress: boolean;
    readonly hasCsrfToken: boolean;
  };
  readonly kpis: DeckKpis;
  readonly superAgentBrief: SuperAgentBrief;
  readonly memoryStats?: MemoryStats;
  readonly settings?: DeckUserSettings;
  readonly teamMemoryStatus?: TeamMemoryDiagnosticStatus;
  readonly teamMemoryEffective?: TeamMemoryUserConfig;
  readonly availableModels?: readonly ModelOption[];
  readonly bridgeStatus?: DeckBridgeStatus;
  readonly attentionQueue: readonly AttentionRecord[];
  readonly projects: readonly ProjectDeckCard[];
  readonly recentEvents: readonly ActivityEventRecord[];
  readonly superAgentThreads?: readonly ConversationThreadSummary[];
}

export interface ProjectMemoryRecord {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly kind: MemoryKind;
  readonly factKey: string | null;
  readonly title: string;
  readonly content: string;
  readonly verificationTier: MemoryVerificationTier;
  readonly status: MemoryStatus;
  readonly sourceType: MemorySourceType;
  readonly sourceConversationId: string | null;
  readonly sourceRef: string | null;
  readonly evidence: string;
  readonly supersedesId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionCatalogRecord {
  readonly conversationId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly preview: string;
  readonly status: string;
  readonly stepCount: number;
  readonly lastModifiedTime: string;
  readonly lastModifiedMs: number;
  readonly notFullyIdle: boolean;
  readonly topics: readonly string[];
  readonly indexedAt: string;
}

export interface MemoryStats {
  readonly totalActiveMemories: number;
  readonly projectBriefCount: number;
  readonly indexedSessionsCount: number;
  readonly codexRolloutsCount: number;
  readonly lastSyncAt: string | null;
}

export interface MemorySyncReport {
  readonly syncedAt: string;
  readonly projectsScanned: number;
  readonly sessionsIndexed: number;
  readonly briefsUpdated: number;
  readonly codexFilesScanned: number;
  readonly codexRolloutsSaved: number;
}

export interface TicketDetailPayload {
  readonly selectedConversationId?: string | null;
  readonly ticket: TicketRecord | null;
  readonly project: ProjectInfo | null;
  readonly assignments: readonly AssignmentRecord[];
  readonly reports: readonly ReportRecord[];
  readonly attentions: readonly AttentionRecord[];
  readonly audits: readonly AuditRecord[];
  readonly events: readonly ActivityEventRecord[];
  readonly liveSnapshots: readonly LiveActionSnapshot[];
  readonly evidence: AuditEvidence | null;
  readonly conversations: readonly ConversationSummary[];
  readonly summaryPacket: ProjectSummaryPacket | null;
  readonly reviseStatus?: AuditReviseStatus | null;
  readonly turnDigest?: TurnDigest | null;
  readonly memories?: readonly ProjectMemoryRecord[];
  readonly catalogSessions?: readonly SessionCatalogRecord[];
  readonly teamMemory?: TeamMemoryProjectPanelState;
}
