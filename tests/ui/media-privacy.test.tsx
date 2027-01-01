// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MediaContextMenu, type MediaMenuState } from '../../src/ui/components/MediaContextMenu';
import { DeliveryCardSummary, DeliveryCenter } from '../../src/ui/components/DeliveryCenter';
import { MediaNotice, MediaReview } from '../../src/ui/components/MediaReview';
import { ResultCenter } from '../../src/ui/components/ResultCenter';
import { SuperAgentChatPane } from '../../src/ui/components/SuperAgentChatPane';
import { localPathToFileUri } from '../../src/ui/bridge';
import type { MediaRequest, MediaResponse, ResultRequest, ResultResponse, TextResult } from '../../src/core/types.js';

it('在 Mac 菜单定位 Finder，宿主文档 URI 保留井号和空格', async () => {
  expect(localPathToFileUri('/Users/demo/A #1/结果.md')).toBe('file:///Users/demo/A%20%231/%E7%BB%93%E6%9E%9C.md');
  expect(localPathToFileUri('D:\\Test Project\\doc.md')).toBe('file:///D:/Test%20Project/doc.md');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const el = document.createElement('div');
  const root = createRoot(el);
  const run = vi.fn(async () => {});
  try {
    await act(async () => root.render(<MediaContextMenu
      menu={{ x: 10, y: 10, title: 'clip.mov', isImage: false, run }} close={() => {}}
    />));
    expect(el.textContent).not.toContain('资源管理器');
    const button = Array.from(el.querySelectorAll('button')).find(b => b.textContent === '在 Finder 中显示');
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(run).toHaveBeenCalledWith('reveal');
  } finally {
    await act(async () => root.unmount());
    platform.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('orders project covers across sessions, keeps chat text-only and waits for explicit preview to read originals', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.notify([{ isIntersecting: true }]); }
    disconnect() {}
  });
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  const call = vi.fn(async (request: MediaRequest): Promise<MediaResponse> => {
    if (request.action === 'thumbnail') return { data: 'AQ==' };
    if (request.action === 'read') throw new Error('模拟读取错误');
    return request.action === 'list' ? { items: [{
      id: 'a', projectId: 'p', projectName: 'Demo', conversationId: 'c', ticketId: 't',
      ticketTitle: '镜头', title: '样片', mime: 'image/png', bytes: 100, version: 1,
      state: 'pending', createdAt: new Date().toISOString(), decidedAt: null, seconds: null,
      note: null, analysis: null, delivery: null, precheck: null,
    }] } : {};
  });
  const click = async (label: string) => {
    await act(async () => { [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!.click(); });
  };
  const original = HTMLDialogElement.prototype;
  const descriptors = Object.getOwnPropertyDescriptors(original);
  try {
    Object.assign(original, { showModal() {}, close() {} });
    await act(async () => {
      root.render(<>
        <MediaNotice pending={[{projectId:'p', conversationId:'c', images:1, videos:0, firstId:'a'}]} open={() => {}} />
        <MediaReview projectId="" call={call} close={() => {}} refresh={async () => {}} />
      </>);
    });
    expect(call.mock.calls.map(([arg]) => arg.action)).toEqual(['list', 'thumbnail']);
    expect(el.querySelector('.media-notice img')).toBeNull();
    expect(el.querySelector('.review-thumb img')).not.toBeNull();
    await click('通过此版本');
    expect(el.textContent).toContain('我已查看，确认通过');
    expect(call.mock.calls.map(([arg]) => arg.action)).toEqual(['list', 'thumbnail']);
    await click('取消');
    expect(el.textContent).not.toContain('我已查看，确认通过');
    const visibility = async (hidden: boolean) => {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    };
    await visibility(true);
    expect(el.querySelector('img,video')).toBeNull();
    await visibility(false);
    expect(el.querySelector('.review-thumb img')).not.toBeNull();
    await click('隐藏缩略图');
    await visibility(true);
    await visibility(false);
    expect(el.querySelector('img,video')).toBeNull();
    await click('用系统打开');
    expect(call.mock.calls.map(([arg]) => arg.action)).toEqual(['list', 'thumbnail', 'thumbnail', 'open']);
    expect(el.querySelector('img,video')).toBeNull();
    await click('在 Deck 中预览');
    expect(call).toHaveBeenCalledWith({action:'read', id:'a', offset:0});
    await click('隐藏预览');
    expect(el.querySelector('.review-screen')).toBeNull();
    await act(async () => {
      root.render(<MediaReview key="ticket" projectId="p" ticketId="t" call={call} close={() => {}} refresh={async () => {}} />);
    });
    expect(call).toHaveBeenCalledWith({action:'list', pendingOnly:true, projectId:'p', ticketId:'t', offset:0});
    call.mockClear();
    await click('通过此版本');
    expect(call).not.toHaveBeenCalled();
    await click('我已查看，确认通过');
    expect(call.mock.calls.filter(([arg]) => arg.action === 'approve')).toHaveLength(1);
    expect(call).toHaveBeenCalledWith(expect.objectContaining({action:'approve',id:'a'}));
    expect(call.mock.calls.some(([arg]) => arg.action === 'read')).toBe(false);
    const open = vi.fn();
    call.mockClear();
    await act(async () => {
      root.render(<MediaNotice pending={[
        {projectId:'p', conversationId:'c', images:2, videos:2, firstId:'latest', covers:[
          {id:'latest',mime:'video/mp4',order:0}, {id:'third',mime:'video/mp4',order:2}, {id:'still',mime:'image/png',order:3},
        ]},
        {projectId:'p', conversationId:'d', images:0, videos:1, firstId:'second', covers:[{id:'second',mime:'video/mp4',order:1}]},
      ]} open={open} thumbnailCall={call} />);
    });
    expect(el.querySelectorAll('.media-notice img')).toHaveLength(4);
    expect(el.textContent).toContain('3 个视频 · 2 张图片');
    expect(call.mock.calls.map(([arg]) => arg)).toEqual(['latest','second','third','still'].map(id => ({action:'thumbnail',id})));
    el.querySelectorAll<HTMLButtonElement>('.media-strip button')[1]!.click();
    expect(open).toHaveBeenLastCalledWith('second');
    await click('+1');
    expect(open).toHaveBeenLastCalledWith();
    expect(el.querySelector('video')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    for (const key of ['showModal','close'] as const) {
      if (descriptors[key]) Object.defineProperty(original, key, descriptors[key]);
      else Reflect.deleteProperty(original, key);
    }
    el.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('opens a report image, retries a stale read and switches to a video without autoplay', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  const item: TextResult = {
    id: 'report', projectId: 'p', projectName: 'Demo', conversationId: 'c', ticketId: null,
    step: 1, title: '对比', excerpt: '对比', chars: 2, finishedAt: new Date().toISOString(),
    readAt: null, needsAction: false, attachments: ['test.jpg', 'clip.mp4'],
  };
  let stale = true;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: {isIntersecting:boolean}[]) => void) {}
    observe() { this.notify([{isIntersecting:true}]); }
    disconnect() {}
  });
  let offline = true;
  const call = vi.fn(async (req: ResultRequest) => {
    if (req.action === 'list') return { items: [item] };
    if (req.action === 'read') return { body: '对比' };
    if (req.action === 'thumbnail') {
      if (offline) throw new Error('未同步');
      return {data:'AQ==',unverified:true};
    }
    if (req.action !== 'attachment') throw new Error('意外调用');
    if (req.offset == null) return { attachment: {
      mime: req.index === 0 ? 'image/jpeg' : 'video/mp4', bytes: 1, fingerprint: 'fp', unverified: req.index === 0,
    } };
    if (stale) { stale = false; throw new Error('媒体已变化'); }
    return { data: 'AQ==' };
  });
  const proto = HTMLDialogElement.prototype;
  const descriptors = Object.getOwnPropertyDescriptors(proto);
  const revoke = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: ()=>'blob:preview', revokeObjectURL: revoke });
  const click = async (label: string) => {
    await act(async () => { [...el.querySelectorAll('button')].find(b => b.textContent?.includes(label))!.click(); });
  };
  try {
    Object.assign(proto, { showModal() {}, close() {} });
    await act(async () => {
      root.render(<ResultCenter initial={item} call={call} thumbnails={true} toggleThumbnails={vi.fn()}
        openFile={vi.fn()} preferred="flash" models={[]} refresh={vi.fn()} close={vi.fn()}
        media={vi.fn()} save={vi.fn()} />);
    });
    expect(el.textContent).toContain('1 张图片 · 1 个视频');
    expect(call.mock.calls.some(([req]) => req.action === 'attachment')).toBe(false);
    expect(el.querySelectorAll('.attachment-grid img')).toHaveLength(0);
    offline = false;
    await click('重新加载缩略图');
    expect(el.querySelectorAll('.attachment-grid img')).toHaveLength(2);
    await click('test.jpg');
    expect(el.textContent).toContain('媒体已变化');
    await act(async()=>{ [...el.querySelectorAll('button')].find(b=>b.textContent==='重新加载')!.click(); });
    expect(el.querySelector('.attachment-viewer img')?.getAttribute('src')).toBe('blob:preview');
    expect(el.textContent).toContain('原版本未验证');
    await click('下一项');
    expect(el.querySelector('.attachment-viewer')?.textContent).not.toContain('原版本未验证');
    expect(el.querySelector('video')?.autoplay).toBe(false);
    expect(el.querySelector('video')?.controls).toBe(true);
    await click('返回报告');
    expect(revoke).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    for (const key of ['showModal','close'] as const) {
      if (descriptors[key]) Object.defineProperty(proto, key, descriptors[key]);
      else Reflect.deleteProperty(proto, key);
    }
    el.remove();
    vi.unstubAllGlobals();
  }
});

