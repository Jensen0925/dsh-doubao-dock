import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { atomicReplaceUtf8File, readBoundedUtf8File } from './file-io.js'
import { InputError } from './validation.js'
import { modelTestImages } from './doubao/client.js'
import type { DoubaoImage } from './doubao/protocol.js'

const MiB = 1024 * 1024
export function imageType(data: Buffer): string | undefined {
  if (data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png'
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg'
  if (data.toString('ascii',0,4) === 'RIFF' && data.toString('ascii',8,12) === 'WEBP') return 'image/webp'
  if (/^GIF8[79]a$/.test(data.toString('ascii',0,6))) return 'image/gif'
}
type Item = { id:string; prompt:string; date:string; favorite:boolean; bytes:number; type:string }
type Album = { enabled:boolean; items:Item[] }
const validId = (id:unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)

async function download(url:string, signal:AbortSignal, request:typeof fetch) {
  const response = await request(url,{signal, redirect:'error',credentials:'omit'})
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 16 * MiB) {
    void response.body?.cancel().catch(()=>{})
    throw new InputError('下载作品失败或文件超过 16 MiB。')
  }
  const reader = response.body.getReader()
  const parts:Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const {done,value} = await reader.read()
      if (done) break
      if ((size += value.byteLength) > 16 * MiB) throw new InputError('单张作品超过 16 MiB。')
      parts.push(Buffer.from(value))
    }
    return Buffer.concat(parts,size)
  } finally { void reader.cancel().catch(()=>{}); reader.releaseLock() }
}

/** Original bytes and explicitly opted-in prompts only. No historical messages or signed CDN URLs on disk. */
export class Gallery {
  private readonly path:string
  private readonly saving = new Map<string,{tail:Promise<number>; stop:AbortController}>()
  constructor(directory:string, private readonly request:typeof fetch = fetch) {
    this.path = join(directory,'gallery')
  }
  private dir(owner:string) { return join(this.path,createHash('sha256').update(owner).digest('hex')) }
  list(owner:string):Album {
    const file = join(this.dir(owner),'index.json')
    if (!existsSync(file)) return {enabled:false,items:[]}
    const data = JSON.parse(readBoundedUtf8File(file,6 * MiB)) as Album
    if (!Array.isArray(data.items) || data.items.length > 100 || data.items.some(row=> !validId(row.id)
      || typeof row.prompt !== 'string' || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > 16 * MiB
      || !/^image\/(png|jpeg|gif|webp)$/.test(row.type))) throw new InputError('画廊索引异常，已停止写入。')
    return {enabled:data.enabled===true,items:data.items}
  }
  private write(owner:string, album:Album) {
    const dir = this.dir(owner)
    mkdirSync(dir,{recursive:true,mode:0o700})
    atomicReplaceUtf8File(join(dir,'index.json'),JSON.stringify(album))
  }
  private cancelSaves(owner:string) {
    this.saving.get(owner)?.stop.abort()
    this.saving.delete(owner)
  }
  forget(owner:string) {
    this.cancelSaves(owner)
    rmSync(this.dir(owner),{recursive:true,force:true})
  }
  change(owner:string, action:unknown, id:unknown, value:unknown) {
    const album = this.list(owner)
    if (action==='enable' && typeof value==='boolean') album.enabled=value
    else {
      const item = album.items.find(row=>row.id===id)
      if (!item) throw new InputError('找不到当前账号的作品。')
      if (action==='favorite' && typeof value==='boolean') item.favorite=value
      else if (action==='delete') album.items=album.items.filter(row=>row!==item)
      else throw new InputError('无效的画廊操作。')
    }
    this.write(owner,album)
    if (!album.enabled) this.cancelSaves(owner)
    if (action==='delete' && validId(id)) rmSync(join(this.dir(owner),id),{force:true})
    return album
  }
  read(owner:string, ids:unknown, zip:boolean) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(validId) || (!zip && ids.length!==1)) throw new InputError('请选择作品。')
    const {items} = this.list(owner)
    const entries:Record<string,Buffer> = {}
    let bytes=0
    for (const id of new Set(ids)) {
      const item=items.find(row=>row.id===id)
      if (!item) throw new InputError('找不到当前账号的作品。')
      if ((bytes+=item.bytes)>32*MiB) throw new InputError('单次打包最多 32 MiB，请分批下载。')
      const data=readFileSync(join(this.dir(owner),item.id))
      if (data.length!==item.bytes || imageType(data)!==item.type) throw new InputError('作品文件损坏。')
      if (!zip) return {type:item.type, data:data.toString('base64')}
      entries['doubao-'+item.id+'.'+item.type.slice(6)]=data
    }
    return {type:'application/zip',data:Buffer.from(zipSync(entries,{level:0})).toString('base64')}
  }
  async save(owner:string,prompt:string,images:DoubaoImage[],signal:AbortSignal):Promise<number> {
    if (!images.length || signal.aborted || !this.list(owner).enabled) return 0
    // A background save can outlive its generation lease. Queue subsequent
    // batches per album, and invalidate both queued and running work on removal.
    const prior=this.saving.get(owner)
    const stop=prior?.stop ?? new AbortController()
    const combined=AbortSignal.any([signal,stop.signal])
    const tail=(prior?.tail ?? Promise.resolve(0)).catch(()=>0)
      .then(()=>this.saveBatch(owner,prompt,images,combined))
    this.saving.set(owner,{tail,stop})
    try { return await tail }
    finally { if (this.saving.get(owner)?.tail===tail) this.saving.delete(owner) }
  }
  private async saveBatch(owner:string,prompt:string,images:DoubaoImage[],signal:AbortSignal):Promise<number> {
    let count=0
    for (const {url} of modelTestImages(images)) {
      if (signal.aborted || !this.list(owner).enabled) break
      let data:Buffer
      try { data=await download(url,AbortSignal.any([signal,AbortSignal.timeout(20_000)]),this.request) }
      catch { continue }
      if (signal.aborted) break
      const type=imageType(data)
      if (!type) continue
      const album=this.list(owner)
      if (!album.enabled) break
      // Never silently evict a user's work.
      if (album.items.length>=100 || album.items.reduce((n,i)=>n+i.bytes,0)+data.length>256*MiB) break
      const item={id:randomUUID(),prompt:prompt.slice(0,8000),date:new Date().toISOString(),favorite:false,bytes:data.length,type}
      const file=join(this.dir(owner),item.id)
      writeFileSync(file,data,{flag:'wx',mode:0o600})
      album.items.unshift(item)
      try { this.write(owner,album) }
      catch (error) { rmSync(file,{force:true}); throw error }
      count++
    }
    return count
  }
}
