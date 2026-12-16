// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MediaNotice, MediaReview } from '../../src/ui/components/MediaReview';
import type { MediaRequest, MediaResponse } from '../../src/core/types.js';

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
