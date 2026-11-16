import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {stripTypeScriptTypes} from 'node:module';
function loadTsModule(relPath, cache = new Map()) {
  const fullPath = path.resolve(relPath);
  if (cache.has(fullPath)) return cache.get(fullPath);
  let code = fs.readFileSync(fullPath, 'utf8');
  code = stripTypeScriptTypes(code, { mode: 'transform', sourceUrl: fullPath });
  code = code.replace(/from\s+["']agents\/harness\/opencode["']/g, 'from "data:text/javascript,export const ROOT_SESSION=%22ses_root%22;"');
  code = code.replace(/from\s+["'](\.[^"']+)["']/g, (_, spec) => {
    const depFile = spec.endsWith('.js') || spec.endsWith('.ts') ? spec : `${spec}.ts`;
    const depUrl = loadTsModule(path.resolve(path.dirname(fullPath), depFile), cache);
    return `from "${depUrl}"`;
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
  cache.set(fullPath, url);
  return url;
}
const {OpenCodeSessionSockets}=await import(loadTsModule('src/sockets.ts'));
test('socket handles questions, approvals, transfers and compaction in the active session',async()=>{
 const sent=[], replies=[], data=Uint8Array.from([0,255,3]);let question={id:'q1',sessionID:'ses_one',title:'Question',metadata:{kind:'question'},fields:[{key:'q0',type:'string',custom:true}],state:{status:'pending'}};
 const permission={id:'p1',sessionID:'ses_one',action:'edit',resources:['/workspace/x']};let compact=false;
 const api={sessions:{form:{list:async()=>question.state.status==='pending'?[question]:[],get:async()=>question,reply:async value=>{replies.push(value);question={...question,state:{status:'answered'}}}},compact:async()=>({id:'compact1'}),wait:async()=>{compact=true}},permission:{list:async()=>[permission],get:async()=>permission,reply:async value=>replies.push(value)}};
 const handle={busy:async()=>false,history:async()=>compact?[{id:'compact1',type:'compaction',status:'completed',summary:'kept summary'}]:[],events:async()=>({start(){},async stop(){}})};
 const harness={session:()=>handle,use:async fn=>fn(api),pending:async()=>[],sessions:{list:async()=>[]}};
 const socket={readyState:1,tags:['opencode-session:ses_one'],send(raw){sent.push(JSON.parse(raw))}};
 const workspace={list:async()=>[],read:async()=>({content:'',size:0,modifiedAt:0}),upload:async()=>({path:'',size:0}),uploadDirect:async(dir,name,bytes)=>{assert.deepEqual(bytes,data);return {path:dir+'/'+name,size:bytes.length}},download:async()=>({name:'x.bin',bytes:data})};
 const subagents={list:()=>subagentList,create:async(role,task,reason)=>{subagentList.push({id:'sub_1',parentSessionId:'ses_one',role,task,reason:reason||'UI',status:'completed',createdAt:1,completedAt:2});},abort:()=>true};
 const subagentList=[];
 const handlers=new OpenCodeSessionSockets(harness,()=>[socket],undefined,undefined,subagents,workspace).options().handlers;
 const send=async m=>handlers.onMessage(socket,JSON.stringify(m));
 await send({type:'questions_list'});assert.equal(sent.at(-1).questions[0].id,'q1');
 await send({type:'question_reply',id:'a',formId:'q1',answer:{q0:'answer'}});assert.equal(replies[0].sessionID,'ses_one');assert.equal(replies[0].answer.q0,'answer');
 await send({type:'permissions_list'});assert.equal(sent.at(-1).permissions[0].id,'p1');
 await send({type:'permission_reply',id:'b',requestId:'p1',decision:'once'});assert.equal(replies[1].sessionID,'ses_one');
 await send({type:'workspace_upload',id:'c',directory:'/workspace',name:'x.bin',contentBase64:'AP8D'});assert.ok(sent.some(x=>x.type==='workspace_transfer_status'));
 await send({type:'workspace_download',id:'d',path:'/workspace/x.bin'});assert.equal(sent.find(x=>x.type==='workspace_downloaded').contentBase64,'AP8D');
 await send({type:'compact',id:'e'});assert.ok(sent.some(x=>x.type==='compact_state'&&x.status==='completed'));assert.ok(compact);
 await send({type:'subagent_create',id:'f',role:'red_team_auditor',task:'Audit factory projects',reason:'UI test'});assert.ok(sent.some(x=>x.type==='subagents_state'&&x.tasks?.length===1&&x.tasks[0].role==='red_team_auditor'));
});

