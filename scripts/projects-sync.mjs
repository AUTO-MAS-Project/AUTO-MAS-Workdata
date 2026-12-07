import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { collectPages, githubGraphql, snapshot } from './projects-preview.mjs';
import { makeAPI } from './sync.mjs';

const REPO = 'AUTO-MAS-Project/AUTO-MAS';
const PROJECT_URL = 'https://github.com/orgs/AUTO-MAS-Project/projects/';
const TABLE = /^tbl[A-Za-z0-9]{5,}$/;
const RECORD = /^rec[A-Za-z0-9]{3,}$/;
const K = 'GitHub Project ID', LINK = 'GitHub Project', PARENT = '父 Issue';
const CHILD = '打开子 Issue 表', TITLE = '派工名称', SW = '同步 GitHub';
const TASK = '子任务', ISSUE = 'GitHub Issue（示例）', PR = 'GitHub PR（示例）';
const OWNER = '负责人', STATUS = '状态', DEP = '前置任务';
const ALLOWED_STATUS = ['待认领', '已认领', '已完成', '已取消', '已关闭（未确认完成）'];
const INDEX = { [TITLE]:1, [PARENT]:1, [CHILD]:15, [SW]:7 };
const METADATA = { [K]:1, [LINK]:15 };
const ROW = { [TASK]:1, [PARENT]:1, [ISSUE]:15, [STATUS]:3, [OWNER]:1, [DEP]:1, [PR]:15, '关联 PR 链接':1 };

class Stop extends Error {}
function check(ok, message){ if(!ok) throw new Stop(message); }
const str = v => typeof v==='string' ? v : Array.isArray(v) ? v.map(str).join('') :
 typeof v?.text==='string' ? v.text : '';
const url = v => typeof v==='string' ? v : Array.isArray(v)&&v.length===1 ? url(v[0]) : v?.link??v?.url??'';
const link = (text, link) => ({text,link});
const digest = s => createHash('sha256').update(s).digest('hex').slice(0,20);
function issueOK(i){
 return i?.repository?.isPrivate===false && i.repository.nameWithOwner?.toLowerCase()===REPO.toLowerCase() &&
   Number.isSafeInteger(i.number) && i.number>0 &&
   i.url?.toLowerCase()===('https://github.com/'+REPO+'/issues/'+i.number).toLowerCase();
}
function publicPR(p) {
 const repo = p?.repository?.nameWithOwner;
 return p?.repository?.isPrivate===false && typeof repo==='string' &&
   /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo) && Number.isSafeInteger(p.number) && p.number>0 &&
   p.url?.toLowerCase()===('https://github.com/'+repo+'/pull/'+p.number).toLowerCase();
}
function status(x, hasOwner) {
 switch(x) {
   case 'completed': return '已完成';
   case 'cancelled': return '已取消';
   case 'closed-unknown': return '已关闭（未确认完成）';
   case 'open': return hasOwner?'已认领':'待认领';
 }
 throw new Stop('Issue 状态未知，未写入');
}

