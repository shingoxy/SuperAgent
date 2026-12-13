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
import { DetailDrawer } from './components/DetailDrawer';
import { ProjectCard } from './components/ProjectCard';

export type FilterKey = 'all' | 'attention' | 'blocked' | 'review' | 'working';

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

function isDeckLiveState(raw: Record<string, unknown> | undefined): raw is Record<string, unknown> & DeckLiveState {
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
  const [showIdle, setShowIdle] = useState(false);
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
          args.filter === 'blocked' ||
          args.filter === 'review' ||
          args.filter === 'working'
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
        if (
          initFilter === 'all' ||
          initFilter === 'attention' ||
          initFilter === 'blocked' ||
          initFilter === 'review' ||
          initFilter === 'working'
        ) {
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
        setSurface((prev) => (initialState?.viewHint ? initialState.viewHint : prev === 'inline' ? prev : surfaceHint));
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

  const { activeCards, idleCards } = useMemo(() => {
    const all = liveState?.projects ?? [];
    const active: ProjectDeckCard[] = [];
    const idle: ProjectDeckCard[] = [];

    for (const card of all) {
      if (filter !== 'all') {
        if (filter === 'blocked') {
          if (card.status === 'blocked' || card.status === 'stalled') active.push(card);
        } else if (card.status === filter) {
          active.push(card);
        }
      } else if (card.status === 'idle') {
        idle.push(card);
      } else {
        active.push(card);
      }
    }
    return { activeCards: active, idleCards: idle };
  }, [liveState, filter]);

  const kpis = liveState?.kpis;
  const rootClass = `deck-root surface-${surface}${isHidden ? ' deck-paused' : ''}`;

  if (surface === 'inline') {
    const topInline = (liveState?.projects ?? []).slice(0, 5);
    return (
      <main className={rootClass}>
        <header className="deck-header">
          <div className="deck-brand">
            <h2 className="deck-brand-title">SuperAgent Deck 态势速览</h2>
          </div>
          <span className="deck-sub">
            {kpis ? `共 ${kpis.totalProjects} 个项目` : '等待数据'}
          </span>
        </header>
        {kpis && (
          <div className="kpi-strip">
            <div className="kpi-pill">
              <span className="kpi-label">待拍板</span>
              <span className="kpi-val tone-amber">{kpis.attention}</span>
            </div>
            <div className="kpi-pill">
              <span className="kpi-label">受阻/告警</span>
              <span className="kpi-val tone-coral">{kpis.blockedOrStalled}</span>
            </div>
            <div className="kpi-pill">
              <span className="kpi-label">待验收</span>
              <span className="kpi-val tone-emerald">{kpis.review}</span>
            </div>
            <div className="kpi-pill">
              <span className="kpi-label">执行中</span>
              <span className="kpi-val tone-cyan">{kpis.working}</span>
            </div>
          </div>
        )}
        <div className="cards-grid">
          {topInline.length === 0 ? (
            <div className="card-meta">当前所有项目均处于空闲状态。</div>
          ) : (
            topInline.map((card) => (
              <ProjectCard
                key={card.project.id}
                card={card}
                surface={surface}
                capabilities={capabilities}
                selected={false}
                compact
                onSelect={handleSelectCard}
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

  return (
    <main className={rootClass}>
      <header className="deck-header">
        <div className="deck-brand">
          <svg width="22" height="22" viewBox="0 0 128 128" aria-hidden="true">
            <circle cx="64" cy="64" r="46" fill="none" stroke="#38bdf8" strokeWidth="10" strokeDasharray="190 95" />
            <circle cx="64" cy="64" r="22" fill="#f59e0b" />
          </svg>
          <div>
            <h1 className="deck-brand-title">SuperAgent Deck</h1>
            <div className="deck-sub">
              {liveState
                ? `项目 ${kpis?.totalProjects ?? 0} · 活跃对话 ${kpis?.activeConversations ?? 0} · ${
                    isHidden ? '后台已暂停流光' : '实时监控中'
                  }`
                : '正在连接控制面...'}
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" className="btn" onClick={() => void refreshLiveState()}>
            立即刷新
          </button>
        </div>
      </header>

      {errorMsg && (
        <div className="risk-box" role="alert">
          {errorMsg}
        </div>
      )}
      {noticeMsg && (
        <div className="card-meta" style={{ marginBottom: 8 }}>
          {noticeMsg}
        </div>
      )}

      {kpis && (
        <section className="kpi-strip" aria-label="状态统计与筛选">
          <button
            type="button"
            className={`kpi-pill${filter === 'all' ? ' is-active' : ''}`}
            onClick={() => setFilter('all')}
          >
            <span className="kpi-label">全部项目</span>
            <span className="kpi-val">{kpis.totalProjects}</span>
          </button>
          <button
            type="button"
            className={`kpi-pill${filter === 'attention' ? ' is-active' : ''}`}
            onClick={() => setFilter('attention')}
          >
            <span className="kpi-label">待拍板</span>
            <span className="kpi-val tone-amber">{kpis.attention}</span>
          </button>
          <button
            type="button"
            className={`kpi-pill${filter === 'blocked' ? ' is-active' : ''}`}
            onClick={() => setFilter('blocked')}
          >
            <span className="kpi-label">受阻/静默</span>
            <span className="kpi-val tone-coral">{kpis.blockedOrStalled}</span>
          </button>
          <button
            type="button"
            className={`kpi-pill${filter === 'review' ? ' is-active' : ''}`}
            onClick={() => setFilter('review')}
          >
            <span className="kpi-label">待验收</span>
            <span className="kpi-val tone-emerald">{kpis.review}</span>
          </button>
          <button
            type="button"
            className={`kpi-pill${filter === 'working' ? ' is-active' : ''}`}
            onClick={() => setFilter('working')}
          >
            <span className="kpi-label">执行中</span>
            <span className="kpi-val tone-cyan">{kpis.working}</span>
          </button>
        </section>
      )}

      <div className={`deck-workspace${detail || detailLoading ? ' has-drawer' : ''}`}>
        <div>
          {liveState && liveState.attentionQueue.length > 0 && (
            <section className="attention-banner" aria-label="置顶待拍板队列">
              <div className="section-title">
                <span>需要你拍板 ({liveState.attentionQueue.length})</span>
              </div>
              {liveState.attentionQueue.map((att) => (
                <div key={att.id} className="attention-item">
                  <div style={{ fontWeight: 600 }}>{att.question}</div>
                  <div className="card-meta">
                    工单: {att.ticketId} · 对话: {att.conversationId.slice(0, 8)}
                  </div>
                </div>
              ))}
            </section>
          )}

          <div className="section-title">
            <span>活跃与关注项目 ({activeCards.length})</span>
          </div>

          {activeCards.length === 0 ? (
            <div
              className="project-card card-idle"
              data-testid="empty-active-state"
              style={{ textAlign: 'center', padding: '20px 14px' }}
            >
              <div>当前筛选下暂无活跃或待处理项目</div>
              <div className="card-meta">
                {idleCards.length > 0
                  ? `下方收纳了 ${idleCards.length} 个空闲项目，随时可展开查看。`
                  : '在对话中使用 superagent 派发任务后，这里将实时呈现流光状态。'}
              </div>
            </div>
          ) : (
            <div className="cards-grid">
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
            <section className="idle-shelf" aria-label="空闲项目收纳区">
              <div className="section-title">
                <span>空闲项目 ({idleCards.length})</span>
                <button
                  type="button"
                  className="btn"
                  data-testid="toggle-idle-btn"
                  onClick={() => setShowIdle((prev) => !prev)}
                >
                  {showIdle ? '收起空闲项目' : `展开空闲项目 (${idleCards.length})`}
                </button>
              </div>
              {showIdle ? (
                <div className="cards-grid" data-testid="idle-expanded-grid">
                  {idleCards.map((card) => (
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
                <div className="idle-chips" data-testid="idle-chips-list">
                  {idleCards.map((card) => (
                    <button
                      key={card.project.id}
                      type="button"
                      className="idle-chip"
                      onClick={() => void handleSelectCard(card)}
                    >
                      <span>{card.project.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>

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
      </div>
    </main>
  );
};
