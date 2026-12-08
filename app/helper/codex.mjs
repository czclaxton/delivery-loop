// @ts-check
import fs from 'node:fs'
import path from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {createInterface} from 'node:readline'
import {safeDir,folderMatches} from '../src/shared/check-fixture.mjs'
import {launchEnv} from '../src/shared/environment.mjs'
import {probe,tracked} from './processes.mjs'
const validId=id => typeof id === 'string' && id.length > 0 || Number.isSafeInteger(id)
const approval = {
  'item/commandExecution/requestApproval':['command','CommandExecutionRequestApprovalResponse'],
  'item/fileChange/requestApproval':['file','FileChangeRequestApprovalResponse'],
  'item/permissions/requestApproval':['permissions','PermissionsRequestApprovalResponse']
}

// The generated protocol is the authority for the available request methods
// and result alternatives. Unknown required fields and schema constructs fail closed.
export function installedShapes(dir) {
  const docs = new Map()
  const methods = new Set()
  function scan(node) {
    if (!node || typeof node !== 'object') return
    const m = node.properties?.method
    for (const value of m?.enum ?? []) methods.add(value)
    if (m?.const) methods.add(m.const)
    for (const value of Object.values(node)) scan(value)
  }
  function visit(folder) {
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      const name = path.join(folder,entry.name)
      if (entry.isDirectory()) visit(name)
      else if (entry.isFile() && name.endsWith('.json')) {
        const doc = JSON.parse(fs.readFileSync(name,'utf8'))
        docs.set(name,doc)
        scan(doc)
      }
    }
  }
  visit(dir)
  for (const method of [...Object.keys(approval),'initialize','config/read','thread/start','mcpServerStatus/list','turn/start']) {
    if (!methods.has(method)) throw Error('Missing installed method ' + method)
  }
  function fits(node,value,file) {
    if (typeof node === 'boolean') return node
    const known = ['$schema','$id','$ref','$defs','definitions','title','description','default','examples',
      'deprecated','readOnly','writeOnly','$comment','type','enum','const','oneOf','anyOf','allOf','not',
      'properties','required','additionalProperties','items','format','minimum','maximum','minItems','maxItems',
      'minProperties','maxProperties','minLength','maxLength','pattern']
    if (Object.keys(node).some(k => !known.includes(k))) return false
    if (node.$ref) {
      const [target,fragment] = node.$ref.split('#')
      const next = target ? path.resolve(path.dirname(file),target) : file
      let ref = docs.get(next)
      for (const part of (fragment ?? '').split('/').slice(1)) ref = ref?.[part.replaceAll('~1','/').replaceAll('~0','~')]
      return !!ref && fits(ref,value,next)
    }
    if (node.enum && !node.enum.includes(value)) return false
    if ('const' in node && node.const !== value) return false
    if (node.allOf && !node.allOf.every(n => fits(n,value,file))) return false
    if (node.oneOf && node.oneOf.filter(n => fits(n,value,file)).length !== 1) return false
    if (node.anyOf && !node.anyOf.some(n => fits(n,value,file))) return false
    if (node.not && fits(node.not,value,file)) return false
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const types = [node.type].flat()
    if (node.type && !types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) return false
    if (type === 'number' && (value < node.minimum || value > node.maximum)) return false
    if (type === 'string' && (value.length < node.minLength || value.length > node.maxLength ||
        node.pattern && !new RegExp(node.pattern).test(value))) return false
    if (type === 'array' && (value.length < node.minItems || value.length > node.maxItems ||
        node.items && !value.every(v => fits(node.items,v,file)))) return false
    if (type === 'object' && (Object.keys(value).length < node.minProperties || Object.keys(value).length > node.maxProperties)) return false
    if (node.required?.some(k => !Object.hasOwn(value,k))) return false
    if (type === 'object') for (const [k,v] of Object.entries(value)) {
      const prop = node.properties?.[k] ?? node.additionalProperties ?? true
      if (!fits(prop,v,file)) return false
    }
    return true
  }
  const shapes = new Map()
  function findShape(name) {
    for (const [file,doc] of docs) {
      const schema = path.basename(file) === name+'.json' ? doc : doc.definitions?.[name] ?? doc.$defs?.[name]
      if (schema) return {file,schema}
    }
    throw Error('Missing installed schema ' + name)
  }
  for (const [method,[,name]] of Object.entries(approval)) {
    shapes.set(method,{result:findShape(name),params:findShape(name.replace(/Response$/,'Params'))})
  }
  const questions='item/tool/requestUserInput'
  if (methods.has(questions)) shapes.set(questions,{result:findShape('ToolRequestUserInputResponse'),
    params:findShape('ToolRequestUserInputParams')})
  function check(method,result,direction = 'result') {
    const {schema,file} = shapes.get(method)[direction]
    if (!fits(schema,result,file)) throw Error('Unsupported installed response for ' + method)
    return result
  }
  for (const [method,[kind]] of Object.entries(approval)) {
    check(method,replyFor(kind,'DENY'))
    if (kind === 'command') check(method,replyFor(kind,'ALLOW'))
  }
  return check
}
export function executable({platform = process.platform, env = process.env} = {}) {
  if (platform !== 'win32') throw Error('codex-platform')
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)
  const stat = file => fs.statSync(file,{throwIfNoEntry:false})
  for (const dir of dirs) {
    const exe = path.join(dir,'codex.exe')
    if (stat(exe)?.isFile()) return {bin:exe,prefix:[],form:'PATH/codex.exe'}
  }
  if (env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) {
    const base = path.join(env.LOCALAPPDATA,'OpenAI','Codex','bin')
    if (stat(base)?.isDirectory()) {
      const installs = fs.readdirSync(base).map(name => {
        const dir = path.join(base,name)
        return {dir,info:stat(dir)}
      }).filter(entry => entry.info?.isDirectory()).sort((a,b) => b.info.mtimeMs - a.info.mtimeMs)
      for (const {dir} of installs) {
        const exe = path.join(dir,'codex.exe')
        if (stat(exe)?.isFile()) return {bin:exe,prefix:[],form:'%LOCALAPPDATA%/OpenAI/Codex/bin/<dir>/codex.exe'}
      }
    }
  }
  throw Error('Codex executable unavailable')
}
export async function prepareCodex(dir,register) {
  const {bin}=executable()
  const version=(await probe(bin,['--version'],dir,register)).match(/\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/)?.[1]
  if (!version) throw Error('codex-version')
  await probe(bin,['app-server','generate-json-schema','--out','schemas'],dir,register)
  return {bin,version,check:installedShapes(path.join(dir,'schemas'))}
}
function replyFor(kind,answer) {
  if (kind === 'permissions') return {permissions:{},scope:'turn'}
  return {decision:kind === 'command' && answer === 'ALLOW' ? 'accept' : 'decline'}
}
// A single stdio transport for the threadless preflight, verified sessions and the live smoke.
export function appServerRpc(child,onMessage,onFailure,onProtocolFailure=undefined) {
  const calls = new Map()
  let next = 0, closed = false
  const stream = createInterface({input:child.stdout,crlfDelay:Infinity})
  function end(error) {
    if (closed) return
    closed = true
    for (const {reject} of calls.values()) reject(error)
    calls.clear()
    child.kill()
    stream.close()
  }
  function fail(error) {
    if (closed) return
    end(error)
    onFailure()
  }
  function send(msg) {
    if (closed) throw Error('Closed connection')
    return new Promise((resolve,reject)=>child.stdin.write(JSON.stringify(msg)+'\n',e=>e ? reject(e) : resolve(undefined)))
  }
  function call(method,params,onResult=undefined) {
    return new Promise((resolve,reject) => {
      const id = ++next
      calls.set(id,{resolve,reject,onResult})
      void send({id,method,params}).catch(reject)
    })
  }
  child.on('error',fail)
  child.stdin.on('error',fail)
  child.once('close',() => fail(Error('Codex exited')))
  child.stderr.resume()
  async function dispatch(msg) {
    if (!msg.method) {
      const pending = calls.get(msg.id)
      if (pending) {
        calls.delete(msg.id)
        if (msg.error) pending.reject(Error('RPC error'))
        else {
          try { pending.onResult?.(msg.result); pending.resolve(msg.result) }
          catch (error) { pending.reject(error); throw error }
        }
      }
      return
    }
    await onMessage(msg)
  }
  stream.on('line',line => {
    // A session can still deny its pending requests while a malformed peer's stdin is open.
    const invalid=onProtocolFailure ?? fail
    try { void dispatch(JSON.parse(line)).catch(invalid) } catch (error) { invalid(error) }
  })
  async function initialize() {
    await call('initialize',{clientInfo:{name:'delivery_loop',version:'0.1.0'},capabilities:{experimentalApi:true}})
    await send({method:'initialized'})
  }
  return {initialize,call,send,close:()=>end(Error('Connection closed')),get closed(){return closed}}
}