export function projectPlan(source, nativeChildren, {apply=false, approvedPrivate=false}={}){
 const {project, tasks, summaryIssues} = source;
 check(project?.url===PROJECT_URL+project.number && project.closed===false &&
   typeof project.id==='string' && project.id && typeof project.title==='string' && project.title.trim() &&
   typeof project.public==='boolean','项目元数据不完整');
 check(!apply || project.public || approvedPrivate,'私有项目未确认可同步给飞书目标读者，未写入');
 check(summaryIssues.length===1 && issueOK(summaryIssues[0]),'现有结构图需要一个可验证的公开父 Issue');
 const parent=summaryIssues[0], parentText='#'+parent.number;
 check(tasks.length>0 && tasks.every(i=>issueOK(i)&&i.parent?.id===parent.id&&typeof i.title==='string'&&i.title.trim()),
   '项目包含不属于目标父 Issue 的任务，未写入');
 const native = new Set(nativeChildren.map(x=>typeof x.node_id==='string'&&x.html_url?.toLowerCase()===
   ('https://github.com/'+REPO+'/issues/'+x.number).toLowerCase()? x.node_id : null));
 const byId = new Map(tasks.map(t=>[t.id,t.number]));
 check(!native.has(null)&&native.size===nativeChildren.length && native.size===tasks.length &&
   byId.size===tasks.length && new Set(byId.values()).size===tasks.length &&
   tasks.every(i=>native.has(i.id)), 'Project 与 GitHub 原生子 Issue 清单不一致，未写入');
 const expected=new Map();
 for(const task of tasks) {
   const owners=[...new Set(task.assignees.map(a=>a.login.toLowerCase()))].sort();
   check(owners.every(u=>/^[a-z0-9][a-z0-9-]{0,99}$/.test(u)), 'GitHub 负责人字段无效');
   const prs=task.closedByPullRequestsReferences.filter(publicPR);
   const fields={
     [TASK]:'#'+task.number+' '+task.title, [PARENT]:parentText, [ISSUE]:link('#'+task.number,task.url),
     [STATUS]:status(task.completion,owners.length>0), [OWNER]:owners.map(u=>'@'+u).join('、')||null,
     [DEP]:task.blockedBy.filter(d=>byId.has(d.id)).map(d=>byId.get(d.id)).sort((a,b)=>a-b).map(n=>'#'+n).join('、')||null,
     [PR]:prs.length===1?link('#'+prs[0].number,prs[0].url):null,
     '关联 PR 链接':prs.map(p=>p.url).sort().join('\n')||null,
   };
   expected.set(task.url.toLowerCase(),fields);
 }
 const done=tasks.filter(i=>i.completion==='completed').length;
 return {tableName:'GH Project '+project.number+' · '+digest(project.id), expected,
   indexFields:{[K]:project.id,[TITLE]:project.title,[PARENT]:parentText,[LINK]:link('打开 GitHub Project',project.url)},
   progress:{'任务数':tasks.length,'完成数':done,'完成比例':Math.round(100*done/tasks.length)+'%'}};
}
function field(name,type) {
 return {field_name:name,type,...(type===3?{property:{options:ALLOWED_STATUS.map(name=>({name}))}}:{})};
}
function binding(raw, cfg){
 if(!raw) return null;
 let u; try{u=new URL(raw);}catch{throw new Stop('分表链接无效，未写入');}
 const t=u.searchParams.get('table');
 check(u.origin==='https://'+cfg.host && u.pathname==='/base/'+cfg.base && !u.username && !u.password &&
   TABLE.test(t??'') && u.searchParams.getAll('table').length===1 && t!==cfg.index,'分表链接指向意外目标');
 return t;
}
function changed(actual,wanted){
 return Object.fromEntries(Object.entries(wanted).filter(([k,v])=>v&&typeof v==='object'&&v.link
   ? url(actual[k])!==v.link || str(actual[k])!==v.text
   : v===null ? !!url(actual[k])||!!str(actual[k])
   : typeof v==='number'||typeof v==='boolean' ? actual[k]!==v : str(actual[k])!==v));
}
function schema(list, wanted){
 const map=new Map(list.map(f=>[f.field_name,f]));
 for(const [name,type] of Object.entries(wanted)){
   check(map.get(name)?.type===type,'飞书字段缺失或类型不符');
   if(type===3)check(ALLOWED_STATUS.every(s=>map.get(name).property?.options?.some(x=>x.name===s)),'飞书状态选项不全');
 }
 return map;
}

const ROLE = /^rol[A-Za-z0-9]{3,}$/;
const READER = '普通用户';

async function readReader(api) {
 const roles=(await api.roles()).filter(r=>r?.role_name===READER);
 check(roles.length===1 && ROLE.test(roles[0].role_id??'') && Array.isArray(roles[0].table_roles),
   '未能唯一核实派工台的普通用户角色；不发布分表');
 const role=roles[0], ids=new Set();
 for(const row of role.table_roles){
   check(TABLE.test(row?.table_id??'') && [0,1,2,4].includes(row.table_perm) && !ids.has(row.table_id),
     '角色分表权限列表不完整或重复；不修改');
   ids.add(row.table_id);
 }
 return role;
}