it('opens right-click media menu for images, videos, thumbnails and chat media links', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.notify([{ isIntersecting: true }]); }
    disconnect() {}
  });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:mock', revokeObjectURL: vi.fn() });

  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  const proto = HTMLDialogElement.prototype;
  const descriptors = Object.getOwnPropertyDescriptors(proto);
  const rightClick = async (target: Element) => {
    await act(async () => {
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }));
    });
  };

  try {
    Object.assign(proto, { showModal() {}, close() {} });
    const item: TextResult = {
      id: 'b'.repeat(64), projectId: 'p', projectName: 'Demo', conversationId: 'c', ticketId: null,
      step: 2, title: '交付', excerpt: '摘要', chars: 2, finishedAt: new Date().toISOString(),
      readAt: null, needsAction: false, attachments: ['shot.png', 'clip.mp4'],
    };
    const resultCall = vi.fn(async (req: ResultRequest) => {
      if (req.action === 'list') return { items: [item] };
      if (req.action === 'read') return { body: '摘要' };
      if (req.action === 'thumbnail') return { data: 'AQ==' };
      if (req.action === 'local') return { notice: '操作结果:' + req.op };
      if (req.offset == null) {
        return { attachment: { mime: req.index === 0 ? 'image/png' : 'video/mp4', bytes: 1, fingerprint: 'f'.repeat(64) } };
      }
      return { data: 'AQ==' };
    });

    await act(async () => {
      root.render(<ResultCenter initial={item} call={resultCall} thumbnails={true} toggleThumbnails={vi.fn()}
        openFile={vi.fn()} preferred="flash" models={[]} refresh={vi.fn()} close={vi.fn()}
        media={vi.fn()} save={vi.fn()} />);
    });

    // 右键缩略图卡片 -> 弹出菜单且留在 ResultCenter dialog 内
    await rightClick(el.querySelector('.attachment-grid button')!);
    expect([...el.querySelectorAll('.text-center > .media-context-menu [role="menuitem"]')].map((n) => n.textContent))
      .toEqual(['复制图片', '复制文件', '复制路径', '在资源管理器中定位', '用系统打开']);

    // Escape 仅关闭右键菜单，不关闭弹窗
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(el.querySelector('.media-context-menu')).toBeNull();
    expect(el.querySelector('.text-center')).not.toBeNull();

    // 打开第一张图片并测试底部快捷按钮 + 画面右键菜单
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('.attachment-grid button')].find((b) => b.textContent?.includes('shot.png'))!.click();
    });
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('.attachment-viewer button')].find((b) => b.textContent === '复制图片')!.click();
    });
    expect(resultCall).toHaveBeenCalledWith({ action: 'local', id: item.id, index: 0, op: 'copy_image' });
    expect(el.querySelector('.attachment-viewer [role="status"]')?.textContent).toBe('操作结果:copy_image');

    await rightClick(el.querySelector('.attachment-viewer .review-screen img')!);
    const imgMenu = el.querySelector('.attachment-viewer > .media-context-menu');
    expect(imgMenu).not.toBeNull();
    await act(async () => {
      [...imgMenu!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '复制路径')!.click();
    });
    expect(resultCall).toHaveBeenCalledWith({ action: 'local', id: item.id, index: 0, op: 'copy_path' });

    // 切换到视频后右键：显示「复制视频文件」，无「复制图片」
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('.attachment-viewer button')].find((b) => b.textContent === '下一项')!.click();
    });
    await rightClick(el.querySelector('.attachment-viewer .review-screen video')!);
    expect([...el.querySelectorAll('.attachment-viewer .media-context-menu [role="menuitem"]')].map((n) => n.textContent))
      .toEqual(['复制视频文件', '复制路径', '在资源管理器中定位', '用系统打开']);

    // 验证 MediaReview 列表右键与对话气泡媒体按钮右键
    const mediaCall = vi.fn(async (req: MediaRequest): Promise<MediaResponse> => {
      if (req.action === 'local') return { notice: '审核操作:' + req.op };
      if (req.action === 'list') return { items: [{
        id: 'm1', projectId: 'p', projectName: 'Demo', conversationId: 'c', ticketId: 't',
        ticketTitle: '镜头', title: '图A', mime: 'image/png', bytes: 1, version: 1,
        state: 'pending', createdAt: new Date().toISOString(), decidedAt: null, seconds: null,
        note: null, analysis: null, delivery: null, precheck: null,
      }] };
      return {};
    });
    await act(async () => {
      root.render(<MediaReview projectId="p" call={mediaCall} close={vi.fn()} refresh={vi.fn()} />);
    });
    await rightClick(el.querySelector('.review-entry')!);
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('.media-context-menu button')].find((b) => b.textContent === '在资源管理器中定位')!.click();
    });
    expect(mediaCall).toHaveBeenCalledWith({ action: 'local', id: 'm1', op: 'reveal' });

    const onOpenMedia = vi.fn(async () => '已复制气泡路径');
    function ChatMenuHarness() {
      const [menu, setMenu] = React.useState<MediaMenuState | null>(null);
      return <>
        <SuperAgentChatPane
          threads={[{
            conversationId: 'c1',
            title: '主控',
            role: 'superagent',
            primaryProjectId: null,
            primaryProjectName: null,
            linkedProjectIds: [],
            linkedProjectNames: [],
            status: 'IDLE',
            isRunning: false,
            stepCount: 2,
            lastModifiedTime: new Date().toISOString(),
            lastModifiedMs: Date.now(),
            preview: '已生成',
            dispatchedCount: 0,
            turnCount: 1,
          }]}
          projects={[]}
          activeThreadId="c1"
          activeThread={{
            conversationId: 'c1',
            title: '主控',
            role: 'superagent',
            primaryProjectId: null,
            primaryProjectName: null,
            fileExists: true,
            isRunning: false,
            linkedProjectIds: [],
            linkedProjectNames: [],
            dispatchLinks: [],
            turnCount: 1,
            messages: [{
              id: 'a-1',
              role: 'assistant',
              text: '已生成',
              stepIndex: 1,
              timestamp: new Date().toISOString(),
              localMedia: [{ name: 'shot.png', file: 'D:\\img\\shot.png', kind: '图片' }],
            }],
          }}
          threadLoading={false}
          activeProjectFilter={null}
          onProjectFilterChange={vi.fn()}
          onSelectThread={vi.fn()}
          onStartNewChapter={vi.fn()}
          onOpenMedia={onOpenMedia}
          onMediaMenu={setMenu}
          composer={<div />}
        />
        <MediaContextMenu menu={menu} close={() => setMenu(null)} />
      </>;
    }
    await act(async () => {
      root.render(<ChatMenuHarness />);
    });
    await rightClick(el.querySelector('.media-open')!);
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('.media-context-menu button')].find((b) => b.textContent === '复制路径')!.click();
    });
    expect(onOpenMedia).toHaveBeenCalledWith('c1', 'a-1', 0, 'shot.png', 'copy_path');

    // 验证统一交付验收台（默认交付总览、单件视觉瑕疵徽章、文档预览、审核与整理模型手动切换）与卡片摘要卡
    const deliveredItem: TextResult = {
      id: 'e'.repeat(64),
      projectId: 'p',
      projectName: 'Demo',
      conversationId: 'c1',
      ticketId: 't1',
      step: 5,
      title: '人物图与说明',
      excerpt: '完成交付',
      chars: 3000,
      finishedAt: new Date().toISOString(),
      readAt: null,
      needsAction: false,
      attachments: ['hero.png'],
      completionStatus: 'completed_with_pending',
      digest: {
        completionStatus: 'completed_with_pending',
        headline: '人物图已生成但左手存在多指',
        completed: ['已生成 1 张图片和说明文档'],
        pending: ['待重绘左手后复审'],
        nextDecision: '是否退回重绘',
        model: 'flash',
        source: 'llm',
      },
      deliverables: [
        { key: 'image:0:hero.png', kind: 'image', name: 'hero.png', attachmentIndex: 0 },
        { key: 'document:c:\\report.md', kind: 'document', name: 'report.md', path: 'C:\\report.md' },
      ],
      deliverableReviews: [{
        id: 'drv_1', resultId: 'e'.repeat(64), ticketId: 't1', conversationId: 'c1',
        targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character',
        status: 'defect', summary: '左手多指',
        issues: [{ severity: 'high', location: '左手', detail: '可见 6 根手指' }],
        model: 'flash', auditorConversationId: 'aud_1', auditedAt: new Date().toISOString(),
      }],
    };
    let ticketState: 'open' | 'approved' | 'rejected' = 'open';
    const onSaveSettings = vi.fn(async () => {});
    const currentDeliveredItem = (): TextResult =>
      ticketState === 'approved'
        ? {
            ...deliveredItem,
            ticketStage: 'completed',
            decision: 'approved',
            completionStatus: 'completed',
            readAt: new Date().toISOString(),
            digest: deliveredItem.digest
              ? { ...deliveredItem.digest, completionStatus: 'completed', nextDecision: null }
              : null,
          }
        : ticketState === 'rejected'
          ? {
              ...deliveredItem,
              ticketStage: 'working/active',
              decision: 'rejected',
              decisionNote: '左手需要重绘为五指',
              completionStatus: 'partial',
              readAt: new Date().toISOString(),
              digest: deliveredItem.digest
                ? { ...deliveredItem.digest, completionStatus: 'partial', nextDecision: null }
                : null,
            }
          : { ...deliveredItem, ticketStage: 'person/review' };
    const deliveryResultCall = vi.fn(async (req: ResultRequest): Promise<import('../../src/core/types.js').ResultResponse> => {
      if (req.action === 'decide' && req.decision === 'reject') {
        ticketState = 'rejected';
        return { notice: '已附评语退回原会话修改' };
      }
      if (req.action === 'decide' && req.decision === 'approve') {
        ticketState = 'approved';
        return { notice: '已验收通过（未唤醒原会话）' };
      }
      const cur = currentDeliveredItem();
      if (req.action === 'list') return { items: [cur] };
      if (req.action === 'dossier') {
        return {
          dossier: {
            item: cur,
            deliverables: [{
              key: 'image:0:hero.png', kind: 'image', name: 'hero.png', attachmentIndex: 0,
              review: cur.deliverableReviews![0],
            }, {
              key: 'document:c:\\report.md', kind: 'document', name: 'report.md', path: 'C:\\report.md',
            }],
            currentAudit: null,
            auditHistory: [],
            audits: [],
            deliverableReviews: cur.deliverableReviews!,
            summaries: [],
            mediaItems: [],
            evidenceSummary: {
              fileExists: true, modifiedFiles: ['src/a.ts'], commandsTotal: 2, commandsFailed: 0,
              claimRisks: [], suggestedVerdict: 'pass_with_pending',
            },
          },
        };
      }
      if (req.action === 'read_doc') return { docPreview: { name: 'report.md', text: '# 说明\n一切就绪', truncated: false, bytes: 18 } };
      if (req.action === 'read') return { body: '完整原文内容' };
      if (req.action === 'thumbnail') return { data: 'AQ==' };
      if (req.action === 'audit') return { notice: '已启动严格审核' };
      if (req.action === 'summarize') return {};
      return {};
    });

    await act(async () => {
      root.render(<>
        <DeliveryCardSummary
          delivery={deliveredItem}
          pendingMediaCount={1}
          resultCall={deliveryResultCall}
          showThumbnails={false}
          onOpenDelivery={vi.fn()}
          onOpenMediaTab={vi.fn()}
        />
        <DeliveryCenter
          initial={deliveredItem}
          mediaPendingCount={1}
          resultCall={deliveryResultCall}
          mediaCall={mediaCall}
          models={[{ id: 'flash', label: 'Flash', tier: 'alias' }, { id: 'pro', label: 'Pro', tier: 'alias' }]}
          preferredSummaryModel="flash"
          preferredAuditModel="pro"
          autoTextSummary={false}
          thumbnails={true}
          toggleThumbnails={vi.fn()}
          openFile={vi.fn()}
          saveMemory={vi.fn()}
          onSaveSettings={onSaveSettings}
          refresh={vi.fn()}
          close={vi.fn()}
        />
      </>);
    });
    expect(el.querySelector('[data-testid="delivery-card-summary"]')?.textContent).toContain('发现瑕疵');
    expect(el.textContent).toContain('人物图已生成但左手存在多指');
    expect(el.textContent).toContain('可见 6 根手指');

    // 切换整理模型后展示「设为默认」并可保存
    const sumSel = el.querySelector('select[aria-label="整理模型"]') as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sumSel, 'pro');
      sumSel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="save-summary-model-btn"]')!.click();
    });
    expect(onSaveSettings).toHaveBeenCalledWith({ summaryModel: 'pro' });

    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '内置预览')!.click();
    });
    expect(el.textContent).toContain('一切就绪');

    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('严格审核'))!.click();
    });
    expect(deliveryResultCall).toHaveBeenCalledWith(expect.objectContaining({ action: 'audit', id: deliveredItem.id, auditModel: 'pro' }));

    // 不通过退回修改：评语为空时禁用确认按钮，填入理由后触发 action='decide', decision='reject'
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="delivery-reject-toggle-btn"]')!.click();
    });
    const rejectSubmit = el.querySelector<HTMLButtonElement>('[data-testid="delivery-reject-submit-btn"]')!;
    expect(rejectSubmit.disabled).toBe(true);
    const rejectTextarea = el.querySelector<HTMLTextAreaElement>('[data-testid="delivery-reject-note"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(rejectTextarea, '左手需要重绘为五指');
      rejectTextarea.dispatchEvent(new Event('input', { bubbles: true }));
      rejectTextarea.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rejectSubmit.disabled).toBe(false);
    await act(async () => {
      rejectSubmit.click();
    });
    expect(deliveryResultCall).toHaveBeenCalledWith({
      action: 'decide',
      id: deliveredItem.id,
      decision: 'reject',
      note: '左手需要重绘为五指',
    });
    expect(el.querySelector('[data-testid="delivery-decided-pill"]')?.textContent).toContain('已退回修改');

    // 重新渲染未开启自动整理且为 heuristic 来源的条目标记，验证一键「开启自动轻量整理」
    const heuristicItem: TextResult = {
      ...deliveredItem,
      id: 'f'.repeat(64),
      ticketId: null,
      ticketStage: null,
      needsAction: true,
      completionStatus: 'needs_decision',
      digest: {
        completionStatus: 'needs_decision',
        headline: '请选方案',
        completed: [],
        pending: [],
        nextDecision: '选方案 A 还是 B？',
        source: 'heuristic',
      },
    };
    const heuristicCall = vi.fn(async (req: ResultRequest): Promise<import('../../src/core/types.js').ResultResponse> => {
      if (req.action === 'list') return { items: [heuristicItem] };
      if (req.action === 'dossier') {
        return {
          dossier: {
            item: heuristicItem, deliverables: [], currentAudit: null, auditHistory: [], audits: [], deliverableReviews: [], summaries: [], mediaItems: [],
          },
        };
      }
      if (req.action === 'decide') {
        return { notice: '已通过本次会话（未触发后续执行）' };
      }
      if (req.action === 'summarize') return {};
      return {};
    });
    await act(async () => {
      root.render(
        <DeliveryCenter
          key="heuristic"
          initial={heuristicItem}
          mediaPendingCount={0}
          resultCall={heuristicCall}
          mediaCall={mediaCall}
          models={[{ id: 'flash', label: 'Flash', tier: 'alias' }, { id: 'pro', label: 'Pro', tier: 'alias' }]}
          preferredSummaryModel="flash"
          preferredAuditModel="pro"
          autoTextSummary={false}
          thumbnails={false}
          toggleThumbnails={vi.fn()}
          openFile={vi.fn()}
          saveMemory={vi.fn()}
          onSaveSettings={onSaveSettings}
          refresh={vi.fn()}
          close={vi.fn()}
        />,
      );
    });
    expect(el.textContent).toContain('自动轻量整理未开启');
    expect(el.textContent).toContain('项目工单');
    expect(el.textContent).not.toContain('自由对话');
    expect(el.querySelector('[data-testid="delivery-approve-btn"]')?.textContent).toBe('通过本次工单');
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="enable-auto-summary-btn"]')!.click();
    });
    expect(onSaveSettings).toHaveBeenCalledWith({ autoTextSummary: true, summaryModel: 'flash' });
    expect(heuristicCall).toHaveBeenCalledWith({ action: 'summarize', id: heuristicItem.id, model: 'flash' });

    // 项目工单「通过本次工单」仅触发 decide approve
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="delivery-approve-btn"]')!.click();
    });
    expect(heuristicCall).toHaveBeenCalledWith({ action: 'decide', id: heuristicItem.id, decision: 'approve' });

    // 无项目（outside-of-project）才显示「聊天」
    const outsideChatItem: TextResult = {
      ...heuristicItem,
      id: '0'.repeat(64),
      projectId: 'outside-of-project',
      projectName: '未归属项目',
      ticketId: null,
      ticketStage: null,
    };
    const chatCall = vi.fn(async (req: ResultRequest): Promise<import('../../src/core/types.js').ResultResponse> => {
      if (req.action === 'list') return { items: [outsideChatItem] };
      if (req.action === 'dossier') {
        return {
          dossier: {
            item: outsideChatItem, deliverables: [], currentAudit: null, auditHistory: [], audits: [], deliverableReviews: [], summaries: [], mediaItems: [],
          },
        };
      }
      return {};
    });
    await act(async () => {
      root.render(
        <DeliveryCenter
          key="outside-chat"
          initial={outsideChatItem}
          mediaPendingCount={0}
          resultCall={chatCall}
          mediaCall={mediaCall}
          models={[{ id: 'flash', label: 'Flash', tier: 'alias' }, { id: 'pro', label: 'Pro', tier: 'alias' }]}
          preferredSummaryModel="flash"
          preferredAuditModel="pro"
          autoTextSummary={true}
          thumbnails={false}
          toggleThumbnails={vi.fn()}
          openFile={vi.fn()}
          saveMemory={vi.fn()}
          refresh={vi.fn()}
          close={vi.fn()}
        />,
      );
    });
    expect(el.querySelector('.result-reader header')?.textContent).toContain('聊天');
    expect(el.querySelector('[data-testid="delivery-approve-btn"]')?.textContent).toBe('通过本次聊天');

    // 回到原 deliveredItem 验证「派发工单」与「完整原文」加载
    await act(async () => {
      root.render(
        <DeliveryCenter
          key="raw-check"
          initial={deliveredItem}
          mediaPendingCount={0}
          resultCall={deliveryResultCall}
          mediaCall={mediaCall}
          models={[{ id: 'flash', label: 'Flash', tier: 'alias' }, { id: 'pro', label: 'Pro', tier: 'alias' }]}
          preferredSummaryModel="flash"
          preferredAuditModel="pro"
          autoTextSummary={true}
          thumbnails={false}
          toggleThumbnails={vi.fn()}
          openFile={vi.fn()}
          saveMemory={vi.fn()}
          refresh={vi.fn()}
          close={vi.fn()}
        />,
      );
    });
    expect(el.querySelector('.result-reader header')?.textContent).toContain('派发工单');
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('完整原文'))!.click();
    });
    expect(el.textContent).toContain('完整原文内容');

    // 验证 ChatPane 超长消息显式提示与按需加载完整内容
    const onLoadFullMessage = vi.fn(async () => '完整的 2800 字内容末尾');
    await act(async () => {
      root.render(
        <SuperAgentChatPane
          threads={[{
            conversationId: 'c1', title: '主控', role: 'superagent',
            primaryProjectId: null, primaryProjectName: null, linkedProjectIds: [], linkedProjectNames: [],
            status: 'IDLE', isRunning: false, stepCount: 2, lastModifiedTime: new Date().toISOString(),
            lastModifiedMs: Date.now(), preview: '截断', dispatchedCount: 0, turnCount: 1,
          }]}
          projects={[]}
          activeThreadId="c1"
          activeThread={{
            conversationId: 'c1', title: '主控', role: 'superagent',
            primaryProjectId: null, primaryProjectName: null, fileExists: true, isRunning: false,
            linkedProjectIds: [], linkedProjectNames: [], dispatchLinks: [], turnCount: 1,
            messages: [{
              id: 'a-2', role: 'assistant', text: '前2400字...', truncated: true, totalChars: 2800,
              stepIndex: 2, timestamp: new Date().toISOString(),
            }],
          }}
          threadLoading={false}
          activeProjectFilter={null}
          onProjectFilterChange={vi.fn()}
          onSelectThread={vi.fn()}
          onStartNewChapter={vi.fn()}
          onLoadFullMessage={onLoadFullMessage}
          composer={<div />}
        />,
      );
    });
    expect(el.querySelector('[data-testid="chat-truncated-banner"]')?.textContent).toContain('2800');
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="chat-load-full-btn"]')!.click();
    });
    expect(onLoadFullMessage).toHaveBeenCalledWith('c1', 'a-2', 0);
    expect(el.textContent).toContain('完整的 2800 字内容末尾');
  } finally {
    await act(async () => root.unmount());
    for (const key of ['showModal', 'close'] as const) {
      if (descriptors[key]) Object.defineProperty(proto, key, descriptors[key]);
      else Reflect.deleteProperty(proto, key);
    }
    el.remove();
    vi.unstubAllGlobals();
  }
});

