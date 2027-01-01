import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  captureReportMedia,
  createHashBudget,
  type DeferredMedia,
  inspectExistingLocalMedia,
  mediaAction,
  performLocalMediaAction,
  performReportMediaAction,
  prepareMedia,
  queueReportHashes,
  registerMedia,
  reportAttachment,
} from '../../src/core/media.js';
import { reportAttachments } from '../../src/core/media-links.js';
import { buildLiveState } from '../../src/mcp/live-state.js';
import { afterEach, expect, it, vi } from 'vitest';
import { getIoMetricsSnapshot, resetIoMetrics } from '../../src/core/io-metrics.js';
import { openLedgerDb } from '../../src/core/db.js';
import { getTranscriptPath, resolvePaths } from '../../src/core/paths.js';
import { loadDeckSettings, saveDeckSettings } from '../../src/core/settings.js';
import { checkFollowTarget, collectTextResults, getResult, listTextResults, readDeliveryDossier, readTextResult, requestResultSummary, textInbox, updateResultSummaries } from '../../src/core/text-results.js';
import { parseStructuredDigest, readLocalDocumentPreview } from '../../src/core/deliverables.js';
import type { DeckLiveState } from '../../src/core/types.js';

const cleanups: (()=>void)[] = [];
afterEach(()=>{ for(const clean of cleanups.splice(0)) clean(); });
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-results-'));
  const paths = resolvePaths({ homeDir:dir, dataDir:dir, brainDir:dir, summariesDbPath:path.join(dir,'fixture.db'), env:{}, argv:[] });
  const store = openLedgerDb(paths.superagentDbPath);
  const db = new DatabaseSync(paths.summariesDbPath);
  cleanups.push(()=>{ db.close();store.close();fs.rmSync(dir,{recursive:true,force:true}); });
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER, killed INTEGER,last_user_input_time TEXT, last_user_input_step_index INTEGER, group_id TEXT)");
  const now = Date.now();
  function add(cid:string, project='p') {
    db.prepare("INSERT INTO conversation_summaries VALUES(?, 'Example', '', 4, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', '', ?, '', '', 0, 0, 0, '', 0, '')")
      .run(cid,new Date(now).toISOString(),project);
    const file=getTranscriptPath(dir,cid);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    return file;
  }
  const line = (step_index:number, content:string, created=now-2000) => JSON.stringify({
    step_index, type:step_index%2 ? 'PLANNER_RESPONSE':'USER_INPUT', status:'DONE', content, created_at:new Date(created).toISOString(),
  })+'\n';
  const live = { projects:[{project:{id:'p', name:'Demo'}}], superAgentThreads:[{conversationId:'master'}] } as unknown as DeckLiveState;
  return {store,db,paths,live,now,line,add};
}

it('收纳只匹配本轮已读的普通成果，保留决策和新一轮',()=>{
  const {store,paths,live,line,add,db}=fixture();
  fs.mkdirSync(paths.projectsDir,{recursive:true});
  fs.writeFileSync(path.join(paths.projectsDir,'demo.json'),JSON.stringify({id:'p',name:'Demo',projectResources:{resources:[{folderUri:paths.brainDir}]}}));
  const file=add('worker');
  fs.writeFileSync(file,line(0,'比较')+line(1,'旧报告')+line(2,'再比较')+line(3,'已完成对比，版本 B 更好。'));
  const card=()=>buildLiveState(store,paths).projects.find(c=>c.project.id==='p')!;
  collectTextResults(store,paths,live);
  store.raw.prepare('UPDATE text_results SET read_at=? WHERE step=1').run(new Date().toISOString());
  expect(card().status).toBe('review');
  store.raw.prepare('UPDATE text_results SET read_at=? WHERE step=3').run(new Date().toISOString());
  expect(card()).toMatchObject({status:'idle',turnDigest:{acknowledged:true}});
  expect(store.getMetaValue('ack_conv:worker')).toBeFalsy();
  store.raw.exec('UPDATE text_results SET needs_action=1 WHERE step=3');
  expect(card().status).toBe('review');
  store.raw.exec('UPDATE text_results SET needs_action=0');
  fs.appendFileSync(file,JSON.stringify({step_index:4,type:'SYSTEM_MESSAGE',status:'DONE',content:'工具结束'})+'\n');
  db.exec('UPDATE conversation_summaries SET step_count=5');
  collectTextResults(store,paths,live);
  expect(card()).toMatchObject({status:'idle',turnDigest:{acknowledged:true}});
  fs.appendFileSync(file,line(5,'新的回复'));
  db.exec('UPDATE conversation_summaries SET step_count=6');
  collectTextResults(store,paths,live);
  expect(card().status).toBe('review');
});

it('keeps distinct complete turns, skips master and partial records and preserves unread state',()=>{
  const {store,paths,live,line,add,now}=fixture();
  const file=add('worker');
  const long='分析'.repeat(26000)+'\n### 三、一句话总结\n保留版本 B';
  fs.writeFileSync(file,line(0,'请比较')+line(1,long)+line(2,'接下来呢')+line(3,'新的回答').trimEnd());
  fs.writeFileSync(add('master'),line(0,'主控')+line(1,'不要收录'));
  collectTextResults(store,paths,live);
  const first=textInbox(store)!;
  expect(first.unread).toBe(1);
  const row=first.latest[0]!;
  expect(row.excerpt).toContain('保留版本 B');
  expect(row.ticketId).toBeNull();
  const a=readTextResult(store,row.id);
  expect(a.more).toBe(true);
  expect(a.body!+readTextResult(store,row.id,a.body!.length).body).toBe(long);
  store.raw.prepare('UPDATE text_results SET read_at=? WHERE id=?').run(new Date().toISOString(),row.id);
  fs.appendFileSync(file,'\n');
  collectTextResults(store,paths,live);
  collectTextResults(store,paths,live);
  expect(textInbox(store)).toMatchObject({unread:1,latest:[{step:3}]});
  expect(listTextResults(store,{action:'list'}).items).toHaveLength(2);
  expect(listTextResults(store,{action:'list',unread:true}).items).toHaveLength(1);
  collectTextResults(store,paths,live,now+2*86400000);
  expect(getResult(store,row.id).body).toBe(long);
  checkFollowTarget(store,paths,row);
  const ticket=store.createTicket({projectId:'p',projectName:'Demo',title:'new',goal:'test'});
  store.createAssignment({projectId:'p',ticketId:ticket.id,conversationId:'worker'});
  expect(()=>checkFollowTarget(store,paths,row)).toThrow('改绑');
});