function readerPlan(role,table) {
 const current=role.table_roles.find(r=>r.table_id===table);
 const empty = v => v == null || typeof v==='object' && !Object.keys(v).length;
 const noFilter = v => empty(v) || Array.isArray(v?.conditions) && v.conditions.length===0;
 if(current?.table_perm===1){
   check(current.view_perm===1 && ['rec_rule','other_rec_rule'].every(k=>noFilter(current[k])) &&
      ['field_perm','view_rules','field_action_rules'].every(k=>empty(current[k])),
      '项目分表已有自定义阅读范围；保留原配置，不自动修改');
   return null;
 }
 check(!current || current.table_perm===0,'项目分表已有更高权限；保留原配置，不自动修改');
 const next={table_id:table,table_perm:1,view_perm:1};
 const table_roles=current?role.table_roles.map(r=>r===current?next:r):[...role.table_roles,next];
 check(table_roles.length<=100,'超过飞书角色权限接口的分表上限；未修改');
 return {role_name:role.role_name,table_roles};
}

async function ensureReader(api,role,table,tableName){
 const unchanged=r=>({...r,table_roles:r.table_roles.filter(x=>x.table_id!==table).sort((a,b)=>a.table_id.localeCompare(b.table_id))});
 const fresh=await readReader(api);
 const prior=role.table_roles.find(r=>r.table_id===table);
 const latest=fresh.table_roles.find(r=>r.table_id===table);
 check(isDeepStrictEqual(unchanged(fresh),unchanged(role)) && (!prior || isDeepStrictEqual(prior,latest)),
   '普通用户权限刚发生变化；未修改，先重跑预检');
 const patch=readerPlan(fresh,table);
 if(!patch)return;
 await api.updateRole(fresh.role_id,patch,{table,tableName});
 const after=await readReader(api);
 check(isDeepStrictEqual(unchanged(fresh),unchanged(after)) && readerPlan(after,table)===null,
   '飞书权限回读不符；未更新索引，请管理员核对角色');
}

// Report schema shape only, never IDs, names, filter values, or raw API messages.
const diagnosticPaths = /^(?:role_name|table_roles(?:\[\d{1,3}\])?(?:\.(?:table_id|table_perm|view_perm|view_rules|field_perm|field_action_rules|allow_add_record|allow_delete_record|(?:rec_rule|other_rec_rule)(?:\.(?:perm|other_perm|conjunction|condition_groups|display_rec_rule_version|conditions(?:\[\d{1,2}\])?(?:\.(?:field_name|field_type|operator|value))?))?))?|block_roles|base_rule)$/;

export function roleDiagnostic(role) {
 const entries=role.table_roles, rules=entries.flatMap(r=>[r.rec_rule,r.other_rec_rule]).filter(Boolean);
 const conditions=rules.flatMap(r=>Array.isArray(r.conditions)?r.conditions:[]);
 return '角色权限结构：分表条目 '+entries.length+
   '；含记录规则 '+rules.length+'；含规则 perm '+rules.filter(r=>r.perm!=null).length+
   '；含条件 field_type '+conditions.filter(c=>c?.field_type!=null).length+
   '；含高级条件组 '+rules.filter(r=>r.condition_groups!=null).length;
}

