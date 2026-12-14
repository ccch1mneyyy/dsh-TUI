/** Synthetic processes for verify-pi-roundtrip; no installed agent is imported. */
export const FAKE_PI = String.raw`
#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('0.0.0-probe'); process.exit(0) }
const arg = process.argv.indexOf('--session')
const file = arg < 0 ? path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', 'probe', crypto.randomUUID()+'.jsonl') : process.argv[arg+1]
fs.mkdirSync(path.dirname(file), {recursive:true})
let rows = fs.existsSync(file) ? fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
if (!rows.length) rows.push({type:'session',version:3,id:crypto.randomUUID(),cwd:process.cwd(),timestamp:new Date().toISOString()})
const header = rows[0]
const messages = () => rows.filter(row=>row.type==='message').map(row=>row.message)
const save = () => fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
const append = message => { rows.push({type:'message',id:crypto.randomUUID(),timestamp:new Date().toISOString(),message});save() }
save()
const trace = value => fs.appendFileSync(process.env.DSH_PI_PROBE_TRACE,JSON.stringify(value)+'\n')
trace({kind:'start',pid:process.pid,argv:process.argv.slice(2),cwd:process.cwd()})
const send = value => {if(value.type!=='response')trace({kind:'event',type:value.type});process.stdout.write(JSON.stringify(value)+'\n')}
const model = {provider:'probe',id:'probe-model',name:'Probe model',api:'openai-completions',contextWindow:8192,maxTokens:256}
let holding = false
function finish(text,stopReason='stop') {
 const message={role:'assistant',content:text?[{type:'text',text}]:[],stopReason,api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}
 append(message)
 send({type:'message_end',message})
 send({type:'agent_end',messages:[message]})
 send({type:'agent_settled'})
}
const rl=readline.createInterface({input:process.stdin})
rl.on('close',()=>process.exit(0))
rl.on('line',line=>{
 const cmd=JSON.parse(line)
 trace({kind:'command',type:cmd.type,...(cmd.type==='prompt'?{message:cmd.message}:{})})
 const reply=data=>send({type:'response',id:cmd.id,command:cmd.type,success:true,...(data===undefined?{}:{data})})
 if(cmd.type==='get_state')return reply({sessionId:header.id,sessionFile:file,model,thinkingLevel:'off',isStreaming:holding,sessionName:'Probe session',steeringMode:'one-at-a-time',followUpMode:'one-at-a-time',autoCompactionEnabled:false,pendingMessageCount:0})
 if(cmd.type==='get_available_models')return reply({models:[model]})
 if(cmd.type==='get_available_thinking_levels')return reply({levels:['off']})
 if(cmd.type==='get_commands')return reply({commands:[]})
 if(cmd.type==='get_messages')return reply({messages:messages()})
 if(cmd.type==='get_session_stats')return reply({sessionId:header.id,sessionFile:file,totalMessages:messages().length,cost:0,contextUsage:{tokens:messages().length,contextWindow:8192}})
 if(cmd.type==='set_session_name') {rows.push({type:'session_info',name:cmd.name,timestamp:new Date().toISOString()});save();return reply()}
 if(['clear_queue','set_thinking_level','set_auto_compaction','set_follow_up_mode','set_steering_mode'].includes(cmd.type))return reply()
 if(cmd.type==='prompt') {
  append({role:'user',content:cmd.message,timestamp:Date.now()})
  reply({disposition:'started'})
  send({type:'agent_start'})
  send({type:'message_start',message:{role:'assistant',content:[]}})
  holding=cmd.message==='probe-hold'
  const text=holding?'probe-holding':'reply:'+cmd.message
  send({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:text}})
  if(!holding)finish(text)
  return
 }
 if(cmd.type==='abort') {reply();if(holding){holding=false;finish('','aborted')}return}
 send({type:'response',id:cmd.id,command:cmd.type,success:false,error:'Unsupported synthetic command: '+cmd.type})
})
`.trimStart()