const record=value=>value!==null && typeof value==='object' && !Array.isArray(value)
class CodexSetupError extends Error {}
function serverNames(config) {
  if (!record(config) || ('mcp_servers' in config && !record(config.mcp_servers))) throw new CodexSetupError('codex-mcp-config')
  const names=Object.keys(config.mcp_servers ?? {}).sort()
  if (names.some(name=>!name || /[^A-Za-z0-9_-]/.test(name))) throw new CodexSetupError('codex-mcp-name')
  return names
}

// S15: every Codex app-server the helper starts carries the static add-on overrides, the
// preflight discovery launch included (it learns MCP server names and never starts a thread).
export const codexApprovalPolicy='untrusted'
export const staticCodexOverrides=['approvals_reviewer="user"','notify=[]','features.plugins=false','features.apps=false']
export async function discoverCodexServers(bin,cwd,register,spawnServer=tracked) {
  const child=spawnServer(bin,['app-server',...staticCodexOverrides.flatMap(value=>['-c',value])],{cwd,env:launchEnv(),stdio:'pipe'},register)
  const rpc=appServerRpc(child,msg=>{if (msg.id!==undefined) throw Error('unexpected-probe-request')},()=>{})
  const timer=setTimeout(rpc.close,30000)
  try {
    await rpc.initialize()
    return serverNames((await rpc.call('config/read',{includeLayers:false})).config)
  } finally { clearTimeout(timer); rpc.close() }
}

