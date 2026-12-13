import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DeckLiveState,
  ProjectDeckCard,
  TicketControlAction,
  TicketDetailPayload,
} from '../core/types.js';
import {
  createMcpAppBridge,
  type BridgeCallbacks,
  type DeckBridge,
  type DeckSurface,
  type HostCapabilitiesSummary,
} from './bridge';
import { AuditorColumn } from './components/AuditorColumn';
import { DetailDrawer } from './components/DetailDrawer';
import { ProjectCard } from './components/ProjectCard';

export type FilterKey = 'all' | 'needs_action' | 'attention' | 'blocked' | 'audit';

export interface AppProps {
  readonly bridgeFactory?: (callbacks: BridgeCallbacks) => DeckBridge;
  readonly initialState?: DeckLiveState;
  readonly initialSurface?: DeckSurface;
  readonly initialCapabilities?: HostCapabilitiesSummary;
  readonly pollIntervalMs?: number;
}

const DEFAULT_CAPABILITIES: HostCapabilitiesSummary = {
  canCallTools: true,
  canMessage: false,
  canUpdateContext: false,
};

function isDeckLiveState(
  raw: Record<string, unknown> | undefined,
): raw is Record<string, unknown> & DeckLiveState {
  return Boolean(raw && Array.isArray(raw.projects) && raw.kpis && typeof raw.kpis === 'object');
}

