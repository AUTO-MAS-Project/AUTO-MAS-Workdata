import { test } from 'node:test';
import assert from 'node:assert/strict';
import {projectPlan,reconcile,feishu,planFingerprint,matchedCheckpoint,projectRoot} from './projects-sync.mjs';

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
 const roles=['editor','reader','custom_role'].map(type=>({
   role_id:'rol_'+type,role_type:type,role_name:type,
   base_rule_map:{copy:false,download:true},
   table_rule_map:{'其他表':{perm:'edit',record_rule:{other_record_all_read:false}}}
 }));
 const ruleName=()=>live[0]?.name;
 const setRule=(type,rule)=>roles.find(r=>r.role_type===type).table_rule_map[ruleName()]=rule;
 const api={
   calls,live,rowsDB:rows,schemas,roleDB:roles,setRule,
   async tables(){return live;},
   async roles(){return roles.map(({role_id,role_type})=>({role_id,role_type}));},
   async role(id){return structuredClone(roles.find(r=>r.role_id===id));},
   async updateRole(id,patch){
     const role=roles.find(r=>r.role_id===id);
     assert.equal(patch.role_type,role.role_type);
     assert.equal(patch.role_name,role.role_name);
     assert.equal(Object.keys(patch.table_rule_map).length,1);
     assert.ok(live.some(t=>Object.hasOwn(patch.table_rule_map,t.name)));
     calls.push('acl:'+role.role_type);
     Object.assign(role.table_rule_map,structuredClone(patch.table_rule_map));
   },
   async fields(t){return schemas.get(t);},
   async rows(t,keys){return rows.get(t).map(r=>({...r,fields:Object.fromEntries(keys.map(k=>[k,r.fields[k]]))}));},
   async createField(t,f){calls.push('field');schemas.get(t).push(f);},
   async createTable(name,fields){calls.push('table');const id=name.endsWith('讨论 RFC')?'tblDemoDiscussions':'tblDemoTasks';live.push({name,table_id:id});
    schemas.set(id,fields);rows.set(id,[]);return id;},
   async renameTable(id,name){
     const t=live.find(x=>x.table_id===id);
     for(const role of roles)if(Object.hasOwn(role.table_rule_map,t.name)){
       role.table_rule_map[name]=role.table_rule_map[t.name];delete role.table_rule_map[t.name];
     }
     t.name=name;calls.push('rename:'+id);
   },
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
 s.tasks=[a,{...b,boardStatus:'In progress',closedByPullRequestsReferences:[
   {number:200,url:baseURL+'/pull/200',state:'MERGED',repository:repo},
   {number:201,url:baseURL+'/pull/201',repository:{...repo,isPrivate:true}},
 ]}];
 const p=projectPlan(s,native), f=p.expected.get(b.url.toLowerCase());
 assert.equal(f['状态'],'已取消');
 assert.equal(f['前置任务'],'#111');
 assert.equal(f['负责人'],'@tester');
 assert.equal(f['关联 PR 链接'],baseURL+'/pull/200');
 assert.equal(f['Project 状态'],'In progress');
 assert.equal(f['关联 PR 状态'],'AUTO-MAS-Project/AUTO-MAS#200 已合并');
 assert.equal(p.progress['完成数'],0);
});
test('预检不写；先写分表后公开索引；回读通过、重跑不重复',async()=>{
 const api=mock(), p=projectPlan(fixture(),native);
 await reconcile(api,cfg,p);
 assert.deepEqual(api.calls,[]);
 await reconcile(api,cfg,p,{apply:true});
 assert.deepEqual(api.calls,['table','task:add','task:add','acl:editor','acl:reader','field','field','index:add']);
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

test('阅读者写入失败时不发布索引，重跑只补阅读者',async()=>{
 const api=mock(), p=projectPlan(fixture(),native), orig=api.updateRole;
 api.updateRole=async(id,patch)=>{if(id==='rol_reader')throw Error('rejected');return orig(id,patch);};
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/rejected/);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
 assert.equal(api.rowsDB.get('tblDemoTasks').length,2);
 api.updateRole=orig;
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.live.length,1);
 assert.deepEqual(api.calls.filter(c=>c.startsWith('acl')),['acl:editor','acl:reader']);
 for(const role of api.roleDB){
   assert.deepEqual(role.base_rule_map,{copy:false,download:true});
   assert.deepEqual(role.table_rule_map['其他表'],{perm:'edit',record_rule:{other_record_all_read:false}});
   assert.equal(role.table_rule_map[p.tableName]?.perm,role.role_type==='custom_role'?undefined:'read_only');
 }
});
test('缺少内置角色或有重复时建表前停住',async()=>{
 for(const bad of ['missing','duplicate']){
   const api=mock(),p=projectPlan(fixture(),native), orig=api.roles;
   api.roles=async()=>{const r=await orig();return bad==='missing'?r.slice(1):[...r,r[0]];};
   await assert.rejects(reconcile(api,cfg,p,{apply:true}),/未能唯一核实/);
   assert.deepEqual(api.calls,[]);
 }
});
test('不扩大已有的记录限制或降级已有编辑权限',async()=>{
 for(const kind of ['read_only','edit']){
   const api=mock(),p=projectPlan(fixture(),native);
   await reconcile(api,cfg,p,{apply:true});
   api.setRule('editor',{perm:kind,record_rule:{other_record_all_read:false}});
   const after=api.calls.length;
   await assert.rejects(reconcile(api,cfg,p,{apply:true}),/不自动修改/);
   assert.equal(api.calls.length,after);
 }
});
test('角色预检后有人改了其他表，不写权限和索引',async()=>{
 const api=mock(),p=projectPlan(fixture(),native),orig=api.roles;
 let reads=0;
 api.roles=async()=>{if(++reads===2)api.roleDB[0].table_rule_map['其他表'].perm='no_perm';return orig();};
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/刚发生变化/);
 assert.equal(api.calls.some(c=>c.startsWith('acl')),false);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
});
test('回读发现其他表规则丢失立即停止，不写第二角色和索引',async()=>{
 const api=mock(),p=projectPlan(fixture(),native),orig=api.updateRole;
 api.updateRole=async(id,patch)=>{await orig(id,patch);delete api.roleDB[0].table_rule_map['其他表'];};
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/权限回读不符/);
 assert.equal(api.calls.includes('acl:reader'),false);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
});
test('飞书新表默认无权限时只授予两种系统角色只读',async()=>{
 const api=mock(),p=projectPlan(fixture(),native), orig=api.role;
 api.role=async id=>{const r=await orig(id);if(api.live.length&&!r.table_rule_map[p.tableName])r.table_rule_map[p.tableName]={perm:'no_perm'};return r;};
 await reconcile(api,cfg,p,{apply:true});
 assert.deepEqual(api.calls.filter(c=>c.startsWith('acl')),['acl:editor','acl:reader']);
});
test('飞书 v3 仅写目标表增量，内层失败不误判成功且不泄露原文',async()=>{
 const hits=[];
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async(url,req)=>{
   hits.push([url,req]);
   return new Response(JSON.stringify(hits.length===1?{code:0,tenant_access_token:'mock'}:
     {code:0,data:JSON.stringify({code:123,text:'secret-value'})}));
 });
 await api.auth();
 const body={role_name:'编辑者',role_type:'editor',table_rule_map:{'项目表':{perm:'read_only'}}};
 await assert.rejects(api.updateRole('rol_editor',body),e=>e.message.includes('123')&&!e.message.includes('secret-value'));
 assert.match(hits[1][0],/\/open-apis\/base\/v3\/bases\/MockBaseToken123\/roles\/rol_editor$/);
 assert.equal(hits[1][1].method,'PUT');
 assert.deepEqual(JSON.parse(hits[1][1].body),body);
});
test('能读取飞书 v3 双层包装的角色列表，且不执行写操作',async()=>{
 const rows=[{role_id:'rol_editor',role_type:'editor'},{role_id:'rol_reader',role_type:'reader'}];
 const hits=[];
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async(url,req)=>{
   hits.push([url,req]);
   return new Response(JSON.stringify(hits.length===1?{code:0,tenant_access_token:'mock'}:
     {code:0,data:{data:JSON.stringify({base_roles:rows.map(r=>JSON.stringify(r)),total:2})}}));
 });
 await api.auth();
 assert.deepEqual(await api.roles(),rows);
 assert.equal(hits[1][1].method,'GET');
});
test('飞书界面配置已有两个只读角色，省略全读标记且无筛选时不写权限',async()=>{
 const api=mock(),p=projectPlan(fixture(),native);
 await reconcile(api,cfg,p,{apply:true});
 for(const type of ['reader','editor']){
   const rule=api.roleDB.find(r=>r.role_type===type).table_rule_map[p.tableName];
   delete rule.record_rule.other_record_all_read;
 }
 const before=api.calls.length;
 await reconcile(api,cfg,p);
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.calls.length,before);
});

