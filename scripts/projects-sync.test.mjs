import { test } from 'node:test';
import assert from 'node:assert/strict';
import {projectPlan,reconcile,feishu} from './projects-sync.mjs';

const repo={nameWithOwner:'AUTO-MAS-Project/AUTO-MAS',isPrivate:false};
const baseURL='https://github.com/'+repo.nameWithOwner;
const parent={id:'I_parent',number:110,url:baseURL+'/issues/110',repository:repo};
const issue=(number,completion='open',opts={})=>({
 id:'I_'+number,number,url:baseURL+'/issues/'+number,repository:repo,parent,
 title:'示例任务 '+number,completion,assignees:[],blockedBy:[],closedByPullRequestsReferences:[],...opts,
});
const a=issue(111), b=issue(112,'cancelled',{assignees:[{login:'Tester'}],blockedBy:[a]});
const fixture=()=>({
 project:{id:'PVT_demo',number:9,title:'示例项目',url:'https://github.com/orgs/AUTO-MAS-Project/projects/9',public:false,closed:false},
 summaryIssues:[parent],tasks:[a,b],
});
const native=[a,b].map(x=>({node_id:x.id,number:x.number,html_url:x.url}));
const cfg={index:'tblDemoIndex',host:'demo.feishu.cn',base:'MockBaseToken123'};
function mock(){
 let live=[];
 const calls=[], schemas=new Map(), rows=new Map();
 schemas.set(cfg.index,Object.entries({'派工名称':1,'父 Issue':1,'打开子 Issue 表':15,'同步 GitHub':7,'完成比例':1}).map(([field_name,type])=>({field_name,type})));
 rows.set(cfg.index,[{record_id:'recLegacy',fields:{'父 Issue':'#99','派工名称':'历史','同步 GitHub':true}}]);
 let count=0;
 let role={role_id:'rolPlainReader',role_name:'普通用户',table_roles:[{table_id:'tblOtherTable',table_perm:2,rec_rule:{conditions:[]}}]};
 const api={
   calls,live,rowsDB:rows,schemas,
   async tables(){return live;},
   async roles(){return [structuredClone(role)];},
   async updateRole(id,patch){assert.equal(id,role.role_id);calls.push('acl');role={...role,...structuredClone(patch)};},
   async fields(t){return schemas.get(t);},
   async rows(t,keys){return rows.get(t).map(r=>({...r,fields:Object.fromEntries(keys.map(k=>[k,r.fields[k]]))}));},
   async createField(t,f){calls.push('field');schemas.get(t).push(f);},
   async createTable(name,fields){calls.push('table');const id='tblDemoTasks';live.push({name,table_id:id});
    schemas.set(id,fields);rows.set(id,[]);return id;},
   async create(t,f){calls.push(t===cfg.index?'index:add':'task:add');rows.get(t).push({record_id:'recMock'+(++count),fields:{...f}});},
   async update(t,id,f){calls.push(t===cfg.index?'index:update':'task:update');Object.assign(rows.get(t).find(r=>r.record_id===id).fields,f);},
 };
 return api;
}

