import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { collectPages, discussionMembership, githubGraphql, hasRfcLabel, snapshot } from './projects-preview.mjs';
import { makeAPI } from './sync.mjs';

const REPO = 'AUTO-MAS-Project/AUTO-MAS';
const PROJECT_URL = 'https://github.com/orgs/AUTO-MAS-Project/projects/';
const TABLE = /^tbl[A-Za-z0-9]{5,}$/;
const RECORD = /^rec[A-Za-z0-9]{3,}$/;
const K = 'GitHub Project ID', LINK = 'GitHub Project', PARENT = '父 Issue';
const RFC_LINK = '打开讨论 / RFC';
const RFC_TITLE = '讨论标题', RFC_KEY = '讨论编号', RFC_STATUS = '讨论状态';
const RFC_FIELDS = {[RFC_TITLE]:1,[RFC_KEY]:1,['GitHub Issue']:15,[RFC_STATUS]:1,'负责人':1,'Project 状态':1};
const CHECKPOINT = 'Workdata 同步指纹';
const CHILD = '打开子 Issue 表', TITLE = '派工名称', SW = '同步 GitHub';
const TASK = '子任务', ISSUE = 'GitHub Issue（示例）', PR = 'GitHub PR（示例）';
const OWNER = '负责人', STATUS = '状态', DEP = '前置任务';
const ALLOWED_STATUS = ['待认领', '已认领', '已完成', '已取消', '已关闭（未确认完成）'];
const INDEX = { [TITLE]:1, [PARENT]:1, [CHILD]:15, [SW]:7 };
const METADATA = { [K]:1, [LINK]:15 };
const STATE_COLUMNS = {'Project 状态':1, '关联 PR 状态':1};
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
const PR_STATE = {OPEN:'开放', CLOSED:'已关闭', MERGED:'已合并'};
function status(x, hasOwner) {
 switch(x) {
   case 'completed': return '已完成';
   case 'cancelled': return '已取消';
   case 'closed-unknown': return '已关闭（未确认完成）';
   case 'open': return hasOwner?'已认领':'待认领';
 }
 throw new Stop('Issue 状态未知，未写入');
}

function ownerText(issue){
 const owners=[...new Set(issue.assignees.map(a=>a.login.toLowerCase()))].sort();
 check(owners.every(u=>/^[a-z0-9][a-z0-9-]{0,99}$/.test(u)), 'GitHub 负责人字段无效');
 return owners.map(u=>'@'+u).join('、')||null;
}

export function projectRoot(source){
 const cards=source.issues??[...source.summaryIssues,...source.tasks];
 const candidates=source.project?.number===6
   ? cards.filter(i=>i.number===2435 && issueOK(i))
   : source.summaryIssues.filter(i=>!(i.parent==null&&hasRfcLabel(i)));
 check(candidates.length===1 && issueOK(candidates[0]),'找不到单一公开父 Issue；未写入');
 return candidates[0];
}