test('已部署项目表先预检，不写；正式对账补状态字段且不重新建表',async()=>{
 const api=mock(), p=projectPlan(fixture(),native);
 await reconcile(api,cfg,p,{apply:true});
 const table=api.live[0].table_id;
 api.schemas.set(table,api.schemas.get(table).filter(f=>!['Project 状态','关联 PR 状态'].includes(f.field_name)));
 const s=fixture();
 s.tasks=[{...a,boardStatus:'Done',closedByPullRequestsReferences:[
   {number:200,url:baseURL+'/pull/200',state:'MERGED',repository:repo},
 ]},b];
 const before=api.calls.length;
 await reconcile(api,cfg,projectPlan(s,native));
 assert.equal(api.calls.length,before);
 await reconcile(api,cfg,projectPlan(s,native),{apply:true});
 const row=api.rowsDB.get(table)[0].fields;
 assert.equal(row['状态'],'待认领');
 assert.equal(row['Project 状态'],'Done');
 assert.equal(row['关联 PR 状态'],'AUTO-MAS-Project/AUTO-MAS#200 已合并');
 assert.equal(api.live.length,1);
});

test('相同快照跨行序稳定、变更状态会失配，成功后才能命中指纹',async()=>{
 const api=mock(),p=projectPlan(fixture(),native);
 const checkpoint=planFingerprint(p);
 assert.equal(planFingerprint({...p,expected:new Map([...p.expected].reverse())}),checkpoint);
 assert.notEqual(planFingerprint({...p,progress:{...p.progress,'完成数':99}}),checkpoint);
 assert.equal(await matchedCheckpoint(api,cfg,p,checkpoint),false);
 await reconcile(api,cfg,p,{apply:true,checkpoint});
 assert.equal(await matchedCheckpoint(api,cfg,p,checkpoint),true);
 const index=api.rowsDB.get(cfg.index)[1].fields;
 const link=index['打开子 Issue 表'];
 index['打开子 Issue 表']={...link,link:link.link.replace('tblDemoTasks','tblOtherTasks')};
 assert.equal(await matchedCheckpoint(api,cfg,p,checkpoint),false);
 index['打开子 Issue 表']=link;
 const stamp=index['Workdata 同步指纹'];
 index['Workdata 同步指纹']=stamp.split(':')[0]+':'+(Date.now()-27*60*60*1000);
 assert.equal(await matchedCheckpoint(api,cfg,p,checkpoint),false);
 index['Workdata 同步指纹']=stamp;
 index['同步 GitHub']=true;
 assert.equal(await matchedCheckpoint(api,cfg,p,checkpoint),false);
});
test('部分写入失败会让旧指纹失效，即使源数据改回原样也不能跳过',async()=>{
 const api=mock(),p=projectPlan(fixture(),native);
 const old=planFingerprint(p);
 await reconcile(api,cfg,p,{apply:true,checkpoint:old});
 const p2={...p,expected:new Map([...p.expected].map(([k,v])=>[k,{...v,'负责人':'@changed'}]))};
 const update=api.update;
 api.update=async(t,id,f)=>{await update(t,id,f);if(t!==cfg.index)throw new Error('partial write');};
 await assert.rejects(reconcile(api,cfg,p2,{apply:true,checkpoint:planFingerprint(p2)}),/partial write/);
 assert.equal(await matchedCheckpoint(api,cfg,p,old),false);
 api.update=update;
 await reconcile(api,cfg,p,{apply:true,checkpoint:old});
 assert.equal(await matchedCheckpoint(api,cfg,p,old),true);
});