it('keeps six linked images on a read report without creating a media approval', async () => {
  const {store,paths,line,add,live}=fixture();
  const dir=paths.dataDir;
  const project={id:'p',name:'Demo',folderPaths:[dir],folderUris:[],isSystem:false,isOutsideProject:false};
  const files=['sheet_ab.png','sheet batch.png','01.png','02.png','03.png','04.png'];
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const body=files.map(name=>{
    const file=path.join(dir,name);
    fs.writeFileSync(file,image);
    return '![对比图]('+pathToFileURL(file).href+')';
  }).join('\n');
  expect(reportAttachments(body+'\n'+body).map(x=>x.name)).toEqual(files);
  fs.writeFileSync(add('worker'),line(0,'对比')+line(1,body));
  collectTextResults(store,paths,{...live,projects:[{...live.projects[0]!,project}]});
  const item=listTextResults(store,{action:'list'}).items![0]!;
  const original={files:store.getMetaValue('report_files:'+item.id),finishedAt:item.finishedAt};
  expect(original.files).toBeTruthy();
  await expect(reportAttachment(body,0,'attachment',undefined,undefined,original)).resolves.toHaveProperty('attachment');
  store.raw.prepare('UPDATE text_results SET read_at=?').run(new Date().toISOString());
  expect(textInbox(store)).toMatchObject({unread:0,illustrated:[{attachments:files}]});
  expect(listTextResults(store,{action:'list'}).items?.[0]?.attachments).toEqual(files);
  expect(store.raw.prepare('SELECT count(*) n FROM media_reviews').get()?.n).toBe(0);
  const {attachment:meta}=await reportAttachment(body,0,'attachment');
  expect((await reportAttachment(body,0,'attachment',0,meta!.fingerprint)).data).toEqual(image.toString('base64'));
  await expect(reportAttachment(body,7,'attachment')).rejects.toThrow();
  expect(prepareMedia(project,{path:path.join(dir,files[0]!)}).mime).toBe('image/png');
  fs.appendFileSync(path.join(dir,files[0]!), 'changed');
  for(const action of ['thumbnail','attachment'] as const) {
    await expect(reportAttachment(body,0,action,undefined,undefined,original)).rejects.toThrow('原报告附件已变化');
  }
  await expect(reportAttachment(body,0,'attachment',0,meta!.fingerprint)).rejects.toThrow('变化');
});

it('reads explicitly linked external media and local junctions without expanding project registration', async () => {
  const {paths}=fixture();
  const dir=paths.dataDir;
  const external=path.join(dir,'external media'), workspace=path.join(dir,'workspace');
  fs.mkdirSync(external); fs.mkdirSync(workspace);
  const project={id:'p',name:'Demo',folderPaths:[workspace],folderUris:[],isSystem:false,isOutsideProject:false};
  const video=path.join(external,'demo.MP4');
  const data=Buffer.concat([Buffer.from('0000001866747970','hex'),Buffer.alloc(400000)]);
  fs.writeFileSync(video,data);
  const url=pathToFileURL(video).href;
  const body='[片段]('+url+')\n![照片]('+pathToFileURL(path.join(external,'shot.jpg')).href+')\n'+url;
  expect(reportAttachments(body).map(m=>m.name)).toEqual(['demo.MP4','shot.jpg']);
  const {attachment:meta}=await reportAttachment(body,0,'attachment');
  expect(meta?.mime).toBe('video/mp4');
  const chunk=await reportAttachment(body,0,'attachment',384*1024,meta!.fingerprint);
  expect(chunk.data).toBe(data.subarray(384*1024).toString('base64'));
  expect(()=>prepareMedia(project,{path:video})).toThrow('项目授权目录');
  const redirect=path.join(workspace,'redirect');
  fs.symlinkSync(external,redirect,'junction');
  const viaLink=path.join(redirect,'demo.MP4');
  expect((await reportAttachment(pathToFileURL(viaLink).href,0,'attachment')).attachment?.bytes).toBe(data.length);
  expect(()=>prepareMedia(project,{path:viaLink})).toThrow('未授权');
  expect(fs.readFileSync(video).equals(data)).toBe(true);
  expect(project.folderPaths).toEqual([workspace]);
});

