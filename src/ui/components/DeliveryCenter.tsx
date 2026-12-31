import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CompletionStatus,
  DeliverableItem,
  DeliverableReviewRecord,
  DeliverableReviewStatus,
  DeliveryDossierPayload,
  DocPreviewPayload,
  MediaRequest,
  MediaResponse,
  ModelOption,
  ResultRequest,
  ResultResponse,
  TextResult,
} from '../../core/types.js';
import { MediaContextMenu, type MediaMenuState } from './MediaContextMenu';
import { MediaReview } from './MediaReview';
import { AttachmentTile, AttachmentViewer, Report } from './ResultCenter';
import './results.css';
import './delivery.css';

type ResultCall = (args: ResultRequest) => Promise<ResultResponse>;
type MediaCall = (args: MediaRequest) => Promise<MediaResponse>;
export type DeliveryCenterTab = 'all' | 'pending' | 'tickets' | 'media';

const COMPLETION_META: Readonly<Record<CompletionStatus, { label: string; tone: string }>> = {
  completed: { label: '已完成', tone: 'is-ok' },
  completed_with_pending: { label: '已完成 · 待实机', tone: 'is-warn' },
  partial: { label: '部分完成', tone: 'is-warn' },
  needs_decision: { label: '需你拍板', tone: 'is-info' },
  failed: { label: '执行失败 / 风险', tone: 'is-bad' },
};

function resolveDisplayStatus(item: TextResult | undefined): { label: string; tone: string } {
  if (item?.decision === 'rejected') {
    return { label: '已退回修改', tone: 'is-bad' };
  }
  if (item?.ticketId && item.ticketStage === 'completed') {
    return { label: '已验收通过', tone: 'is-ok' };
  }
  if (item?.decision === 'approved') {
    return { label: '已通过', tone: 'is-ok' };
  }
  if (item?.decision === 'replied') {
    return { label: '已回复', tone: 'is-ok' };
  }
  if (item?.ticketId && item.ticketStage === 'stopped') {
    return { label: '工单已终止', tone: '' };
  }
  if (item?.ticketId && item.ticketStage === 'dropped') {
    return { label: '工单已放弃', tone: '' };
  }
  return COMPLETION_META[item?.completionStatus ?? item?.digest?.completionStatus ?? 'completed'];
}

function modelDisplayLabel(models: readonly ModelOption[], modelId: string): string {
  return models.find((m) => m.id === modelId)?.label ?? modelId;
}

// 所有归属具体项目的会话均视为工单；经 SuperAgent 派发的标为「派发工单」，项目内直接发起的标为「项目工单」，无项目才叫「聊天」。
function isProjectTicket(item: Pick<TextResult, 'projectId' | 'ticketId'> | undefined): boolean {
  return Boolean(item && (item.ticketId || (item.projectId && item.projectId !== 'outside-of-project')));
}

function deliveryKindLabel(item: Pick<TextResult, 'projectId' | 'ticketId'> | undefined): string {
  if (!item || !isProjectTicket(item)) return '聊天';
  return item.ticketId ? '派发工单' : '项目工单';
}

const REVIEW_META: Readonly<Record<DeliverableReviewStatus, { label: string; tone: string }>> = {
  pass: { label: '已审通过', tone: 'is-ok' },
  warning: { label: '排版/提示', tone: 'is-warn' },
  defect: { label: '发现瑕疵', tone: 'is-bad' },
  visual_unavailable: { label: '未视觉审', tone: 'is-warn' },
  unreviewed: { label: '未审', tone: '' },
};

const dateFmt = (s: string) =>
  new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isPreviewableDoc = (name: string) => /\.(?:md|mdx|txt|csv|json|log|ya?ml)$/i.test(name);

