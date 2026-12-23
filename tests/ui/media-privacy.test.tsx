// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MediaNotice, MediaReview } from '../../src/ui/components/MediaReview';
import { ResultCenter } from '../../src/ui/components/ResultCenter';
import type { MediaRequest, MediaResponse, ResultRequest, TextResult } from '../../src/core/types.js';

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