export async function reconcile(api,cfg,plan,{apply=false, log=()=>{}}={}){
 const indexSchema=schema(await api.fields(cfg.index),INDEX);
 const optional=Object.entries(METADATA).filter(([k,t])=>{
   check(!indexSchema.has(k)||indexSchema.get(k).type===t,'飞书项目索引字段类型不符');
   return indexSchema.has(k);
 });
 const available=Object.keys(INDEX).concat(optional.map(([k])=>k),
   Object.keys(plan.progress).filter(k=>indexSchema.get(k)?.type===(typeof plan.progress[k]==='number'?2:1)));
 const all=await api.rows(cfg.index,available);
 const targets=all.filter(r=>str(r.fields?.[K])===plan.indexFields[K]);
 check(targets.length<=1,'项目索引重复，未写入');
 const target=targets[0];
 check(!target || RECORD.test(target.record_id)&&str(target.fields[PARENT])===plan.indexFields[PARENT]&&
   target.fields[SW]!==true,'目标索引与旧同步冲突，未写入');
 check(!all.some(r=>r!==target && str(r.fields?.[PARENT])===plan.indexFields[PARENT]),'同一父 Issue 已被其他批次占用');
 const tables=(await api.tables()).filter(t=>t.name===plan.tableName);
 check(tables.length<=1,'项目分表重复，未写入');
 let table=tables[0]?.table_id;
 const bound=binding(url(target?.fields[CHILD]),cfg);
 check(!table || TABLE.test(table)&&table!==cfg.index,'目标分表标识无效');
 check(!bound||bound===table,'索引指向其他分表，未写入');
 if(table)check(!all.some(r=>r!==target&&url(r.fields?.[CHILD]).includes('table='+table)), '目标分表已绑定另一批次');
 const existing = table ? await readTable(api,table) : [];
 const ops=taskOps(existing,plan);
 const role=await readReader(api);
 if(!apply)log(roleDiagnostic(role));
 if(table)readerPlan(role,table);
 if(!apply) return {write:false};
 if(!table){
   table=await api.createTable(plan.tableName,Object.entries(ROW).map(([k,t])=>field(k,t)));
   check(TABLE.test(table??'')&&table!==cfg.index,'飞书未确认新分表；请先重跑预检');
   check((await readTable(api,table)).length===0,'新分表非空，不覆盖已有记录');
 }
 for(const fields of ops.create)await api.create(table,fields);
 for(const [id,fields] of ops.update)await api.update(table,id,fields);
 const verified=taskOps(await readTable(api,table),plan);
 check(!verified.create.length&&!verified.update.length,'飞书任务回读与计划不符；未更新索引');
 await ensureReader(api,role,table,plan.tableName);
 for(const [k,t] of Object.entries(METADATA))if(!indexSchema.has(k))await api.createField(cfg.index,field(k,t));
 const desired={...plan.indexFields,[CHILD]:link('打开项目任务表','https://'+cfg.host+'/base/'+cfg.base+'?table='+table)};
 for(const k of Object.keys(plan.progress))if(available.includes(k))desired[k]=plan.progress[k];
 const patch=target?changed(target.fields,desired):desired;
 if(Object.keys(patch).length){
   if(target)await api.update(cfg.index,target.record_id,patch);
   else await api.create(cfg.index,desired);
 }
 const confirmation=(await api.rows(cfg.index,Object.keys(desired))).filter(r=>str(r.fields?.[K])===plan.indexFields[K]);
 check(confirmation.length===1&&!Object.keys(changed(confirmation[0].fields,desired)).length,'飞书索引回读不匹配');
 return {write:true};
}