function formatDeliverableCounts(items: readonly DeliverableItem[] | undefined): string {
  if (!items || items.length === 0) return '';
  const c = { image: 0, video: 0, document: 0, code: 0, artifact: 0 };
  for (const it of items) c[it.kind] += 1;
  return [
    c.image && `图 ${c.image}`,
    c.video && `视频 ${c.video}`,
    c.document && `文档 ${c.document}`,
    c.code && `代码 ${c.code}`,
    c.artifact && `产物 ${c.artifact}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function worstReviewStatus(reviews: readonly DeliverableReviewRecord[] | undefined): DeliverableReviewStatus | null {
  if (!reviews || reviews.length === 0) return null;
  if (reviews.some((r) => r.status === 'defect')) return 'defect';
  if (reviews.some((r) => r.status === 'warning')) return 'warning';
  if (reviews.some((r) => r.status === 'visual_unavailable')) return 'visual_unavailable';
  if (reviews.some((r) => r.status === 'pass')) return 'pass';
  return null;
}

// 项目卡片统一紧凑交付摘要：合并文字交付、媒体缩略图与 SuperAgent 审核状态为单一入口。
export function DeliveryCardSummary({
  delivery,
  illustrated,
  pendingMediaCount,
  resultCall,
  showThumbnails,
  onMenu,
  onOpenDelivery,
  onOpenMediaTab,
}: {
  delivery?: TextResult;
  illustrated?: TextResult;
  pendingMediaCount: number;
  resultCall: ResultCall;
  showThumbnails: boolean;
  onMenu?: (menu: MediaMenuState) => void;
  onOpenDelivery: (item: TextResult | null, attachmentIndex?: number) => void;
  onOpenMediaTab: () => void;
}) {
  const main = delivery ?? illustrated;
  if (!main && pendingMediaCount <= 0) return null;
  const compMeta = resolveDisplayStatus(main);
  const revStatus = worstReviewStatus(main?.deliverableReviews);
  const revMeta = revStatus ? REVIEW_META[revStatus] : null;
  const counts = formatDeliverableCounts(main?.deliverables);
  const stripItem = illustrated?.attachments?.length ? illustrated : main?.attachments?.length ? main : undefined;
  const cls = [
    'delivery-card-summary',
    revStatus === 'defect' ? 'is-defect' : pendingMediaCount > 0 ? 'is-pending-media' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section className={cls} data-testid="delivery-card-summary">
      <div className="delivery-card-head">
        <div className="delivery-card-badges">
          {main && <span className="delivery-pill">{deliveryKindLabel(main)}</span>}
          {main && <span className={`delivery-pill ${compMeta.tone}`}>{compMeta.label}</span>}
          {revMeta && <span className={`delivery-pill ${revMeta.tone}`}>审核 · {revMeta.label}</span>}
          {pendingMediaCount > 0 && (
            <button type="button" className="delivery-pill is-warn" onClick={onOpenMediaTab}>
              待审媒体 {pendingMediaCount}
            </button>
          )}
        </div>
        {main && <small className="card-meta">{dateFmt(main.finishedAt)}</small>}
      </div>
      {main && (
        <div className="delivery-card-headline">
          {main.digest?.headline || main.excerpt || main.title}
        </div>
      )}
      {stripItem && showThumbnails && stripItem.attachments && (
        <>
          {main && stripItem.id !== main.id && (
            <small className="card-meta">上次媒体交付 · {dateFmt(stripItem.finishedAt)}</small>
          )}
          <div className="media-strip">
          {stripItem.attachments.slice(0, 6).map((name, i) => (
            <AttachmentTile
              key={stripItem.id + i}
              id={stripItem.id}
              index={i}
              name={name}
              call={resultCall}
              show
              onMenu={onMenu}
              open={() => onOpenDelivery(stripItem, i)}
            />
          ))}
          {stripItem.attachments.length > 6 && (
            <button
              type="button"
              className="media-more"
              onClick={() => onOpenDelivery(stripItem)}
            >
              +{stripItem.attachments.length - 6}
            </button>
          )}
        </div>
        </>
      )}
      <div className="delivery-card-foot">
        <small className="card-meta">{counts || (main ? `${main.chars} 字` : '')}</small>
        <button
          type="button"
          className="delivery-card-link"
          onClick={() => (main ? onOpenDelivery(main) : onOpenMediaTab())}
        >
          查看交付验收单 ›
        </button>
      </div>
    </section>
  );
}

function DeliveryDetailPane({
  item,
  resultCall,
  models,
  preferredSummaryModel,
  preferredAuditModel,
  autoTextSummary,
  thumbnails,
  toggleThumbnails,
  initialAttachment,
  openFile,
  saveMemory,
  onSaveSettings,
  onOpenMediaForProject,
  refreshParent,
  onMenu,
}: {
  item: TextResult;
  resultCall: ResultCall;
  models: readonly ModelOption[];
  preferredSummaryModel: string;
  preferredAuditModel: string;
  autoTextSummary: boolean;
  thumbnails: boolean;
  toggleThumbnails: (v: boolean) => void;
  initialAttachment?: number;
  openFile: (file: string) => Promise<boolean>;
  saveMemory: (item: TextResult, text: string) => Promise<void>;
  onSaveSettings?: (patch: {
    readonly autoTextSummary?: boolean;
    readonly summaryModel?: string;
    readonly visualAuditModel?: string | null;
  }) => Promise<void>;
  onOpenMediaForProject?: (projectId: string) => void;
  refreshParent: (detailMounted: boolean) => Promise<void>;
  onMenu: (menu: MediaMenuState) => void;
}) {
  const questionInputRef = useRef<HTMLTextAreaElement>(null);
  const dossierSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [tab, setTab] = useState<'overview' | 'raw'>('overview');
  const [dossier, setDossier] = useState<DeliveryDossierPayload | null>(null);
  const [body, setBody] = useState('');
  const [summaryModel, setSummaryModel] = useState(preferredSummaryModel);
  const [auditModel, setAuditModel] = useState(preferredAuditModel);
  const [docPreview, setDocPreview] = useState<DocPreviewPayload | null>(null);
  const [attachmentIndex, setAttachmentIndex] = useState(initialAttachment);
  const [thumbAttempt, retryThumbs] = React.useReducer((n: number) => n + 1, 0);
  const [question, setQuestion] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  const [read, setRead] = useState(Boolean(item.readAt));
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSummaryModel(preferredSummaryModel);
  }, [preferredSummaryModel]);

  useEffect(() => {
    setAuditModel(preferredAuditModel);
  }, [preferredAuditModel]);

  const loadDossier = useCallback(async () => {
    const req = ++dossierSeqRef.current;
    try {
      const r = await resultCall({ action: 'dossier', id: item.id });
      if (mountedRef.current && req === dossierSeqRef.current && r.dossier) setDossier(r.dossier);
    } catch (e) {
      if (mountedRef.current && req === dossierSeqRef.current) setError(errMsg(e));
    }
  }, [resultCall, item.id]);

  useEffect(() => {
    mountedRef.current = true;
    void loadDossier();
    return () => {
      mountedRef.current = false;
      dossierSeqRef.current += 1;
    };
  }, [loadDossier]);

  useEffect(() => {
    setRead(Boolean((dossier?.item ?? item).readAt));
  }, [dossier?.item?.readAt, item.readAt]);

  useEffect(() => {
    const hide = () => { if (document.hidden) setAttachmentIndex(undefined); };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, []);

  // 按需分片拉取完整原文（避免首屏搬运数十 KB 正文）
  useEffect(() => {
    if (tab !== 'raw' || body) return;
    let active = true;
    void (async () => {
      let text = '';
      while (active) {
        const part = await resultCall({ action: 'read', id: item.id, offset: text.length });
        if (!active) return;
        if (!part.body && part.more) throw new Error('原文读取中断，请重试');
        text += part.body ?? '';
        if (!part.more) {
          setBody(text);
          break;
        }
      }
    })().catch((e) => { if (active) setError(errMsg(e)); });
    return () => { active = false; };
  }, [tab, body, item.id, resultCall]);

  const tileMenu = useMemo(
    () => (m: MediaMenuState) =>
      onMenu({
        ...m,
        run: async (op) => {
          setError('');
          setNote('');
          try {
            const msg = await m.run(op);
            setNote(typeof msg === 'string' && msg ? msg : '已完成');
          } catch (e) {
            setError(errMsg(e));
          }
        },
      }),
    [onMenu],
  );

  const runAction = async (fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const msg = await fn();
      if (mountedRef.current) setNote(msg);
    } catch (e) {
      if (mountedRef.current) setError(errMsg(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const activeItem = dossier?.item ?? item;
  const digest = activeItem.digest;
  const compMeta = resolveDisplayStatus(activeItem);
  const deliverables = dossier?.deliverables ?? activeItem.deliverables ?? [];
  const mediaDeliverables = deliverables.filter((d) => d.kind === 'image' || d.kind === 'video');
  const docDeliverables = deliverables.filter((d) => d.kind === 'document');
  const codeDeliverables = deliverables.filter((d) => d.kind === 'code');
  const artifactDeliverables = deliverables.filter((d) => d.kind === 'artifact');
  // 严格分离当前轮次审核与历史审核：绝不把历史审核作为本轮结论展示或驱动轮询。
  const currentAudit = dossier?.currentAudit ?? null;
  const auditHistory = dossier?.auditHistory ?? [];
  const ev = currentAudit ? (dossier?.evidenceSummary ?? null) : null;
  const summaryOptions = models.some((m) => m.id === summaryModel)
    ? models
    : [{ id: summaryModel, label: summaryModel, tier: 'alias' as const }, ...models];
  const auditOptions = models.some((m) => m.id === auditModel)
    ? models
    : [{ id: auditModel, label: auditModel, tier: 'alias' as const }, ...models];
  const summaryRunning = dossier?.summaries.some((s) => s.status === 'running') ?? false;
  const auditRunning = currentAudit?.deepStatus === 'running' || currentAudit?.deepStatus === 'queued';
  const pendingMediaCount = dossier?.pendingMediaCount ?? 0;
  const isHistoricalTicketDelivery = Boolean(activeItem.ticketId && dossier?.isLatestTicketDelivery === false);
  const isDossierPendingForTicket = Boolean(activeItem.ticketId && dossier === null);
  const isClosedTicket = Boolean(
    activeItem.ticketId &&
      (activeItem.ticketStage === 'completed' ||
        activeItem.ticketStage === 'stopped' ||
        activeItem.ticketStage === 'dropped'),
  );

  useEffect(() => {
    if (!summaryRunning && !auditRunning) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadDossier();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [summaryRunning, auditRunning, loadDossier]);

  return (
    <section className="result-reader">
      <header>
        <div className="delivery-card-badges">
          <span className="delivery-pill">{deliveryKindLabel(activeItem)}</span>
          <span className={`delivery-pill ${compMeta.tone}`}>{compMeta.label}</span>
          <small>
            {activeItem.projectName} / 会话 {activeItem.conversationId.slice(0, 8)} · 第 {activeItem.step} 步 ·{' '}
            {dateFmt(activeItem.finishedAt)}
          </small>
        </div>
        <h2>{activeItem.title}</h2>
        <div className="review-row">
          <button type="button" aria-pressed={tab === 'overview'} onClick={() => setTab('overview')}>
            交付总览
          </button>
          <button type="button" aria-pressed={tab === 'raw'} onClick={() => setTab('raw')}>
            完整原文（{activeItem.chars} 字）
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void runAction(async () => {
                await resultCall({ action: 'mark', id: activeItem.id, unread: read });
                if (mountedRef.current) setRead(!read);
                await refreshParent(mountedRef.current);
                return read ? '已标为未读' : '已标记已阅';
              })
            }
          >
            {read ? '标为未读' : '标为已阅'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setMemoryDraft(memoryDraft !== null ? null : digest?.headline || activeItem.excerpt)}
          >
            {memoryDraft !== null ? '取消保存' : '存为项目记忆'}
          </button>
        </div>
      </header>

      <div className="result-content">
        {tab === 'overview' && (
          <>
            <section className="delivery-section">
              <div className="delivery-card-head">
                <h3>结论与轻量整理</h3>
                <div className="review-row">
                  <select
                    aria-label="整理模型"
                    value={summaryModel}
                    disabled={busy}
                    onChange={(e) => setSummaryModel(e.target.value)}
                  >
                    {summaryOptions.map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                  </select>
                  {summaryModel !== preferredSummaryModel && onSaveSettings && (
                    <button
                      type="button"
                      data-testid="save-summary-model-btn"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await onSaveSettings({ summaryModel });
                          return `已将默认整理模型保存为 ${modelDisplayLabel(summaryOptions, summaryModel)}`;
                        })
                      }
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        await resultCall({ action: 'summarize', id: activeItem.id, model: summaryModel });
                        await loadDossier();
                        return `已使用 ${modelDisplayLabel(summaryOptions, summaryModel)} 发起整理`;
                      })
                    }
                  >
                    {summaryRunning ? '整理中…' : '重新整理'}
                  </button>
                </div>
              </div>
              <div className="delivery-card-head">
                <small>
                  来源：
                  {digest?.source === 'llm'
                    ? `轻量整理 (${modelDisplayLabel(summaryOptions, digest.model || summaryModel)})`
                    : digest?.source === 'worker_report'
                      ? 'Worker 主动上报'
                      : !autoTextSummary
                        ? '规则提炼（自动轻量整理未开启）'
                        : '规则提炼（等待轻量整理）'}
                </small>
                {!autoTextSummary && digest?.source !== 'llm' && onSaveSettings && (
                  <button
                    type="button"
                    className="delivery-inline-cta"
                    data-testid="enable-auto-summary-btn"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        await onSaveSettings({ autoTextSummary: true, summaryModel });
                        await resultCall({ action: 'summarize', id: activeItem.id, model: summaryModel });
                        await loadDossier();
                        return `已开启自动轻量整理，并用 ${modelDisplayLabel(summaryOptions, summaryModel)} 发起本条整理`;
                      })
                    }
                  >
                    开启自动轻量整理
                  </button>
                )}
              </div>
              <p style={{ margin: 0, fontWeight: 600 }}>{digest?.headline || activeItem.excerpt}</p>
              {digest && digest.completed.length > 0 && (
                <ul className="delivery-list">
                  {digest.completed.map((line, i) => (
                    <li key={i}>已完成：{line}</li>
                  ))}
                </ul>
              )}
              {digest && digest.pending.length > 0 && (
                <ul className="delivery-list">
                  {digest.pending.map((line, i) => (
                    <li key={i} style={{ color: 'var(--c-amber)' }}>待验证 / 未完：{line}</li>
                  ))}
                </ul>
              )}
              <div className="delivery-decision-bar" data-testid="delivery-decision-bar">
                {dossier?.pendingAttention ? (
                  <div style={{ display: 'grid', gap: 6 }}>
                    <small style={{ color: 'var(--link-ink, var(--c-blue))', fontWeight: 600 }}>
                      待拍板：{dossier.pendingAttention.question}
                    </small>
                    {dossier.pendingAttention.options.length > 0 && (
                      <div className="delivery-option-chips">
                        {dossier.pendingAttention.options.map((opt, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className="delivery-option-chip"
                            disabled={busy}
                            onClick={() => {
                              setQuestion(opt);
                              questionInputRef.current?.focus();
                            }}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : digest?.nextDecision ? (
                  <div style={{ display: 'grid', gap: 6 }}>
                    <small style={{ color: 'var(--link-ink, var(--c-blue))', fontWeight: 600 }}>
                      待拍板：{digest.nextDecision}
                    </small>
                    {digest.decisionOptions && digest.decisionOptions.length > 0 && (
                      <div className="delivery-option-chips">
                        {digest.decisionOptions.map((opt, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className="delivery-option-chip"
                            disabled={busy}
                            onClick={() => {
                              setQuestion(opt);
                              questionInputRef.current?.focus();
                            }}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}

                <div className="delivery-card-head">
                  <div className="review-row">
                    {activeItem.decision === 'rejected' ? (
                      <span className="delivery-pill is-bad" data-testid="delivery-decided-pill">
                        ✗ 已退回修改{activeItem.decisionNote ? `：${activeItem.decisionNote.slice(0, 60)}` : ''}
                      </span>
                    ) : activeItem.ticketId && activeItem.ticketStage === 'completed' ? (
                      <span className="delivery-pill is-ok" data-testid="delivery-decided-pill">
                        ✓ 已验收通过
                      </span>
                    ) : activeItem.decision === 'approved' ? (
                      <span className="delivery-pill is-ok" data-testid="delivery-decided-pill">
                        {isProjectTicket(activeItem) ? '✓ 已通过本次工单' : '✓ 已通过本次聊天'}
                      </span>
                    ) : activeItem.decision === 'replied' ? (
                      <span className="delivery-pill is-ok" data-testid="delivery-decided-pill">
                        ✓ 已回复原会话
                      </span>
                    ) : activeItem.ticketId && (activeItem.ticketStage === 'stopped' || activeItem.ticketStage === 'dropped') ? (
                      <span className="delivery-pill" data-testid="delivery-decided-pill">
                        {activeItem.ticketStage === 'stopped' ? '工单已终止' : '工单已放弃'}
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="media-approve"
                          data-testid="delivery-approve-btn"
                          disabled={busy || isDossierPendingForTicket || (Boolean(activeItem.ticketId) && (pendingMediaCount > 0 || isHistoricalTicketDelivery))}
                          onClick={() =>
                            void runAction(async () => {
                              const r = await resultCall({ action: 'decide', id: activeItem.id, decision: 'approve' });
                              if (mountedRef.current) {
                                setRead(true);
                                setRejectOpen(false);
                                await Promise.all([loadDossier(), refreshParent(true)]);
                              } else {
                                await refreshParent(false);
                              }
                              return r.notice || '已通过本次交付';
                            })
                          }
                        >
                          {activeItem.ticketId
                            ? '通过验收（结束工单）'
                            : isProjectTicket(activeItem)
                              ? '通过本次工单'
                              : '通过本次聊天'}
                        </button>
                        {!isClosedTicket && !isHistoricalTicketDelivery && (
                          <button
                            type="button"
                            className="delivery-reject-btn"
                            data-testid="delivery-reject-toggle-btn"
                            disabled={busy || isDossierPendingForTicket}
                            onClick={() => setRejectOpen((v) => !v)}
                          >
                            不通过 · 退回修改
                          </button>
                        )}
                      </>
                    )}
                    {!isClosedTicket &&
                      !isHistoricalTicketDelivery &&
                      (activeItem.decision === 'approved' || activeItem.decision === 'replied') && (
                        <button
                          type="button"
                          data-testid="delivery-reject-toggle-btn"
                          disabled={busy}
                          onClick={() => setRejectOpen((v) => !v)}
                        >
                          退回修改
                        </button>
                      )}
                  </div>
                  {!activeItem.decision && !isClosedTicket && !isHistoricalTicketDelivery && pendingMediaCount === 0 && (
                    <small className="card-meta">「通过」仅收口当前交付，不会唤醒原会话继续下一步</small>
                  )}
                </div>
                {Boolean(activeItem.ticketId) && pendingMediaCount > 0 && !isClosedTicket && (
                  <div className="review-row" data-testid="delivery-media-blocker">
                    <small style={{ color: 'var(--c-amber)', fontWeight: 600 }}>
                      还有 {pendingMediaCount} 项正式媒体待审核，处理完毕后方可结束工单。
                    </small>
                    {onOpenMediaForProject && (
                      <button
                        type="button"
                        className="delivery-inline-cta"
                        onClick={() => onOpenMediaForProject(activeItem.projectId)}
                      >
                        前往媒体审核
                      </button>
                    )}
                  </div>
                )}
                {isHistoricalTicketDelivery && !isClosedTicket && (
                  <small className="card-meta" data-testid="delivery-history-hint" style={{ color: 'var(--c-amber)' }}>
                    当前为历史轮次报告，仅支持阅读与保存记忆；请切换到该工单最新一轮进行验收或退回修改。
                  </small>
                )}

                {rejectOpen && (
                  <div className="delivery-reject-box" data-testid="delivery-reject-box">
                    <small style={{ fontWeight: 600 }}>填写不通过原因与修改评语（必填）：</small>
                    <textarea
                      aria-label="不通过评语和理由"
                      data-testid="delivery-reject-note"
                      placeholder="例如：请改用双面 FPC 方案 B，并补齐活动段尺寸说明…"
                      rows={2}
                      maxLength={4000}
                      value={rejectReason}
                      disabled={busy}
                      onChange={(e) => setRejectReason(e.target.value)}
                    />
                    <div className="review-row">
                      <button
                        type="button"
                        className="delivery-reject-btn"
                        data-testid="delivery-reject-submit-btn"
                        disabled={busy || !rejectReason.trim()}
                        onClick={() =>
                          void runAction(async () => {
                            const r = await resultCall({
                              action: 'decide',
                              id: activeItem.id,
                              decision: 'reject',
                              note: rejectReason.trim(),
                            });
                            if (mountedRef.current) {
                              setRejectReason('');
                              setRejectOpen(false);
                              setRead(true);
                              await Promise.all([loadDossier(), refreshParent(true)]);
                            } else {
                              await refreshParent(false);
                            }
                            return r.notice || '已附评语退回原会话修改';
                          })
                        }
                      >
                        确认退回修改
                      </button>
                      <button type="button" disabled={busy} onClick={() => setRejectOpen(false)}>
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>

            <section className="delivery-section">
              <div className="delivery-card-head">
                <h3>交付物总览（{deliverables.length} 项）</h3>
                {mediaDeliverables.length > 0 && (
                  <div className="review-row">
                    {thumbnails && (
                      <button type="button" onClick={() => retryThumbs()}>重新加载缩略图</button>
                    )}
                    <button type="button" onClick={() => toggleThumbnails(!thumbnails)}>
                      {thumbnails ? '隐藏缩略图' : '显示缩略图'}
                    </button>
                  </div>
                )}
              </div>

              {mediaDeliverables.length > 0 && (
                <div className="attachment-grid">
                  {mediaDeliverables.map((d) => {
                    const idx = d.attachmentIndex ?? 0;
                    const revMeta = d.review ? REVIEW_META[d.review.status] : null;
                    return (
                      <div key={d.key} className="delivery-tile-wrap">
                        <AttachmentTile
                          key={`${thumbAttempt}-${idx}`}
                          id={activeItem.id}
                          index={idx}
                          name={d.name}
                          show={thumbnails}
                          call={resultCall}
                          onMenu={tileMenu}
                          open={() => setAttachmentIndex(idx)}
                        />
                        {revMeta && (
                          <div className="delivery-issue-box">
                            <span className={`delivery-pill ${revMeta.tone}`}>{revMeta.label}</span>
                            {d.review?.summary && <div style={{ marginTop: 4 }}>{d.review.summary}</div>}
                            {d.review?.issues.map((iss, k) => (
                              <small key={k} style={{ display: 'block', color: 'var(--c-amber)' }}>
                                [{iss.severity}]{iss.location ? ` ${iss.location}:` : ''} {iss.detail}
                              </small>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {docDeliverables.length > 0 && (
                <div className="delivery-doc-list">
                  {docDeliverables.map((doc, idx) => (
                    <div key={doc.key} className="delivery-doc-row">
                      <span>📄 {doc.name}</span>
                      <div className="review-row">
                        {isPreviewableDoc(doc.name) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                const res = await resultCall({ action: 'read_doc', id: activeItem.id, docIndex: idx });
                                if (res.docPreview) setDocPreview(res.docPreview);
                                return `已打开文档预览：${doc.name}`;
                              })
                            }
                          >
                            内置预览
                          </button>
                        )}
                        {doc.path && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                if (!(await openFile(doc.path!))) throw new Error('宿主未能打开该文档');
                                return '已请求宿主打开文档';
                              })
                            }
                          >
                            打开文档 ↗
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {docPreview && (
                    <div className="delivery-doc-preview" role="region" aria-label={`预览 ${docPreview.name}`}>
                      <div className="delivery-card-head" style={{ marginBottom: 6 }}>
                        <strong>{docPreview.name}</strong>
                        <button type="button" onClick={() => setDocPreview(null)}>收起预览</button>
                      </div>
                      {docPreview.text}
                      {docPreview.truncated && <small style={{ display: 'block' }}>（已截断，仅预览前 128 KiB）</small>}
                    </div>
                  )}
                </div>
              )}

              {artifactDeliverables.length > 0 && (
                <div className="delivery-code-chips">
                  {artifactDeliverables.map((a) => (
                    <span key={a.key} className="delivery-code-chip">📦 {a.name}</span>
                  ))}
                </div>
              )}

              {codeDeliverables.length > 0 && (
                <div className="delivery-code-chips">
                  {codeDeliverables.map((c) => (
                    <span key={c.key} className="delivery-code-chip" title={c.path}>💻 {c.name}</span>
                  ))}
                </div>
              )}

              {deliverables.length === 0 && (
                <small>未检测到显式图片/视频/文档/代码交付物。</small>
              )}

              {attachmentIndex != null && activeItem.attachments?.[attachmentIndex] && (
                <AttachmentViewer
                  key={attachmentIndex}
                  item={activeItem}
                  index={attachmentIndex}
                  select={setAttachmentIndex}
                  call={resultCall}
                  close={() => setAttachmentIndex(undefined)}
                />
              )}
            </section>

            <section className="delivery-section">
              <div className="delivery-card-head">
                <h3>SuperAgent 审核</h3>
                <div className="review-row">
                  <select
                    aria-label="审核模型"
                    value={auditModel}
                    disabled={busy}
                    onChange={(e) => setAuditModel(e.target.value)}
                  >
                    {auditOptions.map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                  </select>
                  {auditModel !== preferredAuditModel && onSaveSettings && (
                    <button
                      type="button"
                      data-testid="save-audit-model-btn"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await onSaveSettings({ visualAuditModel: auditModel });
                          return `已将默认审核模型保存为 ${modelDisplayLabel(auditOptions, auditModel)}`;
                        })
                      }
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    type="button"
                    className="media-approve"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        const r = await resultCall({ action: 'audit', id: activeItem.id, auditModel });
                        await loadDossier();
                        return r.notice || '已启动严格审核';
                      })
                    }
                  >
                    严格审核（含视觉先审）
                  </button>
                  {mediaDeliverables.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const r = await resultCall({ action: 'audit', id: activeItem.id, auditModel, visualOnly: true });
                          await loadDossier();
                          return r.notice || '已启动视觉先审';
                        })
                      }
                    >
                      仅视觉复审
                    </button>
                  )}
                </div>
              </div>
              {ev && (
                <small>
                  客观证据：改 {ev.modifiedFiles.length} 文件 · 执行 {ev.commandsTotal} 命令
                  {ev.commandsFailed > 0 ? `（${ev.commandsFailed} 条失败）` : ''}
                  {ev.claimRisks.length > 0 ? ` · 风险：${ev.claimRisks.join('；')}` : ' · 无硬风险'}
                </small>
              )}
              {currentAudit ? (
                <>
                  <div className="delivery-card-badges">
                    <span className="delivery-pill is-info">{currentAudit.verdict}</span>
                    {currentAudit.recommendation && (
                      <span className={`delivery-pill ${currentAudit.recommendation === 'approve' ? 'is-ok' : currentAudit.recommendation === 'revise' ? 'is-bad' : 'is-warn'}`}>
                        建议：{currentAudit.recommendation === 'approve' ? '放行' : currentAudit.recommendation === 'revise' ? '退回整改' : '人工拍板'}
                      </span>
                    )}
                    <small>{currentAudit.auditTier === 'deep_ai' ? '深度复核' : '规则对拍'} · {dateFmt(currentAudit.auditedAt)}</small>
                  </div>
                  <p style={{ margin: 0 }}>{currentAudit.requirementSummary || currentAudit.notes}</p>
                  {currentAudit.findings && currentAudit.findings.length > 0 && (
                    <ul className="delivery-list">
                      {currentAudit.findings.map((f, idx) => (
                        <li key={idx}>[{f.severity}] {f.title}：{f.evidence}</li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <small data-testid="delivery-unreviewed-hint">
                  {isProjectTicket(activeItem)
                    ? '尚未写入审核结论，可点击「严格审核（含视觉先审）」立即启动。'
                    : '无项目聊天默认仅执行轻量整理；如需严格审核可手动点击上方按钮。'}
                </small>
              )}
              {auditHistory.length > 0 && (
                <details data-testid="delivery-audit-history" style={{ marginTop: 8 }}>
                  <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--text-muted, inherit)' }}>
                    历史轮次审核记录（{auditHistory.length} 条，仅供参考，非本轮结论）
                  </summary>
                  <ul className="delivery-list" style={{ marginTop: 6 }}>
                    {auditHistory.map((h) => (
                      <li key={h.id}>
                        <span>[{h.verdict}]</span> {h.auditTier === 'deep_ai' ? '深度复核' : '规则对拍'} · {dateFmt(h.auditedAt)}：{h.requirementSummary || h.notes}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          </>
        )}

        {tab === 'raw' && (
          body ? <Report text={body} /> : <p>正在加载完整原文…</p>
        )}
      </div>

      <footer>
        {error && <p role="alert">{error}</p>}
        {note && <p role="status">{note}</p>}
        {tab === 'raw' && (
          <div className="review-row" style={{ marginBottom: 6 }}>
            <button
              type="button"
              disabled={!body || busy}
              onClick={() =>
                void runAction(async () => {
                  await navigator.clipboard.writeText(body);
                  return '已复制全文';
                })
              }
            >
              复制全文
            </button>
          </div>
        )}
        {memoryDraft !== null && (
          <div className="review-row">
            <textarea
              aria-label="记忆内容"
              maxLength={2000}
              value={memoryDraft}
              onChange={(e) => setMemoryDraft(e.target.value)}
            />
            <button
              type="button"
              disabled={busy || !memoryDraft.trim()}
              onClick={() =>
                void runAction(async () => {
                  await saveMemory(activeItem, memoryDraft.trim());
                  setMemoryDraft(null);
                  return '已保存项目记忆';
                })
              }
            >
              确认保存
            </button>
          </div>
        )}
        <div className="review-row">
          <textarea
            ref={questionInputRef}
            aria-label="追问原会话"
            placeholder={`追问 ${activeItem.projectName} 的原会话…`}
            rows={2}
            value={question}
            disabled={busy}
            maxLength={8000}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <button
            type="button"
            className="media-approve"
            disabled={!question.trim() || busy}
            onClick={() =>
              void runAction(async () => {
                const r = await resultCall({ action: 'follow', id: activeItem.id, message: question.trim() });
                if (mountedRef.current) {
                  setQuestion('');
                  setRead(true);
                  await Promise.all([loadDossier(), refreshParent(true)]);
                } else {
                  await refreshParent(false);
                }
                return r.notice || '已发送追问';
              })
            }
          >
            发送追问
          </button>
        </div>
      </footer>
    </section>
  );
}

// 统一任务交付验收台：合并成果中心、媒体待审与单件视觉审验结果。
export function DeliveryCenter({
  initial,
  initialTab = 'all',
  initialMediaProjectId = '',
  initialAttachment,
  mediaPendingCount,
  resultCall,
  mediaCall,
  models,
  preferredSummaryModel,
  preferredAuditModel,
  autoTextSummary = true,
  thumbnails,
  toggleThumbnails,
  openFile,
  saveMemory,
  onSaveSettings,
  refresh,
  close,
}: {
  initial: TextResult | null;
  initialTab?: DeliveryCenterTab;
  initialMediaProjectId?: string;
  initialAttachment?: number;
  mediaPendingCount: number;
  resultCall: ResultCall;
  mediaCall: MediaCall;
  models: readonly ModelOption[];
  preferredSummaryModel: string;
  preferredAuditModel: string;
  autoTextSummary?: boolean;
  thumbnails: boolean;
  toggleThumbnails: (v: boolean) => void;
  openFile: (file: string) => Promise<boolean>;
  saveMemory: (item: TextResult, text: string) => Promise<void>;
  onSaveSettings?: (patch: {
    readonly autoTextSummary?: boolean;
    readonly summaryModel?: string;
    readonly visualAuditModel?: string | null;
  }) => Promise<void>;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const seq = useRef(0);
  const centerMountedRef = useRef(true);
  const [tab, setTab] = useState<DeliveryCenterTab>(initialTab);
  const tabRef = useRef<DeliveryCenterTab>(initialTab);
  tabRef.current = tab;
  const [mediaProjectId, setMediaProjectId] = useState(initialMediaProjectId);
  const mediaProjectIdRef = useRef(initialMediaProjectId);
  mediaProjectIdRef.current = mediaProjectId;
  const [items, setItems] = useState<TextResult[]>([]);
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<TextResult | null>(initial);
  const selectedIdRef = useRef<string | null>(initial?.id ?? null);
  selectedIdRef.current = selected?.id ?? null;
  const [error, setError] = useState('');
  const [menu, setMenu] = useState<MediaMenuState | null>(null);

  const loadList = useCallback(
    async (
      targetTab: DeliveryCenterTab,
      append = false,
      keepId = selectedIdRef.current,
      opts: { readonly navigate?: boolean } = {},
    ) => {
      const navigate = opts.navigate !== false;
      if (targetTab === 'media') {
        if (navigate && centerMountedRef.current) {
          seq.current += 1;
          tabRef.current = 'media';
          setTab('media');
        }
        return;
      }
      if (!navigate && (!centerMountedRef.current || tabRef.current === 'media' || tabRef.current !== targetTab)) {
        return;
      }
      if (navigate && centerMountedRef.current) {
        tabRef.current = targetTab;
        setTab(targetTab);
      }
      const req = ++seq.current;
      try {
        const r = await resultCall({
          action: 'list',
          pendingDecision: targetTab === 'pending',
          onlyTickets: targetTab === 'tickets',
          offset: append ? items.length : 0,
        });
        if (!centerMountedRef.current || req !== seq.current || tabRef.current !== targetTab) return;
        const next = [...(append ? items : []), ...(r.items ?? [])];
        setItems(next);
        setMore(Boolean(r.more));
        setError('');
        const currentKeepId = selectedIdRef.current ?? keepId;
        const keepMatch = currentKeepId ? next.find((m) => m.id === currentKeepId) : undefined;
        setSelected((prev) => keepMatch ?? (prev && prev.id === currentKeepId && targetTab === 'all' ? prev : next[0] ?? null));
      } catch (e) {
        if (centerMountedRef.current && req === seq.current && tabRef.current === targetTab) setError(errMsg(e));
      }
    },
    [resultCall, items.length],
  );

  React.useLayoutEffect(() => {
    centerMountedRef.current = true;
    const el = ref.current!;
    el.showModal();
    if (initialTab !== 'media') void loadList(initialTab, false, initial?.id ?? null);
    const hide = () => { if (document.hidden) setMenu(null); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      centerMountedRef.current = false;
      seq.current += 1;
      document.removeEventListener('visibilitychange', hide);
      el.close();
    };
  }, []);

  return (
    <dialog ref={ref} className="media-dialog text-center" aria-label="交付验收台" onCancel={close}>
      <div className="review-row">
        <h2>交付验收台</h2>
        <button type="button" aria-pressed={tab === 'all'} onClick={() => void loadList('all')}>全部交付</button>
        <button type="button" aria-pressed={tab === 'pending'} onClick={() => void loadList('pending')}>待我验收</button>
        <button type="button" aria-pressed={tab === 'tickets'} onClick={() => void loadList('tickets')}>仅工单</button>
        <button
          type="button"
          aria-pressed={tab === 'media'}
          onClick={() => {
            seq.current += 1;
            const nextProj = initialMediaProjectId;
            mediaProjectIdRef.current = nextProj;
            tabRef.current = 'media';
            setMediaProjectId(nextProj);
            setTab('media');
          }}
        >
          媒体待审{mediaPendingCount > 0 ? ` · ${mediaPendingCount}` : ''}
        </button>
        {tab === 'media' && mediaProjectId && (
          <button
            type="button"
            onClick={() => {
              mediaProjectIdRef.current = '';
              setMediaProjectId('');
            }}
          >
            查看全部项目媒体
          </button>
        )}
        {tab !== 'media' && <button type="button" onClick={() => void loadList(tab)}>刷新</button>}
        <button type="button" className="media-close" onClick={close}>关闭 ×</button>
      </div>

      {error && <p role="alert">{error}</p>}

      {tab === 'media' ? (
        <div className="delivery-media-embedded">
          <MediaReview
            key={mediaProjectId || '__all__'}
            embedded
            projectId={mediaProjectId}
            call={mediaCall}
            initialThumbnails={thumbnails}
            onThumbnailsChange={toggleThumbnails}
            close={() => void loadList('all')}
            refresh={refresh}
          />
        </div>
      ) : (
        <div className="result-layout">
          <nav aria-label="交付记录列表">
            {items.map((it) => {
              const st = resolveDisplayStatus(it);
              const rev = worstReviewStatus(it.deliverableReviews);
              const revMeta = rev ? REVIEW_META[rev] : null;
              return (
                <button
                  type="button"
                  key={it.id}
                  aria-pressed={selected?.id === it.id}
                  onClick={() => { setMenu(null); setSelected(it); }}
                >
                  <small>
                    {!it.readAt && '● '}
                    {deliveryKindLabel(it)} · {it.projectName} · {dateFmt(it.finishedAt)}
                  </small>
                  <strong>{it.title}</strong>
                  <span>{it.digest?.headline || it.excerpt}</span>
                  <div className="delivery-card-badges">
                    <span className={`delivery-pill ${st.tone}`}>{st.label}</span>
                    {revMeta && <span className={`delivery-pill ${revMeta.tone}`}>{revMeta.label}</span>}
                    {it.deliverables && it.deliverables.length > 0 && (
                      <small>{formatDeliverableCounts(it.deliverables)}</small>
                    )}
                  </div>
                </button>
              );
            })}
            {more && <button type="button" onClick={() => void loadList(tab, true)}>加载更多</button>}
            {!items.length && !error && <p>暂无符合条件的交付记录</p>}
          </nav>
          {selected && (
            <DeliveryDetailPane
              key={selected.id}
              item={selected}
              resultCall={resultCall}
              models={models}
              preferredSummaryModel={preferredSummaryModel}
              preferredAuditModel={preferredAuditModel}
              autoTextSummary={autoTextSummary}
              thumbnails={thumbnails}
              toggleThumbnails={toggleThumbnails}
              initialAttachment={selected.id === initial?.id ? initialAttachment : undefined}
              openFile={openFile}
              saveMemory={saveMemory}
              onSaveSettings={onSaveSettings}
              onOpenMediaForProject={(pid) => {
                seq.current += 1;
                mediaProjectIdRef.current = pid;
                tabRef.current = 'media';
                setMediaProjectId(pid);
                setTab('media');
              }}
              refreshParent={async (detailMounted) => {
                if (!centerMountedRef.current) return;
                await refresh();
                // 已卸载的详情页或已切至媒体待审时，绝不重新导航父页面或覆盖当前筛选。
                if (!detailMounted || !centerMountedRef.current || tabRef.current === 'media') return;
                await loadList(tabRef.current, false, selectedIdRef.current, { navigate: false });
              }}
              onMenu={setMenu}
            />
          )}
        </div>
      )}

      <MediaContextMenu menu={menu} close={() => setMenu(null)} />
    </dialog>
  );
}