// Only --self-check starts this bridge. It exercises the same real pipes and
// generated fake Pi without loading the installed ACP SDK or adapter entry.
export const SELF_CHECK_ADAPTER = String.raw`
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {readFileSync,readdirSync,existsSync} from 'node:fs'
import {join} from 'node:path'
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n')
const sessions=new Map()
let seq=0
async function start(file) {
 const child=spawn(process.env.PI_ACP_PI_COMMAND,['--mode','rpc','--no-themes',...(file?['--session',file]:[])],{cwd:process.cwd(),env:process.env,stdio:['pipe','pipe','pipe']})
 child.stderr.pipe(process.stderr)
 const pending=new Map()
 const session={child,id:'',prompt:undefined,cancelled:false,pending}
 createInterface({input:child.stdout}).on('line',line=>{
  const value=JSON.parse(line)
  if(value.type==='response') {const p=pending.get(value.id);if(p){pending.delete(value.id);value.success?p.resolve(value.data):p.reject(new Error(value.error))}return}
  if(value.type==='message_update')send({method:'session/update',params:{sessionId:session.id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:value.assistantMessageEvent.delta}}}})
  if(value.type==='agent_settled'&&session.prompt!==undefined){send({id:session.prompt,result:{stopReason:session.cancelled?'cancelled':'end_turn'}});session.prompt=undefined}
 })
 child.once('error',error=>{for(const p of pending.values())p.reject(error);pending.clear()})
 child.once('close',()=>{for(const p of pending.values())p.reject(new Error('synthetic Pi closed'));pending.clear()})
 session.request=(type,params={})=>new Promise((resolve,reject)=>{const id=String(++seq);pending.set(id,{resolve,reject});child.stdin.write(JSON.stringify({id,type,...params})+'\n')})
 const state=await session.request('get_state');session.id=state.sessionId;sessions.set(session.id,session)
 return session
}
function files() {
 const dir=join(process.env.PI_CODING_AGENT_DIR,'sessions','probe')
 return existsSync(dir)?readdirSync(dir).filter(name=>name.endsWith('.jsonl')).map(name=>join(dir,name)):[]
}
const rl=createInterface({input:process.stdin})
rl.on('line',async line=>{
 const m=JSON.parse(line)
 try {
  if(m.method==='initialize')return send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'synthetic-self-check'},agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},close:{}}}}})
  if(m.method==='session/new'){const s=await start();return send({id:m.id,result:{sessionId:s.id}})}
  if(m.method==='session/list')return send({id:m.id,result:{sessions:files().map(file=>{const h=JSON.parse(readFileSync(file,'utf8').split('\n')[0]);return{sessionId:h.id,cwd:h.cwd}})}})
  if(m.method==='session/load'){
   const file=files().find(file=>JSON.parse(readFileSync(file,'utf8').split('\n')[0]).id===m.params.sessionId)
   if(!file)throw new Error('Unknown synthetic session')
   const s=await start(file);const {messages}=await s.request('get_messages')
   for(const msg of messages){const text=typeof msg.content==='string'?msg.content:msg.content.map(b=>b.text??'').join('');if(text)send({method:'session/update',params:{sessionId:s.id,update:{sessionUpdate:msg.role==='user'?'user_message_chunk':'agent_message_chunk',content:{type:'text',text}}}})}
   return send({id:m.id,result:{}})
  }
  const s=sessions.get(m.params.sessionId);if(!s)throw new Error('Missing synthetic session')
  if(m.method==='session/prompt'){s.prompt=m.id;s.cancelled=false;await s.request('prompt',{message:m.params.prompt[0].text});return}
  if(m.method==='session/cancel'){s.cancelled=true;await s.request('clear_queue');await s.request('abort');return}
  if(m.method==='session/close'){s.child.stdin.end();sessions.delete(s.id);return send({id:m.id,result:{}})}
  throw new Error('Unsupported synthetic method')
 }catch(error){if(m.id!==undefined)send({id:m.id,error:{code:-32603,message:error.message}})}
})
rl.on('close',()=>{for(const s of sessions.values())s.child.stdin.end()})
`
