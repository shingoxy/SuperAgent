import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalMediaAction, ModelOption, ResultRequest, ResultResponse, ResultSummary, TextResult } from '../../core/types.js';
import './results.css';
import { MediaContextMenu, type MediaMenuState } from './MediaContextMenu';
import { Preview, Thumbnail } from './MediaReview';
import type { MediaRequest } from '../../core/types.js';

type Call = (args: ResultRequest) => Promise<ResultResponse>;
type Pictures = {
  thumbnails: boolean;
  toggleThumbnails: (value: boolean) => void;
  initialAttachment?: number;
};
const date = (s: string) => new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

const isVideo = (name: string) => /\.(mp4|mov|webm)$/i.test(name);

function mediaCount(files: string[]) {
  const videos = files.filter(isVideo).length;
  const images = files.length - videos;
  return [images && images + ' 张图片', videos && videos + ' 个视频'].filter(Boolean).join(' · ');
}

export function AttachmentTile({ id, index, name, call, open, show, onMenu }: {
  id: string; index: number; name: string; call: Call; open: () => void; show: boolean;
  onMenu?: (menu: MediaMenuState) => void;
}) {
  const [unverified, setUnverified] = useState(false);
  const load = React.useCallback(async () => {
    const {data, unverified} = await call({action:'thumbnail', id, index});
    setUnverified(!!unverified);
    return {data};
  }, [call,id,index]);
  return <button type="button" title={name} aria-label={(isVideo(name) ? '查看视频 ' : '查看图片 ') + (index + 1) + ' · ' + name}
    onClick={open}
    onContextMenu={e => {
      if (!onMenu) return;
      e.preventDefault();
      e.stopPropagation();
      onMenu({
        x: e.clientX,
        y: e.clientY,
        isImage: !isVideo(name),
        title: name,
        run: async op => (await call({ action: 'local', id, index, op })).notice,
      });
    }}>
    {show && <Thumbnail item={{id:id + '-' + index, mime:isVideo(name) ? 'video/' : 'image/'}} call={load}/>}
    {show && unverified && <small title="当前文件可能与原报告不同">原版本未验证</small>}
    <span>{index+1} · {name}</span>
  </button>;
}

export function AttachmentNotice({ item, call, show, open, onMenu }: {
  item?: TextResult; call: Call; show: boolean; open: (item: TextResult, index?: number) => void;
  onMenu?: (menu: MediaMenuState) => void;
}) {
  if (!item?.attachments?.length) return null;
  const files = item.attachments;
  return <section className="attachment-notice">
    <button type="button" onClick={()=>open(item)}>{mediaCount(files)}　{date(item.finishedAt)} ›</button>
    {show && <div className="media-strip">
      {files.slice(0,6).map((name,i)=><AttachmentTile key={item.id+i} id={item.id} index={i}
        name={name} call={call} show onMenu={onMenu} open={()=>open(item,i)}/>)}
      {files.length>6 && <button type="button" className="media-more" onClick={()=>open(item)}>+{files.length-6}</button>}
    </div>}
  </section>;
}