const rfc=issue(2534,'open',{parent:null,labels:[{name:'RFC'}],
 title:'工具插件契约讨论',boardStatus:'Todo',assignees:[{login:'Tester'}]});
const withRfc=(discussion=rfc)=>({...fixture(),tasks:[a,b,discussion]});
test('非子 Issue 的明确 RFC 不计进度，正式子任务优先、其他额外卡继续拒绝',()=>{
 const p=projectPlan(withRfc(),native);
 assert.deepEqual(p.progress,projectPlan(fixture(),native).progress);
 assert.equal(p.expected.size,2);
 assert.equal(p.discussions.get('#2534')['负责人'],'@tester');
 const child={...rfc,parent};
 const promoted=projectPlan(withRfc(child),[...native,{node_id:rfc.id,number:rfc.number,html_url:rfc.url}]);
 assert.equal(promoted.progress['任务数'],3);
 assert.equal(promoted.discussions.size,0);
 assert.throws(()=>projectPlan(withRfc({...rfc,labels:[]}),native),/不属于目标父 Issue/);
 assert.throws(()=>projectPlan(withRfc({...rfc,parent:{id:'other'}}),native),/不属于目标父 Issue/);
 assert.throws(()=>projectPlan(withRfc({...rfc,repository:{...repo,isPrivate:true}}),native),/主仓公开讨论/);
 assert.throws(()=>projectPlan(withRfc(),[...native,{node_id:rfc.id,number:rfc.number,html_url:rfc.url}]),/清单不一致/);
});