it('R6 & R7: renders unreviewed when only history audit exists and keeps media tab/filter after delayed approve resolves', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  const proto = HTMLDialogElement.prototype;
  const descriptors = Object.getOwnPropertyDescriptors(proto);
  Object.assign(proto, { showModal() {}, close() {} });
  try {
    const itemA: TextResult = {
      id: 'a'.repeat(64),
      projectId: 'proj-m',
      projectName: 'DemoM',
      conversationId: 'conv-r7',
      ticketId: 'tkt-r7',
      ticketStage: 'person/review',
      step: 3,
      title: '单据 A',
      excerpt: '待验收',
      chars: 20,
      finishedAt: new Date().toISOString(),
      readAt: null,
      needsAction: true,
      completionStatus: 'needs_decision',
      digest: {
        completionStatus: 'needs_decision',
        headline: '单据 A 待验收',
        completed: [],
        pending: [],
        nextDecision: null,
        source: 'heuristic',
      },
    };
    const oldAudit = {
      id: 'aud_hist_1',
      ticketId: 'tkt-r7',
      conversationId: 'conv-r7',
      verdict: 'pass_offline' as const,
      auditTier: 'deep_ai' as const,
      deepStatus: 'completed' as const,
      recommendation: 'approve' as const,
      requirementSummary: '旧轮次审核已通过',
      notes: '旧轮次审核备注',
      auditedAt: new Date(Date.now() - 60_000).toISOString(),
      evidence: {
        conversationId: 'conv-r7',
        fileExists: true,
        totalSteps: 2,
        lastStepIndex: 1,
        commands: [],
        modifiedFiles: [],
        errors: [],
        truncatedStepsCount: 0,
        lastUserInput: '',
        lastAssistantReply: '',
        claimRisks: [],
        suggestedVerdict: 'pass_offline' as const,
      },
      riskLevel: 'low' as const,
      riskScore: 0,
      riskReasons: [],
      findings: [],
    };
    let resolveApprove!: (v: { notice: string }) => void;
    const approveDeferred = new Promise<{ notice: string }>((res) => { resolveApprove = res; });
    const resultCall = vi.fn(async (req: ResultRequest): Promise<ResultResponse> => {
      if (req.action === 'list') return { items: [itemA], more: false };
      if (req.action === 'dossier') {
        return {
          dossier: {
            item: itemA,
            deliverables: [],
            currentAudit: null,
            auditHistory: [oldAudit],
            audits: [oldAudit],
            deliverableReviews: [],
            summaries: [],
            mediaItems: [],
            isLatestTicketDelivery: true,
            pendingMediaCount: 0,
            evidenceSummary: null,
          },
        };
      }
      if (req.action === 'decide' && req.decision === 'approve') return approveDeferred;
      return {};
    });
    const mediaCall = vi.fn(async (req: MediaRequest): Promise<MediaResponse> => {
      if (req.action === 'list') return { items: [], more: false };
      return {};
    });
    const refresh = vi.fn(async () => {});

    await act(async () => {
      root.render(
        <DeliveryCenter
          initial={itemA}
          initialMediaProjectId="proj-m"
          mediaPendingCount={1}
          resultCall={resultCall}
          mediaCall={mediaCall}
          models={[{ id: 'flash', label: 'Flash', tier: 'alias' }]}
          preferredSummaryModel="flash"
          preferredAuditModel="flash"
          thumbnails={false}
          toggleThumbnails={vi.fn()}
          openFile={vi.fn()}
          saveMemory={vi.fn()}
          refresh={refresh}
          close={vi.fn()}
        />,
      );
    });

    // R6: 新报告无当前审核时必须显示未审核提示，历史审核仅在折叠区单独呈现
    expect(el.querySelector('[data-testid="delivery-unreviewed-hint"]')?.textContent).toContain('尚未写入审核结论');
    expect(el.querySelector('[data-testid="delivery-audit-history"]')?.textContent).toContain('旧轮次审核已通过');

    // R7: 发起批准 -> 未 resolve 前切换到媒体待审（保持 proj-m 筛选） -> resolve 后不得回跳
    const listCallsBefore = resultCall.mock.calls.filter(([r]) => r.action === 'list').length;
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="delivery-approve-btn"]')!.click();
    });
    await act(async () => {
      [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('媒体待审'))!.click();
    });
    const mediaTabBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('媒体待审'))!;
    expect(mediaTabBtn.getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).toContain('查看全部项目媒体');

    await act(async () => {
      resolveApprove({ notice: '已验收通过' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mediaTabBtn.getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).toContain('查看全部项目媒体');
    expect(resultCall.mock.calls.filter(([r]) => r.action === 'list').length).toBe(listCallsBefore);
    expect(mediaCall).toHaveBeenCalledWith(expect.objectContaining({ action: 'list', projectId: 'proj-m' }));
  } finally {
    await act(async () => root.unmount());
    for (const key of ['showModal', 'close'] as const) {
      if (descriptors[key]) Object.defineProperty(proto, key, descriptors[key]);
      else Reflect.deleteProperty(proto, key);
    }
    el.remove();
    vi.unstubAllGlobals();
  }
});
