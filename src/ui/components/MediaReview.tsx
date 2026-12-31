import React, { useEffect, useRef, useState } from 'react';
import type { DeckLiveState, LocalMediaAction, MediaItem, MediaRequest, MediaResponse } from '../../core/types.js';
import { MediaContextMenu, type MediaMenuState } from './MediaContextMenu';
import './media.css';

type Call = (input: MediaRequest) => Promise<MediaResponse>;
type Pending = NonNullable<DeckLiveState['mediaPending']>;
const labels = { pending: '待你审核', approved: '已通过', revise: '已退回', reference: '参考', candidate: '历史候选', dismissed: '已忽略' };
const delivery = { pending: '排队中', sent: '已送达', failed: '失败，请到事件桥重试', skipped: '已取消', suppressed: '被策略拦截' };
const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function MediaNotice({ pending, open, projectName, thumbnailCall, onMenu }: {
  pending: Pending; open: (id?: string) => void; projectName?: string; thumbnailCall?: Call;
  onMenu?: (menu: MediaMenuState) => void;
}) {
  const images = pending.reduce((n, p) => n + p.images, 0);
  const videos = pending.reduce((n, p) => n + p.videos, 0);
  const first = pending[0];
  if (!first) return null;
  const covers = thumbnailCall ? pending.flatMap((p) => p.covers ?? [{
    id: p.firstId, mime: p.firstMime ?? (p.videos ? 'video/' : 'image/'), order: 0,
  }]).sort((a, b) => a.order - b.order) : [];
  const remaining = images + videos - covers.length;
  return (
    <div className="media-notice">
      {thumbnailCall && covers.length > 0 && (
        <div className="media-strip">
          {covers.map((item, index) => (
            <button key={item.id} type="button" aria-label={`查看第 ${index + 1} 项${item.mime.startsWith('video/') ? '视频' : '图片'}`}
              onClick={() => open(item.id)}
              onContextMenu={(e) => {
                if (!onMenu) return;
                e.preventDefault();
                e.stopPropagation();
                onMenu({
                  x: e.clientX,
                  y: e.clientY,
                  isImage: !item.mime.startsWith('video/'),
                  title: `第 ${index + 1} 项待审媒体`,
                  run: async (op) => (await thumbnailCall({ action: 'local', id: item.id, op })).notice,
                });
              }}>
              <Thumbnail call={thumbnailCall} item={item} />
            </button>
          ))}
          {remaining > 0 && <button type="button" className="media-more" onClick={() => open()}
            aria-label={`还有 ${remaining} 项，查看全部`}>+{remaining}</button>}
        </div>
      )}
      <button type="button" className="media-summary" onClick={() => open()}>
        <span><strong>待你审核{projectName && ' · ' + projectName}</strong>
          <small>{[videos && videos + ' 个视频', images && images + ' 张图片'].filter(Boolean).join(' · ')}</small>
        </span>
        <span>查看成果 ›</span>
      </button>
    </div>
  );
}


// 串行解码可见条目，避免打开长列表时同时启动多个 FFmpeg。
let thumbnailQueue = Promise.resolve();
export function Thumbnail({ item, call }: { item: Pick<MediaItem, 'id' | 'mime'>; call: Call }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [data, setData] = useState('');
  const video = item.mime.startsWith('video/');
  useEffect(() => {
    if (!ref.current || !window.IntersectionObserver) return;
    let active = true;
    let visible = false;
    let queued = false;
    const load = () => {
      if (!visible || queued || document.hidden) return;
      queued = true;
      thumbnailQueue = thumbnailQueue.then(async () => {
        if (!active || !visible || document.hidden) { queued = false; return; }
        observer.disconnect();
        const result = await call({ action: 'thumbnail', id: item.id });
        if (active && result.data) setData(result.data);
      }).catch(() => { /* 文件离线或未安装 FFmpeg 时，保留文字入口。 */ });
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting);
      load();
    });
    observer.observe(ref.current);
    document.addEventListener('visibilitychange', load);
    return () => { active = false; observer.disconnect(); document.removeEventListener('visibilitychange', load); };
  }, [call, item.id]);
  return (
    <span className="review-thumb" ref={ref} aria-hidden="true">
      {data ? <img src={'data:image/jpeg;base64,' + data} alt="" /> : video ? '视频' : '图片'}
      {video && data && <span>▶</span>}
    </span>
  );
}