test('部署已有任务表后，另建 RFC 只读表，不改原任务表或进度',async()=>{
 const api=mock(),original=projectPlan(fixture(),native),p=projectPlan(withRfc(),native);
 await reconcile(api,cfg,original,{apply:true,checkpoint:planFingerprint(original)});
 const saved=structuredClone(api.rowsDB.get('tblDemoTasks'));
 const n=api.calls.length;
 await reconcile(api,cfg,p,{checkpoint:planFingerprint(p)});
 assert.equal(api.calls.length,n);
 await reconcile(api,cfg,p,{apply:true,checkpoint:planFingerprint(p)});
 assert.deepEqual(api.rowsDB.get('tblDemoTasks'),saved);
 assert.equal(api.rowsDB.get(cfg.index)[1].fields['完成比例'],'0%');
 assert.match(api.rowsDB.get(cfg.index)[1].fields['打开讨论 / RFC'].link,/table=tblDemoDiscussions$/);
 assert.equal(api.rowsDB.get('tblDemoDiscussions')[0].fields['讨论标题'],rfc.title);
 for(const role of api.roleDB.slice(0,2))assert.equal(role.table_rule_map[p.rfcTableName].perm,'read_only');
 assert.equal(await matchedCheckpoint(api,cfg,p,planFingerprint(p)),true);
 const index=api.rowsDB.get(cfg.index)[1].fields;
 const link=index['打开讨论 / RFC'];
 index['打开讨论 / RFC']=index['打开子 Issue 表'];
 assert.equal(await matchedCheckpoint(api,cfg,p,planFingerprint(p)),false);
 index['打开讨论 / RFC']=link;
 const closed=projectPlan(withRfc({...rfc,completion:'completed'}),native);
 assert.equal(await matchedCheckpoint(api,cfg,closed,planFingerprint(closed)),false);
 await reconcile(api,cfg,closed,{apply:true,checkpoint:planFingerprint(closed)});
 assert.equal(api.rowsDB.get('tblDemoDiscussions')[0].fields['讨论状态'],'已关闭');
 assert.equal(api.rowsDB.get('tblDemoDiscussions').length,1);
 await reconcile(api,cfg,original,{apply:true,checkpoint:planFingerprint(original)});
 const old=api.rowsDB.get('tblDemoDiscussions')[0].fields;
 assert.equal(old['讨论状态'],'已移出');
 assert.equal(old['GitHub Issue'],null);
 assert.equal(old['负责人'],null);
 assert.equal(await matchedCheckpoint(api,cfg,original,planFingerprint(original)),true);
});

