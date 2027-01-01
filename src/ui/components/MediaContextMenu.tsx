import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LocalMediaAction } from '../../core/types.js';

export interface MediaMenuState {
  readonly x: number;
  readonly y: number;
  readonly isImage: boolean;
  readonly title: string;
  readonly run: (op: LocalMediaAction) => Promise<string | void>;
}

const IMAGE_ITEMS: ReadonlyArray<{ readonly op: LocalMediaAction; readonly label: string }> = [
  { op: 'copy_image', label: '复制图片' },
  { op: 'copy_file', label: '复制文件' },
  { op: 'copy_path', label: '复制路径' },
  { op: 'reveal', label: '在资源管理器中定位' },
  { op: 'open', label: '用系统打开' },
];

const VIDEO_ITEMS: ReadonlyArray<{ readonly op: LocalMediaAction; readonly label: string }> = [
  { op: 'copy_file', label: '复制视频文件' },
  { op: 'copy_path', label: '复制路径' },
  { op: 'reveal', label: '在资源管理器中定位' },
  { op: 'open', label: '用系统打开' },
];

// 媒体右键菜单：必须挂载在触发元素所属交互层内部（弹窗内挂在 dialog 下），以免被 showModal() Top Layer 遮挡。
export function MediaContextMenu({
  menu,
  busy = false,
  close,
  onDone,
  onError,
}: {
  menu: MediaMenuState | null;
  busy?: boolean;
  close: () => void;
  onDone?: (notice: string) => void;
  onError?: (message: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 });

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const width = rect.width || 196;
    const height = rect.height || (menu.isImage ? 196 : 160);
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    const maxTop = Math.max(8, window.innerHeight - height - 8);
    setPos({
      left: Math.min(Math.max(8, menu.x), maxLeft),
      top: Math.min(Math.max(8, menu.y), maxTop),
    });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    const onHide = () => {
      if (document.hidden) close();
    };

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('blur', close);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('blur', close);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [menu, close]);

  if (!menu) return null;
  const items = menu.isImage ? IMAGE_ITEMS : VIDEO_ITEMS;
  const isMac = typeof navigator !== 'undefined' && /^Mac/i.test(navigator.platform);

  return (
    <div
      ref={ref}
      className="media-context-menu"
      role="menu"
      aria-label={`操作 ${menu.title}`}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.op}
          type="button"
          role="menuitem"
          disabled={busy}
          onClick={() => {
            const run = menu.run;
            close();
            void Promise.resolve(run(item.op))
              .then((notice) => {
                if (typeof notice === 'string' && notice) onDone?.(notice);
              })
              .catch((err) => {
                onError?.(err instanceof Error ? err.message : String(err));
              });
          }}
        >
          {isMac && item.op === 'reveal' ? '在 Finder 中显示' : item.label}
        </button>
      ))}
    </div>
  );
}
