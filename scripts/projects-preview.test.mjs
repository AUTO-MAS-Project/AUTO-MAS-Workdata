import test from 'node:test';
import assert from 'node:assert/strict';
import {collectPages, completion, githubGraphql, planGraph, snapshot} from './projects-preview.mjs';

const page=(nodes,endCursor)=>({nodes,pageInfo:{hasNextPage:!!endCursor,endCursor:endCursor??null}});
const repo={nameWithOwner:'AUTO-MAS-Project/AUTO-MAS',isPrivate:false};
const pr={id:'PR',url:'https://github.com/AUTO-MAS-Project/AUTO-MAS/pull/42',state:'MERGED',number:42,repository:repo};
const project={id:'P6',number:6,title:'test',public:false,closed:false};
const card=x=>({id:'c'+x,type:'ISSUE',isArchived:false,content:{__typename:'Issue',id:x}});
const issue=(id,{parent=null,deps=[],state='OPEN',stateReason=null}={})=>({
 id,repository:repo,parent,state,stateReason,assignees:page([]),labels:page([]),
 blockedBy:page(deps.map(id=>({id,repository:repo}))),
 closedByPullRequestsReferences:page([])
});
test('follows pages and rejects repeated or incomplete cursors',async()=>{
 assert.deepEqual(await collectPages(c=>c?page([2]):page([1],'a')),[1,2]);
 await assert.rejects(collectPages(()=>page([], 'same')),/游标/);
 await assert.rejects(collectPages(()=>({nodes:[]})),/不完整/);
});
test('explicit completion reasons, independent of board column or merger',()=>{
 assert.equal(completion({state:'OPEN'}),'open');
 assert.equal(completion({state:'CLOSED',stateReason:'COMPLETED'}),'completed');
 assert.equal(completion({state:'CLOSED',stateReason:'NOT_PLANNED'}),'cancelled');
 assert.equal(completion({state:'CLOSED',stateReason:'DUPLICATE'}),'cancelled');
 assert.equal(completion({state:'CLOSED'}),'closed-unknown');
});
test('the parent is a summary; local and external edges stay separate',()=>{
 const nodes=[{id:'P',blockedBy:[]},{id:'A',parent:{id:'P'},blockedBy:[]},
  {id:'B',parent:{id:'P'},blockedBy:[{id:'A'},{id:'Outside'}]}];
 const out=planGraph(nodes);
 assert.deepEqual(out.tasks.map(x=>x.id),['A','B']);
 assert.deepEqual(out.summaryIssues.map(x=>x.id),['P']);
 assert.deepEqual(out.edges,[['A','B']]);
 assert.deepEqual(out.external,[['Outside','B']]);
});
test('a cycle is not silently rendered as a valid graph',()=>{
 assert.throws(()=>planGraph([{id:'A',blockedBy:[{id:'B'}]},{id:'B',blockedBy:[{id:'A'}]}]),/循环/);
});
test('the organization is fully enumerated and merged linked PRs are retained',async()=>{
 let listPages=0,cardPages=0,prPages=0;
 const x=issue('A');x.closedByPullRequestsReferences=page([],'nextPR');
 const output=await snapshot((q,v)=>{
  if(q.includes('organization(')){listPages++;return {organization:{login:'AUTO-MAS-Project',projectsV2:v.after?page([{...project,id:'P5',number:5,closed:true}]):page([project],'p2')}};}
  if(q.includes('items(')){cardPages++;return {node:{id:'P6',items:v.after?page([{...card('archived'),isArchived:true}]):page([card('A')],'c2')}};}
  if(v.after){prPages++;assert.match(q,/includeClosedPrs:true/);return {node:{id:'A',closedByPullRequestsReferences:page([pr])}};}
  assert.match(q,/includeClosedPrs:true/);return {node:x};
 });
 assert.deepEqual([listPages,cardPages,prPages],[2,2,1]);
 assert.deepEqual(output[0].tasks[0].closedByPullRequestsReferences,[pr]);
 assert.equal(output[0].tasks[0].completion,'open');
});
test('redacted cards and partial GraphQL errors fail closed',async()=>{
 await assert.rejects(snapshot((q)=>q.includes('organization(')
  ?{organization:{login:'AUTO-MAS-Project',projectsV2:page([project])}}
  :{node:{id:'P6',items:page([{id:'hidden',type:'REDACTED',content:null}])}}),/不可见/);
 const query=githubGraphql('test',async()=>({ok:true,json:async()=>({data:{organization:{}},errors:[{message:'private detail'}]})}));
 await assert.rejects(query('query',{}),e=>/完整数据/.test(e.message)&&!e.message.includes('private detail'));
 assert.throws(()=>githubGraphql(undefined),/缺少 GH_PROJECTS_READ_TOKEN/);
});