test('RFC 权限失败不能发布链接和新指纹，重试不重复建表或行',async()=>{
 const api=mock(),p=projectPlan(withRfc(),native);
 const patchRole=api.updateRole;
 api.updateRole=async (id,patch)=>{
   if(id==='rol_reader'&&Object.hasOwn(patch.table_rule_map,p.rfcTableName))throw Error('RFC role failed');
   return patchRole(id,patch);
 };
 const hash=planFingerprint(p);
 await assert.rejects(reconcile(api,cfg,p,{apply:true,checkpoint:hash}),/RFC role failed/);
 assert.equal(api.rowsDB.get(cfg.index).length,1);
 assert.equal(await matchedCheckpoint(api,cfg,p,hash),false);
 api.updateRole=patchRole;
 await reconcile(api,cfg,p,{apply:true,checkpoint:hash});
 assert.equal(api.live.length,2);
 assert.equal(api.rowsDB.get('tblDemoDiscussions').length,1);
 assert.equal(await matchedCheckpoint(api,cfg,p,hash),true);
});

test('Project #6 pins #2435 and keeps nested RFC cards out of tasks, dependencies and progress',()=>{
 const formal={...parent,number:2435,url:baseURL+'/issues/2435'};
 const work={...a,parent:formal,blockedBy:[{id:'I_2400'}]};
 const discussionChild=issue(2400,'completed',{parent:{id:rfc.id}});
 const leaf=issue(2401,'open',{parent:{id:discussionChild.id}});
 const s={...fixture(),project:{...fixture().project,number:6,url:'https://github.com/orgs/AUTO-MAS-Project/projects/6'},
   summaryIssues:[formal,rfc,discussionChild],tasks:[work,leaf],issues:[formal,work,rfc,discussionChild,leaf]};
 assert.equal(projectRoot(s).number,2435);
 const n=[{node_id:work.id,number:work.number,html_url:work.url}];
 const p=projectPlan(s,n);
 assert.deepEqual([...p.discussions.keys()],['#2534','#2400','#2401']);
 assert.equal(p.expected.size,1);
 assert.equal(p.expected.get(work.url.toLowerCase())['前置任务'],null);
 assert.deepEqual(p.progress,{'任务数':1,'完成数':0,'完成比例':'0%'});
 assert.throws(()=>projectPlan({...s,issues:[work,rfc,discussionChild]},n),/找不到单一/);
 assert.throws(()=>projectPlan({...s,issues:[formal,work,discussionChild]},n),/不属于目标父 Issue/);
 assert.throws(()=>projectPlan({...s,issues:[formal,work,rfc,{...discussionChild,repository:{...repo,isPrivate:true}}]},n),/主仓公开讨论/);
});
test('旧表原地缩名，索引 table ID 和只读规则不变，先预检不写',async()=>{
 const api=mock(), p=projectPlan(withRfc(),native);
 await reconcile(api,cfg,p,{apply:true});
 for(const t of api.live)await api.renameTable(t.table_id,t.name===p.tableName?p.legacyTableName:p.legacyRfcTableName);
 const links=structuredClone(api.rowsDB.get(cfg.index)[1]);
 const before=api.calls.length;
 await reconcile(api,cfg,p);
 assert.equal(api.calls.length,before);
 await reconcile(api,cfg,p,{apply:true});
 assert.deepEqual(api.calls.slice(before),['rename:tblDemoTasks','rename:tblDemoDiscussions']);
 assert.deepEqual(api.rowsDB.get(cfg.index)[1],links);
 assert.deepEqual(api.live.map(t=>t.name),['GH Project 9','GH Project 9 · 讨论 RFC']);
 for(const role of api.roleDB.slice(0,2))for(const t of api.live)assert.equal(role.table_rule_map[t.name].perm,'read_only');
 const after=api.calls.length;
 await reconcile(api,cfg,p,{apply:true});
 assert.equal(api.calls.length,after);
 api.live.push({name:p.legacyRfcTableName,table_id:'tblCollision'});
 await assert.rejects(reconcile(api,cfg,p,{apply:true}),/RFC 分表重复/);
 assert.equal(api.calls.length,after);
});
test('Feishu 重命名只 PATCH 指定 table ID 的 name',async()=>{
 const hit=[];
 const api=feishu({...cfg,appId:'cli_demo',appSecret:'synthetic'},async (url,req)=>{
   hit.push([url,req.method,req.body]);
   return new Response(JSON.stringify({code:0}));
 });
 await api.renameTable('tblDemoDiscussions','GH Project 6 · 讨论 RFC');
 assert.deepEqual(hit,[['https://open.feishu.cn/open-apis/bitable/v1/apps/'+cfg.base+'/tables/tblDemoDiscussions','PATCH',
   '{"name":"GH Project 6 · 讨论 RFC"}']]);
});