it('reads and copies registered real paths through a project junction without accepting escapes', async () => {
  const { store, paths } = fixture();
  const actual = path.join(paths.dataDir, 'real project');
  const alias = path.join(paths.dataDir, 'workspace');
  const outside = path.join(paths.dataDir, 'real project outside');
  const output = path.join(actual, 'output');
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(outside);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(actual, alias, linkType);
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const file = path.join(output, 'frame.png');
  fs.writeFileSync(file, png);
  fs.writeFileSync(path.join(outside, 'frame.png'), png);
  const project = {
    id: 'p', name: 'Demo', isSystem: false, isOutsideProject: false, folderUris: [],
    folderPaths: [path.join(paths.dataDir, 'missing'), alias],
  };
  const input = prepareMedia(project, { path: path.join(alias, 'output', 'frame.png') });
  expect(input.file).toBe(fs.realpathSync.native(file));
  const ticket = store.createTicket({ projectId: 'p', projectName: 'Demo', title: 'test', goal: 'test' });
  const { id } = registerMedia(store, ticket, 'worker', input);
  const deps = { execPowershell: vi.fn(async () => {}), execMac: vi.fn(async () => {}) };
  const read = () => mediaAction(store, [project], { action: 'read', id, offset: 0 }, paths.brainDir, deps);
  const copy = () => mediaAction(store, [project], { action: 'local', id, op: 'copy_path' }, paths.brainDir, deps);
  expect(prepareMedia(project, { path: input.file }).fingerprint).toBe(input.fingerprint);
  await expect(read()).resolves.toEqual({ data: png.toString('base64') });
  await expect(copy()).resolves.toEqual({ notice: '已复制路径' });
  if (process.platform === 'darwin') {
    expect(deps.execMac).toHaveBeenCalledWith('/usr/bin/osascript', expect.arrayContaining([input.file]));
  } else {
    expect(deps.execPowershell).toHaveBeenCalledWith(expect.any(String), { SA_CLIP_VALUE: input.file });
  }

  // 别名内的二级链接不能指向项目外。项目根重新指向其他目录后，旧登记也必须失效。
  fs.renameSync(output, path.join(actual, 'old-output'));
  fs.symlinkSync(outside, output, linkType);
  expect(() => prepareMedia(project, { path: path.join(alias, 'output', 'frame.png') })).toThrow('未授权');
  await expect(read()).rejects.toThrow('未授权');
  await expect(copy()).rejects.toThrow('授权目录');
  expect(() => prepareMedia(project, { path: path.join(outside, 'frame.png') })).toThrow('授权目录');
  fs.unlinkSync(output);
  fs.renameSync(path.join(actual, 'old-output'), output);
  fs.unlinkSync(alias);
  fs.symlinkSync(outside, alias, linkType);
  await expect(read()).rejects.toThrow('授权目录');
  await expect(copy()).rejects.toThrow('授权目录');
  expect(deps.execMac.mock.calls.length + deps.execPowershell.mock.calls.length).toBe(1);

  // 原配置直接指向已移走的目录时，仍可复制旧路径文本，不能读取文件。
  project.folderPaths = [fs.realpathSync.native(actual)];
  fs.renameSync(actual, path.join(paths.dataDir, 'moved'));
  await expect(read()).rejects.toThrow('授权目录');
  await expect(copy()).resolves.toEqual({ notice: '已复制路径' });
});

it.each(['EACCES', 'EPERM', 'ENOENT'])('maps local media read errors without leaking paths (%s)', (code) => {
  const { paths } = fixture();
  const file = path.join(paths.dataDir, 'private-frame.png');
  fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
  const error = Object.assign(new Error(code + ' ' + file), { code });
  // 模拟打开失败与打开后读取失败，避免依赖执行测试的用户权限。
  const spy = code === 'EPERM' ? vi.spyOn(fs, 'readSync') : vi.spyOn(fs, 'openSync');
  try {
    spy.mockImplementationOnce(() => { throw error; });
    expect(() => inspectExistingLocalMedia(file)).toThrow(
      code === 'ENOENT' ? /^文件已移动或删除，请核对报告链接$/ : /^系统拒绝读取该文件，请检查本机访问权限$/,
    );
  } finally {
    spy.mockRestore();
  }
});