export function AttachmentViewer({ item, index, select, call, close }: {
  item: TextResult; index: number; select: (index:number)=>void; call: Call; close: ()=>void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [meta,setMeta] = useState<ResultResponse['attachment']>();
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const [menu,setMenu] = useState<MediaMenuState | null>(null);
  const files = item.attachments!;
  const [attempt, setAttempt] = useState(0);
  useEffect(()=>{
    setNotice('');
    setMenu(null);
  },[item.id, index]);
  useEffect(()=>{
    const hide = () => { if (document.hidden) setMenu(null); };
    document.addEventListener('visibilitychange', hide);
    return ()=>document.removeEventListener('visibilitychange', hide);
  },[]);
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    let active=true;
    void call({action:'attachment',id:item.id,index}).then(r=>{
      if(!r.attachment) throw new Error('无法读取该媒体');
      if(active) setMeta(r.attachment);
    }).catch(e=>{if(active)setError(message(e));});
    return ()=>{active=false;el.close();};
  },[call,item.id,index,attempt]);
  const load = React.useCallback(async (args: MediaRequest)=>{
    if (args.action!=='read' || !meta) throw new Error('媒体尚未就绪');
    const {data} = await call({action:'attachment',id:item.id,index,offset:args.offset,fingerprint:meta.fingerprint});
    return {data};
  },[call,item.id,index,meta]);
  const runLocal = useCallback(async (op: LocalMediaAction) => {
    setNotice('');
    setError('');
    try {
      const r = await call({ action: 'local', id: item.id, index, op });
      setNotice(r.notice || '已完成');
    } catch (e) {
      setError(message(e));
    }
  }, [call, item.id, index]);
  return <dialog ref={dialog} className="media-dialog attachment-viewer" aria-label="报告媒体" onCancel={close}
    onKeyDown={e=>{
      if (e.target instanceof HTMLVideoElement) return;
      if(e.key==='ArrowLeft' && index>0) select(index-1);
      if(e.key==='ArrowRight' && index<files.length-1) select(index+1);
    }}>
    <div className="review-row"><strong>报告媒体　{index+1} / {files.length}</strong>
      <button disabled={!index} onClick={()=>select(index-1)}>上一项</button>
      <button disabled={index===files.length-1} onClick={()=>select(index+1)}>下一项</button>
      <button onClick={()=>{setMeta(undefined);setError('');setNotice('');setAttempt(n=>n+1);}}>重新加载</button>
      <button className="media-close" onClick={close}>返回报告</button>
    </div>
    {meta?.unverified && <p role="status">正在预览当前文件，原版本未验证。请勿将此预览作为原始交付凭据。</p>}
    {notice && <p role="status">{notice}</p>}
    {error ? <p role="alert">{error}</p> : meta ?
      <Preview item={{id:item.id,title:files[index]!,bytes:meta.bytes,mime:meta.mime}} call={load} video={video}
        onMenu={setMenu} onLocalAction={runLocal}/>
      : <p>正在读取媒体…</p>}
    <MediaContextMenu menu={menu} close={()=>setMenu(null)} />
  </dialog>;
}

export function ResultNotice({ item, count, open }: { item?: TextResult; count?: number; open: () => void }) {
  if (!item) return null;
  return <button className="text-notice" type="button" onClick={open}>
    <small><b>● {count ? '文字未读 · ' + count + '  /  ' : ''}{item.projectName}</b><span>{date(item.finishedAt)} ›</span></small>
    <strong>{item.title}</strong><span>{item.excerpt}</span>
  </button>;
}

// 只渲染受支持的 Markdown 节点，禁止报告中的 HTML 或远程媒体自动加载。
function inline(s: string) {
  return s.split(/(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? <strong key={i}>{part.slice(2,-2)}</strong>
    : part.startsWith('\x60') && part.endsWith('\x60') ? <code key={i}>{part.slice(1,-1)}</code> : part);
}

function CodeBlock({ code }: { code: string }) {
  const [label, setLabel] = useState('复制代码');
  return <pre><button onClick={async()=>{
    try { await navigator.clipboard.writeText(code); setLabel('已复制'); }
    catch { setLabel('请手动复制'); }
  }}>{label}</button>{code}</pre>;
}

export function Report({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const out: React.ReactNode[] = [];
  const cells = (s: string) => s.trim().replace(/^\||\|$/g,'').split('|').map(c=>c.trim());
  for (let i=0; i<lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (/^\s*\x60{3}/.test(line)) {
      const code: string[] = [];
      while (++i < lines.length && !/^\s*\x60{3}/.test(lines[i]!)) code.push(lines[i]!);
      out.push(<CodeBlock key={i} code={code.join('\n')} />);
    } else if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i+1] ?? '') && lines[i+1]?.includes('|')) {
      const rows = [cells(line)];
      i++;
      while (lines[i+1]?.includes('|')) rows.push(cells(lines[++i]!));
      out.push(<div key={i} className="result-table"><table><tbody>{rows.map((row,r)=>
        <tr key={r}>{row.map((value,k)=> r ? <td key={k}>{inline(value)}</td> : <th key={k}>{inline(value)}</th>)}</tr>
      )}</tbody></table></div>);
    } else if (/^#{1,6}\s/.test(line)) out.push(<h3 key={i}>{inline(line.replace(/^#+\s*/,''))}</h3>);
    else if (/^\s*[-*+]\s/.test(line)) out.push(<div className="result-bullet" key={i}>{inline(line.replace(/^\s*[-*+]\s/,''))}</div>);
    else if (!/^---+$/.test(line)) out.push(<p key={i}>{inline(line)}</p>);
  }
  return <article>{out}</article>;
}

