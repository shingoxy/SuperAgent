import React, { useCallback, useLayoutEffect, useState } from 'react';

export interface TreeEdge {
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
  readonly pulseNonce: number;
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

// 计算并渲染组织汇报树节点之间的正交 SVG 连线（严格只读 DOM 几何，零 Canvas/WebGL）
export const TreeConnectors: React.FC<TreeConnectorsProps> = ({
  containerRef,
  edges,
  pulseNonce,
  paused,
}) => {
  const [paths, setPaths] = useState<readonly ComputedPath[]>([]);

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
    const nodes = root.querySelectorAll<HTMLElement>('[data-node-id]');
    for (const el of nodes) {
      const id = el.getAttribute('data-node-id');
      if (id) nodeRects.set(id, el.getBoundingClientRect());
    }

    const next: ComputedPath[] = [];
    for (const edge of edges) {
      const from = nodeRects.get(edge.fromId);
      const to = nodeRects.get(edge.toId);
      if (!from || !to || from.width === 0 || from.height === 0 || to.width === 0 || to.height === 0) {
        continue;
      }

      const x = Math.round((from.left + from.width / 2 - box.left) * 10) / 10;
      const y = Math.round((from.top - box.top) * 10) / 10;
      const u = Math.round((to.left + to.width / 2 - box.left) * 10) / 10;
      const v = Math.round((to.bottom - box.top) * 10) / 10;
      const midX = Math.round(((x + u) / 2) * 10) / 10;
      const midY = Math.round(((y + v) / 2) * 10) / 10;

      next.push({
        key: edge.eventKey ? `${edge.fromId}->${edge.toId}:${edge.eventKey}` : `${edge.fromId}->${edge.toId}`,
        d: `M${x} ${y} V${midY} H${u} V${v}`,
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
  }, [containerRef, edges]);

  useLayoutEffect(() => {
    measure();
    const root = containerRef.current;
    const handleResize = () => measure();
    window.addEventListener('resize', handleResize);

    let observer: ResizeObserver | null = null;
    if (root && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure());
      observer.observe(root);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };
  }, [containerRef, measure, pulseNonce]);

  return (
    <svg className="tree-links" data-testid="org-tree-links" aria-hidden="true">
      {paths.map((p) => (
        <g key={p.key}>
          <path
            d={p.d}
            stroke={p.color}
            strokeOpacity={p.alert ? 0.85 : 0.62}
            strokeWidth={p.alert ? 1.9 : 1.6}
            fill="none"
          />
          <circle cx={p.x} cy={p.y} r={3} fill={p.color} />
          {p.active && !paused && p.eventKey && (
            <path
              key={p.eventKey}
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
              className="link-flow"
              d={p.d}
              stroke={p.color}
              strokeWidth={2.2}
              fill="none"
            />
          )}
        </g>
      ))}
    </svg>
  );
};