it.each([
  ['openSync', 'EACCES'],
  ['fstatSync', 'ENOENT'],
  ['readSync', 'EPERM'],
] as const)('sanitizes project media and document preview failures at %s (%s)', async (method, code) => {
  const { store, paths } = fixture();
  const root = paths.dataDir;
  const image = path.join(root, 'private.png');
  const doc = path.join(root, 'private.md');
  fs.writeFileSync(image, Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(doc, 'private');
  const project = { id: 'p', name: 'Demo', folderPaths: [root], folderUris: [], isSystem: false, isOutsideProject: false };
  const ticket = store.createTicket({ projectId: 'p', projectName: 'Demo', title: 'media', goal: 'verify' });
  const { id } = registerMedia(store, ticket, 'worker', prepareMedia(project, { path: image }));
  const fail = (file: string) => () => { throw Object.assign(new Error(code + ': ' + file), { code }); };
  const denied = '系统拒绝读取该文件，请检查本机访问权限';
  const spy = vi.spyOn(fs, method);
  try {
    spy.mockImplementationOnce(fail(image));
    await expect.soft(mediaAction(store, [project], { action: 'read', id, offset: 0 }, paths.brainDir))
      .rejects.toEqual(new Error(code === 'ENOENT' ? '文件已移动或删除，请核对报告链接' : denied));
    spy.mockImplementationOnce(fail(doc));
    expect(() => readLocalDocumentPreview(doc, [root]))
      .toThrow(new Error(code === 'ENOENT' ? '未找到文档文件，请确认文件没有移动或删除' : denied));
  } finally {
    spy.mockRestore();
  }
});

it('rejects network, device, stream, unrelated and disguised media paths', async () => {
  const {paths}=fixture();
  for (const body of ['https://example.org/a.png','file://server/share/a.png','\\\\server\\share\\a.png',
      '\\\\?\\C:\\a.png','C:\\NUL.png','C:\\demo.txt:hidden.png','relative.png']) {
    await expect(reportAttachment(body,0,'attachment')).rejects.toThrow();
  }
  const file=path.join(paths.dataDir,'fake.png');
  fs.writeFileSync(file,'not a PNG');
  await expect(reportAttachment(pathToFileURL(file).href,0,'attachment')).rejects.toThrow('文件头');
});

it('recovers explicit nulls and keeps saved fingerprints strict', async () => {
  const {paths}=fixture();
  const file=path.join(paths.dataDir,'preview.png');
  const body=pathToFileURL(file).href;
  const original={files:'[null]',finishedAt:'2020-06-01T00:00:00Z'};
  const read=(files=original.files)=>reportAttachment(body,0,'attachment',undefined,undefined,{...original,files});
  await expect(read()).rejects.toThrow('文件已移动或删除');
  fs.writeFileSync(file,Buffer.from('89504e470d0a1a0a00000000','hex'));
  const {attachment}=await read();
  expect(attachment?.unverified).toBe(true);
  const saved=JSON.stringify(captureReportMedia(body));
  await expect(read(saved)).resolves.toMatchObject({attachment:{unverified:false}});
  await expect(read('[]')).rejects.toThrow('不完整');
  await expect(read('{}')).rejects.toThrow('不完整');
  await expect(read('[{}]')).rejects.toThrow('已变化');
  await expect(read('invalid')).rejects.toThrow('损坏');
  fs.appendFileSync(file,'changed');
  await expect(read(saved)).rejects.toThrow('已变化');
  await expect(reportAttachment(body,0,'attachment',0,attachment!.fingerprint,original)).rejects.toThrow('变化');
});

it('does not auto-send existing results, isolates model runs and reuses the same comparison',async()=>{
  const {store,paths,live,line,add,now}=fixture();
  const file=add('worker');
  fs.writeFileSync(file,line(0,'旧问题')+line(1,'旧答复'));
  collectTextResults(store,paths,live);
  const endpoint={address:'127.0.0.1:9999',csrfToken:'mock',source:'env' as const};
  const fetchImpl=vi.fn(async (_url:unknown, init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));
    expect(body.projectId).toBeUndefined();
    expect(body.prompt[0].text).not.toContain('旧答复');
    return new Response(JSON.stringify({conversation:{id:'summary-'+body.model}}));
  });
  const defaults=loadDeckSettings(paths);
  expect(defaults.autoTextSummary).toBe(true);
  // 首次默认开启只写水位线，绝不倒扫旧报告
  updateResultSummaries(store,paths,defaults,endpoint,fetchImpl);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(store.getMetaValue('summary_auto_since')).toBeTruthy();
  const settings=saveDeckSettings(paths,{autoTextSummary:true,summaryModel:'cheap'});
  expect(settings.models).toEqual(defaults.models);
  expect(loadDeckSettings(paths).summaryModel).toBe('cheap');
  updateResultSummaries(store,paths,settings,endpoint,fetchImpl);
  expect(fetchImpl).not.toHaveBeenCalled();
  fs.appendFileSync(file,line(2,'新问题',now+10000)+line(3,'新答复',now+10000));
  collectTextResults(store,paths,live);
  const id=textInbox(store)!.latest[0]!.id;
  updateResultSummaries(store,paths,settings,endpoint,fetchImpl);
  await vi.waitFor(()=>expect(store.raw.prepare('SELECT conversation_id FROM result_summaries').get()?.conversation_id).toBe('summary-cheap'));
  await requestResultSummary(store,endpoint,id,'cheap',fetchImpl);
  await requestResultSummary(store,endpoint,id,'other',fetchImpl);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  fs.writeFileSync(add('summary-cheap',''),line(0,'总结')+line(1,'```json\n{"completionStatus":"completed_with_pending","headline":"cheap 已整理","completed":["a"],"pending":["b"],"nextDecision":"请确认"}\n```'));
  fs.writeFileSync(add('summary-other',''),line(0,'总结')+line(1,'other 的结论'));
  updateResultSummaries(store,paths,settings,endpoint,fetchImpl);
  const result=readTextResult(store,id);
  expect(result.body).toBe('新答复');
  expect(result.summaries?.find(s=>s.model==='cheap')?.structured).toMatchObject({
    completionStatus:'completed_with_pending',headline:'cheap 已整理',completed:['a'],pending:['b'],nextDecision:'请确认',
  });
  expect(result.summaries?.find(s=>s.model==='other')?.text).toBe('other 的结论');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  // 已完成的模型允许用户手动点击「重新整理」再次发起请求
  await requestResultSummary(store,endpoint,id,'cheap',fetchImpl,false);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it('caches textInbox per mutation token and invalidates on direct writes or 24h expiry', () => {
  const { store, paths, live, line, add, now } = fixture();
  const dir = paths.dataDir;
  const project = { id: 'p', name: 'Demo', folderPaths: [dir], folderUris: [], isSystem: false, isOutsideProject: false };
  const img = path.join(dir, 'shot.png');
  fs.writeFileSync(img, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  const file = add('worker');
  fs.writeFileSync(file, line(0, '出图', now - 5000) + line(1, `![图](${pathToFileURL(img).href})`, now - 4000));
  collectTextResults(store, paths, { ...live, projects: [{ ...live.projects[0]!, project }] }, now);

  resetIoMetrics();
  const first = textInbox(store, now);
  const second = textInbox(store, now + 1000);
  expect(first).toEqual(second);
  expect(getIoMetricsSnapshot().counters.textInboxQueries).toBe(1);
  expect(getIoMetricsSnapshot().counters.textInboxCacheHits).toBe(1);

  // 直接通过 store.raw 修改 read_at 时立即感知变更令牌失效
  store.raw.prepare('UPDATE text_results SET read_at = ?').run(new Date(now).toISOString());
  const third = textInbox(store, now + 2000);
  expect(third?.unread).toBe(0);
  expect(third?.illustrated).toHaveLength(1);
  expect(getIoMetricsSnapshot().counters.textInboxQueries).toBe(2);

  // 超过 24h 自动失效，illustrated 清空
  const fourth = textInbox(store, now + 86_400_000 + 10_000);
  expect(fourth?.illustrated).toEqual([]);
  expect(getIoMetricsSnapshot().counters.textInboxQueries).toBe(3);
});

it('hashes two reports referencing the same video once, outside foreground collection', async () => {
  const {store,paths,live,add,line}=fixture();
  const file=path.join(paths.dataDir,'large.mp4');
  const bytes=Buffer.concat([Buffer.from('0000001866747970','hex'),Buffer.alloc(2*1024*1024)]);
  fs.writeFileSync(file,bytes);
  const body=pathToFileURL(file).href;
  fs.writeFileSync(add('worker'),line(0,'first')+line(1,body)+line(2,'second')+line(3,body));
  resetIoMetrics();
  collectTextResults(store,paths,live);
  expect(getIoMetricsSnapshot().counters.mediaHashBytes).toBe(0);
  const hashes=()=>store.raw.prepare("SELECT value FROM schema_meta WHERE key LIKE 'report_files:%'").all()
    .map(row=>JSON.parse(String(row.value))[0].contentHash);
  expect(hashes()).toEqual([undefined,undefined]);
  await vi.waitFor(()=>expect(hashes()).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/),expect.any(String)]));
  expect(hashes()[0]).toBe(hashes()[1]);
  expect(getIoMetricsSnapshot().counters.mediaHashBytes).toBe(bytes.length);
  expect(getIoMetricsSnapshot().counters.mediaHashCacheHits).toBeGreaterThan(0);
  expect(captureReportMedia(body)[0]?.contentHash).toBe(hashes()[0]);
  expect(getIoMetricsSnapshot().counters.mediaHashBytes).toBe(bytes.length);
});

