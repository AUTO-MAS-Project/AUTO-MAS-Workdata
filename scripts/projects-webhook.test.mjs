import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {receive} from './projects-webhook.mjs';
import {verifyAutoScope} from './projects-sync.mjs';

const env={GITHUB_WEBHOOK_SECRET:'synthetic-secret-0123456789-abcdefghijk',GITHUB_PROJECT_NODE_ID:'PVT_demo',
 GITHUB_DISPATCH_TOKEN:'demo-writer'};
const org={login:'AUTO-MAS-Project'};
const item={action:'edited',organization:org,projects_v2_item:{project_node_id:'PVT_demo'}};
const issue={action:'assigned',repository:{full_name:'AUTO-MAS-Project/AUTO-MAS',private:false},issue:{number:2468}};
function req(event,payload,valid=true){
 const body=JSON.stringify(payload);
 const hmac=createHmac('sha256',env.GITHUB_WEBHOOK_SECRET).update(body).digest('hex');
 return new Request('https://example.test/github/workdata',{method:'POST',
  headers:{'x-github-event':event,'x-hub-signature-256':'sha256='+(valid?hmac:'0'.repeat(64))},body});
}
const parent={number:2435,html_url:'https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/2435'};
function simulate(response=parent,dispatch=204){
 const hits=[];
 return {hits,fetcher:async(url,params)=>{
  hits.push([url,params]);
  if(url.endsWith('/parent'))return response===null?new Response(null,{status:404}):Response.json(response);
  return new Response(null,{status:dispatch});
 }};
}
test('签名和 scope 通过后只发送固定 Project 编号，不发送事件私有内容',async()=>{
 const x=simulate();
 const r=await receive(req('projects_v2_item',{...item,privateField:'inbound-only'}),env,x.fetcher);
 assert.equal(r.status,202);
 assert.equal(x.hits.length,1);
 assert.equal(x.hits[0][0],'https://api.github.com/repos/AUTO-MAS-Project/AUTO-MAS-Workdata/dispatches');
 assert.deepEqual(JSON.parse(x.hits[0][1].body),{event_type:'workdata_project_changed',client_payload:{project_number:6}});
 assert.equal(x.hits[0][1].headers.Authorization,'Bearer demo-writer');
});
test('错误签名、其他项目和其他组织不会触发',async()=>{
 const x=simulate();
 assert.equal((await receive(req('projects_v2_item',item,false),env,x.fetcher)).status,401);
 assert.equal((await receive(req('projects_v2_item',{...item,projects_v2_item:{project_node_id:'PVT_other'}}),env,x.fetcher)).status,204);
 assert.equal((await receive(req('projects_v2_item',{...item,organization:{login:'other'}}),env,x.fetcher)).status,204);
 assert.equal(x.hits.length,0);
});
test('认领、取消认领、关单、重开都要先核对 GitHub 原生父 Issue',async()=>{
 for(const action of ['assigned','unassigned','closed','reopened']){
   const x=simulate();
   assert.equal((await receive(req('issues',{...issue,action}),env,x.fetcher)).status,202);
   assert.match(x.hits[0][0],/\/issues\/2468\/parent$/);
   assert.equal(x.hits[0][1].headers.Authorization,undefined);
   assert.equal(x.hits.length,2);
 }
 for(const p of [null,{...parent,number:2367},{...parent,html_url:'https://github.com/example/example/issues/2435'}]){
   const x=simulate(p);
   assert.equal((await receive(req('issues',issue),env,x.fetcher)).status,204);
   assert.equal(x.hits.length,1);
 }
});
test('签名 ping 不触发，超大内容拒绝，GitHub 不接收 dispatch 不误报',async()=>{
 const x=simulate(parent,403);
 assert.equal((await receive(req('ping',{}),env,x.fetcher)).status,204);
 assert.equal((await receive(req('projects_v2_item',{...item,huge:'x'.repeat(1048576)}),env,x.fetcher)).status,413);
 assert.equal((await receive(req('projects_v2_item',item),env,x.fetcher)).status,502);
 assert.equal(x.hits.length,1);
});
test('自动写入绑死当前 Project 和既有父 Issue，手动流程不变',()=>{
 assert.doesNotThrow(()=>verifyAutoScope(true,'6',2435));
 assert.throws(()=>verifyAutoScope(true,'7',2435),/未写入/);
 assert.throws(()=>verifyAutoScope(true,'6',9999),/未写入/);
 assert.doesNotThrow(()=>verifyAutoScope(false,'7',9999));
});
const ghIssue = number => ({number,html_url:`https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/${number}`});
test('子 Issue 添加与移除使用签名中的父对象，而非变更后的 REST 父级',async()=>{
 const payload={organization:org,parent_issue_repo:issue.repository,parent_issue:ghIssue(2435),sub_issue:ghIssue(2468)};
 for(const action of ['parent_issue_added','parent_issue_removed','sub_issue_added','sub_issue_removed']){
   const x=simulate(null);
   assert.equal((await receive(req('sub_issues',{...payload,action}),env,x.fetcher)).status,202);
   assert.equal(x.hits.length,1);
 }
 const x=simulate();
 for(const bad of [{parent_issue:ghIssue(2367)},{parent_issue_repo:{...issue.repository,private:true}},
   {sub_issue:{...ghIssue(2468),html_url:'https://github.com/other/repo/issues/2468'}}]){
   assert.equal((await receive(req('sub_issues',{...payload,action:'parent_issue_removed',...bad}),env,x.fetcher)).status,204);
 }
 assert.equal(x.hits.length,0);
});
test('前置增删只核对受阻任务，外部或非本批次任务不触发',async()=>{
 const payload={organization:org,blocked_issue:ghIssue(2453),blocking_issue:ghIssue(2468)};
 for(const action of ['blocked_by_added','blocked_by_removed','blocking_added','blocking_removed']){
   const x=simulate();
   assert.equal((await receive(req('issue_dependencies',{...payload,action}),env,x.fetcher)).status,202);
   assert.match(x.hits[0][0],/issues\/2453\/parent$/);
   assert.equal(x.hits[0][1].headers.Authorization,undefined);
 }
 const x=simulate(null);
 assert.equal((await receive(req('issue_dependencies',{...payload,action:'blocked_by_added'}),env,x.fetcher)).status,204);
 assert.equal(x.hits.length,1);
 const y=simulate();
 assert.equal((await receive(req('issue_relates_to',{...payload,action:'blocked_by_added'}),env,y.fetcher)).status,204);
 assert.equal(y.hits.length,0);
});
test('主仓公开 PR 变更仅触发重新对账，不传 PR 内容、状态或关闭指令',async()=>{
 const payload={repository:issue.repository,number:2459,pull_request:{
   number:2459,html_url:'https://github.com/AUTO-MAS-Project/AUTO-MAS/pull/2459',body:'never forwarded',
 }};
 for(const action of ['opened','edited','closed','reopened','ready_for_review','converted_to_draft']){
   const x=simulate();
   assert.equal((await receive(req('pull_request',{...payload,action}),env,x.fetcher)).status,202);
   assert.equal(x.hits.length,1);
   assert.deepEqual(JSON.parse(x.hits[0][1].body),{event_type:'workdata_project_changed',client_payload:{project_number:6}});
 }
 const x=simulate();
 for(const bad of [{repository:{...issue.repository,private:true}},{number:9},{action:'synchronize'}]){
   assert.equal((await receive(req('pull_request',{...payload,action:'edited',...bad}),env,x.fetcher)).status,204);
 }
 assert.equal(x.hits.length,0);
});

