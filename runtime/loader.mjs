import {fileURLToPath} from 'node:url'
import {readFile} from 'node:fs/promises'
import tracer from './transform.cjs'
export async function load(url,context,next) {
  if (!url.startsWith('file:')) return next(url,context)
  const file = fileURLToPath(url)
  if (!tracer.included(file)) return next(url,context)
  if (/\.[m]?ts$/.test(file)) {
    return {shortCircuit:true,format:'module',source:tracer.transform(await readFile(file,'utf8'),file,true)}
  }
  const result = await next(url,context)
  if (result.format==='module') result.source = tracer.transform(result.source.toString(),file,true)
  return result
}

// TypeScript projects often omit file extensions or use the emitted .js name.
export async function resolve(specifier,context,next) {
  try {
    return await next(specifier,context)
  } catch (error) {
    if (error.code!=='ERR_MODULE_NOT_FOUND' || !context.parentURL?.endsWith('ts') ||
        !specifier.startsWith('.')) throw error
    for (const candidate of [specifier.replace(/\.js$/, '')+'.ts',specifier+'/index.ts']) {
      try {return await next(candidate,context)} catch {}
    }
    throw error
  }
}
