import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