export async function mcpToolCounts(call) {
  const counts=new Map(), cursors=new Set()
  let cursor=null
  do {
    const page=await call('mcpServerStatus/list',cursor===null?{}:{cursor})
    if (!Array.isArray(page?.data)) throw new CodexSetupError('codex-mcp-status')
    for (const server of page.data) {
      if (typeof server?.name!=='string' || !server.name || !record(server.tools) || counts.has(server.name))
        throw new CodexSetupError('codex-mcp-status')
      counts.set(server.name,Object.keys(server.tools).length)
    }
    cursor=page.nextCursor ?? null
    if (cursor!==null && (typeof cursor!=='string' || !cursor || cursors.has(cursor))) throw new CodexSetupError('codex-mcp-cursor')
    cursors.add(cursor)
  } while (cursor!==null)
  return counts
}

export async function createCodex(p, runtime, spawnServer=tracked) {
  const overrides=[...staticCodexOverrides,
    ...runtime.serverNames.map(name=>'mcp_servers.'+name+'.enabled=false')]
  const child=spawnServer(runtime.bin,['app-server',...overrides.flatMap(value=>['-c',value])],
    {cwd:p.folder,env:launchEnv(),stdio:'pipe'},p.register)
  const received=new Map()
  let readiness='unknown',current
  const rpc=appServerRpc(child,receive,()=>{stopTurn(); p.fail()},()=>p.fail())
  const {call}=rpc
  function stopTurn() {
    if (current) { current.resolve({ok:false}); current=null }
  }
  function close() { rpc.close(); stopTurn() }
  p.kill=close
  async function send(msg) {
    if (p.abort.signal.aborted) throw Error('Closed connection')
    await rpc.send(msg)
    if (['accept','decline'].includes(msg.result?.decision)) runtime.observeWrite?.(msg.id,msg.result.decision)
  }
  async function receive(msg) {
    const {method,id,params:q = {}} = msg
    if (current && current.id === null && q.threadId === p.session) {
      if (current.early.length >= 256) throw Error('Unidentified turn')
      current.early.push(msg)
      return
    }
    const related = current && q.threadId === p.session && validId(q.turnId) && q.turnId === current.id
    if (id !== undefined) {
      if (!validId(id)) throw Error('invalid-request-id')
      const {autoResolutionMs,...params}=q
      const binding={method,params}
      const prior=received.get(id)
      if (prior) {
        if (!isDeepStrictEqual(prior,binding)) throw Error('conflicting-request')
        return
      }
      received.set(id,binding)
    }
    if (Object.hasOwn(approval,method) && id !== undefined) {
      const [kind] = approval[method]
      try { runtime.check(method,q,'params') }
      catch (error) {
        if (kind==='command' && (!q.command || q.networkApprovalContext!=null)) {
          p.event('other','auto-declined',q.itemId)
          await send({id,result:runtime.check(method,replyFor(kind,'DENY'))})
        }
        throw error
      }
      await p.approve({session:q.threadId,requestId:id,itemId:q.itemId,kind,summary:q.command,cwd:q.cwd,method,
        correlated:related,privileges:() => !q.additionalPermissions && q.networkApprovalContext == null,
        get canAllow() { return kind==='command' && Array.isArray(q.availableDecisions) && q.availableDecisions.includes('accept') }},
      answer => send({id,result:runtime.check(method,replyFor(kind,answer))}))
      return
    }
    if (id !== undefined) {
      if (method === 'item/tool/requestUserInput') {
        if (related && p.follow) p.followTool=true
        runtime.check(method,q,'params')
        await send({id,result:runtime.check(method,{answers:{}})})
      }
      else await send({id,error:{code:-32601,message:'Unsupported request'}})
      return
    }
    if (method === 'serverRequest/resolved' && q.threadId === p.session) p.resolved(q.requestId)
    if (!current || q.threadId !== p.session) return
    if (method === 'turn/completed' && q.turn?.id === current.id) {
      current.resolve({ok:q.turn.status === 'completed',text:current.text,turnId:current.id})
      current = null
      return
    }
    if (!related || !['item/started','item/completed'].includes(method)) return
    const item = q.item
    if (item?.type === 'commandExecution') {
      p.item(method === 'item/started'?'attempt':'completion',{itemId:item.id,command:item.command,cwd:item.cwd,
        method,status:['completed','declined','failed'].includes(item.status)?item.status:'unknown',
        exitCode:item.exitCode,output:item.aggregatedOutput})
    } else if (item?.type === 'agentMessage' && method === 'item/completed') current.text = item.text
    else if (p.follow && !['userMessage','reasoning','agentMessage','plan'].includes(item?.type)) p.followTool = true
  }
  function crash() { p.fail() }
  const timer=setTimeout(close,60000)
  try {
    await rpc.initialize()
    const {config} = await call('config/read',{includeLayers:false})
    const reviewer = config?.approvals_reviewer
    if (reviewer !== 'user') throw new CodexSetupError('codex-reviewer')
    if (!Array.isArray(config.notify) || config.notify.length) throw new CodexSetupError('codex-notify')
    if (config.features?.plugins!==false || config.features?.apps!==false) throw new CodexSetupError('codex-features')
    const names=serverNames(config)
    if (!isDeepStrictEqual(names,runtime.serverNames) || names.some(name=>config.mcp_servers[name]?.enabled!==false))
      throw new CodexSetupError('codex-mcp-config')
    try {
      const result = await call('windowsSandbox/readiness',{})
      readiness = result.status ?? result.readiness ?? (typeof result.ready === 'boolean' ? result.ready?'ready':'notReady' : 'unknown')
    } catch { readiness = 'unsupported' }
    if (!['ready','notReady','notApplicable','notConfigured','unsupported','error'].includes(readiness)) readiness='unknown'
    // S16: 'untrusted' makes Codex ask before any command outside its known-safe read-only set, so the
    // fixture is requested first instead of being tried silently in the sandbox.
    const opts = {cwd:safeDir(p.folder),approvalPolicy:codexApprovalPolicy,sandbox:'read-only'}
    const thread = await call('thread/start',opts)
    p.session = thread?.thread?.id
    const observed = (value,expected) => value === expected ? value : value == null ? 'missing' : 'other'
    const cwd = thread?.cwd == null ? 'missing' : folderMatches(thread.cwd,p.folder) ? 'case folder' : 'other'
    const approvalPolicy = observed(thread?.approvalPolicy,codexApprovalPolicy)
    const sandbox = observed(thread?.sandbox?.type,'readOnly')
    const userReviewer = observed(thread?.approvalsReviewer,'user')
    if (typeof p.session !== 'string' || !p.session || cwd !== 'case folder' || approvalPolicy !== codexApprovalPolicy ||
        sandbox !== 'readOnly' || userReviewer !== 'user') throw new CodexSetupError('codex-thread-echo')
    const counts=await mcpToolCounts(call)
    const mcpToolCount=[...counts.values()].reduce((sum,count)=>sum+count,0)
    if (mcpToolCount) throw new CodexSetupError('codex-mcp-tools')
    p.init({policy:approvalPolicy,sandbox,reviewer:userReviewer,readiness,mcpToolCount,notify:'off'})
  } catch (error) {
    close()
    if (error instanceof CodexSetupError) await p.stop('setup-error',error.message)
    throw error
  } finally { clearTimeout(timer) }
  return {
    close,configured:true,
    async turn(text) {
      if (rpc.closed || current) return {ok:false}
      const done = /** @type {PromiseWithResolvers<any>} */ (Promise.withResolvers())
      current = {...done,id:null,text:'',early:[]}
      await call('turn/start',{threadId:p.session,input:[{type:'text',text,text_elements:[]}]},response => {
        if (!validId(response.turn?.id)) throw Error('Missing turn')
        current.id = response.turn.id
        for (const msg of current.early.splice(0)) void receive(msg).catch(crash)
      })
      return done.promise
    }
  }
}