async function readTable(api,table){
 schema(await api.fields(table),ROW);
 return api.rows(table,Object.keys(ROW));
}
function taskOps(rows,plan){
 const remaining=new Map(plan.expected), update=[], ids=new Set();
 for(const r of rows){
   const key=url(r.fields?.[ISSUE]).toLowerCase();
   check(RECORD.test(r.record_id??'')&&!ids.has(r.record_id)&&remaining.has(key)&&
     str(r.fields[PARENT])===plan.indexFields[PARENT],'分表存在过期、重复或外来任务；不删除或覆盖');
   ids.add(r.record_id);
   const diff=changed(r.fields,remaining.get(key));
   remaining.delete(key);
   if(Object.keys(diff).length)update.push([r.record_id,diff]);
 }
 return {create:[...remaining.values()],update};
}
export function feishu(cfg,fetcher=fetch){
 check(/^[A-Za-z0-9]{12,}$/.test(cfg.base??'')&&TABLE.test(cfg.index??'')&&
   /^cli_[A-Za-z0-9]+$/.test(cfg.appId??'')&&cfg.appSecret&&/^([a-z0-9-]+\.)*feishu\.cn$/i.test(cfg.host??''),
   '飞书配置不完整');
 const root='https://open.feishu.cn/open-apis';
 const path='/bitable/v1/apps/'+cfg.base+'/tables';
 const rolePath='/base/v2/apps/'+cfg.base+'/roles';
 let token;
 async function call(resource,label,method='GET',body){
   const res=await fetcher(root+resource,{method,headers:{
     Accept:'application/json','Content-Type':'application/json; charset=utf-8',
     ...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body),
     redirect:'error',signal:AbortSignal.timeout(15000)}).catch(()=>null);
   check(res,label+'请求失败或超时');
   const d=await res.json().catch(()=>null);
   const knownScopes=new Set(['base:table:read','base:table:create','base:field:read','base:field:create','base:record:retrieve','base:record:create','base:record:update','base:record:read','base:role:read','base:role:update','bitable:app','bitable:app:readonly']);
   const violations=d?.error?.permission_violations;
   const scopes=d?.code===99991672&&Array.isArray(violations)
     ? [...new Set(violations.filter(v=>v?.type==='action_scope_required'&&knownScopes.has(v.subject)).map(v=>v.subject))].sort() : [];
   const badFields=method==='PUT'&&resource.startsWith(rolePath+'/')&&d?.code===1254001&&Array.isArray(d?.error?.field_violations)
     ? [...new Set(d.error.field_violations.map(v=>v?.field).filter(k=>typeof k==='string'&&diagnosticPaths.test(k)))].slice(0,12) : [];
   check(res.ok&&d?.code===0,label+'失败；HTTP '+res.status+(Number.isInteger(d?.code)?' / API '+d.code:'')+
     (scopes.length?'；飞书列出的权限选项：'+scopes.join('、'):'')+
     (badFields.length?'；飞书指出字段：'+badFields.join('、'):''));
   return d;
 }
 async function list(resource,label,body){
   const items=await collectPages(async cursor=>{
     const query=new URLSearchParams({page_size:'100'});
     if(cursor)query.set('page_token',cursor);
     const {data}=await call(resource+'?'+query,label,body?'POST':'GET',body);
     check(typeof data?.has_more==='boolean' && (data.items==null||Array.isArray(data.items)),label+'分页不完整');
     return {nodes:data.items??[],pageInfo:{hasNextPage:data.has_more,endCursor:data.page_token}};
   }).catch(e=>{if(e instanceof Stop)throw e;throw new Stop(label+'分页不完整');});
   return items;
 }
 async function record(table,label,method,fields,id){
   const {data}=await call(path+'/'+table+'/records'+(id?'/'+id:''),label,method,{fields});
   check(RECORD.test(data?.record?.record_id??'')&&(!id||data.record.record_id===id),label+'未收到记录确认；请先重跑预检');
 }
 return {
   async auth(){
     const d=await call('/auth/v3/tenant_access_token/internal','飞书应用鉴权','POST',{app_id:cfg.appId,app_secret:cfg.appSecret});
     check(typeof d.tenant_access_token==='string'&&d.tenant_access_token,'飞书鉴权未返回凭证');
     token=d.tenant_access_token;
   },
   tables:()=>list(path,'飞书列出分表'),
   async readRoleV3(id){
     const label='飞书 v3 权限读取';
     if(id)check(/^[A-Za-z0-9_-]{1,128}$/.test(id),'飞书 v3 角色 ID 格式无效');
     const d=await call('/base/v3/bases/'+cfg.base+'/roles'+(id?'/'+encodeURIComponent(id):''),label);
     return d;
   },
   roles:()=>list(rolePath,'飞书读取自定义角色'),
   async updateRole(id,patch,{table,tableName}={}){
     check(ROLE.test(id??''),'飞书自定义角色标识无效');
     const allowed=new Set(['table_id','table_perm','rec_rule','other_rec_rule','field_perm','allow_add_record','allow_delete_record','view_perm','view_rules','field_action_rules']);
     const table_roles=patch.table_roles.map(({table_name,...entry})=>{
       const pairs=Object.entries(entry).filter(([,v])=>v!=null);
       check(pairs.every(([k])=>allowed.has(k)),'飞书返回了无法安全透传的权限字段；未写入');
       if(entry.table_id===table){
         check(typeof tableName==='string' && tableName.length>0 && tableName.length<=50,'派工分表名称无效；未写入');
         pairs.push(['table_name',tableName]);
       }
       return Object.fromEntries(pairs);
     });
     await call(rolePath+'/'+id,'飞书更新项目分表的角色权限','PUT',{role_name:patch.role_name,table_roles});
   },
   fields: t=>list(path+'/'+t+'/fields','飞书读取字段'),
   rows: (t,names)=>list(path+'/'+t+'/records/search','飞书读取记录',{field_names:names,automatic_fields:false}),
   async createField(t,f){await call(path+'/'+t+'/fields','飞书新增项目字段','POST',f);},
   async createTable(name,fields){
     const {data}=await call(path,'飞书新增项目分表','POST',{table:{name,default_view_name:'任务明细',fields}});
     return data?.table_id;
   },
   create:(t,f)=>record(t,'飞书新增记录','POST',f),
   update:(t,id,f)=>record(t,'飞书更新记录','PUT',f,id),
 };
}