// 分块只在主动点击预览后发起。切换、关闭、卸载时停止后续读取，回收临时 URL。
export function Preview({ item, call, video, peer, loaded, onMenu, onLocalAction }: {
  item: Pick<MediaItem, 'id' | 'mime' | 'title' | 'bytes'> & { version?: number }; call: Call; video: React.RefObject<HTMLVideoElement | null>;
  peer?: React.RefObject<HTMLVideoElement | null>; loaded?: (id: string) => void;
  onMenu?: (menu: MediaMenuState) => void;
  onLocalAction?: (op: LocalMediaAction) => Promise<string | void>;
}) {
  const [src, setSrc] = useState('');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [metadata, setMetadata] = useState('');
  const [frames, setFrames] = useState<number[]>([]);
  const [time, setTime] = useState(0);
  const isVideo = item.mime.startsWith('video/');
  useEffect(() => {
    if (!isVideo || !loaded) return;
    let active = true;
    call({ action: 'frames', id: item.id }).then((r) => {
      if (active && r.frames) setFrames(r.frames);
    }).catch(() => { /* 无 ffprobe 时保留明确标注的定时步进。 */ });
    return () => { active = false; };
  }, [call, item.id, isVideo, loaded]);
  useEffect(() => {
    let active = true;
    let url = '';
    async function fetchMedia() {
      const chunks: BlobPart[] = [];
      let offset = 0;
      while (offset < item.bytes && active) {
        const { data } = await call({ action: 'read', id: item.id, offset });
        if (!active) return;
        if (!data) throw new Error('未收到文件内容');
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        chunks.push(bytes);
        offset += bytes.length;
        setProgress(Math.round(offset / item.bytes * 100));
      }
      if (!active) return;
      if (offset !== item.bytes) throw new Error('文件大小已变化');
      url = URL.createObjectURL(new Blob(chunks, { type: item.mime }));
      setSrc(url);
    }
    fetchMedia().catch((err) => { if (active) setError(message(err)); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [call, item.id, item.bytes, item.mime]);

  const indexed = frames.length > 1 && time <= frames[frames.length - 1]! + 0.001;
  function step(dir: number) {
    const v = video.current;
    if (!v) return;
    v.pause();
    const at = v.currentTime;
    const next = dir < 0 ? frames.findLast((t) => t < at - 0.001) : frames.find((t) => t > at + 0.001);
    v.currentTime = Math.max(0, indexed && next != null ? next : at + dir / 30);
    sync(v, true);
  }
  function fail() {
    setError('无法在当前宿主解码，请检查文件、编码或宿主媒体权限。');
    loaded?.('');
  }
  function sync(v: HTMLVideoElement, force = false) {
    const other = peer?.current;
    if (!other || !other.readyState) return;
    if (force || Math.abs(v.currentTime - other.currentTime) > 0.12) {
      other.currentTime = Math.min(v.currentTime, other.duration);
    }
    other.playbackRate = v.playbackRate;
  }
  return (
    <section className="review-frame">
      <strong>{item.title}{item.version != null && ' · V' + item.version}</strong>
      <div className="review-screen"
        onContextMenu={(e) => {
          if (!onMenu || !onLocalAction) return;
          e.preventDefault();
          e.stopPropagation();
          onMenu({
            x: e.clientX,
            y: e.clientY,
            isImage: !isVideo,
            title: item.title,
            run: onLocalAction,
          });
        }}>
        {error ? <span role="alert">{error}</span> : !src ? <span>载入 {progress}%</span> : isVideo ? (
          <video ref={video} src={src} playsInline controls muted={!loaded}
            onError={fail}
            onLoadedData={(e) => {
              const v = e.currentTarget;
              setMetadata(v.videoWidth + ' × ' + v.videoHeight + ' · ' + v.duration.toFixed(2) + ' 秒');
              loaded?.(item.id);
            }}
            onPlay={(e) => {
              const primary = e.currentTarget;
              sync(primary, true);
              void peer?.current?.play().catch(() => primary.pause());
            }}
            onPause={() => peer?.current?.pause()}
            onSeeked={(e) => sync(e.currentTarget, true)}
            onRateChange={(e) => sync(e.currentTarget)}
            onTimeUpdate={(e) => { setTime(e.currentTarget.currentTime); sync(e.currentTarget); }}
          />
        ) : (
          <img src={src} alt={item.title} onError={fail}
            onLoad={(e) => {
              setMetadata(e.currentTarget.naturalWidth + ' × ' + e.currentTarget.naturalHeight);
              loaded?.(item.id);
            }}
            style={{ width: zoom * 100 + '%', height: zoom * 100 + '%' }}
          />
        )}
      </div>
      <div className="review-row">
        <small>{metadata} · {(item.bytes / 1048576).toFixed(2)} MiB</small>
        {onLocalAction && <>
          {!isVideo && <button type="button" onClick={() => void onLocalAction('copy_image')}>复制图片</button>}
          <button type="button" onClick={() => void onLocalAction('copy_file')}>{isVideo ? '复制视频文件' : '复制文件'}</button>
          <button type="button" onClick={() => void onLocalAction('copy_path')}>复制路径</button>
        </>}
        {!isVideo && <button type="button" onClick={() => setZoom(zoom === 1 ? 2 : 1)}>{zoom === 1 ? '放大 2×' : '适应窗口'}</button>}
        {isVideo && loaded && <>
          <button type="button" onClick={() => { const v = video.current; if (v) v.playbackRate = v.playbackRate === 1 ? 0.5 : 1; }}>半速 / 正常</button>
          {[-1, 1].map((dir) => <button type="button" key={dir} onClick={() => step(dir)}>
            {indexed ? (dir < 0 ? '上一帧' : '下一帧') : (dir < 0 ? '−' : '+') + ' 1/30 秒'}
          </button>)}
          <small>{time.toFixed(3)} 秒</small>
        </>}
      </div>
    </section>
  );
}

export function MediaReview({ call, projectId, ticketId, close, refresh, initialThumbnails = true, onThumbnailsChange, initialId, embedded = false }: {
  initialId?: string;
  ticketId?: string;
  embedded?: boolean;
  call: Call; projectId: string; close: () => void; refresh: () => Promise<void>;
  initialThumbnails?: boolean; onThumbnailsChange?: (show: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const peer = useRef<HTMLVideoElement>(null);
  const [items, setItems] = useState<MediaItem[]>([]);
  const [more, setMore] = useState(false);
  const [pendingOnly, setPendingOnly] = useState(true);
  const [selected, setSelected] = useState('');
  const [compare, setCompare] = useState('');
  const [ready, setReady] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [preview, setPreview] = useState(false);
  const [showThumbnails, setShowThumbnails] = useState(initialThumbnails);
  const [hidden, setHidden] = useState(() => document.hidden);
  const thumbnails = showThumbnails && !hidden;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [seconds, setSeconds] = useState<number>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [menu, setMenu] = useState<MediaMenuState | null>(null);
  const current = items.find((m) => m.id === selected);
  const other = items.find((m) => m.id === compare);
  const seq = useRef(0);

  function choose(id: string) {
    setMenu(null);
    setConfirmId('');
    setPreview(false);
    setSelected(id);
    setReady('');
    setCompare('');
    setNote('');
    setSeconds(undefined);
  }

  async function list(pending: boolean, append = false, keep = '', target?: string) {
    const token = ++seq.current;
    setBusy(true);
    setError('');
    try {
      setConfirmId('');
      const result = await call({ action: 'list', pendingOnly: pending, projectId: projectId || undefined,
        ...(ticketId ? { ticketId } : {}), offset: append ? items.length : 0 });
      if (token !== seq.current) return;
      const next = [...(append ? items : []), ...(result.items ?? [])];
      setMore(Boolean(result.more));
      setItems(next);
      setPendingOnly(pending);
      if (target) {
        if (next.some((m) => m.id === target)) choose(target);
        else setNotice('该成果已不在当前待审列表，请重新选择。');
      } else if (!append && !next.some((m) => m.id === keep)) choose(next[0]?.id ?? '');
      if (!append && !next.some((m) => m.id === compare)) setCompare('');
    } catch (err) {
      if (token === seq.current) setError(message(err));
    } finally {
      if (token === seq.current) setBusy(false);
    }
  }
  useEffect(() => {
    const el = dialog.current;
    if (!embedded && el && 'showModal' in el) el.showModal();
    void list(true, false, '', initialId);
    const hideMedia = () => {
      setHidden(document.hidden);
      if (document.hidden) {
        setMenu(null);
        setConfirmId('');
        setPreview(false);
        setCompare('');
      }
    };
    document.addEventListener('visibilitychange', hideMedia);
    return () => {
      seq.current++;
      document.removeEventListener('visibilitychange', hideMedia);
      if (!embedded && el && 'close' in el) el.close();
    };
  }, []);

  async function act(input: MediaRequest) {
    if (busy) return;
    setConfirmId('');
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const result = await call(input);
      if (input.action === 'open') {
        setNotice('已请求系统打开文件。请确认看过内容后再通过。');
        setReady(input.id);
        return;
      }
      setNotice(input.action === 'discover' ? '发现 ' + result.discovered + ' 项新候选，确认后再加入待审。' :
        result.delivery ? '已记录 · 回传原会话' + delivery[result.delivery] : '已更新');
      await list(input.action === 'discover' ? false : pendingOnly, false,
        input.action === 'precheck' || input.action === 'adopt' ? selected : '');
      await refresh();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function runLocal(id: string, op: LocalMediaAction): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const result = await call({ action: 'local', id, op });
      setNotice(result.notice || '已完成');
      if (op === 'open') setReady(id);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const content = (
    <>
      <div className="review-row">
        <h2>{ticketId ? '工单成果审核' : '成果审核'}</h2>
        <button disabled={busy} aria-pressed={pendingOnly} onClick={() => void list(true)}>待我审核</button>
        <button disabled={busy} aria-pressed={!pendingOnly} onClick={() => void list(false, false, selected)}>{ticketId ? '工单历史' : projectId ? '项目历史' : '全部成果'}</button>
        {!projectId && <button disabled={busy} onClick={() => void act({ action: 'discover' })}>查找历史候选</button>}
        <button disabled={busy} onClick={() => void list(pendingOnly, false, selected)}>刷新</button>
        <button type="button" aria-pressed={thumbnails} onClick={() => {
          onThumbnailsChange?.(!showThumbnails);
          setShowThumbnails(!showThumbnails);
        }}>
          {thumbnails ? '隐藏缩略图' : '显示缩略图'}
        </button>
        <button className="media-close" onClick={close}>关闭 ×</button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {pendingOnly && items.length > 0 && (
        <p>{ticketId ? '此工单' : '当前列表'}还有 {items.length}{more ? '+' : ''} 项待审。请逐项处理，关闭窗口后再到主控批准工单。</p>
      )}
      <div className="review-layout">
        <div className="review-library">
          {items.map((m) => (
            <button className="review-entry" key={m.id} aria-pressed={selected === m.id} disabled={busy}
              onClick={() => { if (selected !== m.id) choose(m.id); }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMenu({
                  x: e.clientX,
                  y: e.clientY,
                  isImage: !m.mime.startsWith('video/'),
                  title: m.title,
                  run: (op) => runLocal(m.id, op),
                });
              }}>
              {thumbnails && <Thumbnail item={m} call={call} />}
              <span>{m.projectName} · V{m.version}<br /><strong>{m.title}</strong><br />
                <small>{m.mime.startsWith('video/') ? '视频' : '图片'} · {labels[m.state]}</small>
              </span>
            </button>
          ))}
          {more && <button disabled={busy} onClick={() => void list(pendingOnly, true)}>加载更多</button>}
        </div>
        {!current ? <div>
          <p>{busy ? '读取中…' : error ? '请刷新重试。' : items.length ? '请选择要审核的版本。'
            : pendingOnly ? '当前列表已无待审成果。工单仍需单独确认。' : '暂无成果。'}</p>
          {!busy && !error && pendingOnly && !items.length && <button type="button" onClick={close}>返回主控</button>}
        </div> :
          <div className="review-detail">
            <div className="review-row">
              <strong>{current.projectName} / {current.ticketTitle}</strong>
              <small title={current.conversationId}>会话 {current.conversationId.slice(0,8)} · {new Date(current.createdAt).toLocaleString()}</small>
            </div>
            <div className="review-file">
              <strong>{current.title} · V{current.version}</strong>
              <small>{current.mime} · {(current.bytes / 1048576).toFixed(2)} MiB</small>
              <div className="review-row">
                <button type="button" className="media-open" disabled={busy} onClick={() => {
                  setPreview(false); setCompare(''); void act({ action: 'open', id: selected });
                }}>用系统打开{current.mime.startsWith('video/') ? '视频' : '图片'} ↗</button>
                <button type="button" aria-expanded={preview} onClick={() => {
                  setConfirmId(''); setCompare(''); setPreview(!preview);
                }}>{preview ? '隐藏预览' : '在 Deck 中预览'}</button>
              {preview && <select value={compare} aria-label="对比版本" onChange={(e) => { video.current?.pause(); setCompare(e.target.value); }}>
                <option value="">选择对比版本</option>
                {items.filter((m) => m.id !== selected && m.projectId === current.projectId &&
                  m.mime.split('/')[0] === current.mime.split('/')[0]).map((m) =>
                  <option key={m.id} value={m.id}>{m.title} · V{m.version} · {m.conversationId.slice(0,8)}</option>)}
              </select>}
              </div>
            </div>
            {preview && <div className="review-pair">
              <Preview key={current.id} item={current} call={call} video={video} peer={peer} loaded={setReady}
                onMenu={setMenu} onLocalAction={(op) => runLocal(current.id, op)} />
              {other && <Preview key={'peer-' + other.id} item={other} call={call} video={peer}
                onMenu={setMenu} onLocalAction={(op) => runLocal(other.id, op)} />}
            </div>}
            {preview && other && <div className="review-row">
              <small>第二项仅作对照，视频跟随第一项播放。操作仅针对 {current.title} · V{current.version}。</small>
              <button disabled={busy} onClick={() => { choose(other.id); setPreview(true); setCompare(current.id); }}>交换版本</button>
            </div>}
            {current.analysis ? <p>Worker 预审建议 · {current.analysis}</p> :
              current.precheck && <p>预审请求 · {delivery[current.precheck]}，尚无结论</p>}
            {current.state === 'candidate' && <div className="review-row">
              <button disabled={busy} onClick={() => void act({ action: 'adopt', id: selected })}>加入待审</button>
              <button disabled={busy} onClick={() => void act({ action: 'dismiss', id: selected })}>忽略候选</button>
            </div>}
            {current.state === 'pending' && <>
              <textarea rows={2} maxLength={2000} value={note} placeholder="审核意见，将回传给原 Worker。退回时必填。" onChange={(e) => setNote(e.target.value)} />
              <div className="review-row">
                {preview && current.mime.startsWith('video/') && <>
                  <button disabled={ready !== selected} onClick={() => {
                    video.current?.pause();
                    setSeconds(video.current?.currentTime);
                  }}>标记当前时间</button>
                  {seconds != null && <button onClick={() => setSeconds(undefined)}>{seconds.toFixed(2)} 秒 ×</button>}
                </>}
                <button disabled={busy || !!current.precheck || ready !== selected}
                  onClick={() => void act({ action: 'precheck', id: selected })}>请求原会话视觉预审</button>
                <button disabled={busy || !note.trim()} onClick={() => void act({ action: 'revise', id: selected, seconds, note })}>退回修改</button>
                {confirmId !== selected && <button type="button" className="media-approve" disabled={busy}
                  onClick={() => {
                    if (ready !== selected) setConfirmId(selected);
                    else void act({ action: 'approve', id: selected, seconds, note });
                  }}>通过此版本</button>}
              </div>
              {confirmId === selected && <div className="review-confirm" role="group" aria-label="确认通过此版本">
                <p>已查看「{current.title} · V{current.version}」的原件？确认后仅通过这一项，并通知原会话。</p>
                <div className="review-row">
                  <button type="button" disabled={busy} onClick={() => setConfirmId('')}>取消</button>
                  <button type="button" disabled={busy} className="media-approve"
                    onClick={() => void act({ action: 'approve', id: selected, seconds, note })}>我已查看，确认通过</button>
                </div>
              </div>}
            </>}
            {current.decidedAt && <p>{labels[current.state]} · {current.seconds != null && current.seconds.toFixed(2) + ' 秒 · '}
              {current.note} {current.delivery && ' · 意见' + delivery[current.delivery]}</p>}
          </div>}
      </div>
      <MediaContextMenu menu={menu} busy={busy} close={() => setMenu(null)} />
    </>
  );

  if (embedded) {
    return <div className="delivery-media-inner">{content}</div>;
  }
  return (
    <dialog className="media-dialog" ref={dialog} aria-label="成果审核" onCancel={close}>
      {content}
    </dialog>
  );
}