it('shares a per-pass budget and never fills changed files or overwritten snapshots',async()=>{
  const {store,paths}=fixture();
  const file=path.join(paths.dataDir,'budget.png');
  const image=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(650000)]);
  fs.writeFileSync(file,image);
  const budget=createHashBudget();
  resetIoMetrics();
  const first=pathToFileURL(file).href;
  expect(captureReportMedia(first,budget)[0]?.contentHash).toBeDefined();
  expect(captureReportMedia(first,budget)[0]?.contentHash).toBeDefined();
  const deferred: DeferredMedia[]=[];
  const second=path.join(paths.dataDir,'second.png');
  fs.writeFileSync(second,image);
  const snapshot=JSON.stringify(captureReportMedia(pathToFileURL(second).href,budget,deferred));
  expect(deferred).toHaveLength(1);
  expect(getIoMetricsSnapshot().counters.mediaHashBytes).toBe(image.length);
  const key='report_files:budget';
  store.setMetaValue(key,snapshot);
  fs.appendFileSync(second,'changed');
  await queueReportHashes(store,key,snapshot,deferred);
  expect(store.getMetaValue(key)).toBe(snapshot);
  const other: DeferredMedia[]=[];
  const next=JSON.stringify(captureReportMedia(pathToFileURL(second).href,budget,other));
  store.setMetaValue(key,'[null]');
  await queueReportHashes(store,key,next,other);
  expect(store.getMetaValue(key)).toBe('[null]');
});