test('私有项目未确认读者即拒绝写入；预览仍可用',()=>{
 assert.throws(()=>projectPlan(fixture(),native,{apply:true}),/飞书目标读者/);
 assert.equal(projectPlan(fixture(),native).expected.size,2);
});
test('缺卡时停止，包括没有悬挂依赖的尾部任务',()=>{
 const s=fixture();s.tasks=[a];
 assert.throws(()=>projectPlan(s,native),/清单不一致/);
});
test('前置、真实认领与取消状态映射，不暴露私有 PR',()=>{
 const s=fixture();
 s.tasks=[a,{...b,closedByPullRequestsReferences:[
   {number:200,url:baseURL+'/pull/200',repository:repo},
   {number:201,url:baseURL+'/pull/201',repository:{...repo,isPrivate:true}},
 ]}];
 const p=projectPlan(s,native), f=p.expected.get(b.url.toLowerCase());
 assert.equal(f['状态'],'已取消');
 assert.equal(f['前置任务'],'#111');
 assert.equal(f['负责人'],'@tester');
 assert.equal(f['关联 PR 链接'],baseURL+'/pull/200');
 assert.equal(p.progress['完成数'],0);
});
test('预检不写；先写分表后公开索引；回读通过、重跑不重复',async()=>{
 const api=mock(), p=projectPlan(fixture(),native);
 await reconcile(api,cfg,p);
 assert.deepEqual(api.calls,[]);
 await reconcile(api,cfg,p,{apply:true});
 assert.deepEqual(api.calls,['table','task:add','task:add','acl','field','field','index:add']);
 const after=api.calls.length;
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.calls.length,after);
 assert.equal(api.rowsDB.get(cfg.index)[0].fields['同步 GitHub'],true);
});
test('建表后只写到一半，重跑恢复原表并补缺，不新建重复表',async()=>{
 const api=mock(), p=projectPlan(fixture(),native), orig=api.create;
 api.create=async(t,f)=>{if(f['子任务']?.startsWith('#112'))throw Error('interrupted');return orig(t,f);};
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/interrupted/);
 assert.equal(api.live.length,1);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
 api.create=orig;
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.live.length,1);
 assert.equal(api.rowsDB.get('tblDemoTasks').length,2);
});
test('目标表存在外来任务就停写，保留原记录',async()=>{
 const api=mock(), p=projectPlan(fixture(),native);
 await reconcile(api,cfg,p,{apply:true});
 api.rowsDB.get('tblDemoTasks').push({record_id:'recForeign',fields:{'父 Issue':'#99'}});
 const after=api.calls.length;
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/外来任务/);
 assert.equal(api.calls.length,after);
});
test('已完成后重开回退进度，修改状态但不新增行',async()=>{
 const api=mock(), s=fixture();
 s.tasks=[{...a,completion:'completed'},b];
 await reconcile(api,cfg,projectPlan(s,native),{apply:true});
 assert.equal(api.rowsDB.get(cfg.index)[1].fields['完成比例'],'50%');
 await reconcile(api,cfg,projectPlan(fixture(),native),{apply:true});
 assert.equal(api.rowsDB.get(cfg.index)[1].fields['完成比例'],'0%');
 assert.equal(api.rowsDB.get('tblDemoTasks').length,2);
});
test('飞书 API 使用目标路径、固定认证域及绑定鉴权',async()=>{
 const hit=[];
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async (url,req)=>{
   hit.push([url,req]);
   return new Response(JSON.stringify(hit.length===1?{code:0,tenant_access_token:'mock'}:
     hit.length===2?{code:0,data:{items:[],has_more:false}}:{code:0,data:{table_id:'tblDemoTasks'}}));
 });
 await api.auth();assert.deepEqual(await api.tables(),[]);
 assert.equal(await api.createTable('demo',[{field_name:'文本',type:1}]),'tblDemoTasks');
 assert.match(hit[2][0],/^https:\/\/open\.feishu\.cn\/open-apis\/bitable\/v1\/apps\/MockBaseToken123\/tables$/);
 assert.equal(hit[2][1].headers.Authorization,'Bearer mock');
 assert.equal(JSON.parse(hit[2][1].body).table.fields[0].field_name,'文本');
});

test('权限失败只显示飞书接口所需的白名单 scope，不泄漏原始响应',async()=>{
 let calls=0;
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async ()=>++calls===1
  ? new Response(JSON.stringify({code:0,tenant_access_token:'mock'}))
  : new Response(JSON.stringify({code:99991672,msg:'sensitive',error:{permission_violations:[
      {type:'action_scope_required',subject:'base:table:read'},
      {type:'action_scope_required',subject:'not-a-permission-no-log'},
    ]}}),{status:400}));
 await api.auth();
 await assert.rejects(api.tables(), e=>e.message.includes('base:table:read')&&!/sensitive|not-a-permission/.test(e.message));
});

