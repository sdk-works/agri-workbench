import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {openRepository} from './repository.mjs';
import {createWorkspace} from './workspace.mjs';
import {createUnifiedIdentity,requestToken} from './unified-identity.mjs';
import {createUnifiedGreenhouseReader} from './unified-greenhouse.mjs';
async function boot(t) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'unified-'));
 const repo=await openRepository({filename:path.join(dir,'test.sqlite')});
 const state={active:true,caps:['ai.chat','ai.knowledge','greenhouse.read'],company:'ca',ids:['ga1'],domains:['种植管理'],role:'viewer',aiRole:'employee',fetches:0,calls:0};
 const env={UNIFIED_PLATFORM_ENABLED:'true',UNIFIED_AUTH_BASE:'http://127.0.0.1:8000',GREENHOUSE_PHOTO_TOKEN_SECRET:'test-only-secret-123456789012345678901234567890'};
 const identity=createUnifiedIdentity({repo,env,fetchImpl:async(url,opts)=>{
  state.fetches++;
  if(opts.headers.Authorization!=='Bearer canonical-session' || !state.active)return new Response('{}',{status:401});
  const pathname=new URL(url).pathname;
  if(pathname.endsWith('/principal'))return Response.json({id:'a',username:'same-name',active:true,scope_complete:true,company_id:state.company,role:state.role,ai_role:state.aiRole,ai_domains:state.domains,capabilities:state.caps,greenhouse_ids:state.ids});
  if(pathname.endsWith('/platform/greenhouses'))return Response.json({items:state.ids.map(id=>({id,name:id}))});
  const match=pathname.match(/greenhouses\/([^/]+)\/summary$/);
  if(match){if(!state.ids.includes(match[1]))return new Response('{}',{status:404});return Response.json({greenhouse_id:match[1],name:'test-house',readings:[{metric:'air_temperature',value:25,unit:'°C'}],received_at:new Date().toISOString(),sampled_at:null});}
  return new Response('{}',{status:404});
 }});
 const reader=createUnifiedGreenhouseReader({identity,env});
 const json=(res,s,d)=>{res.writeHead(s,{'content-type':'application/json'});res.end(JSON.stringify(d));};
 const readBody=async req=>{let b='';for await(const x of req)b+=x;return b?JSON.parse(b):{};};
 const gateway={publicConfig:()=>({local:{model:'test'},cloud:{model:'test'}}),modelFor:r=>r,
  roleEnabled:r=>r!=='judge',roleSupportsImage:()=>false,fallbackEnabled:()=>false,
  call:async()=>{state.calls++;return {answer:'test answer',model:'test',provider:'test'};},judge:async()=>({})};
 const ws=createWorkspace({repo,gateway,externalIdentity:identity,greenhouseReader:reader,env,json,readBody,uploadDir:path.join(dir,'uploads')});
 const server=http.createServer(async(req,res)=>{try{if(!await ws.handle(req,res,new URL(req.url,'http://test')))json(res,404,{});}catch(e){json(res,e.status||500,{error:e.message});}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port+'/api/v2';
 async function request(p,body,headers={}){const res=await fetch(base+p,{method:body===undefined?'GET':'POST',headers:{'Authorization':'Bearer canonical-session','content-type':'application/json','x-workbench':'1',...headers},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,data:await res.json()};}
 t.after(async()=>{await new Promise(r=>server.close(r));await repo.close();fs.rmSync(dir,{recursive:true,force:true});});
 return {repo,state,identity,ws,request};
}
test('canonical cookie is distinct from local AI session',()=>{
 assert.equal(requestToken({headers:{cookie:'agri_session=legacy; jy_platform_session=canonical-session'}}),'canonical-session');
 assert.equal(requestToken({headers:{cookie:'agri_session=legacy'}}),null);
});
test('one canonical account enters AI without separate setup and ignores spoofed tenant',async t=>{
 const f=await boot(t);const r=await f.request('/auth/status',undefined,{'x-tenant':'other'});
 assert.equal(r.status,200);assert.equal(r.data.setup_required,false);assert.equal(r.data.user.id,'cloud:a');assert.equal(r.data.user.tenant,'company:ca');
 assert.equal((await f.request('/auth/login',{username:'admin',password:'whatever'})).status,403);
});
test('revocation and disable are effective on the next request without relogin',async t=>{
 const f=await boot(t);assert.equal((await f.request('/conversations')).status,200);
 f.state.caps=[];assert.equal((await f.request('/conversations')).status,403);
 f.state.active=false;assert.equal((await f.request('/auth/status')).status,401);
});
test('AI model, account writes, and ungranted image tools are rejected',async t=>{
 const f=await boot(t);
 for(const p of ['/models','/images/tasks','/reviews'])assert.equal((await f.request(p)).status,403,p);
 assert.equal((await f.request('/users',{role:'admin'})).status,403);
 assert.equal((await f.request('/conversations',undefined,{'Authorization':'','Cookie':'agri_session=fake'})).status,401);
});
test('greenhouse context and list use the current canonical shelf scope',async t=>{
 const f=await boot(t);let r=await f.request('/greenhouses?with_latest=0');assert.deepEqual(r.data.items.map(x=>x.id),['ga1']);
 assert.equal((await f.request('/greenhouses/ga2/context-preview')).status,404);
 r=await f.request('/greenhouses/ga1/context-preview');assert.equal(r.status,200);assert.match(r.data.digest,/25/);
 f.state.ids=[];assert.equal((await f.request('/greenhouses/ga1/context-preview')).status,404);
});
test('a forged greenhouse turn is rejected and only server readings ground an authorized turn',async t=>{
 const f=await boot(t);
 const question='请报 ga2 棚的实时温度';
 const forbidden=await f.request('/turns',{request_id:randomUUID(),domain:'种植管理',question,greenhouse_id:'ga2'});
 assert.equal(forbidden.status,404);
 assert.equal((await f.repo.list('jobs',{})).length,0);
 const allowed=await f.request('/turns',{request_id:randomUUID(),domain:'种植管理',question,greenhouse_id:'ga1',
  greenhouse_context:{greenhouse_id:'ga2',digest:'CLIENT_FORGED_GA2=99'}});
 assert.equal(allowed.status,202,JSON.stringify(allowed.data));
 const turn=await f.repo.get('turns',allowed.data.id);
 assert.equal(turn.greenhouse_context.greenhouse_id,'ga1');
 assert.match(turn.system_prompt,/25/);
 assert.match(turn.system_prompt,/只有服务端标注的本轮温室实时数据/);
 assert.doesNotMatch(turn.system_prompt,/CLIENT_FORGED_GA2/);
});
test('queued model work rechecks revocation before sending any model request',async t=>{
 const f=await boot(t);const r=await f.request('/turns',{request_id:randomUUID(),question:'请解释温室温度数据',domain:'种植管理'});
 assert.equal(r.status,202,JSON.stringify(r.data));
 f.state.caps=[];await f.ws.tick('generate');assert.equal(f.state.calls,0);
 const jobs=await f.repo.list('jobs',{});assert.equal(jobs[0].status,'canceled');
});

test('revoked shelf hides historical content and prevents follow-up reuse',async t=>{
 const f=await boot(t);
 const r=await f.request('/turns',{request_id:randomUUID(),question:'测试棚环境',domain:'种植管理',greenhouse_id:'ga1'});
 assert.equal(r.status,202,JSON.stringify(r.data));
 const turn=await f.repo.get('turns',r.data.id);turn.status='completed';await f.repo.put('turns',turn);
 assert.equal((await f.request('/turns')).data.items.length,1);
 f.state.ids=[];
 assert.deepEqual((await f.request('/turns')).data.items,[]);
 assert.deepEqual((await f.request('/conversations')).data.items,[]);
 assert.equal((await f.request('/turns',{request_id:randomUUID(),conversation_id:r.data.conversation_id,question:'继续分析',domain:'种植管理'})).status,403);
});

test('AI admin still obeys explicit domain grants and empty is no access',async t=>{
 const f=await boot(t);f.state.role='super_admin';f.state.aiRole='admin';f.state.domains=[];
 assert.equal((await f.request('/turns',{request_id:randomUUID(),question:'无授权领域',domain:'种植管理'})).status,403);
});

test('company transfer never inherits previous-company conversations',async t=>{
 const f=await boot(t);assert.equal((await f.request('/turns',{request_id:randomUUID(),question:'测试问题',domain:'种植管理'})).status,202);
 f.state.company='cb';
 assert.deepEqual((await f.request('/conversations')).data.items,[]);
 assert.deepEqual((await f.request('/turns')).data.items,[]);
});

test('asset imports, training and audit endpoints cannot bypass module grants',async t=>{
 const f=await boot(t);f.state.caps=['ai.chat'];
 for(const path of ['/imports','/asset-exports','/training/jobs','/events','/candidate-batches'])
  assert.equal((await f.request(path)).status,403,path);
});

test('expert statistics respect current domain grants instead of async filter truthiness',async t=>{
 const f=await boot(t);
 const created=await f.request('/turns',{request_id:randomUUID(),question:'测试统计范围',domain:'种植管理'});
 assert.equal(created.status,202);
 const original=await f.repo.get('turns',created.data.id);
 await f.repo.put('turns',{...original,id:randomUUID(),domain:'设计',owner:'cloud:another'});
 f.state.aiRole='expert';f.state.caps.push('ai.review');
 const stats=await f.request('/metrics');
 assert.equal(stats.status,200,JSON.stringify(stats.data));assert.equal(stats.data.turns,1);
});