it('verifies contentHash across metadata changes, rejects same-size tampering, and tolerates legacy metadata-only drift', async () => {
  const { paths } = fixture();
  const file = path.join(paths.dataDir, 'cloud.png');
  const originalBytes = Buffer.from('89504e470d0a1a0a0000000100000002', 'hex');
  fs.writeFileSync(file, originalBytes);
  const body = pathToFileURL(file).href;

  const captured = captureReportMedia(body);
  expect(captured[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
  const savedWithHash = JSON.stringify(captured);
  const original = { files: savedWithHash, finishedAt: '2026-12-25T05:32:00Z' };

  // 模拟云盘替换 inode 且修改 mtime，但文件内容逐字节一致 -> 通过 contentHash 核验并保持已验证状态
  const tempCopy = path.join(paths.dataDir, 'cloud.png.tmp');
  fs.writeFileSync(tempCopy, originalBytes);
  const shiftedTime = new Date(Date.now() + 60_000);
  fs.utimesSync(tempCopy, shiftedTime, shiftedTime);
  fs.renameSync(tempCopy, file);

  const synced = await reportAttachment(body, 0, 'attachment', undefined, undefined, original);
  expect(synced.attachment?.unverified).toBe(false);
  expect(synced.attachment?.fingerprint).not.toBe(captured[0]!.fingerprint);
  const syncedChunk = await reportAttachment(body, 0, 'attachment', 0, synced.attachment!.fingerprint, original);
  expect(syncedChunk.data).toBe(originalBytes.toString('base64'));

  // 等字节长度篡改且元数据指纹不一致 -> 必须由 contentHash 拦截
  const tamperedBytes = Buffer.from('89504e470d0a1a0a00000001000000ff', 'hex');
  expect(tamperedBytes.length).toBe(originalBytes.length);
  fs.writeFileSync(file, tamperedBytes);
  const tamperedTime = new Date(Date.now() + 120_000);
  fs.utimesSync(file, tamperedTime, tamperedTime);
  await expect(reportAttachment(body, 0, 'attachment', undefined, undefined, original)).rejects.toThrow('原报告附件已变化');

  // 旧记录（无 contentHash，仅模拟旧 ctimeNs 导致的指纹不一致，bytes 与 modifiedMs 精确匹配）-> 兼容放行并标记未验证
  const stat = fs.statSync(file);
  const legacyEntry = [{ fingerprint: 'a'.repeat(64), bytes: stat.size, modifiedMs: stat.mtimeMs }];
  const legacyOriginal = { files: JSON.stringify(legacyEntry), finishedAt: '2026-12-25T05:32:00Z' };
  const legacyRes = await reportAttachment(body, 0, 'attachment', undefined, undefined, legacyOriginal);
  expect(legacyRes.attachment?.unverified).toBe(true);
  const legacyChunk = await reportAttachment(body, 0, 'attachment', 0, legacyRes.attachment!.fingerprint, legacyOriginal);
  expect(legacyChunk.data).toBe(tamperedBytes.toString('base64'));

  // 旧记录若 bytes 或 modifiedMs 不一致 -> 仍严格拦截
  const wrongBytes = { ...legacyOriginal, files: JSON.stringify([{ ...legacyEntry[0]!, bytes: stat.size + 1 }]) };
  const wrongMtime = { ...legacyOriginal, files: JSON.stringify([{ ...legacyEntry[0]!, modifiedMs: stat.mtimeMs + 1 }]) };
  await expect(reportAttachment(body, 0, 'attachment', undefined, undefined, wrongBytes)).rejects.toThrow('原报告附件已变化');
  await expect(reportAttachment(body, 0, 'attachment', undefined, undefined, wrongMtime)).rejects.toThrow('原报告附件已变化');
});

it('performs local clipboard/explorer actions safely across image, webp, video, deleted paths, and media review', async () => {
  const { store, paths } = fixture();
  const dir = paths.dataDir;
  const pngFile = path.join(dir, 'frame [01] 中文.png');
  const webpFile = path.join(dir, 'still.webp');
  const mp4File = path.join(dir, 'clip.mp4');
  const pngBytes = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  fs.writeFileSync(pngFile, pngBytes);
  fs.writeFileSync(webpFile, Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'ascii'));
  fs.writeFileSync(mp4File, Buffer.from('0000001866747970', 'hex'));

  const mac = process.platform === 'darwin';
  const macCalls: Array<{ cmd: string; args: string[] }> = [];
  const psCalls: Array<{ script: string; env: Record<string, string> }> = [];
  const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = [];
  const deps = {
    execMac: async (cmd: string, args: string[]) => { macCalls.push({ cmd, args }); },
    execPowershell: async (script: string, env: Record<string, string>) => {
      psCalls.push({ script, env });
    },
    spawnImpl: ((cmd: string, args: readonly string[]) => {
      spawnCalls.push({ cmd, args });
      const ev = new EventEmitter() as unknown as ReturnType<typeof import('node:child_process').spawn>;
      (ev as unknown as { unref: () => void }).unref = () => {};
      queueMicrotask(() => ev.emit('spawn'));
      return ev;
    }) as unknown as typeof import('node:child_process').spawn,
    renderWebpToPng: async (_src: string, dest: string) => {
      fs.writeFileSync(dest, pngBytes);
    },
  };

  // PNG 图片复制、资源管理器定位与文件引用
  await expect(performLocalMediaAction(pngFile, 'copy_image', deps)).resolves.toBe('已复制图片');
  if (mac) {
    expect(macCalls.at(-1)?.args.slice(-2)).toEqual(['copy_image', fs.realpathSync.native(pngFile)]);
    await expect(performLocalMediaAction(pngFile, 'reveal', deps)).resolves.toContain('Finder');
    expect(macCalls.at(-1)?.args).toEqual(['-R', fs.realpathSync.native(pngFile)]);
  } else {
    expect(psCalls.at(-1)?.env.SA_CLIP_IMAGE).toBe(fs.realpathSync.native(pngFile));
    await expect(performLocalMediaAction(pngFile, 'reveal', deps)).resolves.toBe('已在资源管理器中定位文件');
    expect(spawnCalls.at(-1)?.args).toEqual(['/select,' + fs.realpathSync.native(pngFile)]);
  }

  // Mac 交给 NSImage，Windows 通过临时 PNG 转码并清理临时目录。
  await expect(performLocalMediaAction(webpFile, 'copy_image', deps)).resolves.toBe('已复制图片');
  if (mac) {
    expect(macCalls.at(-1)?.args.slice(-2)).toEqual(['copy_image', fs.realpathSync.native(webpFile)]);
  } else {
    const tempWebpPng = psCalls.at(-1)?.env.SA_CLIP_IMAGE ?? '';
    expect(tempWebpPng.endsWith('image.png')).toBe(true);
    expect(fs.existsSync(path.dirname(tempWebpPng))).toBe(false);
  }

  // 视频禁止复制图片画面，但支持复制视频文件（CF_HDROP）
  await expect(performLocalMediaAction(mp4File, 'copy_image', deps)).rejects.toThrow('仅支持复制图片画面');
  await expect(performLocalMediaAction(mp4File, 'copy_file', deps)).resolves.toBe('已复制文件');
  if (mac) {
    expect(macCalls.at(-1)?.args.slice(-2)).toEqual(['copy_file', fs.realpathSync.native(mp4File)]);
  } else {
    expect(psCalls.at(-1)?.script).toContain('Set-Clipboard -LiteralPath $env:SA_CLIP_PATH');
    expect(psCalls.at(-1)?.env.SA_CLIP_PATH).toBe(fs.realpathSync.native(mp4File));
  }

  // 报告附件动作：篡改后拦截 copy_file，但已移动/删除文件的 copy_path 仍放行
  const reportBody = `${pathToFileURL(pngFile).href}\n${pathToFileURL(mp4File).href}`;
  const original = { files: JSON.stringify(captureReportMedia(reportBody)), finishedAt: new Date().toISOString() };
  fs.appendFileSync(pngFile, 'tampered');
  await expect(performReportMediaAction(reportBody, 0, 'copy_file', original, deps)).rejects.toThrow('原报告附件已变化');
  fs.unlinkSync(mp4File);
  await expect(performReportMediaAction(reportBody, 1, 'copy_path', original, deps)).resolves.toEqual({ notice: '已复制路径' });
  if (mac) {
    expect(macCalls.at(-1)?.args.slice(-2)).toEqual(['copy_path', mp4File]);
    expect(psCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  } else {
    expect(psCalls.at(-1)?.script).toContain('Set-Clipboard -Value $env:SA_CLIP_VALUE');
    expect(psCalls.at(-1)?.env.SA_CLIP_VALUE).toBe(path.win32.normalize(mp4File));
    expect(macCalls).toHaveLength(0);
  }
  await expect(performLocalMediaAction('\\\\server\\share\\x.png', 'copy_path', deps)).rejects.toThrow('本机');

  // 已登记的项目成果在 mediaAction(local) 中执行版本与目录隔离校验
  const project = { id: 'p', name: 'Demo', folderPaths: [dir], folderUris: [], isSystem: false, isOutsideProject: false };
  const ticket = store.createTicket({ projectId: 'p', projectName: 'Demo', title: 'media', goal: 'verify' });
  const copyImgPath = path.join(dir, 'ok.png');
  fs.writeFileSync(copyImgPath, pngBytes);
  const { id: mediaId } = registerMedia(store, ticket, 'conv-local', prepareMedia(project, { path: copyImgPath }));
  await expect(mediaAction(store, [project], { action: 'local', id: mediaId, op: 'copy_image' }, paths.brainDir, deps)).resolves.toEqual({ notice: '已复制图片' });
  fs.unlinkSync(copyImgPath);
  await expect(mediaAction(store, [project], { action: 'local', id: mediaId, op: 'copy_file' }, paths.brainDir, deps)).rejects.toThrow('成果文件不存在');
  await expect(mediaAction(store, [project], { action: 'local', id: mediaId, op: 'copy_path' }, paths.brainDir, deps)).resolves.toEqual({ notice: '已复制路径' });
});

it('reflects completed ticket stage over pendingExternal reports and LLM digests', () => {
  const { store, paths, live, line, add, now } = fixture();
  const ticket = store.createTicket({ projectId: 'p', projectName: 'Demo', title: '验收测试', goal: 'verify stage' });
  const asg = store.createAssignment({ projectId: 'p', ticketId: ticket.id, conversationId: 'worker' });
  store.raw.prepare('UPDATE assignments SET started_at=? WHERE id=?').run(new Date(now - 10_000).toISOString(), asg.id);
  const file = add('worker');
  fs.writeFileSync(
    file,
    line(0, `[SuperAgent Deck 工单契约 | ticketId=${ticket.id}] 开始`, now - 4000) +
      line(1, '已完成离线检查，待真机确认。', now - 2000),
  );
  collectTextResults(store, paths, live, now);
  const item = listTextResults(store, { action: 'list' }).items![0]!;
  expect(item.ticketId).toBe(ticket.id);

  store.insertReport({
    ticketId: ticket.id,
    assignmentId: asg.id,
    conversationId: 'worker',
    kind: 'ready',
    summary: '同轮汇报：待实机',
    verifiedOffline: ['vitest 通过'],
    pendingExternal: ['真机验收'],
    nextStep: '请确认验收通过',
    source: 'worker_tool',
  });
  const before = listTextResults(store, { action: 'list' }).items![0]!;
  expect(before.completionStatus).toBe('completed_with_pending');
  expect(before.digest?.source).toBe('worker_report');
  expect(before.digest?.nextDecision).toBe('请确认验收通过');

  // 即使存在旧 LLM 摘要标记为 completed_with_pending，工单验收通过后仍以已验收状态为准。
  store.raw.prepare('INSERT INTO result_summaries (result_id, model, status, body, structured_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(
      item.id,
      'flash',
      'ready',
      '{}',
      JSON.stringify({
        completionStatus: 'completed_with_pending',
        headline: '旧整理结论',
        completed: ['离线测试'],
        pending: ['真机验收'],
        nextDecision: '是否放行',
        source: 'llm',
      }),
      new Date(now).toISOString(),
    );
  store.updateTicketStage(ticket.id, 'completed', undefined, 'decision');

  const afterList = listTextResults(store, { action: 'list' }).items![0]!;
  expect(afterList.ticketStage).toBe('completed');
  expect(afterList.completionStatus).toBe('completed');
  expect(afterList.digest?.nextDecision).toBeNull();

  const dossier = readDeliveryDossier(store, paths, item.id);
  expect(dossier.item.ticketStage).toBe('completed');
  expect(dossier.item.completionStatus).toBe('completed');
  expect(dossier.item.digest?.nextDecision).toBeNull();
});

it('does not let a 14-day-old worker_report hijack a newer turn in the same conversation', () => {
  const { store, paths, live, line, add, now } = fixture();
  const ticket = store.createTicket({ projectId: 'p', projectName: 'Demo', title: '历史工单', goal: 'old report' });
  const asg = store.createAssignment({ projectId: 'p', ticketId: ticket.id, conversationId: 'worker' });
  store.raw.prepare('UPDATE assignments SET started_at=? WHERE id=?').run(new Date(now - 15 * 86_400_000).toISOString(), asg.id);
  const fourteenDaysAgo = new Date(now - 14 * 86_400_000).toISOString();
  store.raw.prepare(
    'INSERT INTO reports (id, ticket_id, assignment_id, conversation_id, kind, summary, verified_offline, pending_external, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'rpt_old_14d',
    ticket.id,
    asg.id,
    'worker',
    'ready',
    '14 天前的旧复审报告',
    '[]',
    JSON.stringify(['旧待实机项']),
    'worker_tool',
    fourteenDaysAgo,
  );
  const file = add('worker');
  fs.writeFileSync(
    file,
    line(0, `[SuperAgent Deck 工单契约 | ticketId=${ticket.id}] 追问`, now - 4000) +
      line(1, '是的，已经部署到本机插件目录并完成热刷新。', now - 2000),
  );
  collectTextResults(store, paths, live, now);
  const item = listTextResults(store, { action: 'list' }).items![0]!;
  expect(item.ticketId).toBe(ticket.id);
  expect(item.digest?.source).toBe('heuristic');
  expect(item.digest?.headline).toContain('已经部署到本机插件目录');
  expect(item.digest?.headline).not.toContain('14 天前的旧复审报告');
  expect(item.digest?.pending).toEqual([]);
});

it('extracts real tail question in heuristic digest, parses decisionOptions, and honors approved/rejected decisions', () => {
  const { store, paths, live, line, add, now } = fixture();
  const parsed = parseStructuredDigest(
    JSON.stringify({
      completionStatus: 'needs_decision',
      headline: '请二选一方案',
      completed: ['已完成尺寸核算'],
      pending: ['待选方案'],
      nextDecision: '选方案 A 还是方案 B？',
      decisionOptions: ['选方案 A（±180°）', '选方案 B（±90°）', '选方案 B（±90°）', '第三项', '超出忽略'],
    }),
    'flash',
  );
  expect(parsed?.decisionOptions).toEqual(['选方案 A（±180°）', '选方案 B（±90°）', '第三项']);

  const file = add('worker');
  const replyBody = [
    '明白了深沟！方案可行。',
    '',
    '### 下一步需要确认',
    '1. 你更倾向方案 A（±180°）还是方案 B（±90°）？',
  ].join('\n');
  fs.writeFileSync(file, line(0, '帮我看下 FPC 长度', now - 4000) + line(1, replyBody, now - 2000));
  collectTextResults(store, paths, live, now);

  const pending = listTextResults(store, { action: 'list' }).items![0]!;
  expect(pending.needsAction).toBe(true);
  expect(pending.digest?.nextDecision).toContain('你更倾向方案 A');
  expect(pending.digest?.nextDecision).not.toBe('需要你确认或拍板');

  // 即使走 textInbox（未预传 body），也会对未决待拍板项批量抽取真实提问句
  const inboxItem = textInbox(store, now + 1000)!.latest[0]!;
  expect(inboxItem.digest?.nextDecision).toContain('你更倾向方案 A');

  store.raw
    .prepare("UPDATE text_results SET decision='approved', decided_at=?, read_at=?, needs_action=0 WHERE id=?")
    .run(new Date(now).toISOString(), new Date(now).toISOString(), pending.id);
  const approved = listTextResults(store, { action: 'list' }).items![0]!;
  expect(approved.decision).toBe('approved');
  expect(approved.completionStatus).toBe('completed');
  expect(approved.digest?.nextDecision).toBeNull();

  store.raw
    .prepare("UPDATE text_results SET decision='rejected', decision_note='改为双面 FPC' WHERE id=?")
    .run(pending.id);
  const rejected = listTextResults(store, { action: 'list' }).items![0]!;
  expect(rejected.decision).toBe('rejected');
  expect(rejected.decisionNote).toBe('改为双面 FPC');
  expect(rejected.completionStatus).toBe('partial');
  expect(rejected.digest?.nextDecision).toBeNull();
});

it('includes project-direct sessions in onlyTickets filter and excludes outside-of-project chat', () => {
  const { store, now } = fixture();
  const ins = store.raw.prepare(
    'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  const ts = new Date(now).toISOString();
  ins.run('a'.repeat(64), 'proj-1', 'Demo', 'c1', null, 1, '项目直接工单', '摘要1', '正文1', ts, 0);
  ins.run('b'.repeat(64), 'outside-of-project', '未归属项目', 'c2', null, 1, '无项目聊天', '摘要2', '正文2', ts, 0);
  const filtered = listTextResults(store, { action: 'list', onlyTickets: true }).items!;
  expect(filtered.map((x) => x.id)).toEqual(['a'.repeat(64)]);
});

it('enforces monotonic summary watermark, preserves ready summary on failed re-run, and filters pendingDecision', async () => {
  const { store, paths } = fixture();
  const id = 'e'.repeat(64);
  store.raw.prepare(
    'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,read_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, 'proj-1', 'Demo', 'c1', null, 1, '已读待拍板', '摘要', '请确认？', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 1);

  // M8: 已读但未决策的 needs_action=1 仍出现在 pendingDecision 列表
  expect(listTextResults(store, { action: 'list', pendingDecision: true }).items?.map((i) => i.id)).toEqual([id]);

  // M1: 配置开启时间早于账本水位线时取较晚值，严禁倒扫历史报告
  store.setMetaValue('summary_auto_since', '2026-02-01T00:00:00.000Z');
  const fetchSpy = vi.fn(async () => new Response('fail', { status: 500 }));
  const oldSettings = {
    ...loadDeckSettings(paths),
    autoTextSummary: true,
    summaryEnabledAt: '2025-12-01T00:00:00.000Z',
  };
  updateResultSummaries(store, paths, oldSettings, { address: '127.0.0.1:1', csrfToken: 't', source: 'env' }, fetchSpy);
  expect(fetchSpy).not.toHaveBeenCalled();

  // M9: 手动重新整理失败时保留上一个 ready 版本的正文和结构化结果
  store.raw.prepare(
    "INSERT INTO result_summaries (result_id, model, status, body, structured_json, created_at) VALUES (?, 'flash', 'ready', '{\"headline\":\"旧结论\"}', ?, ?)",
  ).run(id, JSON.stringify({ completionStatus: 'partial', headline: '旧结论', completed: [], pending: [], source: 'llm' }), '2026-01-02T00:00:00.000Z');
  await expect(
    requestResultSummary(store, { address: '127.0.0.1:1', csrfToken: 't', source: 'env' }, id, 'flash', fetchSpy, false),
  ).rejects.toThrow();
  const kept = store.raw.prepare('SELECT status, body FROM result_summaries WHERE result_id=? AND model=?').get(id, 'flash') as { status: string; body: string };
  expect(kept).toMatchObject({ status: 'ready', body: '{"headline":"旧结论"}' });
});

it('R6: separates currentAudit from auditHistory when only an older turn has an audit', () => {
  const { store, paths, now } = fixture();
  const ins = store.raw.prepare(
    'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  const step1Id = '1'.repeat(64);
  const step3Id = '3'.repeat(64);
  ins.run(step1Id, 'p', 'Demo', 'c-r6', null, 1, '旧报告', '旧摘要', '旧正文', new Date(now - 10_000).toISOString(), 0);
  ins.run(step3Id, 'p', 'Demo', 'c-r6', null, 3, '新报告', '新摘要', '新正文', new Date(now - 2_000).toISOString(), 0);
  const oldAudit = store.insertAudit({
    ticketId: null,
    conversationId: 'c-r6',
    verdict: 'pass_offline',
    notes: '旧轮次已通过',
    auditTier: 'deep_ai',
    deepStatus: 'completed',
    evidence: {
      conversationId: 'c-r6',
      fileExists: true,
      totalSteps: 2,
      lastStepIndex: 1,
      commands: [],
      modifiedFiles: ['src/old.ts'],
      errors: [],
      truncatedStepsCount: 0,
      lastUserInput: 'u1',
      lastAssistantReply: 'a1',
      claimRisks: [],
      suggestedVerdict: 'pass_offline',
    },
  });

  const dossier1 = readDeliveryDossier(store, paths, step1Id);
  expect(dossier1.currentAudit?.id).toBe(oldAudit.id);
  expect(dossier1.auditHistory).toHaveLength(0);

  const dossier3 = readDeliveryDossier(store, paths, step3Id);
  expect(dossier3.currentAudit).toBeNull();
  expect(dossier3.evidenceSummary).toBeNull();
  expect(dossier3.auditHistory.map((a) => a.id)).toEqual([oldAudit.id]);
});
