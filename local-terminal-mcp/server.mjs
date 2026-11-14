#!/usr/bin/env node
/** An explicitly approved local-terminal bridge. Never bind to a public interface. */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const MAX_BODY=16384,MAX_OUTPUT=32768;
function equalToken(header,token){const a=Buffer.from(header||''),b=Buffer.from(`Bearer ${token}`);return a.length===b.length&&crypto.timingSafeEqual(a,b)}
function safeCwd(root,requested){const base=fs.realpathSync(root),target=fs.realpathSync(path.resolve(base,requested||'.'));if(target!==base&&!target.startsWith(base+path.sep))throw Error('Directory is outside the approved root');return target}
export async function runTerminal(command,cwd,timeoutMs=60000){
 return await new Promise((resolve,reject)=>{
  const env=Object.fromEntries(['PATH','HOME','TMPDIR','LANG','LC_ALL','TERM'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const child=spawn('/bin/sh',['-lc',command],{cwd,env,detached:true,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',timedOut=false;
  child.stdout.on('data',data=>{stdout=(stdout+data).slice(0,MAX_OUTPUT)});child.stderr.on('data',data=>{stderr=(stderr+data).slice(0,MAX_OUTPUT)});
  const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL')}catch{}},timeoutMs);
  child.on('error',error=>{clearTimeout(timer);reject(error)});child.on('close',(code,signal)=>{clearTimeout(timer);resolve({exitCode:code,signal,timedOut,stdout,stderr})});
 });
}
export function createTerminalMcpServer({token,root,approve,execute=runTerminal}){
 if(typeof token!=='string'||token.length<32)throw Error('A random token of at least 32 characters is required');
 let awaitingApproval=false;
 return http.createServer(async(req,res)=>{
  const send=(status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body))};
  if(req.url!=='/mcp')return send(404,{error:'Not found'});
  if(!equalToken(req.headers.authorization,token))return send(401,{error:'Unauthorized'});
  if(req.method==='GET'){res.writeHead(405,{allow:'POST, DELETE'});return res.end()}
  if(req.method==='DELETE'){res.writeHead(200);return res.end()}
  if(req.method!=='POST')return send(405,{error:'Method not allowed'});
  let body='';try{for await(const part of req){body+=part;if(Buffer.byteLength(body)>MAX_BODY)throw Error('Request too large')}}catch{return send(413,{error:'Request too large'})}
  let request;try{request=JSON.parse(body)}catch{return send(400,{error:'Invalid JSON'})}
  if(request?.jsonrpc!=='2.0'||typeof request.method!=='string')return send(400,{error:'Invalid JSON-RPC'});
  if(request.method.startsWith('notifications/')){res.writeHead(202);return res.end()}
  const ok=result=>send(200,{jsonrpc:'2.0',id:request.id??null,result});
  if(request.method==='initialize')return ok({protocolVersion:request.params?.protocolVersion||'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'mizan-local-terminal',version:'1.0.0'}});
  if(request.method==='ping')return ok({});
  if(request.method==='tools/list')return ok({tools:[{name:'local_terminal_exec',description:'Run a command on the owner computer within the configured root. The owner must approve each command in the terminal; the request cannot grant approval itself.',inputSchema:{type:'object',properties:{command:{type:'string',maxLength:4000},cwd:{type:'string',description:'Directory relative to the approved root'}},required:['command']}}]});
  if(request.method!=='tools/call'||request.params?.name!=='local_terminal_exec')return send(200,{jsonrpc:'2.0',id:request.id??null,error:{code:-32601,message:'Unknown method or tool'}});
  try{
   const args=request.params.arguments||{},command=args.command;
   if(typeof command!=='string'||!command.trim()||command.length>4000||command.includes('\0'))throw Error('Invalid command');
   const cwd=safeCwd(root,typeof args.cwd==='string'?args.cwd:'.');
   if(awaitingApproval)throw Error('Another command is awaiting local approval');
   awaitingApproval=true;const controller=new AbortController();
   const timer=setTimeout(()=>controller.abort(),60000);
   const onClose=()=>{if(!res.writableEnded)controller.abort()};res.on('close',onClose);
   let allowed;try {
    allowed=await Promise.race([approve({command,cwd,signal:controller.signal}),new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(Error('Approval expired or request disconnected')),{once:true}))]);
   }finally{clearTimeout(timer);res.off('close',onClose);awaitingApproval=false}
   if(!allowed || res.destroyed)throw Error('Owner declined or request disconnected');
   const output=await execute(command,cwd);return ok({content:[{type:'text',text:JSON.stringify(output)}],isError:false});
  }catch(error){return ok({content:[{type:'text',text:error instanceof Error?error.message:'Command failed'}],isError:true})}
 });
}
async function main(){
 const root=fs.realpathSync(process.env.MIZAN_TERMINAL_ROOT||process.cwd());
 if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('Start this server in your own interactive terminal; local approval is required');
 const folder=path.join(os.homedir(),'.config','mizan-local-terminal');fs.mkdirSync(folder,{recursive:true,mode:0o700});const tokenFile=path.join(folder,'token');
 if(!fs.existsSync(tokenFile))fs.writeFileSync(tokenFile,crypto.randomBytes(32).toString('base64url'),{mode:0o600,flag:'wx'});
 fs.chmodSync(tokenFile,0o600);const token=fs.readFileSync(tokenFile,'utf8').trim();
 const rl=readline.createInterface({input:process.stdin,output:process.stderr});
 const server=createTerminalMcpServer({token,root,approve:async({command,cwd,signal})=>{console.error(`\nMizan asks to run:\n  Directory: ${JSON.stringify(cwd)}\n  Command: ${JSON.stringify(command)}\n`);return (await rl.question('Type yes to approve: ',{signal})).trim()==='yes'}});
 const port=Number(process.env.MIZAN_TERMINAL_PORT||'8792');if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid local port');
 server.listen(port,'127.0.0.1',()=>console.error(`Mizan local terminal is ready at http://127.0.0.1:${port}/mcp\nApproved root: ${root}\nPrivate token file: ${tokenFile}\nKeep this terminal open.`));
 for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close();rl.close()});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1});
