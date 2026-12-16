import React, { useCallback, useLayoutEffect, useState } from 'react';

export interface TreeEdge {
  readonly projectId?: string;
  readonly fromId: string;
  readonly toId: string;
  readonly color: string;
  readonly active?: boolean;
  readonly alert?: boolean;
  readonly eventKey?: string;
  readonly variant?: 'dispatch' | 'report' | 'audit' | 'revise' | 'alert';
  readonly label?: string;
}

export interface TreeConnectorsProps {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly edges: readonly TreeEdge[];
  readonly paused: boolean;
}

interface ComputedPath {
  readonly key: string;
  readonly d: string;
  readonly x: number;
  readonly y: number;
  readonly midX: number;
  readonly midY: number;
  readonly color: string;
  readonly active: boolean;
  readonly alert: boolean;
  readonly eventKey?: string;
  readonly variant?: 'dispatch' | 'report' | 'audit' | 'revise' | 'alert';
  readonly label?: string;
}

function samePaths(a: readonly ComputedPath[], b: readonly ComputedPath[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.key !== y.key ||
      x.d !== y.d ||
      x.x !== y.x ||
      x.y !== y.y ||
      x.color !== y.color ||
      x.active !== y.active ||
      x.alert !== y.alert ||
      x.eventKey !== y.eventKey ||
      x.variant !== y.variant ||
      x.label !== y.label
    ) {
      return false;
    }
  }
  return true;
}

// 卡片内部的会话共用项目上沿的接入点。多行布局时裁掉经过卡片正文的路径。
export const TreeConnectors: React.FC<TreeConnectorsProps> = ({
  containerRef,
  edges,
  paused,
}) => {
  const [paths, setPaths] = useState<readonly ComputedPath[]>([]);
  const clipId = React.useId();
  const [clip, setClip] = useState('');

  const signature = JSON.stringify(edges);
  const stableEdges = React.useMemo<typeof edges>(() => JSON.parse(signature), [signature]);
  const measure = useCallback(() => {
    const root = containerRef.current;
    if (!root) {
      setPaths((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const box = root.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) {
      // jsdom 或隐藏容器中跳过无意义几何计算，避免无效重绘
      setPaths((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const nodeRects = new Map<string, DOMRect>();
    const panels = new Map<Element, DOMRect>();
    const nodes = root.querySelectorAll<HTMLElement>('[data-node-id]');
    for (const el of nodes) {
      const id = el.getAttribute('data-node-id');
      if (!id) continue;
      const panel = el.closest('.project-glass');
      const rect = (panel && panels.get(panel)) || (panel ?? el).getBoundingClientRect();
      if (panel) panels.set(panel, rect);
      nodeRects.set(id, rect);
    }
    const cutouts = Array.from(panels.values(), (r) =>
      `M${r.left - box.left} ${r.top - box.top}h${r.width}v${r.height}h${-r.width}Z`,
    );
    setClip(`M0 0H${box.width}V${box.height}H0Z${cutouts.join('')}`);

    // 折叠的 Worker 没有 DOM 节点，回退到对应项目卡。
    const next: ComputedPath[] = [];
    for (const edge of stableEdges) {
      const resolveNode = (id: string) => nodeRects.get(id) ??
        (edge.projectId && id.startsWith('worker-') ? nodeRects.get('proj-' + edge.projectId) : undefined);
      const from = resolveNode(edge.fromId);
      const to = resolveNode(edge.toId);
      if (!from || !to || from.width === 0 || from.height === 0 || to.width === 0 || to.height === 0) {
        continue;
      }

      const x = Math.round((from.left + from.width / 2 - box.left) * 10) / 10;
      // 派发与上报方向相反，端点始终选两节点相向的边缘。
      const down = from.top < to.top;
      const y = (down ? from.bottom : from.top) - box.top;
      const u = to.left + to.width / 2 - box.left;
      const v = (down ? to.top : to.bottom) - box.top;
      const midX = Math.round(((x + u) / 2) * 10) / 10;
      const midY = Math.round(((y + v) / 2) * 10) / 10;

      next.push({
        key: edge.eventKey ? `${edge.fromId}->${edge.toId}:${edge.eventKey}` : `${edge.fromId}->${edge.toId}`,
        d: `M${x} ${y} C${x} ${midY} ${u} ${midY} ${u} ${v}`,
        x,
        y,
        midX,
        midY,
        color: edge.color,
        active: Boolean(edge.active),
        alert: Boolean(edge.alert),
        ...(edge.eventKey ? { eventKey: edge.eventKey } : {}),
        ...(edge.variant ? { variant: edge.variant } : {}),
        ...(edge.label ? { label: edge.label } : {}),
      });
    }

    setPaths((prev) => (samePaths(prev, next) ? prev : next));
  }, [containerRef, stableEdges]);

  useLayoutEffect(() => {
    measure();
    const root = containerRef.current;
    const handleResize = () => measure();
    window.addEventListener('resize', handleResize);

    let observer: ResizeObserver | null = null;
    if (root && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure());
      observer.observe(root);
      root.querySelectorAll('[data-node-id], .project-glass').forEach((node) => observer?.observe(node));
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };
  }, [containerRef, measure]);

  return (
    <svg className="tree-links" data-testid="org-tree-links" aria-hidden="true">
      <defs>
        <clipPath id={clipId}><path clipRule="evenodd" d={clip} /></clipPath>
      </defs>
      {paths.map((p) => (
        <g key={p.key} clipPath={`url(#${clipId})`}>
          <path
            d={p.d}
            stroke={p.color}
            strokeOpacity={p.alert ? 0.85 : 0.62}
            strokeWidth={p.alert ? 1.9 : 1.6}
            fill="none"
          />
          {p.active && !paused && p.eventKey && (
            <path
              key={p.eventKey}
              pathLength={100}
              className="link-flow-once"
              data-testid="event-flow-pulse"
              data-event-key={p.eventKey}
              data-variant={p.variant ?? ''}
              d={p.d}
              stroke={p.color}
              strokeWidth={2.5}
              fill="none"
            />
          )}
          {p.label && (p.eventKey || p.variant === 'revise') && (
            <text
              x={p.midX}
              y={p.midY - 4}
              fill={p.color}
              fontSize="10"
              fontWeight="700"
              textAnchor="middle"
            >
              {p.label}
            </text>
          )}
          {p.active && !paused && !p.eventKey && (
            <path
              pathLength={100}
              className="link-flow"
              d={p.d}
              stroke={p.color}
              strokeWidth={2.2}
              fill="none"
            />
          )}
        </g>
      ))}
      {paths.map(p => <circle key={'dot:' + p.key} cx={p.x} cy={p.y} r={3} fill={p.color} />)}
    </svg>
  );
};