test('targeted preview queries only the selected board while full preview fails on a redacted board',async()=>{
 const good={...project,id:'good',number:6};
 const hidden={...project,id:'hidden',number:7};
 const calls=[];
 const query=(q,v)=>{
  if(q.includes('projectV2(number:')){
   calls.push('target:'+v.number);
   return {organization:{login:'AUTO-MAS-Project',projectV2:v.number===6?good:hidden}};
  }
  if(q.includes('projectsV2(')){
   calls.push('list');
   return {organization:{login:'AUTO-MAS-Project',projectsV2:page([good,hidden])}};
  }
  if(q.includes('items(')){
   calls.push('cards:'+v.id);
   return {node:{id:v.id,items:v.id==='good'?page([card('A')]):page([{id:'redacted',type:'REDACTED',content:null}])}};
  }
  calls.push('issue:'+v.id);
  return {node:issue(v.id)};
 };
 const out=await snapshot(query,{expectedProject:'6'});
 assert.equal(out[0].tasks[0].id,'A');
 assert.deepEqual(calls.splice(0),['target:6','cards:good','issue:A']);
 await assert.rejects(snapshot(query),/不可见/);
 assert.deepEqual(calls.splice(0),['list','cards:good','issue:A','cards:hidden']);
 await assert.rejects(snapshot(query,{expectedProject:'7'}),/不可见/);
 assert.deepEqual(calls,['target:7','cards:hidden']);
});

test('targeted preview rejects missing, closed or invalid targets before reading cards',async()=>{
 for(const projectV2 of [null,{...project,closed:true},{...project,number:8}]){
  const queries=[];
  await assert.rejects(snapshot(q=>{
   queries.push(q);
   return {organization:{login:'AUTO-MAS-Project',projectV2}};
  },{expectedProject:'6'}),/指定的开放项目/);
  assert.equal(queries.length,1);
  assert.match(queries[0],/projectV2\(number:/);
 }
 for(const expectedProject of ['0','6x','2147483648']){
  await assert.rejects(snapshot(()=>assert.fail('invalid input reached GitHub'),{expectedProject}),/正整数/);
 }
});

test('RFC 标签分页可核对，讨论不进入任务依赖环',async()=>{
 const P=issue('P'), A=issue('A',{parent:{id:'P'},deps:['R','C']}), R=issue('R',{deps:['A']}), C=issue('C',{parent:{id:'R'},deps:['A']});
 R.labels=page([],'nextLabels');
 const out=await snapshot((q,v)=>{
  if(q.includes('organization('))return {organization:{login:'AUTO-MAS-Project',projectV2:project}};
  if(q.includes('items('))return {node:{id:'P6',items:page(['P','A','R','C'].map(card))}};
  if(v.after)return {node:{id:'R',labels:page([{name:'RFC'}])}};
  return {node:{P,A,R,C}[v.id]};
 },{expectedProject:'6'});
 assert.deepEqual(out[0].issues.find(x=>x.id==='R').labels,[{name:'RFC'}]);
 assert.deepEqual(out[0].edges,[]);
 assert.deepEqual(out[0].external,[['R','A'],['C','A']]);
});
