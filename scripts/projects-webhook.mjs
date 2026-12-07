// The relay forwards a wake-up only. Workdata re-reads GitHub and verifies the
// complete roster before writing. It must not receive Feishu credentials.
const ORG = 'auto-mas-project';
const SOURCE = 'auto-mas-project/auto-mas';
const API = 'https://api.github.com';
const TARGET = '/repos/AUTO-MAS-Project/AUTO-MAS-Workdata/dispatches';
const PARENT = 2435;
const PROJECT_ACTIONS = new Set(['archived','converted','created','deleted','edited','reordered','restored']);
const ISSUE_ACTIONS = new Set(['assigned','unassigned','closed','reopened','edited']);
const MAX = 1024 * 1024;
const goodNumber = x => Number.isSafeInteger(x) && x > 0;
const eqName = (a,b) => typeof a==='string' && a.toLowerCase()===b;
const headers = {'Accept':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'AUTO-MAS-Workdata'};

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

export async function receive(request,env,fetcher=fetch){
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
     if(!eqName(body.repository?.full_name,SOURCE)||body.repository?.private!==false||
        !ISSUE_ACTIONS.has(action)||!goodNumber(body.issue?.number)||body.issue?.pull_request)return status(204);
     if(body.issue.number!==PARENT){
       const url=API+'/repos/AUTO-MAS-Project/AUTO-MAS/issues/'+body.issue.number+'/parent';
       // Public read only. The Workdata dispatch credential never leaves its target call.
       const res=await fetcher(url,{headers,redirect:'error',signal:AbortSignal.timeout(3500)});
       if(res.status===404)return status(204);
       if(!res.ok)return status(502);
       const parent=await res.json();
       if(parent?.number!==PARENT||parent?.html_url!=='https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/2435')return status(204);
     }
   }else return status(204);
   if(typeof env.GITHUB_DISPATCH_TOKEN!=='string'||!env.GITHUB_DISPATCH_TOKEN.trim())return status(503);
   const dispatch=await fetcher(API+TARGET,{
     method:'POST',headers:{...headers,'Authorization':'Bearer '+env.GITHUB_DISPATCH_TOKEN,'Content-Type':'application/json'},
     body:JSON.stringify({event_type:'workdata_project_changed',client_payload:{project_number:6}}),
     redirect:'error',signal:AbortSignal.timeout(3500)
   });
   return status(dispatch.status===204?202:502);
 }catch{return status(502);}
}
export default {fetch(request,env){return receive(request,env);}};
