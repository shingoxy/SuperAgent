import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { reportAttachment, reportProject } from '../../src/core/media.js';
import { reportAttachments } from '../../src/core/media-links.js';
import { buildLiveState } from '../../src/mcp/live-state.js';
import { afterEach, expect, it, vi } from 'vitest';
import { openLedgerDb } from '../../src/core/db.js';
import { getTranscriptPath, resolvePaths } from '../../src/core/paths.js';
import { loadDeckSettings, saveDeckSettings } from '../../src/core/settings.js';
import { checkFollowTarget, collectTextResults, getResult, listTextResults, readTextResult, requestResultSummary, textInbox, updateResultSummaries } from '../../src/core/text-results.js';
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
  db.exec('UPDATE conversation_summaries SET step_count=6');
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
  collectTextResults(store,paths,live);
  store.raw.prepare('UPDATE text_results SET read_at=?').run(new Date().toISOString());
  expect(textInbox(store)).toMatchObject({unread:0,illustrated:[{attachments:files}]});
  expect(listTextResults(store,{action:'list'}).items?.[0]?.attachments).toEqual(files);
  expect(store.raw.prepare('SELECT count(*) n FROM media_reviews').get()?.n).toBe(0);
  const {attachment:meta}=await reportAttachment(project,body,0,'attachment');
  expect((await reportAttachment(project,body,0,'attachment',0,meta!.fingerprint)).data).toEqual(image.toString('base64'));
  await expect(reportAttachment(project,body,7,'attachment')).rejects.toThrow();
  await expect(reportAttachment({...project,folderPaths:[path.join(dir,'worker')]},body,0,'attachment')).rejects.toThrow();
  fs.appendFileSync(path.join(dir,files[0]!), 'changed');
  await expect(reportAttachment(project,body,0,'attachment',0,meta!.fingerprint)).rejects.toThrow('变化');
});

it('previews mixed report links only inside the project or its configured delivery root', async () => {
  const {paths}=fixture();
  const dir=paths.dataDir;
  const root=path.join(dir,'delivery folder');
  fs.mkdirSync(root);
  const project={id:'p',name:'Demo',folderPaths:[path.join(dir,'workspace')],folderUris:[],isSystem:false,isOutsideProject:false};
  const video=path.join(root,'demo.MP4');
  const data=Buffer.concat([Buffer.from('0000001866747970','hex'),Buffer.alloc(400000)]);
  fs.writeFileSync(video,data);
  const url=pathToFileURL(video).href;
  const body='[片段]('+url+')\n![照片]('+pathToFileURL(path.join(root,'shot.jpg')).href+')\n'+url;
  expect(reportAttachments(body).map(m=>m.name)).toEqual(['demo.MP4','shot.jpg']);
  await expect(reportAttachment(project,body,0,'attachment')).rejects.toThrow();
  const config=path.join(dir,'report-media-roots.json');
  fs.writeFileSync(config,JSON.stringify({p:root}));
  const allowed=reportProject(project,dir);
  const {attachment:meta}=await reportAttachment(allowed,body,0,'attachment');
  expect(meta?.mime).toBe('video/mp4');
  const chunk=await reportAttachment(allowed,body,0,'attachment',384*1024,meta!.fingerprint);
  expect(chunk.data).toBe(data.subarray(384*1024).toString('base64'));
  await expect(reportAttachment(reportProject({...project,id:'other'},dir),body,0,'attachment')).rejects.toThrow();
  const outside=path.join(dir,'other.mp4');
  fs.writeFileSync(outside,data);
  await expect(reportAttachment(allowed,pathToFileURL(outside).href,0,'attachment')).rejects.toThrow();
  fs.writeFileSync(config,'{');
  expect(reportProject(project,dir)).toBe(project);
  expect(project.folderPaths).toHaveLength(1);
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
  expect(defaults.autoTextSummary).toBe(false);
  updateResultSummaries(store,paths,defaults,endpoint,fetchImpl);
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
  for (const model of ['cheap','other']) fs.writeFileSync(add('summary-'+model,''),line(0,'总结')+line(1,model+' 的结论'));
  updateResultSummaries(store,paths,settings,endpoint,fetchImpl);
  const result=readTextResult(store,id);
  expect(result.body).toBe('新答复');
  expect(result.summaries?.map(s=>s.text).sort()).toEqual(['cheap 的结论','other 的结论']);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
