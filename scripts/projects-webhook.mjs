// The relay forwards a wake-up only. Workdata re-reads GitHub and verifies the
// complete roster before writing. It must not receive Feishu credentials.
const ORG = 'auto-mas-project';
const SOURCE = 'auto-mas-project/auto-mas';
const API = 'https://api.github.com';
const TARGET = '/repos/AUTO-MAS-Project/AUTO-MAS-Workdata/dispatches';
const PARENT = 2435;
const PROJECT_ACTIONS = new Set(['archived','converted','created','deleted','edited','reordered','restored']);
const SUB_ISSUE_ACTIONS = new Set(['parent_issue_added','parent_issue_removed','sub_issue_added','sub_issue_removed']);
const DEPENDENCY_ACTIONS = new Set(['blocked_by_added','blocked_by_removed','blocking_added','blocking_removed']);
const PR_ACTIONS = new Set(['opened','edited','closed','reopened','converted_to_draft','ready_for_review']);
const ISSUE_ACTIONS = new Set(['assigned','unassigned','closed','reopened','edited']);
const MAX = 1024 * 1024;
const goodNumber = x => Number.isSafeInteger(x) && x > 0;
const eqName = (a,b) => typeof a==='string' && a.toLowerCase()===b;
// Workers with older compatibility dates reject redirect:'error' before fetch.
// With manual mode we never follow redirects; only the expected status succeeds.
const headers = {'Accept':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'AUTO-MAS-Workdata'};

const issueUrl = n => 'https://github.com/'+SOURCE+'/issues/'+n;
function publicSourceRepo(repo){
 return eqName(repo?.full_name,SOURCE)&&repo.private===false;
}
function sourceIssue(issue){
 return goodNumber(issue?.number)&&!issue.pull_request&&eqName(issue.html_url,issueUrl(issue.number));
}
async function trackedIssue(number,fetcher){
 if(number===PARENT)return true;
 const res=await fetcher(API+'/repos/AUTO-MAS-Project/AUTO-MAS/issues/'+number+'/parent',
   {headers,redirect:'manual',signal:AbortSignal.timeout(3500)});
 if(res.status===404)return false;
 if(!res.ok){
   console.warn('workdata_parent_http',res.status);
   throw new Error('Parent lookup failed');
 }
 const parent=await res.json();
 return parent?.number===PARENT&&eqName(parent.html_url,issueUrl(PARENT));
}

async function readCapped(request) {
 if(Number(request.headers.get('content-length'))>MAX)return null;
 const reader=request.body?.getReader();
 if(!reader)return new Uint8Array();
 const chunks=[];let size=0;
 for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.length;
   if(size>MAX){await reader.cancel();return null;}
   chunks.push(value);
 }
 const body=new Uint8Array(size);
 let at=0;
 for(const chunk of chunks){body.set(chunk,at);at+=chunk.length;}
 return body;
}

async function verified(raw,signature,secret){
 if(!/^sha256=[0-9a-f]{64}$/.test(signature??''))return false;
 const bytes=Uint8Array.from(signature.slice(7).match(/../g),p=>parseInt(p,16));
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),
   {name:'HMAC',hash:'SHA-256'},false,['verify']);
 return crypto.subtle.verify('HMAC',key,bytes,raw);
}

