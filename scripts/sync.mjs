import { pathToFileURL } from 'node:url';

const allowedRepositories = new Set(['auto-mas-project/auto-mas']);
const fields = {enable:'同步 GitHub', binding:'打开子 Issue 表', parent:'父 Issue',
  task:'子任务', url:'GitHub Issue（示例）', owner:'负责人', status:'状态'};
const statuses=['待认领','已认领','已完成'];
const tableId=/^tbl[A-Za-z0-9]{5,}$/;
const recordId=/^rec[A-Za-z0-9]{3,}$/;
const text=v=>v==null?'':typeof v==='string'?v:Array.isArray(v)?v.map(text).join(''):
  typeof v.text==='string'?v.text:(()=>{throw new Error('字段不是文本');})();
const href=v=>typeof v==='string'?v:Array.isArray(v)&&v.length===1?href(v[0]):v?.link??v?.url;
const number=v=>{const m=text(v).trim().match(/^#([1-9]\d*)(?=$|[\s·：:])/);const n=Number(m?.[1]);return Number.isSafeInteger(n)?n:0;};
const issueUrl=v=>{
  const m=String(v??'').match(/^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)\/?$/);
  const n=Number(m?.[2]), repo=m?.[1].toLowerCase();
  if(!m||!Number.isSafeInteger(n)||!allowedRepositories.has(repo)) throw new Error('Issue 链接不在已批准仓库，或格式无效');
  return {repo,n,key:repo+'#'+n};
};

export function batches(rows,{base,index,host}) {
  const claimed=new Set(), parents=new Set(), targets=[];
  for(const row of rows){
    const f=row.fields;
    if(f?.[fields.enable]!==true) continue;
    const parent=number(f[fields.parent]);
    let u;try{u=new URL(href(f[fields.binding]));}catch{throw new Error('启用的父任务缺少有效的分表链接');}
    const table=u.searchParams.get('table');
    if(u.origin!=='https://'+host || u.username || u.password ||
       u.pathname!=='/base/'+base || u.searchParams.getAll('table').length!==1 ||
       !tableId.test(table??'') || table===index) throw new Error('分表链接必须指向当前 Base 内独立子表');
    if(!parent||claimed.has(table)||parents.has(parent)) throw new Error('父 Issue 或分表重复，停止写入');
    claimed.add(table);parents.add(parent);targets.push({parent,table});
  }
  return targets;
}

export function records(rows,parent){
  const found=new Map(), ids=new Set();
  for(const row of rows){
    const f=row.fields??{}, id=row.record_id;
    if(!recordId.test(id??'')||ids.has(id)||number(f[fields.parent])!==parent)
      throw new Error('子表记录有重复、空值或串批');
    ids.add(id);
    const target=issueUrl(href(f[fields.url]));
    if(target.n!==number(f[fields.task])||found.has(target.key)) throw new Error('Issue 跳转和任务编号不符，或同一 Issue 重复');
    found.set(target.key,{...target,id,owner:text(f[fields.owner]),status:text(f[fields.status])});
  }
  return [...found.values()];
}

export function plan(issue,row){
  const got=issueUrl(issue?.html_url);
  if(got.key!==row.key||issue.number!==row.n||issue.pull_request||!Array.isArray(issue.assignees)||
     !['open','closed'].includes(issue.state)) throw new Error('GitHub 返回的条目不是期望的 Issue');
  const logins=new Map();
  for(const a of issue.assignees){
    if(!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(a?.login??'')) throw new Error('GitHub 用户名无效');
    logins.set(a.login.toLowerCase(),a.login);
  }
  const owner=[...logins].sort(([a],[b])=>a.localeCompare(b,'en')).map(([,s])=>'@'+s).join('、');
  const completed=issue.state==='closed'&&issue.state_reason==='completed';
  const status=completed?'已完成':owner?'已认领':'待认领';
  return {patch:{...(owner!==row.owner?{[fields.owner]:owner||null}:{}),...(status!==row.status?{[fields.status]:status}:{})},
    closedWithoutCompletion:issue.state==='closed'&&!completed};
}

async function request(fetcher,url,{method='GET',token,body,github=false,stage}={}){
  const headers={Accept:github?'application/vnd.github+json':'application/json'};
  if(github)headers['X-GitHub-Api-Version']='2022-11-28';
  if(token)headers.Authorization='Bearer '+token;
  if(body)headers['Content-Type']='application/json; charset=utf-8';
  const label=github?'GitHub':stage?'飞书（'+stage+'）':'飞书';
  const response=await fetcher(url,{method,headers,body:body&&JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(12000)}).catch(()=>{throw new Error(label+' 请求失败或超时');});
  if(!response.ok){
    const detail=await response.json().catch(()=>null);
    throw new Error(label+' HTTP '+response.status+(!github&&Number.isSafeInteger(detail?.code)?' / API '+detail.code:''));
  }
  const d=await response.json().catch(()=>{throw new Error(label+' 响应不是 JSON');});
  if(!github&&d?.code!==0)throw new Error(label+' API 错误 '+(Number.isSafeInteger(d?.code)?d.code:'未知'));
  return d;
}

export function makeAPI(config,fetcher=fetch){
  const {base,index,appId,appSecret,githubToken,host}=config;
  if(!/^[A-Za-z0-9]{12,}$/.test(base??'')||!tableId.test(index??'')||
     !/^cli_[a-z0-9]+$/i.test(appId??'')||!appSecret||!/^([a-z0-9-]+[.])*feishu[.]cn$/i.test(host??''))throw new Error('请配置飞书应用凭证、Base 域名及两个表标识');
  const workspace='https://open.feishu.cn/open-apis/bitable/v1/apps/'+base+'/tables/';
  let token;
  const get=(url,options)=>request(fetcher,url,options);
  const fe=(table,path,options)=>get(workspace+table+path,{...options,token,stage:(table===index?'父索引':'子分表')+(path.startsWith('/fields')?'字段':options?.method==='PUT'?'写入':'记录')});
  async function items(table,path,body){
    const out=[],seen=new Set();let next;
    do{
      const query=new URLSearchParams({page_size:'100'});
      if(next)query.set('page_token',next);
      const {data}=await fe(table,path+'?'+query,{method:body?'POST':'GET',body});
      if(!data||typeof data.has_more!=='boolean'||(data.items!=null&&!Array.isArray(data.items)))throw new Error('飞书分页响应不完整');
      out.push(...(data.items??[]));
      next=data.has_more?data.page_token:undefined;
      if(data.has_more&&(!next||seen.has(next)||seen.size>=19))throw new Error('飞书分页未完整读取');
      if(next)seen.add(next);
    }while(next);
    return out;
  }
  async function rows(table,expected){
    const schema=new Map((await items(table,'/fields')).map(f=>[f.field_name,f]));
    for(const [name,type] of Object.entries(expected))if(!schema.has(name)||(type&&schema.get(name).type!==type))
      throw new Error('飞书缺少字段或字段类型不符：'+name);
    if(expected[fields.status]&&!statuses.every(s=>schema.get(fields.status)?.property?.options?.some(x=>x.name===s)))
      throw new Error('子表状态选项不全');
    return items(table,'/records/search',{field_names:Object.keys(expected),automatic_fields:false});
  }
  return {
    async index(){
      const d=await get('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',{
        method:'POST',stage:'应用鉴权',body:{app_id:appId,app_secret:appSecret}});
      if(typeof d.tenant_access_token!=='string'||!d.tenant_access_token)throw new Error('飞书未返回应用凭证');
      token=d.tenant_access_token;
      return rows(index,{[fields.parent]:1,[fields.binding]:15,[fields.enable]:7});
    },
    rows: table=>rows(table,{[fields.parent]:1,[fields.task]:1,[fields.url]:15,[fields.owner]:1,[fields.status]:3}),
    async children(repo,parent){
      const out=[];
      for(let page=1;page<=10;page++){
        const d=await get('https://api.github.com/repos/'+repo+'/issues/'+parent+'/sub_issues?per_page=100&page='+page,
          {token:githubToken,github:true});
        if(!Array.isArray(d))throw new Error('GitHub 子 Issue 响应不完整');
        out.push(...d);
        if(d.length<100)return out;
      }
      throw new Error('GitHub 子 Issue 数量超出本轮上限，未写入');
    },
    async update(table,id,patch){
      const {data}=await fe(table,'/records/'+id,{method:'PUT',body:{fields:patch}});
      if(data?.record?.record_id!==id)throw new Error('飞书未确认目标记录，需重新对账');
    }
  };
}

export async function sync(api,config,{apply=false,log=console.log}={}){
  const enrolled=batches(await api.index(),config), pending=[], globally=new Set();
  let total=0;
  if(!enrolled.length)throw new Error('没有批次勾选「同步 GitHub」，未写入');
  for(const batch of enrolled){
    const children=records(await api.rows(batch.table),batch.parent);
    if(!children.length)throw new Error('已启用分表没有可读取的记录，无法确认批次完整性；整轮未写入');
    const repos=new Set(children.map(c=>c.repo));
    if(repos.size!==1)throw new Error('同一个批次必须来自同一个经批准的仓库');
    const native=await api.children(children[0].repo,batch.parent);
    const direct=new Map();
    for(const issue of native){
      const target=issueUrl(issue?.html_url);
      if(issue.number!==target.n||issue.pull_request||direct.has(target.key))
        throw new Error('GitHub 原生子 Issue 列表存在重复或无效记录；整轮未写入');
      direct.set(target.key,issue);
    }
    for(const row of children){
      if(globally.has(row.key))throw new Error('同一 Issue 出现在两个已启用的批次');
      globally.add(row.key);total++;
      if(!direct.has(row.key))throw new Error('存在一条记录不属于所绑定的 GitHub 原生子 Issue');
      const p=plan(direct.get(row.key),row);
      if(p.closedWithoutCompletion)log('有 Issue 关闭原因不是完成，不计入已完成');
      if(Object.keys(p.patch).length)pending.push({table:batch.table,...row,patch:p.patch});
    }
    if(children.length!==direct.size)throw new Error('飞书分表遗漏 GitHub 原生子 Issue：飞书 '+children.length+' 行，GitHub '+direct.size+' 项；整轮未写入');
  }
  for(const change of pending){
    if(apply)await api.update(change.table,change.id,change.patch);
  }
  const result={batches:enrolled.length,records:total,changes:pending.length};
  log((apply?'已完成写入':'只读预检完成')+'：'+enrolled.length+' 批，'+total+' 行，'+pending.length+' 行差异');
  return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    if(process.argv.slice(2).some(a=>a!=='--apply'))throw new Error('参数无效');
    const e=process.env,config={appId:e.FEISHU_APP_ID,appSecret:e.FEISHU_APP_SECRET,base:e.FEISHU_BASE_TOKEN,
      index:e.FEISHU_INDEX_TABLE_ID,host:e.FEISHU_BASE_HOST,githubToken:e.GH_SOURCE_READ_TOKEN};
    await sync(makeAPI(config),config,{apply:process.argv.includes('--apply')});
  }catch(e){console.error(e.message);process.exitCode=1;}
}