test('生产 handler 保留要求正确 receiver 的运行时 fetch',async()=>{
 const original=globalThis.fetch;
 let called=false;
 try{
   globalThis.fetch=function(url,options){
     assert.equal(this,globalThis);
     assert.match(url,/\/dispatches$/);
     assert.equal(options.method,'POST');
     called=true;
     return Promise.resolve(new Response(null,{status:204}));
   };
   const reply=await receive(req('issues',{...issue,issue:{number:2435}}),env);
   assert.equal(reply.status,202);
   assert.equal(called,true);
 } finally {
   globalThis.fetch=original;
 }
});

test('令牌外侧空白会清理，非法值仅报告固定类别而且不发起请求',async()=>{
 const x=simulate();
 const lines=[];
 const original=console.warn;
 try{
   console.warn=(...args)=>lines.push(args);
   assert.equal((await receive(req('projects_v2_item',item),{...env,GITHUB_DISPATCH_TOKEN:'  demo-writer\r\n'},x.fetcher)).status,202);
   assert.equal(x.hits[0][1].headers.Authorization,'Bearer demo-writer');
   assert.equal((await receive(req('projects_v2_item',item),{...env,GITHUB_DISPATCH_TOKEN:'demo\nprivate-example'},x.fetcher)).status,503);
   assert.equal(x.hits.length,1);
   assert.deepEqual(lines,[['workdata_dispatch_config','token_format']]);
 }finally{console.warn=original;}
});
test('Worker 转发日志只记录固定类别，不泄露异常消息',async()=>{
 const lines=[];
 const original=console.warn;
 try{
   console.warn=(...args)=>lines.push(args);
   for(const failure of [new TypeError('Illegal invocation: sensitive example'),new Error('TLS example'),new TypeError('sensitive example')]){
     const reply=await receive(req('projects_v2_item',item),env,async()=>{throw failure;});
     assert.equal(reply.status,502);
   }
   assert.deepEqual(lines,[['workdata_dispatch_transport','receiver'],['workdata_dispatch_transport','tls'],['workdata_dispatch_transport','type_error']]);
 }finally{console.warn=original;}
});

test('兼容旧版 Workers 且不跟随 GitHub 重定向',async()=>{
 const x=simulate(parent,302);
 const reply=await receive(req('issues',issue),env,x.fetcher);
 assert.equal(reply.status,502);
 assert.equal(x.hits.length,2);
 assert.equal(x.hits[0][1].redirect,'manual');
 assert.equal(x.hits[1][1].redirect,'manual');
 const y=simulate();
 const parentRedirect=await receive(req('issues',issue),env,async(url,params)=>{
   y.hits.push([url,params]);
   return new Response(null,{status:302,headers:{Location:'https://example.test/never-reached'}});
 });
 assert.equal(parentRedirect.status,502);
 assert.equal(y.hits.length,1);
});
