import test from 'node:test';
import assert from 'node:assert/strict';
import {batches,makeAPI,plan,records,sync} from './sync.mjs';

const c={host:'test.feishu.cn',base:'MockBase123456',index:'tblIndex123',appId:'cli_test123',appSecret:'fake'};
const link=n=>'https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/'+n;
const binding=(p,t)=>({fields:{'父 Issue':'#'+p,'打开子 Issue 表':{link:'https://'+c.host+'/base/'+c.base+'?table='+t},'同步 GitHub':true}});
const row=(p,n,over={})=>({record_id:'recKey'+n,fields:{'父 Issue':'#'+p,'子任务':'#'+n+' 正式标题','GitHub Issue（示例）':[{link:link(n)}],'负责人':'@Kai','状态':'已认领',...over}});
const gh=(n,over={})=>({number:n,html_url:link(n),state:'open',assignees:[],...over});
const byTable={tblFirst123:[row(4,40)],tblOther123:[row(5,50)]};
const fixture=()=>({index:async()=>[binding(4,'tblFirst123'),binding(5,'tblOther123'),{fields:{'同步 GitHub':false}}],
  rows:async t=>byTable[t],children:async(_,p)=>[gh(p*10)]});
test('新批次只需在索引登记并启用，原 Demo 未启用则跳过',()=>{
  const maybe={fields:{'同步 GitHub':false,'打开子 Issue 表':'not even a URL'}};
  assert.deepEqual(batches([maybe,binding(4,'tblFirst123'),binding(5,'tblOther123')],c),
    [{parent:4,table:'tblFirst123'},{parent:5,table:'tblOther123'}]);
});
test('拒绝索引、自连、跨 Base、重复表及重复父 Issue',()=>{
  assert.throws(()=>batches([binding(4,c.index)],c),/当前 Base/);
  const x=binding(4,'tblFirst123');x.fields['打开子 Issue 表'].link=x.fields['打开子 Issue 表'].link.replace(c.base,'OtherBase123');
  assert.throws(()=>batches([x],c),/当前 Base/);
  assert.throws(()=>batches([binding(4,'tblFirst123'),binding(5,'tblFirst123')],c),/重复/);
  assert.throws(()=>batches([binding(4,'tblFirst123'),binding(4,'tblOther123')],c),/重复/);
});
test('分表记录编号、父批次、仓库链接不符全部拒绝',()=>{
  assert.throws(()=>records([row(4,40)],9),/串批/);
  assert.throws(()=>records([row(4,40,{'GitHub Issue（示例）':link(42)})],4),/不符/);
  assert.throws(()=>records([row(4,40,{'GitHub Issue（示例）':'https://github.com/else/repo/issues/40'})],4),/批准/);
});
test('多人指派、取消时清空、完成关闭和重开按 GitHub 状态',()=>{
  const r=records([row(4,40)],4)[0];
  assert.deepEqual(plan(gh(40,{assignees:[{login:'Zed'},{login:'ada'}]}),r).patch,{'负责人':'@ada、@Zed'});
  assert.deepEqual(plan(gh(40),r).patch,{'负责人':null,'状态':'待认领'});
  assert.equal(plan(gh(40,{state:'closed',state_reason:'completed'}),r).patch['状态'],'已完成');
  assert.equal(plan(gh(40,{state:'closed',state_reason:'not_planned'}),r).patch['状态'],'待认领');
  assert.equal(plan(gh(40,{assignees:[{login:'Kai'}]}),{...r,status:'已完成'}).patch['状态'],'已认领');
});
test('默认预检不写；启用后只改正确子表的负责人、状态',async()=>{
  const events=[],api={...fixture(),update:async(...a)=>events.push(a)};
  assert.deepEqual(await sync(api,c,{log(){}}),{batches:2,records:2,changes:2});
  assert.equal(events.length,0);
  await sync(api,c,{apply:true,log(){}});
  assert.deepEqual(events,[['tblFirst123','recKey40',{'负责人':null,'状态':'待认领'}],['tblOther123','recKey50',{'负责人':null,'状态':'待认领'}]]);
});
test('第二批不是原生子 Issue 时，第一批也不写',async()=>{
  const api={...fixture(),children:async(_,p)=>p===4?[gh(40)]:[],update:async()=>assert.fail('不能写')};
  await assert.rejects(sync(api,c,{apply:true,log(){}}),/原生子 Issue/);
});
test('拒绝同一个真实 Issue 分落在多个启用批次',async()=>{
  const api={...fixture(),rows:async t=>t==='tblFirst123'?[row(4,40)]:[row(5,40)],children:async()=>[gh(40)],update:async()=>assert.fail()};
  await assert.rejects(sync(api,c,{apply:true,log(){}}),/两个已启用/);
});
test('飞书单条失败不报同步成功，下轮由源重算',async()=>{
  const logs=[],api={...fixture(),update:async()=>{throw new Error('Forbidden');}};
  await assert.rejects(sync(api,c,{apply:true,log:s=>logs.push(s)}),/Forbidden/);
  assert.ok(logs.every(x=>!x.includes('已同步')));
});
test('重复运行已同步状态，不重新 PUT',async()=>{
  const api={...fixture(),children:async(_,p)=>[gh(p*10,{assignees:[{login:'Kai'}]})],update:async()=>assert.fail('不得重写')};
  assert.equal((await sync(api,c,{apply:true,log(){}})).changes,0);
});
test('只读真实 HTTP 客户端路径：身份、字段、分页、GitHub 原生子 Issue',async()=>{
  const calls=[];
  const opts=['待认领','已认领','已完成'].map(name=>({name}));
  const indexSchema=[['父 Issue',1],['打开子 Issue 表',15],['同步 GitHub',7]];
  const childSchema=[['父 Issue',1],['子任务',1],['GitHub Issue（示例）',15],['负责人',1],['状态',3]];
  const api=makeAPI(c,async (raw,req)=>{
    const u=new URL(raw);calls.push([u.pathname,u.search,req.method,req.headers.Authorization]);
    let value;
    if(u.hostname==='api.github.com')value=[gh(40)];
    else if(u.pathname.endsWith('/internal'))value={code:0,tenant_access_token:'fake-token'};
    else if(u.pathname.endsWith('/fields')){
      const s=u.pathname.includes(c.index)?indexSchema:childSchema;
      value={code:0,data:{has_more:false,items:s.map(([field_name,type])=>({field_name,type,property:{options:opts}}))}};
    }else if(u.pathname.includes(c.index)&&!u.searchParams.has('page_token')) value={code:0,data:{has_more:true,page_token:'p2',items:[]}};
    else value={code:0,data:{has_more:false,items:u.pathname.includes(c.index)?[binding(4,'tblFirst123')]:[row(4,40)]}};
    return new Response(JSON.stringify(value));
  });
  assert.equal((await sync(api,c,{log(){}})).records,1);
  assert.ok(calls.some(([p,q,m,t])=>p.endsWith('/records/search')&&q.includes('page_token=p2')&&m==='POST'&&t==='Bearer fake-token'));
  assert.ok(calls.some(([p,q,m,t])=>p.endsWith('/issues/4/sub_issues')&&m==='GET'&&!t));
  assert.ok(calls.every(x=>x[2]!=='PUT'));
});

test('已启用的第二批少一条或完全不可见，预检和写入均失败且不写第一批',async()=>{
  for(const seen of [[row(5,50)],[]])for(const apply of [false,true]){
    const messages=[];
    const api={...fixture(),rows:async t=>t==='tblFirst123'?[row(4,40)]:seen,
      children:async(_,p)=>p===4?[gh(40)]:[gh(50),gh(51)],
      update:async()=>assert.fail('不能写任何批次')};
    await assert.rejects(sync(api,c,{apply,log:m=>messages.push(m)}),/遗漏 GitHub|没有可读取/);
    assert.ok(!messages.some(m=>m.includes('预检完成')||m.includes('完成写入')));
  }
});
test('飞书行数相同但 Issue 集合不匹配，拒绝全部写入',async()=>{
  const api={...fixture(),children:async(_,p)=>p===4?[gh(40)]:[gh(51)],update:async()=>assert.fail()};
  await assert.rejects(sync(api,c,{apply:true,log(){}}),/不属于所绑定/);
});
