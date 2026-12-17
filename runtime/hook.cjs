if (!require("node:worker_threads").isMainThread || (!process.env.RV_FD && !process.env.RV_FILE)) return
const fs = require('node:fs')
const Module = require('node:module')
const {AsyncLocalStorage} = require('node:async_hooks')
const {pathToFileURL} = require('node:url')
const {inspect} = require('node:util')
const {included,transform} = require('./transform.cjs')
const fd = process.env.RV_FILE ? fs.openSync(process.env.RV_FILE, 'a') : Number(process.env.RV_FD)
delete process.env.RV_FD
delete process.env.RV_FILE
const context = new AsyncLocalStorage()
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
  const id = ++seq, parent = context.getStore(), before = snapshot(args,obj)
  send({id,parent:parent||0,name,file,line,kind,args:before}, id <= 16)
  return {id,parent,before,args,obj,error:false,result:undefined}
}

function finish(s) {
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
  enter(...args){const s=begin(...args);context.enterWith(s.id);return s},
  value(s,v){s.result=v;return v},
  fail(s,e){s.error=true;s.result=e},
  leave(s){context.enterWith(s.parent);finish(s)},
  asyncCall(name,file,line,args,obj,kind,fn){
    const s=begin(name,file,line,args,obj,kind)
    return context.run(s.id,async()=>{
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