export function projectPlan(source, nativeChildren, {apply=false, approvedPrivate=false}={}){
 const {project} = source;
 check(project?.url===PROJECT_URL+project.number && project.closed===false &&
   typeof project.id==='string' && project.id && typeof project.title==='string' && project.title.trim() &&
   typeof project.public==='boolean','项目元数据不完整');
 check(!apply || project.public || approvedPrivate,'私有项目未确认可同步给飞书目标读者，未写入');
 const parent=projectRoot(source), parentText='#'+parent.number;
 const cards=(source.issues??[...source.summaryIssues,...source.tasks]).filter(i=>i.id!==parent.id);
 check(new Set(cards.map(i=>i.id)).size===cards.length,'Project 卡片标识重复，未写入');
 const rfc=cards.filter(discussionMembership(cards));
 const tasks=cards.filter(i=>!rfc.includes(i));
 check(tasks.length>0 && tasks.every(i=>issueOK(i)&&i.parent?.id===parent.id&&typeof i.title==='string'&&i.title.trim()),
   '项目包含不属于目标父 Issue 的任务，未写入');
 const native = new Set(nativeChildren.map(x=>typeof x.node_id==='string'&&x.html_url?.toLowerCase()===
   ('https://github.com/'+REPO+'/issues/'+x.number).toLowerCase()? x.node_id : null));
 const byId = new Map(tasks.map(t=>[t.id,t.number]));
 check(!native.has(null)&&native.size===nativeChildren.length && native.size===tasks.length &&
   byId.size===tasks.length && new Set(byId.values()).size===tasks.length &&
   tasks.every(i=>native.has(i.id)), 'Project 与 GitHub 原生子 Issue 清单不一致，未写入');
 const discussions=new Map();
 for(const i of rfc){
   check(issueOK(i) && !native.has(i.id) && !byId.has(i.id) &&
     typeof i.title==='string' && i.title.trim() && !discussions.has('#'+i.number),
     'RFC 不是可验证的主仓公开讨论，未写入');
   const key='#'+i.number;
   discussions.set(key,{[RFC_KEY]:key,[RFC_TITLE]:i.title,'GitHub Issue':link(key,i.url),
     [RFC_STATUS]:{open:'讨论中',completed:'已关闭',cancelled:'已关闭', 'closed-unknown':'已关闭'}[i.completion],
     '负责人':ownerText(i),'Project 状态':typeof i.boardStatus==='string'?i.boardStatus.trim()||null:null});
   check(discussions.get(key)[RFC_STATUS],'RFC Issue 状态未知，未写入');
 }
 const expected=new Map();
 for(const task of tasks) {
   const owners=ownerText(task);
   const prs=task.closedByPullRequestsReferences.filter(publicPR);
   const fields={
     [TASK]:'#'+task.number+' '+task.title, [PARENT]:parentText, [ISSUE]:link('#'+task.number,task.url),
     [STATUS]:status(task.completion,Boolean(owners)), [OWNER]:owners,
     [DEP]:task.blockedBy.filter(d=>byId.has(d.id)).map(d=>byId.get(d.id)).sort((a,b)=>a-b).map(n=>'#'+n).join('、')||null,
     [PR]:prs.length===1?link('#'+prs[0].number,prs[0].url):null,
     '关联 PR 链接':prs.map(p=>p.url).sort().join('\n')||null,
     'Project 状态':typeof task.boardStatus==='string'?task.boardStatus.trim()||null:null,
     '关联 PR 状态':prs.filter(p=>Object.hasOwn(PR_STATE,p.state)).sort((a,b)=>a.url.localeCompare(b.url))
       .map(p=>p.repository.nameWithOwner+'#'+p.number+' '+PR_STATE[p.state]).join('\n')||null,
   };
   expected.set(task.url.toLowerCase(),fields);
 }
 const done=tasks.filter(i=>i.completion==='completed').length;
 const tableName='GH Project '+project.number;
 const legacyTableName=tableName+' · '+digest(project.id);
 return {tableName,legacyTableName, expected, discussions,
   rfcTableName:tableName+' · 讨论 RFC',legacyRfcTableName:legacyTableName+' · 讨论 RFC',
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

const ROLE = /^[A-Za-z0-9_-]{1,128}$/;
const SYSTEM_ROLES = ['editor','reader'];
const obj = x => !!x && typeof x==='object' && !Array.isArray(x);
const readonly = () => ({
 perm:'read_only',
 view_rule:{allow_edit:false,visibility:{all_visible:true}},
 record_rule:{record_operations:[],other_record_all_read:true},
 field_rule:{field_perm_mode:'all_read'},
});
const noItems = x => x==null || (Array.isArray(x) || obj(x)) && !Object.keys(x).length;

async function readSystemRoles(api){
 const rows=await api.roles();
 const roles=await Promise.all(SYSTEM_ROLES.map(async type=>{
   const matches=rows.filter(r=>r?.role_type===type);
   const id=matches[0]?.role_id;
   check(matches.length===1 && typeof id==='string' && ROLE.test(id),'未能唯一核实飞书系统角色：'+type);
   const role=await api.role(id);
   check(role?.role_type===type && typeof role.role_name==='string' && role.role_name.trim() &&
     obj(role.table_rule_map) && obj(role.base_rule_map) &&
     (role.role_id==null || role.role_id===id),'飞书系统角色详情不完整：'+type);
   return {...role,role_id:id};
 }));
 check(roles[0].role_id!==roles[1].role_id,'飞书系统角色标识重复；未修改');
 return roles;
}

function rolePatch(role,name) {
 const current=Object.hasOwn(role.table_rule_map,name)?role.table_rule_map[name]:undefined;
 if(current?.perm==='read_only'){
   const v=current.view_rule, r=current.record_rule, f=current.field_rule;
   check(v?.allow_edit===false && v.visibility?.all_visible===true &&
     obj(r) && (r.other_record_all_read===true || r.other_record_all_read==null) &&
     Object.entries(r).every(([k,value])=>value==null || ['other_record_all_read','record_operations','edit_filter_rule_group','read_filter_rule_group'].includes(k)) &&
     noItems(r.record_operations) &&
     noItems(r.edit_filter_rule_group) && noItems(r.read_filter_rule_group) &&
     f?.field_perm_mode==='all_read' && noItems(f.field_perms) &&
     noItems(f.allow_edit_and_modify_option_fields) && noItems(f.allow_edit_and_download_file_fields),
     '项目分表已有人工配置或未明确读全量；保留原配置，不自动修改');
   return null;
 }
 check(current===undefined || current?.perm==='no_perm' &&
   ['view_rule','record_rule','field_rule'].every(k=>noItems(current[k])),
   '项目分表已有更高权限或自定义限制；保留原配置，不自动修改');
 return {role_name:role.role_name,role_type:role.role_type,table_rule_map:{[name]:readonly()}};
}

function withoutTarget(role,name){
 return {...role,table_rule_map:Object.fromEntries(Object.entries(role.table_rule_map).filter(([k])=>k!==name))};
}
async function ensureSystemRoles(api,prior,name,{newTable=false}={}){
 const fresh=await readSystemRoles(api);
 const same=(a,b)=>isDeepStrictEqual(withoutTarget(a,name),withoutTarget(b,name));
 const expected=fresh.map((r,i)=>{
   const previous=prior[i];
   check(same(r,previous) && (newTable || isDeepStrictEqual(r.table_rule_map[name],previous.table_rule_map[name])),
     '飞书系统角色权限刚发生变化；未修改，请重跑预检');
   return rolePatch(r,name);
 });
 let latest=fresh;
 for(const [i,patch] of expected.entries()){
   if(!patch)continue;
   await api.updateRole(fresh[i].role_id,patch);
   latest=await readSystemRoles(api);
   check(latest.every((r,j)=>same(r,fresh[j])) && rolePatch(latest[i],name)===null &&
     latest.every((r,j)=>j===i || isDeepStrictEqual(r.table_rule_map[name],fresh[j].table_rule_map[name]) ||
         (j<i && rolePatch(r,name)===null)),
     '飞书系统角色权限回读不符；未更新索引，请管理员核对');
 }
 check(latest.every(r=>rolePatch(r,name)===null),'两种系统角色的只读配置未确认；未更新索引');
}

function unwrapRoleV3(v){
 for(let i=0;i<5;i++){
   if(typeof v==='string'){
     if(!v.trim())return null;
     try{v=JSON.parse(v);}catch{throw new Stop('飞书 v3 角色响应编码无效');}
     continue;
   }
   if(v && !Array.isArray(v) && typeof v==='object'){
     if(Object.hasOwn(v,'code'))check(v.code===0,'飞书 v3 角色业务错误'+(Number.isInteger(v.code)?' / API '+v.code:''));
     if(Object.hasOwn(v,'data')){v=v.data;continue;}
   }
   return v;
 }
 throw new Stop('飞书 v3 角色响应嵌套过深');
}

export function planFingerprint(plan){
 // Hash the intended Feishu data, not GitHub timestamps or webhook payloads.
 const sorted = rows => [...rows].sort(([a],[b])=>a<b?-1:a>b?1:0);
 return createHash('sha256').update(JSON.stringify([2,plan.tableName,plan.indexFields,plan.progress,
   sorted(plan.expected),sorted(plan.discussions)])).digest('hex');
}
const checkpointForTable=(checkpoint,table,rfc=null)=>createHash('sha256').update(checkpoint+':'+table+':'+(rfc??'')).digest('hex');
const MAX_CHECKPOINT_AGE_MS=26*60*60*1000;
export async function matchedCheckpoint(api,cfg,plan,checkpoint){
 // The field need not exist yet. Any uncertainty falls back to full readback.
 const names=[K,PARENT,CHILD,SW,CHECKPOINT];
 async function lookup({includeRfc}){
   const rows=await api.rows(cfg.index,includeRfc?[...names,RFC_LINK]:names).catch(()=>null);
   if(!rows)return false;
   const matches=rows.filter(r=>str(r.fields?.[K])===plan.indexFields[K]||
     str(r.fields?.[PARENT])===plan.indexFields[PARENT]);
   if(matches.length!==1)return false;
   const r=matches[0];
   if(!RECORD.test(r.record_id??'') || str(r.fields[K])!==plan.indexFields[K] ||
     str(r.fields[PARENT])!==plan.indexFields[PARENT] || r.fields[SW]===true)return false;
   let table,rfc;
   try{table=binding(url(r.fields[CHILD]),cfg);rfc=binding(url(r.fields[RFC_LINK]),cfg);}catch{return false;}
   if(!table || rfc===table || plan.discussions.size && !rfc)return false;
   const [fingerprint,stamp,extra]=str(r.fields[CHECKPOINT]).split(':');
   const age=Date.now()-Number(stamp);
   return extra===undefined && /^\d{13}$/.test(stamp??'') && age>=0 && age<MAX_CHECKPOINT_AGE_MS &&
     fingerprint===checkpointForTable(checkpoint,table,rfc);
 }
 if(!plan.discussions.size && await lookup({includeRfc:false}))return true;
 return lookup({includeRfc:true});
}

export async function reconcile(api,cfg,plan,{apply=false,log=()=>{},checkpoint=null}={}){
 const indexSchema=schema(await api.fields(cfg.index),INDEX);
 const optional=Object.entries(METADATA).filter(([k,t])=>{
   check(!indexSchema.has(k)||indexSchema.get(k).type===t,'飞书项目索引字段类型不符');
   return indexSchema.has(k);
 });
 check(!indexSchema.has(RFC_LINK)||indexSchema.get(RFC_LINK).type===15,'RFC 索引字段类型不符');
 const available=Object.keys(INDEX).concat(optional.map(([k])=>k),indexSchema.has(RFC_LINK)?[RFC_LINK]:[],
   Object.keys(plan.progress).filter(k=>indexSchema.get(k)?.type===(typeof plan.progress[k]==='number'?2:1)));
 const all=await api.rows(cfg.index,available);
 const targets=all.filter(r=>str(r.fields?.[K])===plan.indexFields[K]);
 check(targets.length<=1,'项目索引重复，未写入');
 const target=targets[0];
 check(!target || RECORD.test(target.record_id)&&str(target.fields[PARENT])===plan.indexFields[PARENT]&&
   target.fields[SW]!==true,'目标索引与旧同步冲突，未写入');
 check(!all.some(r=>r!==target && str(r.fields?.[PARENT])===plan.indexFields[PARENT]),'同一父 Issue 已被其他批次占用');
 const catalog=await api.tables();
 const tables=catalog.filter(t=>[plan.tableName,plan.legacyTableName].includes(t.name));
 const rfcTables=catalog.filter(t=>[plan.rfcTableName,plan.legacyRfcTableName].includes(t.name));
 check(rfcTables.length<=1,'RFC 分表重复，未写入');
 let rfcTable=rfcTables[0]?.table_id;
 const rfcBound=binding(url(target?.fields[RFC_LINK]),cfg);
 check(!rfcBound||rfcBound===rfcTable,'RFC 索引指向其他分表，未写入');
 if(rfcTable)check(TABLE.test(rfcTable)&&rfcTable!==cfg.index &&
   !all.some(r=>url(r.fields?.[CHILD]).includes('table='+rfcTable)||
      r!==target&&url(r.fields?.[RFC_LINK]).includes('table='+rfcTable)),
   'RFC 分表绑定冲突，未写入');
 const inspectRfc=async id=>{
   schema(await api.fields(id),RFC_FIELDS);
   return discussionOps(await api.rows(id,Object.keys(RFC_FIELDS)),plan);
 };
 if(rfcTable)await inspectRfc(rfcTable);
 check(tables.length<=1,'项目分表重复，未写入');
 let table=tables[0]?.table_id;
 const bound=binding(url(target?.fields[CHILD]),cfg);
 check(!table || TABLE.test(table)&&table!==cfg.index,'目标分表标识无效');
 check(!bound||bound===table,'索引指向其他分表，未写入');
 if(table)check(!all.some(r=>r!==target&&url(r.fields?.[CHILD]).includes('table='+table)), '目标分表已绑定另一批次');
 const existing = table ? await readTable(api,table) : [];
 taskOps(existing,plan);
 const actualName=tables[0]?.name, actualRfcName=rfcTables[0]?.name;
 let roles=await readSystemRoles(api);
 if(table)for(const role of roles)rolePatch(role,actualName);
 if(rfcTable)for(const role of roles)rolePatch(role,actualRfcName);
 if(!apply){
   log(table&&roles.every(r=>rolePatch(r,actualName)===null)?'编辑者和阅读者的分表只读配置均已回读。':'已核对编辑者和阅读者；正式运行时需配置项目分表只读。');
   return {write:false};
 }
 // Invalidate before any target write, including a scheduled repair. Without
 // this, a failed partial A→B followed by B→A could skip the repair.
 if(checkpoint){
   if(!indexSchema.has(CHECKPOINT))await api.createField(cfg.index,field(CHECKPOINT,1));
   else if(indexSchema.get(CHECKPOINT).type!==1)throw new Stop('飞书同步指纹字段类型不符，未写入');
   if(target){
     const prior=(await api.rows(cfg.index,[CHECKPOINT])).find(r=>r.record_id===target.record_id);
     check(prior,'写入前找不到同步索引；未修改分表');
     if(str(prior.fields?.[CHECKPOINT])){
       await api.update(cfg.index,target.record_id,{[CHECKPOINT]:null});
       const cleared=(await api.rows(cfg.index,[CHECKPOINT])).find(r=>r.record_id===target.record_id);
       check(cleared&&!str(cleared.fields?.[CHECKPOINT]),'飞书未确认清除旧指纹；未修改分表');
     }
   }
 }
 // Preserve the bound table ID and confirm original read-only rules after rename.
 async function renameExisting(id,oldName,newName){
   if(!id||oldName===newName)return;
   const before=await api.tables();
   check(before.filter(t=>t.name===oldName || t.name===newName).length===1 &&
     before.some(t=>t.table_id===id && t.name===oldName),'改名前发现分表绑定冲突');
   const prior=await readSystemRoles(api);
   for(const role of prior)rolePatch(role,oldName);
   await api.renameTable(id,newName);
   const after=await api.tables();
   check(after.filter(t=>t.name===oldName || t.name===newName).length===1 &&
     after.some(t=>t.table_id===id && t.name===newName),'飞书未确认原分表重命名');
   const latest=await readSystemRoles(api);
   check(latest.every((r,i)=>{
     const p=prior[i];
     const other=x=>withoutTarget(withoutTarget(x,oldName),newName);
     return isDeepStrictEqual(other(p),other(r)) &&
       (rolePatch(p,oldName)!==null || rolePatch(r,newName)===null);
   }),'分表改名后原有只读权限未确认；停止写入');
 }
 await renameExisting(table,actualName,plan.tableName);
 await renameExisting(rfcTable,actualRfcName,plan.rfcTableName);
 if((table&&actualName!==plan.tableName)||(rfcTable&&actualRfcName!==plan.rfcTableName))
   roles=await readSystemRoles(api);
 const newTable=!table;
 if(!table){
   table=await api.createTable(plan.tableName,Object.entries({...ROW,...STATE_COLUMNS}).map(([k,t])=>field(k,t)));
   check(TABLE.test(table??'')&&table!==cfg.index,'飞书未确认新分表；请先重跑预检');
   check((await readTable(api,table)).length===0,'新分表非空，不覆盖已有记录');
 }
 const taskSchema=schema(await api.fields(table),ROW);
 for(const [k,t] of Object.entries(STATE_COLUMNS))if(!taskSchema.has(k))await api.createField(table,field(k,t));
 const ops=taskOps(await readTable(api,table,{requireStateColumns:true}),plan);
 for(const fields of ops.create)await api.create(table,fields);
 for(const [id,fields] of ops.update)await api.update(table,id,fields);
 const verified=taskOps(await readTable(api,table,{requireStateColumns:true}),plan);
 check(!verified.create.length&&!verified.update.length,'飞书任务回读与计划不符；未更新索引');
 const confirmed=(await api.tables()).filter(t=>t.name===plan.tableName);
 check(confirmed.length===1 && confirmed[0].table_id===table,'飞书目标分表名或绑定已变化；不修改角色');
 await ensureSystemRoles(api,roles,plan.tableName,{newTable});
 if(rfcTable || plan.discussions.size){
   const rfcRoles=await readSystemRoles(api);
   const newRfc=!rfcTable;
   if(newRfc){
     rfcTable=await api.createTable(plan.rfcTableName,
       Object.entries(RFC_FIELDS).map(([k,t])=>field(k,t)),'讨论 / RFC');
     check(TABLE.test(rfcTable??'') && rfcTable!==cfg.index && rfcTable!==table,
       '飞书未确认新 RFC 分表；请先重跑预检');
     check((await api.rows(rfcTable,Object.keys(RFC_FIELDS))).length===0,'新 RFC 分表非空，不覆盖已有记录');
   }
   const rfcOps=await inspectRfc(rfcTable);
   for(const fields of rfcOps.create)await api.create(rfcTable,fields);
   for(const [id,fields] of rfcOps.update)await api.update(rfcTable,id,fields);
   const readback=await inspectRfc(rfcTable);
   check(!readback.create.length&&!readback.update.length,'飞书 RFC 回读与计划不符；未更新索引');
   const current=(await api.tables()).filter(t=>t.name===plan.rfcTableName);
   check(current.length===1 && current[0].table_id===rfcTable,'飞书 RFC 分表绑定已变化；不修改角色');
   await ensureSystemRoles(api,rfcRoles,plan.rfcTableName,{newTable:newRfc});
   if(!indexSchema.has(RFC_LINK))await api.createField(cfg.index,field(RFC_LINK,15));
 }
 for(const [k,t] of Object.entries(METADATA))if(!indexSchema.has(k))await api.createField(cfg.index,field(k,t));
 const desired={...plan.indexFields,[CHILD]:link('打开项目任务表','https://'+cfg.host+'/base/'+cfg.base+'?table='+table)};
 for(const k of Object.keys(plan.progress))if(available.includes(k))desired[k]=plan.progress[k];
 if(rfcTable)desired[RFC_LINK]=link('打开讨论 / RFC','https://'+cfg.host+'/base/'+cfg.base+'?table='+rfcTable);
 if(checkpoint)desired[CHECKPOINT]=checkpointForTable(checkpoint,table,rfcTable??null)+':'+Date.now();
 const patch=target?changed(target.fields,desired):desired;
 if(Object.keys(patch).length){
   if(target)await api.update(cfg.index,target.record_id,patch);
   else await api.create(cfg.index,desired);
 }
 const confirmation=(await api.rows(cfg.index,Object.keys(desired))).filter(r=>str(r.fields?.[K])===plan.indexFields[K]);
 check(confirmation.length===1&&!Object.keys(changed(confirmation[0].fields,desired)).length,'飞书索引回读不匹配');
 return {write:true};
}

async function readTable(api,table,{requireStateColumns=false}={}){
 const fields=schema(await api.fields(table),ROW);
 const names=Object.keys(ROW);
 for(const [k,t] of Object.entries(STATE_COLUMNS)){
   check(fields.has(k)?fields.get(k).type===t:!requireStateColumns,'项目分表状态字段缺失或类型不符');
   if(fields.has(k))names.push(k);
 }
 return api.rows(table,names);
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
function discussionOps(rows,plan){
 const remaining=new Map(plan.discussions),seen=new Set(),ids=new Set(),update=[];
 for(const r of rows){
   const key=str(r.fields?.[RFC_KEY]), actualUrl=url(r.fields?.['GitHub Issue']);
   check(RECORD.test(r.record_id??'')&&!ids.has(r.record_id)&&/^#[1-9]\d*$/.test(key)&&!seen.has(key) &&
     (actualUrl ? actualUrl.toLowerCase()===('https://github.com/'+REPO+'/issues/'+key.slice(1)).toLowerCase()
       : str(r.fields[RFC_STATUS])==='已移出'),
     'RFC 分表存在异常或重复记录；不删除或覆盖');
   ids.add(r.record_id);seen.add(key);
   const desired=remaining.get(key)??{[RFC_TITLE]:'已移出 '+key,[RFC_KEY]:key,'GitHub Issue':null,
     [RFC_STATUS]:'已移出','负责人':null,'Project 状态':null};
   const patch=changed(r.fields,desired);
   if(Object.keys(patch).length)update.push([r.record_id,patch]);
   remaining.delete(key);
 }
 return {create:[...remaining.values()],update};
}
export function feishu(cfg,fetcher=fetch){
 check(/^[A-Za-z0-9]{12,}$/.test(cfg.base??'')&&TABLE.test(cfg.index??'')&&
   /^cli_[A-Za-z0-9]+$/.test(cfg.appId??'')&&cfg.appSecret&&/^([a-z0-9-]+\.)*feishu\.cn$/i.test(cfg.host??''),
   '飞书配置不完整');
 const root='https://open.feishu.cn/open-apis';
 const path='/bitable/v1/apps/'+cfg.base+'/tables';
 const rolePath='/base/v3/bases/'+cfg.base+'/roles';
 let token;
 async function call(resource,label,method='GET',body){
   const res=await fetcher(root+resource,{method,headers:{
     Accept:'application/json','Content-Type':'application/json; charset=utf-8',
     ...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body),
     redirect:'error',signal:AbortSignal.timeout(15000)}).catch(()=>null);
   check(res,label+'请求失败或超时');
   const d=await res.json().catch(()=>null);
   const knownScopes=new Set(['base:table:read','base:table:create','base:table:update','base:field:read','base:field:create','base:record:retrieve','base:record:create','base:record:update','base:record:read','base:role:read','base:role:update','bitable:app','bitable:app:readonly']);
   const violations=d?.error?.permission_violations;
   const scopes=d?.code===99991672&&Array.isArray(violations)
     ? [...new Set(violations.filter(v=>v?.type==='action_scope_required'&&knownScopes.has(v.subject)).map(v=>v.subject))].sort() : [];
   check(res.ok&&d?.code===0,label+'失败；HTTP '+res.status+(Number.isInteger(d?.code)?' / API '+d.code:'')+
     (scopes.length?'；飞书列出的权限选项：'+scopes.join('、'):''));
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
   async roles(){
     const d=await call(rolePath,'飞书列出 v3 角色');
     const data=unwrapRoleV3(d.data);
     const items=data?.base_roles;
     check(Array.isArray(items)&&data.total===items.length&&!data.has_more,'飞书 v3 角色列表结构不完整');
     const roles=items.map(unwrapRoleV3);
     check(roles.every(r=>obj(r)&&typeof r.role_id==='string'),'飞书 v3 角色条目结构不完整');
     return roles;
   },
   async role(id){
     check(typeof id==='string'&&ROLE.test(id),'飞书系统角色标识无效');
     const d=await call(rolePath+'/'+encodeURIComponent(id),'飞书读取 v3 角色');
     const data=unwrapRoleV3(d.data);
     return data?.role??data?.role_config??data;
   },
   async updateRole(id,patch){
     check(typeof id==='string'&&ROLE.test(id)&&SYSTEM_ROLES.includes(patch.role_type),'飞书系统角色标识无效');
     const d=await call(rolePath+'/'+encodeURIComponent(id),'飞书更新项目分表只读权限','PUT',patch);
     unwrapRoleV3(d.data);
   },
   fields: t=>list(path+'/'+t+'/fields','飞书读取字段'),
   rows: (t,names)=>list(path+'/'+t+'/records/search','飞书读取记录',{field_names:names,automatic_fields:false}),
   async createField(t,f){await call(path+'/'+t+'/fields','飞书新增项目字段','POST',f);},
   async createTable(name,fields,view='任务明细'){
     const {data}=await call(path,'飞书新增项目分表','POST',{table:{name,default_view_name:view,fields}});
     return data?.table_id;
   },
   async renameTable(t,name){await call(path+'/'+t,'飞书重命名项目分表','PATCH',{name});},
   create:(t,f)=>record(t,'飞书新增记录','POST',f),
   update:(t,id,f)=>record(t,'飞书更新记录','PUT',f,id),
 };
}

export function verifyAutoScope(automatic,projectNumber,parentNumber){
 check(!automatic || (projectNumber==='6' && parentNumber===2435),
   '自动同步只允许 Project #6 和父 Issue #2435；未写入');
}

export async function run(env=process.env,log=console.log){
 const automatic=env.PROJECTS_AUTO_SYNC==='true';
 const expectedProject=automatic?'6':env.GH_EXPECTED_PROJECT;
 check(/^[1-9]\d*$/.test(expectedProject??''),'必须指定一个 Project 编号');
 const apply=env.PROJECTS_SYNC_APPLY==='true', approvedPrivate=env.PROJECTS_PRIVATE_AUDIENCE_CONFIRMED==='true';
 const cfg={base:env.FEISHU_BASE_TOKEN,index:env.FEISHU_INDEX_TABLE_ID,host:env.FEISHU_BASE_HOST,
   appId:env.FEISHU_APP_ID,appSecret:env.FEISHU_APP_SECRET,githubToken:env.GH_PROJECTS_READ_TOKEN};
 const sources=await snapshot(githubGraphql(cfg.githubToken),{expectedProject})
   .catch(()=>{throw new Stop('GitHub 项目快照读取失败；未写入');});
 check(sources.length===1,'找不到唯一 Project；未写入');
 const s=sources[0], parent=projectRoot(s);
 verifyAutoScope(automatic,expectedProject,parent.number);
 const nativeChildren=await makeAPI(cfg).children(REPO,parent.number)
   .catch(()=>{throw new Stop('GitHub 原生子 Issue 无法核对；未写入');});
 const p=projectPlan(s,nativeChildren,{apply,approvedPrivate});
 const api=feishu(cfg);
 await api.auth();
 const checkpoint=apply?planFingerprint(p):null;
 if(automatic && env.PROJECTS_SKIP_UNCHANGED==='true' && checkpoint && await matchedCheckpoint(api,cfg,p,checkpoint)){
   log('GitHub 同步字段未变化：已核对上次成功的索引指纹，跳过分表和权限读写。');
   return;
 }
 await reconcile(api,cfg,p,{apply,log,checkpoint});
 log(apply?'项目分表、编辑者与阅读者只读权限和索引已回读确认。':'项目分表、系统角色读取和索引预检通过；未写入。');
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
 await run().catch(e=>{console.error(e instanceof Stop?e.message:'项目同步内部错误；停止，先重新预检');process.exitCode=1;});
