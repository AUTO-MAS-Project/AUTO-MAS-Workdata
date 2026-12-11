import { pathToFileURL } from 'node:url';
import { makeAPI } from './sync.mjs';

const API='https://api.github.com/graphql';
const ORG='AUTO-MAS-Project';
const PAGE='pageInfo{hasNextPage endCursor}';
const REPO='repository{nameWithOwner isPrivate}';
const PR='id url number state '+REPO;
const FIND=`query($org:String!,$after:String){organization(login:$org){login projectsV2(first:30,after:$after){nodes{id number title url closed public} ${PAGE}}}}`;
const TARGET=`query($org:String!,$number:Int!){organization(login:$org){login projectV2(number:$number){id number title url closed public}}}`;
const CARDS=`query($id:ID!,$after:String){node(id:$id){... on ProjectV2{id items(first:40,after:$after){nodes{id type isArchived boardStatus:fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}} content{__typename ... on Issue{id} ... on PullRequest{${PR}} ... on DraftIssue{id}}} ${PAGE}}}}}`;
const ISSUE=`query($id:ID!){node(id:$id){... on Issue{id number url title state stateReason ${REPO} parent{id}
assignees(first:20){nodes{login} ${PAGE}}
labels(first:20){nodes{name} ${PAGE}}
blockedBy(first:20){nodes{id url ${REPO}} ${PAGE}}
closedByPullRequestsReferences(first:20,includeClosedPrs:true){nodes{${PR}} ${PAGE}}
}}}`;
const DETAILS={
 assignees:'login',
 labels:'name',
 blockedBy:'id url '+REPO,
 closedByPullRequestsReferences:PR,
};
function cleanError(err) {
  return err instanceof SourceError ? err.message : '预检内部错误；未写入';
}
class SourceError extends Error {}
function check(ok,message){if(!ok)throw new SourceError(message);}
export async function collectPages(read, seed=null){
  const out=[],cursors=new Set();let cursor=null;
  for(let page=0;page<50;page++){
    const c=page===0&&seed?seed:await read(cursor);
    check(Array.isArray(c?.nodes)&&c.nodes.every(Boolean)&&typeof c.pageInfo?.hasNextPage==='boolean','GitHub 分页响应不完整');
    out.push(...c.nodes);
    if(!c.pageInfo.hasNextPage)return out;
    cursor=c.pageInfo.endCursor;
    check(typeof cursor==='string'&&cursor&&!cursors.has(cursor),'GitHub 分页游标不完整或重复');
    cursors.add(cursor);
  }
  throw new SourceError('GitHub 未完整分页，未接受快照');
}
function unique(list,key){
 const seen=new Set();
 for(const x of list){
  const id=key(x);
  check(typeof id==='string'&&id&&!seen.has(id),'GitHub 返回无效或重复标识');
  seen.add(id);
 }
 return list;
}
export function completion(issue){
 if(issue.state==='OPEN')return 'open';
 check(issue.state==='CLOSED','GitHub Issue 状态未知');
 if(issue.stateReason==='COMPLETED')return 'completed';
 if(['NOT_PLANNED','DUPLICATE'].includes(issue.stateReason))return 'cancelled';
 return 'closed-unknown';
}
export const hasRfcLabel = issue => issue.labels?.some(label => label?.name === 'RFC') === true;
// A discussion subtree is rooted at a board Issue with no native parent
// and an explicit RFC label, never a lookalike title or a labeled formal task.
export function discussionMembership(issues){
 const byId=new Map(issues.map(i=>[i.id,i]));
 return card=>{
   const seen=new Set();
   for(let current=card;current;current=byId.get(current.parent?.id)){
     if(current.parent==null&&hasRfcLabel(current))return true;
     if(seen.has(current.id))break;
     seen.add(current.id);
   }
   return false;
 };
}
export function planGraph(issues){
 const byId=new Map(unique(issues,x=>x.id).map(x=>[x.id,x]));
 const parents=new Set(issues.map(x=>x.parent?.id).filter(x=>byId.has(x)));
 const tasks=issues.filter(x=>!parents.has(x.id));
 const inDiscussion=discussionMembership(issues);
 const graphTasks=tasks.filter(x=>!inDiscussion(x));
 const taskIds=new Set(graphTasks.map(x=>x.id)), visiting=new Set(), visited=new Set();
 const edges=[], external=[];
 for(const x of graphTasks)for(const y of x.blockedBy){
   (taskIds.has(y.id)?edges:external).push([y.id,x.id]);
 }
 function visit(id){
   if(visited.has(id))return;
   check(!visiting.has(id),'项目任务前置存在循环，未接受快照');
   visiting.add(id);
   for(const dep of byId.get(id).blockedBy)if(taskIds.has(dep.id))visit(dep.id);
   visiting.delete(id);visited.add(id);
 }
 for(const id of taskIds)visit(id);
 return {tasks,summaryIssues:issues.filter(x=>parents.has(x.id)),edges,external};
}
export function githubGraphql(token,fetcher=fetch){
 check(typeof token==='string'&&token.trim(),'缺少 GH_PROJECTS_READ_TOKEN；仓库 GITHUB_TOKEN 不能替代组织 Projects 权限');
 return async(query,variables)=>{
   const response=await fetcher(API,{method:'POST',redirect:'error',headers:{
     Authorization:'Bearer '+token,Accept:'application/json','Content-Type':'application/json',
   },body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(15000)})
     .catch(()=>{throw new SourceError('GitHub GraphQL 请求失败或超时');});
   check(response.ok,'GitHub GraphQL HTTP '+response.status);
   const payload=await response.json().catch(()=>null);
   check(payload?.data&&!(payload.errors?.length),'GitHub GraphQL 未返回完整数据，请检查 Projects 只读权限、组织授权及 API 兼容性');
   return payload.data;
 };
}
export async function snapshot(query,{expectedProject}={}){
 let projects;
 if(expectedProject!==undefined&&expectedProject!==''){
   const number=Number(expectedProject);
   check(typeof expectedProject==='string'&&/^[1-9][0-9]*$/.test(expectedProject)&&number<=2147483647,
     '试点 Project 编号必须为正整数');
   const {organization}=await query(TARGET,{org:ORG,number});
   const target=organization?.projectV2;
   check(organization?.login?.toLowerCase()===ORG.toLowerCase()&&target?.number===number&&target.closed===false,
     '凭据看不到指定的开放项目；未同步。请确认组织审批和项目成员权限');
   projects=unique([target],x=>x.id);
 }else{
   projects=unique(await collectPages(async after=>{
     const d=await query(FIND,{org:ORG,after});
     check(d.organization?.login?.toLowerCase()===ORG.toLowerCase(),'无法读取组织 Projects 列表');
     return d.organization.projectsV2;
   }),x=>x.id);
 }
 const result=[];
 for(const project of projects){
   check(Number.isSafeInteger(project.number)&&project.number>0&&typeof project.public==='boolean'&&typeof project.closed==='boolean','GitHub Project 元数据不完整');
   if(project.closed)continue;
   const cards=unique(await collectPages(async after=>{
     const d=await query(CARDS,{id:project.id,after});
     check(d.node?.id===project.id,'GitHub Project 读取不完整');
     return d.node.items;
   }),x=>x.id).filter(x=>!x.isArchived);
   check(cards.every(x=>x.content&&['Issue','PullRequest','DraftIssue'].includes(x.content.__typename)),'Project 有不可见或不支持的卡片，未接受快照');
   const issues=[];
   for(const card of cards.filter(x=>x.content.__typename==='Issue')){
     const id=card.content.id;
     const x=(await query(ISSUE,{id})).node;
     check(x?.id===id&&x.repository&&typeof x.repository.isPrivate==='boolean','GitHub Issue 读取不完整');
     const values={};
     for(const [field,selection] of Object.entries(DETAILS)){
       check(x[field],'GitHub Issue 关联数据不完整');
       const args=field==='closedByPullRequestsReferences'?',includeClosedPrs:true':'';
       values[field]=unique(await collectPages(async after=>{
         const d=await query(`query($id:ID!,$after:String){node(id:$id){... on Issue{id ${field}(first:40,after:$after${args}){nodes{${selection}} ${PAGE}}}}}`,{id,after});
         check(d.node?.id===id,'GitHub Issue 分页标识不一致');
         return d.node[field];
       },x[field]),v=>field==='assignees'?v.login:field==='labels'?v.name:v.id);
     }
     issues.push({...x,...values,boardStatus:card.boardStatus?.name??null,completion:completion(x)});
   }
   result.push({project,issues,...planGraph(issues),draftCount:cards.filter(c=>c.content.__typename==='DraftIssue').length,standalonePRCount:cards.filter(c=>c.content.__typename==='PullRequest').length});
 }
 return result;
}

export async function runPreview(env=process.env,log=console.log){
 const projects=await snapshot(githubGraphql(env.GH_PROJECTS_READ_TOKEN),{expectedProject:env.GH_EXPECTED_PROJECT});
 check(projects.length>0,'凭据未读到任何开放项目；未同步。请确认凭据能访问目标 Project');
 if(env.FEISHU_CHECK_TARGET==='true'){
   try{
     await makeAPI({base:env.FEISHU_BASE_TOKEN,index:env.FEISHU_INDEX_TABLE_ID,
      host:env.FEISHU_BASE_HOST,appId:env.FEISHU_APP_ID,appSecret:env.FEISHU_APP_SECRET}).index();
   }catch{throw new SourceError('GitHub 读取成功，飞书目标索引读取失败；未写入');}
 }
 // Public Actions logs must not include even counts of private projects or cards.
 log('组织 Projects 分页及任务关系预检通过；仅验证读取，没有飞书写入。');
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
 await runPreview().catch(error=>{console.error(cleanError(error));process.exitCode=1;});