// 只显示本地盘符文档和媒体入口。链接由用户显式点击后交给宿主文件视图。
function localFiles(body: string) {
  const files = new Set<string>();
  for (const match of body.matchAll(/(?:file:\/\/\/|^|[\s(`<])([a-z](?::|%3a)[\\/][^<>|"\r\n`*?]{1,512}?\.(?:md|txt|csv|json|log|pdf|png|jpe?g|webp|gif|mp4|webm|mov))(?=$|[\s)>`，。；])/gim)) {
    try {
      const path = decodeURIComponent(match[1]!).replaceAll('/', '\\');
      if (/^[a-z]:\\/i.test(path) && !/[:\x00-\x1f<>|"*?]/.test(path.slice(2)) && !path.split('\\').includes('..')) files.add(path);
    } catch { /* 忽略无法解码的文件引用 */ }
    if (files.size >= 24) break;
  }
  return [...files];
}

function Reader({ item, call, models, preferred, refresh, save, media, openFile, thumbnails, toggleThumbnails, initialAttachment, onMenu }: Pictures & {
  item: TextResult; call: Call; models: readonly ModelOption[]; preferred: string;
  refresh: () => Promise<void>; save: (item: TextResult, text: string) => Promise<void>; media: () => void;
  openFile: (file: string) => Promise<boolean>;
  onMenu?: (menu: MediaMenuState) => void;
}) {
  const [body, setBody] = useState('');
  const [thumbnailAttempt, retryThumbnails] = React.useReducer(n => n + 1, 0);
  const [attachmentIndex,setAttachmentIndex] = useState(initialAttachment);
  useEffect(()=>{
    const hide = () => { if (document.hidden) setAttachmentIndex(undefined); };
    document.addEventListener('visibilitychange',hide);
    return ()=>document.removeEventListener('visibilitychange',hide);
  },[]);
  const [summaries, setSummaries] = useState<ResultSummary[]>([]);
  const [tab, setTab] = useState('原文');
  const [model, setModel] = useState(preferred);
  const [question, setQuestion] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [read, setRead] = useState(!!item.readAt);
  const [memory, setMemory] = useState<string | null>(null);
  const running = summaries.some(s=>s.status === 'running');
  const picked = summaries.find(s=>s.model === model);
  const content = useRef<HTMLDivElement>(null);
  const files = React.useMemo(() => localFiles(body), [body]);
  const tileMenu = React.useMemo(() => onMenu ? (m: MediaMenuState) => onMenu({
    ...m,
    run: async (op) => {
      setError(''); setNote('');
      try {
        const msg = await m.run(op);
        setNote(typeof msg === 'string' && msg ? msg : '已完成');
      } catch (e) {
        setError(message(e));
      }
    },
  }) : undefined, [onMenu]);

  useEffect(() => {
    let active = true;
    void (async () => {
      let text = '';
      while (active) {
        const part = await call({ action: 'read', id: item.id, offset: text.length });
        if (!active) return;
        if (!part.body && part.more) throw new Error('原文读取中断，请重新选择');
        text += part.body ?? '';
        if (!part.more) {
          setBody(text);
          setSummaries(part.summaries ?? []);
          break;
        }
      }
    })().catch(e=>{ if (active) setError(message(e)); });
    return () => { active = false; };
  }, [item.id, call]);
  useEffect(() => {
    if (!running) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (!document.hidden) void call({action:'read', id:item.id, offset:body.length})
        .then(r=>{ if(active) setSummaries(r.summaries ?? []); })
        .catch(e=>{ if(active) setError(message(e)); });
    }, 4000);
    return () => { active=false; window.clearInterval(timer); };
  }, [running, item.id, call, body.length]);
  useEffect(() => { if (content.current) content.current.scrollTop = 0; }, [tab]);

  async function run(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true); setError(''); setNote('');
    try { setNote(await fn()); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  return <section className="result-reader">
    <header><small>{item.projectName}　/　会话 {item.conversationId.slice(0,8)} · 第 {item.step} 步 · {date(item.finishedAt)} · {item.chars} 字符</small>
      <h2>{item.title}</h2>
      <div className="review-row">{['原文','结论摘录','模型对比'].map(t =>
        <button key={t} aria-pressed={t===tab} onClick={()=>setTab(t)}>{t}</button>)}
        <button onClick={media}>项目图片与视频</button>
      </div>
    </header>
    <div ref={content} className="result-content">
      {!body && !error && <p>正在读取原文…</p>}
      {tab === '原文' && !!item.attachments?.length && <section className="report-images">
        <div className="review-row"><strong>本轮媒体 · {mediaCount(item.attachments)}</strong>
          {thumbnails && <button onClick={()=>retryThumbnails()}>重新加载缩略图</button>}
          <button onClick={()=>toggleThumbnails(!thumbnails)}>{thumbnails?'隐藏缩略图':'显示缩略图'}</button>
        </div>
        {item.legacyMedia && <small>旧报告未记录文件指纹，仅能核对修改时间，无法保证与当时版本一致。</small>}
        <div className="attachment-grid">{item.attachments.map((name,i)=>
          <AttachmentTile key={thumbnailAttempt + '-' + i} id={item.id} name={name} index={i} show={thumbnails} call={call}
            onMenu={tileMenu} open={()=>setAttachmentIndex(i)}/>
        )}</div>
        {attachmentIndex != null && item.attachments[attachmentIndex] && <AttachmentViewer key={attachmentIndex} item={item} index={attachmentIndex}
          select={setAttachmentIndex} call={call} close={()=>setAttachmentIndex(undefined)}/>}
      </section>}
      {body && tab === '原文' && <>
        {files.length > 0 && <div className="review-row">{files.map(file=>
          <button key={file} title={file} disabled={busy} onClick={()=>void run(async()=>{
            if (!await openFile(file)) throw new Error('宿主未能打开该文件，请检查原文中的路径。');
            return '已请求宿主打开文件';
          })}>{/\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(file) ? '打开当前文件 · ' : ''}{file.split('\\').pop()} ↗</button>)}</div>}
        <Report text={body}/>
      </>}
      {tab === '结论摘录' && <><small>本地摘录 · 未调用模型</small><p>{item.excerpt}</p></>}
      {tab === '模型对比' && <>
        <div className="review-row">
          <select aria-label="本次总结模型" value={model} onChange={e=>setModel(e.target.value)} disabled={busy}>
            {!models.some(o=>o.id===preferred) && <option value={preferred}>{preferred}</option>}
            {models.map(m=><option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
          <button className="media-approve" disabled={busy || !body || (!!picked && picked.status!=='failed')} onClick={()=>void run(async()=>{
            await call({action:'summarize',id:item.id,model});
            const r=await call({action:'read',id:item.id,offset:body.length});
            setSummaries(r.summaries ?? []);
            return '已提交给 ' + model;
          })}>{picked?.status === 'ready' ? '已有结果' : picked?.status === 'running' ? '总结中…' : picked ? '重试总结' : '生成总结'}</button>
        </div>
        <p><small>手动生成会将本轮问题和原文发送给所选模型，消耗 Token。这里切换模型不影响自动总结设置。</small></p>
        <div className="summary-columns">
          <section><strong>原文</strong><Report text={body}/></section>
          {summaries.map(s=><section key={s.model}><strong>{s.model}</strong> <small>{date(s.createdAt)}</small>
            {s.status==='ready' ? <Report text={s.text}/> : <p>{s.status==='running' ? '总结中…' : s.text}</p>}</section>)}
        </div>
      </>}
    </div>
    <footer>
      {error && <p role="alert">{error}</p>}{note && <p role="status">{note}</p>}
      <div className="review-row">
        <button disabled={!body || busy} onClick={()=>void run(async()=>{ await navigator.clipboard.writeText(body); return '已复制原文'; })}>复制全文</button>
        <button disabled={busy} onClick={()=>{
          const selection = window.getSelection();
          const pickedText = content.current?.contains(selection?.anchorNode ?? null) ? selection?.toString().trim() : '';
          setMemory(memory !== null ? null : pickedText?.slice(0,2000) || item.excerpt);
        }}>{memory !== null ? '取消保存' : '存为项目记忆'}</button>
        <button disabled={busy} onClick={()=>void run(async()=>{
          await call({action:'mark',id:item.id,unread:read});
          setRead(!read); await refresh(); return read?'已标为未读':'已阅，不影响工单状态';
        })}>{read?'标为未读':'标为已阅'}</button>
      </div>
      {memory !== null && <div className="review-row"><textarea aria-label="记忆内容" maxLength={2000} value={memory} onChange={e=>setMemory(e.target.value)} />
        <button disabled={busy || !memory.trim()} onClick={()=>void run(async()=>{await save(item,memory.trim());setMemory(null);return '已保存项目记忆';})}>确认保存</button></div>}
      <div className="review-row"><textarea aria-label="追问原会话" placeholder={'追问 ' + item.projectName + ' 的原会话…'} rows={2}
        value={question} disabled={busy} maxLength={8000} onChange={e=>setQuestion(e.target.value)}/>
        <button className="media-approve" disabled={!question.trim() || busy} onClick={()=>void run(async()=>{
          const r=await call({action:'follow',id:item.id,message:question.trim()});
          setQuestion(''); return r.notice || '已发送';
        })}>发送追问</button></div>
    </footer>
  </section>;
}

type ReaderProps = React.ComponentProps<typeof Reader>;
export function ResultCenter({ call, models, preferred, save, initial, close, media, refresh, openFile, ...pictures }: Omit<ReaderProps,'item'|'media'> & {
  initial: TextResult | null; close: () => void; media: (projectId:string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const seq = useRef(0);
  const [items,setItems]=useState<TextResult[]>([]);
  const [more,setMore]=useState(false);
  const [selected,setSelected]=useState(initial);
  const [unread,setUnread]=useState(false);
  const [project,setProject]=useState(initial?.projectId ?? '');
  const [error,setError]=useState('');
  const [menu,setMenu]=useState<MediaMenuState | null>(null);
  async function list(only:boolean, append=false, keep=selected, projectId=project) {
    const request=++seq.current;
    try {
      const r=await call({action:'list',unread:only,projectId:projectId || undefined,offset:append?items.length:0});
      if(request!==seq.current)return;
      const next=[...(append?items:[]),...(r.items??[])];
      setItems(next); setMore(!!r.more);setUnread(only);setProject(projectId);setError('');
      setSelected(next.find(m=>m.id===keep?.id) ?? (keep && !only ? keep : next[0]??null));
    } catch(e){ if(request===seq.current)setError(message(e)); }
  }
  React.useLayoutEffect(()=>{
    const el=ref.current!;el.showModal();void list(false);
    const hide = () => { if (document.hidden) setMenu(null); };
    document.addEventListener('visibilitychange', hide);
    return ()=>{seq.current++;document.removeEventListener('visibilitychange', hide);el.close();};
  },[]);
  return <dialog ref={ref} className="media-dialog text-center" aria-label="成果中心" onCancel={close}>
    <div className="review-row"><h2>成果中心</h2>
      {initial && <button aria-pressed={!!project} onClick={()=>void list(false,false,initial,initial.projectId)}>{initial.projectName}</button>}
      <button aria-pressed={!unread && !project} onClick={()=>void list(false,false,selected,'')}>全部文字</button>
      <button aria-pressed={unread} onClick={()=>void list(true,false,selected,'')}>未读</button>
      <button onClick={()=>media('')}>图片与视频</button>
      <button onClick={()=>void list(unread)}>刷新</button>
      <button className="media-close" onClick={close}>关闭 ×</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="result-layout">
      <nav aria-label="文字成果列表">{items.map(item=><button key={item.id} aria-pressed={selected?.id===item.id} onClick={()=>setSelected(item)}>
        <small>{!item.readAt && '● '}{item.projectName} · {date(item.finishedAt)}</small>
        <strong>{item.attachments?.length ? mediaCount(item.attachments) + ' · ' : ''}{item.title}</strong><span>{item.excerpt}</span>
      </button>)}
      {more && <button onClick={()=>void list(unread,true)}>加载更多</button>}
      {!items.length && !error && <p>{unread?'没有未读成果':'暂无文字成果'}</p>}</nav>
      {selected && <Reader key={selected.id} item={selected} call={call} models={models} preferred={preferred} save={save} openFile={openFile}
        {...pictures} initialAttachment={selected.id===initial?.id ? pictures.initialAttachment : undefined}
        onMenu={setMenu}
        media={()=>media(selected.projectId)} refresh={async()=>{await refresh();await list(unread);}} />}
    </div>
    <MediaContextMenu menu={menu} close={()=>setMenu(null)} />
  </dialog>;
}
