import type { IncomingMessage, ServerResponse } from 'node:http'
import { DockService, HttpError, publicError, ROUTE_PREFIX } from './service.js'
import { ACCOUNT_IMPORT_MAX_BYTES } from './validation.js'
const MAX_BODY=128*1024
// Saving a model draft sends the entire catalog, including reasoning ladders.
const MAX_MODEL_BODY=2*1024*1024
export async function readBody(req:IncomingMessage,maxBytes=MAX_BODY):Promise<unknown> {
  if (req.headers['content-type']?.split(';',1)[0].trim().toLowerCase()!=='application/json') throw new HttpError(415,'请使用 application/json。','CONTENT_TYPE')
  let size=0
  const chunks:Buffer[]=[]
  for await (const chunk of req) {const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=bytes.length;if (size>maxBytes)throw new HttpError(413,'请求内容过大。','BODY_TOO_LARGE');chunks.push(bytes)}
  try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)) || '{}')} catch {throw new HttpError(400,'JSON 格式无效。','INVALID_JSON')}
}
function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false
  try {
    const url = new URL(`http://${host}`)
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
      && (hostname === 'localhost' || hostname === '::1' || /^127(?:\.\d{1,3}){3}$/.test(hostname))
  } catch { return false }
}
export function guardOrigin(req:IncomingMessage):void {
  if (req.headers['sec-fetch-site']==='cross-site') throw new HttpError(403,'不允许跨站请求。','ORIGIN')
  if (!isLoopbackHost(req.headers.host)) throw new HttpError(403,'请求目标不是本机服务。','ORIGIN')
  const origin=req.headers.origin
  if (!origin || origin==='null') {if (origin==='null') throw new HttpError(403,'不允许不透明来源请求。','ORIGIN');return}
  try {
    const parsed = new URL(origin)
    const secure = req.socket && 'encrypted' in req.socket && req.socket.encrypted === true
    const protocol = secure ? 'https:' : 'http:'
    if (parsed.origin !== origin || parsed.protocol !== protocol || parsed.host !== req.headers.host
      || !isLoopbackHost(parsed.host) || !isLoopbackHost(req.headers.host)) throw new Error()
  } catch {throw new HttpError(403,'请求来源不匹配。','ORIGIN')}
}
export function handleHttp(service:DockService, req:IncomingMessage, res:ServerResponse, ownerSignal?:AbortSignal):Promise<void> {
  return (async()=>{
    const controller=new AbortController()
    const aborted=()=>controller.abort(new DOMException('请求已取消。','AbortError'))
    const disconnected=()=>{if(!res.writableFinished&&!res.writableEnded)aborted()}
    req.on('aborted',aborted)
    res.on?.('close',disconnected)
    const signal=ownerSignal?AbortSignal.any([ownerSignal,controller.signal]):controller.signal
    res.setHeader('content-type','application/json; charset=utf-8')
    res.setHeader('cache-control','no-store')
    res.setHeader('x-content-type-options','nosniff')
    try {
      guardOrigin(req)
      signal.throwIfAborted()
      const path=new URL(req.url || '/', 'http://localhost').pathname.slice(ROUTE_PREFIX.length)
      const limit=(path==='/studio/run'||path==='/studio/web')?28*1024*1024:path==='/accounts/import-file'?ACCOUNT_IMPORT_MAX_BYTES:path==='/models/save'?MAX_MODEL_BODY:MAX_BODY
      const result=await service.dispatch(req.method || 'GET',path,req.method==='POST'?await readBody(req,limit):{},{signal})
      if(!res.destroyed){res.statusCode=200;res.end(JSON.stringify(result))}
    } catch(error) {if(!res.destroyed){const safe=publicError(error);res.statusCode=safe.status;res.end(JSON.stringify({ok:false,error:safe.error,code:safe.code}))}}
    finally{req.removeListener('aborted',aborted);res.removeListener?.('close',disconnected)}
  })()
}
export const ROUTES=['/state','/diagnostics','/studio/run','/studio/share','/studio/gallery','/studio/web','/login/start','/login/status','/login/cancel','/login/confirm','/conversations/transfer','/confirmations/list','/confirmations/answer','/accounts/verify','/accounts/import','/accounts/export','/accounts/import-file','/quota','/quota/warning','/quota/refresh','/quotas/refresh','/checkin','/checkin/status','/checkin/all','/checkin/settings','/accounts/save','/accounts/activate','/accounts/auto-switch','/accounts/remove','/accounts/check','/work-timeouts','/models/save','/models/discover','/models/test','/activities/clear'] as const