export const App: React.FC<AppProps> = ({
  bridgeFactory = createMcpAppBridge,
  initialState,
  initialSurface = 'global',
  initialCapabilities = DEFAULT_CAPABILITIES,
  pollIntervalMs = 2000,
}) => {
  const [liveState, setLiveState] = useState<DeckLiveState | null>(initialState ?? null);
  const [surface, setSurface] = useState<DeckSurface>(initialState?.viewHint ?? initialSurface);
  const [capabilities, setCapabilities] = useState<HostCapabilitiesSummary>(initialCapabilities);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [auxTab, setAuxTab] = useState<'workers' | 'auditor'>('workers');
  const [showIdle, setShowIdle] = useState(false);
  const [idleSearch, setIdleSearch] = useState('');
  const [isHidden, setIsHidden] = useState(() =>
    typeof document !== 'undefined' ? Boolean(document.hidden) : false,
  );
  const [selectedCardKey, setSelectedCardKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<TicketDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const bridgeRef = useRef<DeckBridge | null>(null);
  const surfaceRef = useRef<DeckSurface>(surface);
  surfaceRef.current = surface;

  const refreshLiveState = useCallback(async (hint?: DeckSurface) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    try {
      const next = await bridge.getLiveState(hint ?? surfaceRef.current);
      setLiveState(next);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    const bridge = bridgeFactory({
      onToolInput: (args) => {
        if (!active || !args) return;
        if (
          args.filter === 'all' ||
          args.filter === 'attention' ||
          args.filter === 'blocked'
        ) {
          setFilter(args.filter);
        }
        if (args.viewHint === 'global' || args.viewHint === 'aux_pane') {
          setSurface(args.viewHint);
        }
      },
      onToolResult: (sc, toolName) => {
        if (!active || !sc) return;
        if (isDeckLiveState(sc)) {
          setLiveState(sc);
          const nextSurface =
            sc.viewHint ?? (toolName === 'deck_overview' ? 'inline' : surfaceRef.current);
          setSurface(nextSurface);
        }
        const initFilter = sc.initialFilter;
        if (initFilter === 'all' || initFilter === 'attention' || initFilter === 'blocked') {
          setFilter(initFilter);
        }
      },
      onToolCancelled: (reason) => {
        if (active && reason) setNoticeMsg(`工具调用已取消: ${reason}`);
      },
    });
    bridgeRef.current = bridge;

    void bridge
      .connect()
      .then(async ({ capabilities: caps, surfaceHint }) => {
        if (!active) return;
        setCapabilities(caps);
        setSurface((prev) =>
          initialState?.viewHint ? initialState.viewHint : prev === 'inline' ? prev : surfaceHint,
        );
        if (caps.canCallTools && surfaceHint !== 'inline' && !initialState) {
          await refreshLiveState(surfaceHint);
        }
      })
      .catch((err) => {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      active = false;
      bridge.disconnect();
      bridgeRef.current = null;
    };
  }, [bridgeFactory, initialState, refreshLiveState]);

  useEffect(() => {
    const onVisibilityChange = () => {
      const hiddenNow = Boolean(document.hidden);
      setIsHidden(hiddenNow);
      if (!hiddenNow && surfaceRef.current !== 'inline' && capabilities.canCallTools) {
        void refreshLiveState();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [capabilities.canCallTools, refreshLiveState]);

  useEffect(() => {
    if (isHidden || surface === 'inline' || !capabilities.canCallTools || pollIntervalMs <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshLiveState();
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [isHidden, surface, capabilities.canCallTools, pollIntervalMs, refreshLiveState]);

  const handleSelectCard = useCallback(async (card: ProjectDeckCard) => {
    const bridge = bridgeRef.current;
    const convId =
      card.activeConversations[0]?.conversationId ?? card.recentConversations[0]?.conversationId;
    setSelectedCardKey(card.project.id);
    if (!bridge) return;
    setDetailLoading(true);
    try {
      const data = await bridge.getTicketDetail({
        ticketId: card.activeTicket?.id,
        conversationId: convId,
        projectId: card.project.id,
      });
      setDetail(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const handleControl = useCallback(
    async (action: TicketControlAction, card: ProjectDeckCard | null, note?: string) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const convId =
        card?.activeConversations[0]?.conversationId ??
        card?.recentConversations[0]?.conversationId ??
        detail?.conversations[0]?.conversationId;
      const ticketId = card?.activeTicket?.id ?? detail?.ticket?.id;
      const attentionId = card?.pendingAttention?.id;
      try {
        await bridge.controlTicket({
          action,
          ticketId,
          conversationId: convId,
          attentionId,
          note,
        });
        if (action === 'delete') {
          setDetail(null);
          setSelectedCardKey(null);
        } else if (selectedCardKey && (card || detail)) {
          const targetProjectId = card?.project.id ?? detail?.project?.id;
          const refreshedDetail = await bridge.getTicketDetail({
            ticketId,
            conversationId: convId,
            projectId: targetProjectId,
          });
          setDetail(refreshedDetail);
        }
        await refreshLiveState();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [detail, refreshLiveState, selectedCardKey],
  );

  const handleSendMessage = useCallback(async (text: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const ok = await bridge.sendMessageToAgent(text);
    setNoticeMsg(ok ? '已将指令发送至 SuperAgent 对话' : '发送对话失败或宿主拒绝');
  }, []);

  const handleAttachContext = useCallback(async (label: string, text: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const ok = await bridge.attachContextToAgent(label, text);
    setNoticeMsg(ok ? `已附加上下文胶囊：${label}` : '附加上下文失败');
  }, []);

  const handleOpenWorkspace = useCallback(async (localPath: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const ok = await bridge.openWorkspaceFolder(localPath);
    if (!ok) setNoticeMsg(`无法在侧栏打开路径: ${localPath}`);
  }, []);

  const { activeCards, idleCards, filteredIdleCards } = useMemo(() => {
    const all = liveState?.projects ?? [];
    const active: ProjectDeckCard[] = [];
    const idle: ProjectDeckCard[] = [];

    for (const card of all) {
      if (filter === 'needs_action') {
        if (card.attentionAssessment.highlighted) active.push(card);
      } else if (filter === 'attention') {
        if (card.status === 'attention') active.push(card);
      } else if (filter === 'blocked') {
        if (card.status === 'blocked' || card.status === 'stalled' || card.heartbeatOverdue) {
          active.push(card);
        }
      } else if (filter === 'audit') {
        if (card.summaryPacket.ready && card.status !== 'idle') active.push(card);
      } else if (card.status === 'idle' && !card.attentionAssessment.highlighted) {
        idle.push(card);
      } else {
        active.push(card);
      }
    }

    const q = idleSearch.trim().toLowerCase();
    const filteredIdle = q
      ? idle.filter((c) => c.project.name.toLowerCase().includes(q))
      : idle;

    return { activeCards: active, idleCards: idle, filteredIdleCards: filteredIdle };
  }, [liveState, filter, idleSearch]);

  const kpis = liveState?.kpis;
  const brief = liveState?.superAgentBrief;
  const rootClass = `deck-root surface-${surface}${isHidden ? ' deck-paused' : ''}`;

  const renderCommanderHeader = () => (
    <section className="org-commander" aria-label="SuperAgent 总控总编室">
      <div className="commander-top">
        <div>
          <div className="commander-kicker">
            <span>SUPERAGENT 总控总编室 · 组织架构总览</span>
            <button type="button" className="btn" onClick={() => void refreshLiveState()}>
              立即刷新
            </button>
          </div>
          <h1 className="commander-title">
            {brief?.headline ?? '正在连接控制面汇聚各项目进度...'}
          </h1>
          <div className="commander-sub">
            {brief?.subheadline ??
              (isHidden ? '后台已暂停动效与轮询' : '自动监测子 Agent 进度汇报与独立审核准入门禁')}
          </div>
        </div>

        {kpis && (
          <div className="memo-metrics" aria-label="状态统计与筛选">
            <button
              type="button"
              className={`metric-btn${filter === 'all' ? ' is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              <span className="metric-val">{kpis.totalProjects}</span>
              <span className="metric-lbl">全部项目</span>
            </button>
            <button
              type="button"
              className={`metric-btn${filter === 'needs_action' ? ' is-active' : ''}`}
              onClick={() => setFilter('needs_action')}
            >
              <span className="metric-val" style={{ color: 'var(--c-amber)' }}>
                {kpis.needsMyAction}
              </span>
              <span className="metric-lbl">需我处理</span>
            </button>
            <button
              type="button"
              className={`metric-btn${filter === 'blocked' ? ' is-active' : ''}`}
              onClick={() => setFilter('blocked')}
            >
              <span className="metric-val" style={{ color: 'var(--c-red)' }}>
                {kpis.blockedOrStalled + kpis.reportOverdue}
              </span>
              <span className="metric-lbl">卡死/逾期</span>
            </button>
            <button
              type="button"
              className={`metric-btn${filter === 'audit' ? ' is-active' : ''}`}
              onClick={() => setFilter('audit')}
            >
              <span className="metric-val" style={{ color: 'var(--c-green)' }}>
                {kpis.auditPending}
              </span>
              <span className="metric-lbl">待审核汇总</span>
            </button>
            <button
              type="button"
              className={`metric-btn${filter === 'attention' ? ' is-active' : ''}`}
              onClick={() => setFilter('attention')}
            >
              <span className="metric-val" style={{ color: 'var(--c-blue)' }}>
                {kpis.working}
              </span>
              <span className="metric-lbl">执行中</span>
            </button>
          </div>
        )}
      </div>

      {brief && brief.actionItems.length > 0 && surface !== 'inline' && (
        <div className="highlight-strip" data-testid="superagent-highlight-strip">
          <strong style={{ fontSize: 12 }}>SuperAgent 高亮待办：</strong>
          {brief.actionItems.slice(0, 6).map((item) => {
            const targetCard = liveState?.projects.find((p) => p.project.id === item.projectId);
            return (
              <button
                key={item.projectId}
                type="button"
                className={`highlight-pill urgency-${item.urgency}`}
                onClick={() => targetCard && void handleSelectCard(targetCard)}
              >
                <strong>[{item.reasonLabel}]</strong>
                <span>{item.projectName}</span>
                <span className="card-meta">{item.actionPrompt}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );

  if (surface === 'inline') {
    const topInline = activeCards.slice(0, 5);
    return (
      <main className={rootClass}>
        {renderCommanderHeader()}
        <div className="dept-grid" style={{ marginTop: 10 }}>
          {topInline.length === 0 ? (
            <div className="card-meta">当前所有项目均处于平稳空闲状态。</div>
          ) : (
            topInline.map((card) => (
              <ProjectCard
                key={card.project.id}
                card={card}
                surface={surface}
                capabilities={capabilities}
                selected={false}
                compact
                onSelect={(c) => void handleSelectCard(c)}
                onControl={(action, c, note) => void handleControl(action, c, note)}
                onSendMessage={(t) => void handleSendMessage(t)}
                onAttachContext={(l, t) => void handleAttachContext(l, t)}
                onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
              />
            ))
          )}
        </div>
      </main>
    );
  }

  const renderWorkersPanel = () => (
    <section className="col-panel" aria-label="各项目执行部门">
      <div className="col-title-row">
        <div>
          <strong style={{ fontSize: 13.5 }}>左翼 · 各项目执行部门（同等级并列）</strong>
          <div className="card-meta">
            子 Agent 定时汇报进度；只有走完「② 汇总」的项目才进入右侧独立审核部
          </div>
        </div>
        <span className="stamp st-blue">
          活跃关注 {activeCards.length} · 空闲 {idleCards.length}
        </span>
      </div>

      {activeCards.length === 0 ? (
        <div
          className="dept-card fx-idle"
          data-testid="empty-active-state"
          style={{ textAlign: 'center', padding: '18px 14px' }}
        >
          <div>当前筛选下暂无活跃或需处理项目</div>
          <div className="card-meta">
            {idleCards.length > 0
              ? `下方索引表收纳了 ${idleCards.length} 个空闲项目，可随时展开查看。`
              : '派发任务或启动对话后，各项目将在此并列呈现。'}
          </div>
        </div>
      ) : (
        <div className="dept-grid" data-testid="parallel-dept-grid">
          {activeCards.map((card) => (
            <ProjectCard
              key={card.project.id}
              card={card}
              surface={surface}
              capabilities={capabilities}
              selected={selectedCardKey === card.project.id}
              onSelect={(c) => void handleSelectCard(c)}
              onControl={(action, c, note) => void handleControl(action, c, note)}
              onSendMessage={(t) => void handleSendMessage(t)}
              onAttachContext={(l, t) => void handleAttachContext(l, t)}
              onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
            />
          ))}
        </div>
      )}

      {idleCards.length > 0 && (
        <div className="idle-index" aria-label="空闲项目索引表">
          <div className="card-head" style={{ alignItems: 'center' }}>
            <strong style={{ fontSize: 12.5 }}>空闲项目索引表 ({filteredIdleCards.length})</strong>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <input
                type="search"
                className="search-input"
                placeholder="筛选项目..."
                value={idleSearch}
                onChange={(e) => setIdleSearch(e.target.value)}
              />
              <button
                type="button"
                className="btn"
                data-testid="toggle-idle-btn"
                onClick={() => setShowIdle((prev) => !prev)}
              >
                {showIdle ? '收起空闲项目' : `展开空闲项目 (${filteredIdleCards.length})`}
              </button>
            </div>
          </div>

          {showIdle ? (
            <div className="dept-grid" data-testid="idle-expanded-grid" style={{ marginTop: 8 }}>
              {filteredIdleCards.map((card) => (
                <ProjectCard
                  key={card.project.id}
                  card={card}
                  surface={surface}
                  capabilities={capabilities}
                  selected={selectedCardKey === card.project.id}
                  onSelect={(c) => void handleSelectCard(c)}
                  onControl={(action, c, note) => void handleControl(action, c, note)}
                  onSendMessage={(t) => void handleSendMessage(t)}
                  onAttachContext={(l, t) => void handleAttachContext(l, t)}
                  onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
                />
              ))}
            </div>
          ) : (
            <div className="idle-table" data-testid="idle-chips-list">
              {filteredIdleCards.map((card) => (
                <button
                  key={card.project.id}
                  type="button"
                  className={`idle-chip${card.project.isSystem ? ' is-sys' : ''}`}
                  onClick={() => void handleSelectCard(card)}
                >
                  {card.project.name}
                  {card.project.isSystem ? ' · 系统' : ''}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );

  const renderAuditorPanel = () => (
    <AuditorColumn
      cards={liveState?.projects ?? []}
      blockedProjectNames={brief?.auditBlockedProjects ?? []}
      capabilities={capabilities}
      onSelect={(c) => void handleSelectCard(c)}
      onControl={(action, c, note) => void handleControl(action, c, note)}
      onSendMessage={(t) => void handleSendMessage(t)}
    />
  );

  return (
    <main className={rootClass}>
      {errorMsg && (
        <div className="risk-box" role="alert" style={{ marginBottom: 8 }}>
          {errorMsg}
        </div>
      )}
      {noticeMsg && (
        <div className="card-meta" style={{ marginBottom: 6 }}>
          {noticeMsg}
        </div>
      )}

      {renderCommanderHeader()}

      {surface === 'aux_pane' ? (
        <>
          <div className="aux-tabs">
            <button
              type="button"
              className={`btn${auxTab === 'workers' ? ' btn-primary' : ''}`}
              onClick={() => setAuxTab('workers')}
            >
              项目部门 ({activeCards.length})
            </button>
            <button
              type="button"
              className={`btn${auxTab === 'auditor' ? ' btn-emerald' : ''}`}
              onClick={() => setAuxTab('auditor')}
            >
              独立审核部 ({kpis?.auditPending ?? 0})
            </button>
          </div>
          {auxTab === 'workers' ? renderWorkersPanel() : renderAuditorPanel()}
        </>
      ) : (
        <>
          <div className="tree-seam" aria-hidden="true">
            <svg viewBox="0 0 1200 30" preserveAspectRatio="none">
              <path
                className="seam-line"
                d="M 600 0 L 600 13 M 340 13 L 960 13 M 340 13 L 340 30 M 960 13 L 960 30"
              />
              <path
                className={`seam-active${(kpis?.auditPending ?? 0) > 0 ? ' on' : ''}`}
                d="M 960 30 L 960 13 L 600 13 L 600 0"
              />
            </svg>
          </div>
          <section className="org-departments">
            {renderWorkersPanel()}
            {renderAuditorPanel()}
          </section>
        </>
      )}

      {(detail || detailLoading) && (
        <DetailDrawer
          detail={detail}
          loading={detailLoading}
          onClose={() => {
            setDetail(null);
            setSelectedCardKey(null);
          }}
          onControl={(action, note) => void handleControl(action, null, note)}
        />
      )}
    </main>
  );
};