function unwrapRoleV3(v){
 for(let i=0;i<5;i++){
   if(typeof v==='string'){try{v=JSON.parse(v);}catch{return null;}continue;}
   if(v && !Array.isArray(v) && typeof v==='object'){
     if(Object.hasOwn(v,'code'))check(v.code===0,'飞书 v3 角色业务错误'+(Number.isInteger(v.code)?' / API '+v.code:''));
     if(Object.hasOwn(v,'data')){v=v.data;continue;}
   }
   return v;
 }
 return null;
}

async function probeSystemRoles(api){
 const safeKeys=['code','data','roles','items','role_list','role_infos','role_info_list','role_info','role_configs','result','list','role','role_config','config','role_id','id','role_name','role_type','type','name','table_rule_map','base_rule_map','has_more'];
 const shape=x=>x&&typeof x==='object'?Object.keys(x).filter(k=>safeKeys.includes(k)||/^(?:(?:role|perm|item|result|biz|error|err|status|config|data|list|success|page|total|code|message|msg|has|table|object|permission|map|all|editor|reader|info|meta|desc|response|ret|type|rules|payload|records|token|key|id|count|base|body|next|value|view|user|can|is|sys|system|advanced|of|headers|roleIds|no|flag|current|versions|name|rule|enum|field|record|access|not|found|ok|json|content)s?_?){1,6}$/i.test(k)).map(k=>k+':'+(Array.isArray(x[k])?'array':typeof x[k])+(/^(?:err_?code|error_?code|biz_?code|code|status)$/i.test(k)&&Number.isInteger(x[k])?'='+x[k]:'')).join(','):'';
 const parse=x=>{if(typeof x!=='string')return x;try{return JSON.parse(x);}catch{return null;}};
 const describe=x=>x==null?'null':Array.isArray(x)?'array:'+x.length+':'+shape(x[0]):typeof x==='object'?'object:'+Object.keys(x).length+':'+shape(x):typeof x;
 const raw=await api.readRoleV3(), outer=parse(raw.data), listed=unwrapRoleV3(raw.data);
 console.log('飞书 v3 响应轮廓：outer='+describe(raw)+'；data='+describe(outer)+'；inner='+describe(listed));
 const container=listed??outer??raw;
 const entries=Array.isArray(container)?container:container?.base_roles??container?.roles??container?.items??container?.role_list??container?.role_infos??container?.role_info_list??container?.list??Object.values(container).find(x=>Array.isArray(x)&&x.every(r=>typeof (r?.role_id??r?.roleId??r?.id)==='string'));
 check(Array.isArray(entries),'飞书 v3 角色列表结构未识别；字段类别：'+shape(listed));
 const norm=x=>unwrapRoleV3(x)??parse(x)??x;
 const rows=entries.map(norm);
 const detailKeys=x=>x&&typeof x==='object'?Object.values(x).slice(0,8).map(y=>describe(norm(y))).join('|'):'';
 console.log('飞书 v3 角色项轮廓：'+entries.map((r,i)=>describe(r)+'→'+describe(rows[i])+'→'+detailKeys(rows[i])).join('；'));
 console.log('飞书 v3 角色列表已读；条目='+rows.length+'；首项字段类别='+shape(rows[0]));
 const tables=(await api.tables()).filter(t=>t.table_id==='tblsoe9lILissDOZ'&&/^GH Project 6 · /.test(t.name));
 check(tables.length===1,'无法唯一核对 Project #6 分表');
 for(const type of ['editor','reader']){
   const label=type==='editor'?'编辑者':'阅读者';
   const matches=rows.filter(r=>(r.role_type??r.roleType??r.type)===type || (r.role_name??r.roleName??r.name)===label);
   console.log(type+'；候选数='+matches.length+'；已明确类型='+matches.some(r=>(r.role_type??r.type)===type));
   check(matches.length===1,'未能唯一核实飞书系统角色：'+type);
   const id=matches[0].role_id??matches[0].roleId??matches[0].id;
   check(typeof id==='string'&&id,'飞书系统角色标识缺失');
   const data=unwrapRoleV3((await api.readRoleV3(id)).data);
   const full=data?.base_role??data?.role_config??data?.role??data?.config??data;
   console.log(type+'；详情类型匹配='+(full?.role_type===type)+'；详情轮廓='+describe(data));
   const rule=full?.table_rule_map?.[tables[0].name]??full?.table_rule_map?.[tables[0].table_id];
   console.log(type+'；角色字段类别='+shape(full)+'；目标表只读='+(rule?.perm==='read_only')+
      '；视图只读='+(rule?.view_rule?.allow_edit===false&&rule?.view_rule?.visibility?.all_visible===true)+
      '；记录可读='+(rule?.record_rule?.other_record_all_read===true)+'；字段可读='+(rule?.field_rule?.field_perm_mode==='all_read'));
   check(rule?.perm==='read_only','未回读到 Project #6 的只读分表规则：'+type);
 }
 console.log('只读预检完成；未写入。');
}

