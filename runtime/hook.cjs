if (!require("node:worker_threads").isMainThread || (!process.env.RV_FD && !process.env.RV_FILE)) return
const fs = require('node:fs')
const Module = require('node:module')
const {AsyncLocalStorage} = require('node:async_hooks')
const {pathToFileURL} = require('node:url')
const {inspect} = require('node:util')
const {included,transform} = require('./transform.cjs')
const fd = process.env.RV_FILE ? fs.openSync(process.env.RV_FILE, 'a') : Number(process.env.RV_FD)
const maxDepth = Number(process.env.RV_MAX_DEPTH || 0)
const excludes = (process.env.RV_EXCLUDE || '').split('\n').filter(Boolean)
delete process.env.RV_FD
delete process.env.RV_FILE
delete process.env.RV_MAX_DEPTH
delete process.env.RV_EXCLUDE
const context = new AsyncLocalStorage()
function excluded(name, file) {
  for (let i = 0; i < excludes.length; i++) {
    if (name.includes(excludes[i]) || file.includes(excludes[i])) return true
  }
  return false
}
const start = process.hrtime.bigint()
let seq = 0
let outBuf = ''
let lastFlush = start

function flush() {
  if (!outBuf) return
  const buf = Buffer.from(outBuf)
  outBuf = ''
  lastFlush = process.hrtime.bigint()
  for (let i = 0; i < buf.length;) i += fs.writeSync(fd, buf, i, buf.length - i)
}
process.on('beforeExit', flush)
process.on('exit', flush)

function send(event, urgent) {
  const now = process.hrtime.bigint()
  event.t = Number((now - start) / 1000n)
  outBuf += JSON.stringify(event) + '\n'
  if (urgent || outBuf.length >= 32768 || (now - lastFlush) >= 5000000n) flush()
}

function preview(v) {
  const t = typeof v
  if (t === 'number' || t === 'boolean') return String(v)
  if (v === undefined) return 'undefined'
  if (v === null) return 'null'
  if (t === 'string') return v.length > 90 ? JSON.stringify(v.slice(0, 90)) + '…' : JSON.stringify(v)
  try {
    return inspect(v,{depth:1,maxArrayLength:5,maxStringLength:90,customInspect:false,getters:false,breakLength:Infinity}).slice(0,180)
  } catch {return '<unavailable>'}
}

function snapshot(args,obj) {
  const result = Object.create(null)
  for (const k in args) result[k] = preview(args[k])
  if (obj && obj !== globalThis) {
    try {
      const keys = Object.keys(obj)
      const limit = keys.length < 16 ? keys.length : 16
      for (let i = 0; i < limit; i++) {
        const k = keys[i]
        const d = Object.getOwnPropertyDescriptor(obj, k)
        if (d && 'value' in d) result['this.' + k] = preview(d.value)
      }
    } catch {}
  }
  return result
}

function begin(name,file,line,args,obj,kind) {
  const prev = context.getStore()
  const depth = (prev ? prev.depth : 0) + 1
  if ((maxDepth && depth > maxDepth) || (excludes.length && excluded(name, file))) {
    return {skip:true,parent:prev,depth}
  }
  const id = ++seq, parentId = prev ? prev.id : 0, before = snapshot(args,obj)
  send({id,parent:parentId,name,file,line,kind,args:before}, id <= 16)
  return {skip:false,id,parent:prev,depth,before,args,obj,error:false,result:undefined}
}

function finish(s) {
  if (s.skip) return
  const after = snapshot(s.args, s.obj), before = s.before
  const changes = Object.create(null)
  for (const k in after) {
    if (before[k] !== after[k]) changes[k] = [before[k], after[k]]
  }
  for (const k in before) {
    if (!(k in after)) changes[k] = [before[k], undefined]
  }
  send({id:s.id,result:preview(s.result),changes,error:s.error}, s.id <= 16)
}

globalThis.__runtimeVisualizer = {
  enter(...args){const s=begin(...args);if(!s.skip)context.enterWith({id:s.id,depth:s.depth});return s},
  value(s,v){if(!s.skip)s.result=v;return v},
  fail(s,e){if(!s.skip){s.error=true;s.result=e}},
  leave(s){if(!s.skip){context.enterWith(s.parent);finish(s)}},
  asyncCall(name,file,line,args,obj,kind,fn){
    const s=begin(name,file,line,args,obj,kind)
    if (s.skip) return fn()
    return context.run({id:s.id,depth:s.depth},async()=>{
      try {return s.result=await fn()}
      catch(e){s.result=e;s.error=true;throw e}
      finally {finish(s)}
    })
  }
}
Module.register('./loader.mjs',pathToFileURL(__filename))
delete process.env.RV_ROOT
const original=Module._extensions['.js']
for(const ext of ['.js','.cjs','.ts','.cts']) {
  Module._extensions[ext]=(mod,file)=>{
    if(!included(file)) return original(mod,file)
    mod._compile(transform(fs.readFileSync(file,'utf8'),file,false),file)
  }
}