// Keep the runtime method bound; Workers may reject a detached native fetch.
const runtimeFetch=(input,init)=>globalThis.fetch(input,init);
// Match only to fixed categories. Never log exception messages: runtimes can
// include the Authorization header value in errors raised by Headers/fetch.
function transportKind(error){
 let message=typeof error?.message==='string'?error.message:'';
 if(['AbortError','TimeoutError'].includes(error?.name))return 'timeout';
 if(/illegal invocation|incompatible receiver/i.test(message))return 'receiver';
 if(/redirect/i.test(message))return 'redirect';
 if(/dns|resolve|ENOTFOUND/i.test(message))return 'dns';
 if(/tls|certificate|ssl/i.test(message))return 'tls';
 if(/connection|network|socket|fetch failed|ECONN/i.test(message))return 'network';
 return error?.name==='TypeError'?'type_error':'unknown';
}
export async function receive(request,env,fetcher=runtimeFetch){
 const path=new URL(request.url).pathname;
 const status=code=>new Response(null,{status:code});
 if(path!=='/github/workdata')return status(404);
 if(request.method!=='POST')return status(405);
 if(typeof env.GITHUB_WEBHOOK_SECRET!=='string'||env.GITHUB_WEBHOOK_SECRET.length<32)return status(503);
 try{
   const raw=await readCapped(request);
   if(!raw)return status(413);
   if(!await verified(raw,request.headers.get('x-hub-signature-256'),env.GITHUB_WEBHOOK_SECRET))return status(401);
   const event=request.headers.get('x-github-event');
   if(event==='ping')return status(204);
   let body;
   try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{return status(400);}
   if(!body || typeof body!=='object' || Array.isArray(body))return status(400);
   const action=body.action;
   if(event==='projects_v2_item' || event==='projects_v2'){
     if(!eqName(body.organization?.login,ORG))return status(204);
     if(event==='projects_v2_item'&&!PROJECT_ACTIONS.has(action))return status(204);
     if(event==='projects_v2'&&action!=='edited')return status(204);
     const id=event==='projects_v2_item'?body.projects_v2_item?.project_node_id:body.projects_v2?.node_id;
     if(!/^PVT_[A-Za-z0-9_-]+$/.test(env.GITHUB_PROJECT_NODE_ID??''))return status(503);
     if(id!==env.GITHUB_PROJECT_NODE_ID)return status(204);
   }else if(event==='issues'){
     if(!publicSourceRepo(body.repository)||!ISSUE_ACTIONS.has(action)||!goodNumber(body.issue?.number)||
        body.issue?.pull_request||!await trackedIssue(body.issue.number,fetcher))return status(204);
   }else if(event==='sub_issues'){
     // On removal, the current REST parent has already changed. Use the signed former parent.
     if(!eqName(body.organization?.login,ORG)||!SUB_ISSUE_ACTIONS.has(action)||
        !publicSourceRepo(body.parent_issue_repo)||!sourceIssue(body.parent_issue)||
        !sourceIssue(body.sub_issue)||body.parent_issue.number!==PARENT||
        body.sub_issue.number===PARENT)return status(204);
   }else if(event==='issue_dependencies'){
     if(!eqName(body.organization?.login,ORG)||!DEPENDENCY_ACTIONS.has(action)||
        !sourceIssue(body.blocked_issue)||!sourceIssue(body.blocking_issue)||
        body.blocked_issue.number===body.blocking_issue.number||
        body.blocked_issue.number===PARENT)return status(204);
     // Only the blocked task's in-batch edges can affect the Feishu graph.
     if(!await trackedIssue(body.blocked_issue.number,fetcher))return status(204);
   }else if(event==='pull_request'){
     const p=body.pull_request;
     // An edit can REMOVE a closing link; forward a wake-up even if none remain.
     // The job re-reads only the selected project's GitHub-confirmed PR links.
     if(!publicSourceRepo(body.repository)||!PR_ACTIONS.has(action)||
        !goodNumber(p?.number)||p.number!==body.number||
        !eqName(p.html_url,'https://github.com/'+SOURCE+'/pull/'+p.number))return status(204);
   }else return status(204);
   if(typeof env.GITHUB_DISPATCH_TOKEN!=='string'||!env.GITHUB_DISPATCH_TOKEN.trim())return status(503);
   const token=env.GITHUB_DISPATCH_TOKEN.trim();
   // An embedded newline, pasted "Bearer " prefix, or non-ASCII character
   // cannot be part of a GitHub PAT. Reject without echoing any of it.
   if(!/^[A-Za-z0-9_-]+$/.test(token)){
     console.warn('workdata_dispatch_config','token_format');
     return status(503);
   }
   let dispatchHeaders;
   let signal;
   try{
     dispatchHeaders={...headers,'Authorization':'Bearer '+token,'Content-Type':'application/json'};
     new Headers(dispatchHeaders);
   }catch{
     console.warn('workdata_dispatch_config','headers');
     return status(502);
   }
   try{
     signal=AbortSignal.timeout(3500);
   }catch{
     console.warn('workdata_dispatch_config','timeout_setup');
     return status(502);
   }
   let dispatch;
   try{
     dispatch=await fetcher(API+TARGET,{
       method:'POST',headers:dispatchHeaders,
       body:JSON.stringify({event_type:'workdata_project_changed',client_payload:{project_number:6}}),
       redirect:'manual',signal
     });
   }catch(error){
     console.warn('workdata_dispatch_transport',transportKind(error));
     return status(502);
   }
   if(dispatch.status!==204){
     console.warn('workdata_dispatch_http',dispatch.status);
     return status(502);
   }
   return status(202);
 }catch{return status(502);}
}
export default {fetch(request,env){return receive(request,env);}};