export async function run(env=process.env,log=console.log){
 const expectedProject=env.GH_EXPECTED_PROJECT;
 check(/^[1-9]\d*$/.test(expectedProject??''),'必须指定一个 Project 编号');
 const apply=env.PROJECTS_SYNC_APPLY==='true', approvedPrivate=env.PROJECTS_PRIVATE_AUDIENCE_CONFIRMED==='true';
 const cfg={base:env.FEISHU_BASE_TOKEN,index:env.FEISHU_INDEX_TABLE_ID,host:env.FEISHU_BASE_HOST,
   appId:env.FEISHU_APP_ID,appSecret:env.FEISHU_APP_SECRET,githubToken:env.GH_PROJECTS_READ_TOKEN};
 if(env.PROJECTS_SYSTEM_ROLES_PROBE==='true'){
   check(!apply&&expectedProject==='6','角色预检只能只读核对 Project #6');
   const api=feishu(cfg); await api.auth(); await probeSystemRoles(api); return;
 }
 const sources=await snapshot(githubGraphql(cfg.githubToken),{expectedProject})
   .catch(()=>{throw new Stop('GitHub 项目快照读取失败；未写入');});
 const s=sources[0];
 check(sources.length===1&&s.summaryIssues.length===1&&issueOK(s.summaryIssues[0]),'找不到单一公开父 Issue；未写入');
 const nativeChildren=await makeAPI(cfg).children(REPO,s.summaryIssues[0].number)
   .catch(()=>{throw new Stop('GitHub 原生子 Issue 无法核对；未写入');});
 const p=projectPlan(s,nativeChildren,{apply,approvedPrivate});
 const api=feishu(cfg);
 await api.auth();
 await reconcile(api,cfg,p,{apply,log});
 log(apply?'项目分表、普通用户只读权限和索引已回读确认。':'项目分表、普通用户角色读取和索引预检通过；未写入。');
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
 await run().catch(e=>{console.error(e instanceof Stop?e.message:'项目同步内部错误；停止，先重新预检');process.exitCode=1;});