test('角色失败不发布索引，已写入分表支持重跑补授权',async()=>{
 const api=mock(), p=projectPlan(fixture(),native), orig=api.updateRole;
 api.updateRole=async()=>{throw Error('role permission absent');};
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/permission absent/);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
 assert.equal(api.rowsDB.get('tblDemoTasks').length,2);
 api.updateRole=orig;
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.live.length,1);
 const [role]=await api.roles();
 assert.deepEqual(role.table_roles[0],{table_id:'tblOtherTable',table_perm:2,rec_rule:{conditions:[]}});
 assert.equal(role.table_roles[1].table_perm,1);
 assert.equal(role.table_roles[1].view_perm,1);
});
test('普通用户角色无法辨认时不写任何东西',async()=>{
 const api=mock(),p=projectPlan(fixture(),native);
 api.roles=async()=>[];
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/未能唯一核实/);
 assert.deepEqual(api.calls,[]);
});
test('对已有人工限制的项目分表不扩大权限',async()=>{
 const api=mock(),p=projectPlan(fixture(),native);
 await reconcile(api,cfg,p,{apply:true});
 const [role]=await api.roles();
 role.table_roles[1].field_perm={'子任务':1};
 api.roles=async()=>[role];
 const after=api.calls.length;
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/自定义阅读范围/);
 assert.equal(api.calls.length,after);
});
test('拒绝同步期间角色权限变化，且不覆盖其他表',async()=>{
 const api=mock(),p=projectPlan(fixture(),native), orig=api.roles;
 let reads=0;
 api.roles=async()=>{const roles=await orig(); if(++reads===2)roles[0].table_roles[0].table_perm=4;return roles;};
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/刚发生变化/);
 assert.equal(api.calls.includes('acl'),false);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
});
test('权限写入后如果其他表规则意外丢失，不发布项目索引',async()=>{
 const api=mock(),p=projectPlan(fixture(),native), orig=api.updateRole;
 api.updateRole=(id,patch)=>orig(id,{...patch,table_roles:patch.table_roles.slice(1)});
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/权限回读不符/);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
});
test('建表后飞书自动列入默认无权限条目时，仍能配置只读',async()=>{
 const api=mock(),p=projectPlan(fixture(),native), orig=api.roles;
 api.roles=async()=>{const roles=await orig(); if(api.live.length&&!roles[0].table_roles.some(r=>r.table_id==='tblDemoTasks'))roles[0].table_roles.push({table_id:'tblDemoTasks',table_perm:0});return roles;};
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.calls.includes('acl'),true);
 assert.equal(api.rowsDB.get(cfg.index).length,2);
});
test('写角色不回送表名或 null，保留有效的旧表限制',async()=>{
 const hit=[];
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async (url,req)=>{
   hit.push([url,req]);
   return new Response(JSON.stringify(hit.length===1?{code:0,tenant_access_token:'mock'}:{code:0}));
 });
 await api.auth();
 await api.updateRole('rolPlainReader',{role_name:'普通用户',table_roles:[
   {table_id:'tblOtherTable',table_name:'已有表',table_perm:2,rec_rule:null,field_perm:{现有字段:1},allow_add_record:false},
   {table_id:'tblDemoTasks',table_perm:1,view_perm:1},
 ]});
 assert.equal(hit[1][1].method,'PUT');
 assert.match(hit[1][0],/\/base\/v2\/apps\/MockBaseToken123\/roles\/rolPlainReader$/);
 assert.deepEqual(JSON.parse(hit[1][1].body).table_roles,[
   {table_id:'tblOtherTable',table_perm:2,field_perm:{现有字段:1},allow_add_record:false},
   {table_id:'tblDemoTasks',table_perm:1,view_perm:1},
 ]);
});
test('只读诊断只打印结构计数，不打印角色或筛选值',async()=>{
 const api=mock(),p=projectPlan(fixture(),native), msg=[];
 const [role]=await api.roles();
 role.table_roles[0].rec_rule={perm:2,conditions:[{field_type:3,value:['secret-example']}]};
 api.roles=async()=>[role];
 await reconcile(api,cfg,p,{log:x=>msg.push(x)});
 assert.match(msg.join(''),/含规则 perm 1；含条件 field_type 1/);
 assert.doesNotMatch(msg.join(''),/secret-example|tblOtherTable|rolPlainReader/);
 assert.deepEqual(api.calls,[]);
});
test('角色请求体被拒时仅显示可识别的结构路径，不打印消息和自定义字段',async()=>{
 let hit=0;
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async ()=>++hit===1
  ? new Response(JSON.stringify({code:0,tenant_access_token:'mock'}))
  : new Response(JSON.stringify({code:1254001,error:{field_violations:[
      {field:'table_roles[0].rec_rule.conditions[1].field_type',description:'secret-value'},
      {field:'table_roles[0].field_perm.privateName'},
    ]}})));
 await api.auth();
 await assert.rejects(api.updateRole('rolPlainReader',{role_name:'普通用户',table_roles:[]}),
   e=>e.message.includes('conditions[1].field_type')&&!/privateName|secret-value/.test(e.message));
});
test('试填目标表名时只在目标条目加 table_name，不改其他权限字段',async()=>{
 const hit=[];
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async (url,req)=>{
   hit.push(req);
   return new Response(JSON.stringify(hit.length===1?{code:0,tenant_access_token:'mock'}:{code:0}));
 });
 await api.auth();
 await api.updateRole('rolPlainReader',{role_name:'普通用户',table_roles:[
   {table_id:'tblOtherTable',table_name:'已有表',table_perm:2,view_perm:1},
   {table_id:'tblDemoTasks',table_perm:1,view_perm:1},
 ]},{table:'tblDemoTasks',tableName:'GH Project test'});
 assert.deepEqual(JSON.parse(hit[1].body).table_roles,[
   {table_id:'tblOtherTable',table_perm:2,view_perm:1},
   {table_id:'tblDemoTasks',table_perm:1,view_perm:1,table_name:'GH Project test'},
 ]);
});
