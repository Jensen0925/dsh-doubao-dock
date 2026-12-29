/** Standalone development host; the shipped plugin does not depend on this server. */
import { createServer } from 'node:http'
import { readFileSync, mkdtempSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { DockStore } from '../src/store.js'
import { checkinDate, DockService, ROUTE_PREFIX } from '../src/service.js'
import { handleHttp } from '../src/http.js'
import type { BrowserLoginManager, BrowserLoginOptions, LoginStatus } from '../src/auth.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import type { BrowserCheckinOptions } from '../src/doubao/browser-checkin.js'
import type { Account } from '../src/types.js'
const demo=process.argv.includes('--demo')
const directory=demo?mkdtempSync(join(tmpdir(),'doubao-dock-demo-')):resolve('.preview-data')
const store=new DockStore(directory)
if(demo){
  for(const [label,key] of [['日常开发','demo-account-development'],['备用空间','demo-account-backup']]) store.saveSession({cookie:'sessionid='+key,userAgent:'DEMO',query:{aid:'demo',device_id:'demo'},capturedAt:new Date().toISOString()},{userId:key,nickname:label},label,'browser')
  store.mutate(d=>{d.models=[
    {id:'demo-doubao-thinking',name:'豆包 2.1 Pro',modelItemKey:'5',mode:'work',source:'remote',badge:'0.65x',enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:true,reasoningLevels:[{id:'3',name:'低',level:3},{id:'8',name:'中',level:8},{id:'5',name:'高',level:5}],tools:true,thinking:'auto'},
    {id:'demo-doubao-fast',name:'豆包 2.1 Lite',modelItemKey:'seed-lite-7b',mode:'work',source:'remote',badge:'限时优惠 0.01x',enabled:true,contextWindow:128000,maxTokens:4096,images:false,reasoning:false,tools:true,thinking:'auto'},
    {id:'demo-auto',name:'自动',modelItemKey:'9',mode:'work',source:'remote',badge:'小额免费',enabled:false,contextWindow:128000,maxTokens:4096,images:false,reasoning:false,tools:false,thinking:'auto'},
    {id:'demo-glm-new',name:'GLM 5.4',modelItemKey:'demo-glm-new',mode:'work',source:'remote',badge:'新上线 0.80x',enabled:false,contextWindow:128000,maxTokens:4096,images:false,reasoning:false,tools:true,thinking:'auto'}
  ];for(const a of d.accounts){d.health[a.id]={state:'available',checkedAt:new Date().toISOString(),latencyMs:a.label==='日常开发'?286:412};d.checkinChecks[a.id]={date:checkinDate(),checkedAt:new Date().toISOString(),status:'pending',message:'今日尚未签到。'}}})
  store.activity('account.save','success');store.activity('models.save','success');store.activity('connection.check','success')
}
function demoLogin(options:BrowserLoginOptions):BrowserLoginManager {
 let status:LoginStatus={state:'idle',message:'演示登录，不会打开真实浏览器'}
 let timer:ReturnType<typeof setTimeout>|undefined
 let generation=0
 const save=async()=>{const id=String(++generation);await options.onSession({cookie:'sessionid=demo-signed-in-'+id,userAgent:'DEMO',query:{aid:'demo',device_id:'demo'},capturedAt:new Date().toISOString()},{userId:'demo-login-'+id,nickname:'新登录的演示账号'});status={state:'success',message:'演示账号已连接'}}
 return {status:()=>({...status}),start:()=>{status={state:'waiting',message:'演示登录中… 不会打开真实浏览器'};timer=setTimeout(()=>{void save()},1000);return{...status}},cancel:async()=>{clearTimeout(timer);status={state:'cancelled',message:'已取消演示登录'};return{...status}},importCookie:async()=>{await save();return{...status}}} as unknown as BrowserLoginManager
}
const demoCheckins=new Set<string>()
const service=new DockService({store,preview:true,...(demo?{createLogin:demoLogin,checkinStatusBrowser:async({expectedUserId}:BrowserCheckinOptions)=>{
  const account=store.snapshot().accounts.find(account=>account.identity?.userId===expectedUserId)
  return{status:account&&demoCheckins.has(account.id)?'already' as const:'pending' as const}
},accountSwitchSupported:true,createClient:(account:Account)=>({
  testModel:async()=>({latencyMs:286}),
  listModels:async()=>store.snapshot().models,
  getIdentity:async()=>{
    const userId=account.identity?.userId?.trim()||`demo-session-${createHash('sha256').update(account.session.cookie).digest('hex').slice(0,24)}`
    return{...account.identity,userId,nickname:account.identity?.nickname||'演示账号'}
  },
  checkin:async()=>{if(demoCheckins.has(account.id))return{status:'already'};demoCheckins.add(account.id);return{status:'success',reward:20}},
  getQuota:async()=>{
    const available=3280+(demoCheckins.has(account.id)?20:0)
    return{planName:'演示套餐',available,expiringSoon:30.22,windows:[{name:'套餐积分',remaining:available,total:5000,unit:'积分'},{name:'活动赠送',remaining:200,total:200,unit:'积分'}],updatedAt:new Date().toISOString()}
  },
}) as unknown as DoubaoClient}:{})})
const runtime=await build({stdin:{contents:`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {createPortal} from 'react-dom';
const mounts=new Map();
const settingsStore={create:()=>({actions:{openSection(sectionId){
  if(sectionId!=='dsh-doubao-dock')return;
  document.querySelector('#dbd-tab-accounts')?.click();
  const root=document.getElementById('root');
  root.dataset.settingsJump=String(Number(root.dataset.settingsJump||0)+1);
  root.scrollIntoView({block:'start'});
}}})};
const slots={
  inject(name,fn){return fn()},
  entries(name){return name==='sidebar.settings'?[{store:settingsStore}]:[]},
  register(meta,Component){
    const target=meta.name==='settings.section'?'root':meta.name==='conversation.input.right'?'preview-composer-slot':meta.name==='conversation.input.dock'?'preview-confirmation':null;
    if(!target||mounts.has(target))return()=>{};
    const mount=createRoot(document.getElementById(target));mounts.set(target,mount);
    const props={...meta.inject?.(),sessionId:new URLSearchParams(location.search).has('confirmation')?'preview-session':undefined,useProjection:()=>({next:{provider:'doubao'}})};
    mount.render(React.createElement(Component,props));
    return()=>{mount.unmount();mounts.delete(target)};
  }
};
window.__ModuleLoader__={load(def){
  const plugin=def.factory(id=>{if(id==='react')return React;if(id==='react-dom')return{createPortal};throw Error('Unknown preview module '+id)});
  plugin.apply({effect(fn){return fn()},slots,get(name){return name==='slots'?slots:undefined}});
}};
`,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser',define:{'process.env.NODE_ENV':'"development"'},logLevel:'silent'})
const html=`<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>豆包驿站 · UI 审核预览</title><style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #f8f9fa; color: #20262c; font: 14px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    .preview-bar { padding: 10px 24px; border-bottom: 1px solid #e5e7eb; background: #fff; color: #687178; display: flex; align-items: center; justify-content: space-between; gap: 16px; font-size: 12px; line-height: 1.7; }
    .preview-bar b { font-weight: 600; color: #333; }
    .preview-controls { display: flex; flex-shrink: 0; align-items: center; gap: 16px; }
    .preview-bar button { border: 0; background: none; color: inherit; font: inherit; cursor: pointer; white-space: nowrap; padding: 4px 0; }
    .preview-bar button:hover { color: #198568; }
    .preview-bar button:focus-visible { outline: 3px solid #74bca8; outline-offset: 3px; border-radius: 3px; }
    #root { max-width: 1140px; margin: 32px auto; padding: 0 28px 36px; }
    .preview-composer { max-width: 1040px; margin: 0 auto 40px; padding: 22px 28px 28px; }
    .preview-composer h2 { margin: 0 0 8px; font-size: 16px; }
    .preview-composer-note { margin: 0 0 20px; color: #77817c; font-size: 12px; line-height: 1.7; }
    .preview-composer-box { border: 1px solid #e0e3e7; border-radius: 24px; background: #fff; min-height: 180px; padding: 22px 18px 14px; display: flex; flex-direction: column; box-shadow: 0 8px 28px #00000005; }
    .preview-composer-placeholder { color: #a2a8b0; font-size: 16px; flex: 1; min-height: 100px; }
    .preview-composer-controls { display: flex; justify-content: flex-end; align-items: center; gap: 12px; flex-wrap: wrap; }
    .preview-model { color: #77817c; font-size: 12px; white-space: nowrap; }
    .dark .preview-composer-box { background: #1c2024; border-color: #353a3f; }
    .dark body { background: #15181b; color: #e8edf0; }
    .dark .preview-bar { background: #1c2024; border-color: #353a3f; }
    .dark .preview-bar b { color: #e8edf0; }
    .dark .preview-bar button:hover { color: #58bf9a; }
    noscript p { max-width: 1084px; margin: 32px auto; padding: 20px; }
    @media (max-width: 600px) {
      #root { margin: 16px auto; padding: 0 14px; }
      .preview-bar { padding: 10px 14px; gap: 8px; align-items: flex-start; flex-wrap: wrap; }
      .preview-controls { margin-left: auto; gap: 18px; }
      .preview-composer { padding: 18px 14px; }
      .preview-composer-controls { gap: 8px; }
      .preview-model { font-size: 11px; }
    }

html[data-theme] .preview-bar .preview-controls button:hover{color:var(--dsw-alias-brand-primary)}
.preview-bar button:focus-visible{outline:2px solid #5686fe;outline-offset:2px}
:root{--dsw-alias-label-primary:#111215;--dsw-alias-label-secondary:#646971;--dsw-alias-label-tertiary:#858a93;--dsw-alias-border-l2:#dedfe3;--dsw-alias-border-l1:#ededf0;--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#f6f7f8;--dsw-alias-bg-layer-2:#fff;--dsw-alias-bg-overlay:#fff;--dsw-alias-brand-primary:#5686fe;--preview-bg:#f6f7f8;--preview-success:#24a950}
:root[data-theme=dark]{--dsw-alias-label-primary:#e6e6e6;--dsw-alias-label-secondary:#b6b8be;--dsw-alias-label-tertiary:#999;--dsw-alias-border-l2:#36373b;--dsw-alias-border-l1:#2c2d31;--dsw-alias-bg-base:#1c1d21;--dsw-alias-bg-layer-1:#202126;--dsw-alias-bg-layer-2:#24262c;--dsw-alias-bg-overlay:#26282e;--preview-bg:#1c1d21;--preview-success:#3fb950}
html[data-theme] body{background:var(--preview-bg);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6}
html[data-theme] .preview-bar{max-width:1000px;margin:auto;padding:12px 22px;background:transparent;border:0;font-size:11px;color:var(--dsw-alias-label-tertiary)}
html[data-theme] .preview-bar b{font-weight:500;color:var(--dsw-alias-label-primary)}
.preview-controls{gap:8px}
.preview-bar .preview-controls button{border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:3px 10px;background:var(--dsw-alias-bg-base);line-height:20px;min-height:28px}
html[data-theme] #root{width:calc(100% - 40px);max-width:960px;margin:0 auto 24px;padding:22px 24px 25px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;min-width:0}
.dbd .dbd-preview-notice{display:none}
.dbd-prototype-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:20px;padding-top:13px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dbd-prototype-foot span{display:flex;align-items:center;gap:5px}
.dbd-prototype-foot .dbd-dot{background:var(--preview-success)}
html[data-theme] .preview-composer{max-width:960px;width:calc(100% - 40px);margin:0 auto 28px;padding:0 0 4px}
.preview-composer h2{font-size:13px;font-weight:500}
.preview-composer-note{font-size:11px;margin:5px 0 12px;color:var(--dsw-alias-label-tertiary)}
html[data-theme] .preview-composer-box{min-height:135px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);border-radius:16px;box-shadow:none;padding:16px}
.preview-composer-placeholder{font-size:14px;min-height:66px}
.preview-model{color:var(--dsw-alias-label-tertiary);font-size:11px}
@media(max-width:640px){html[data-theme] .preview-bar{padding:10px 14px;gap:8px;align-items:center}
.preview-bar>span{font-size:10px}
.preview-controls{margin-left:auto}
html[data-theme] #root{width:calc(100% - 24px);padding:16px;margin-bottom:20px;border-radius:12px}
html[data-theme] .preview-composer{width:calc(100% - 32px);padding:0}
.dbd-prototype-foot{flex-wrap:wrap;font-size:10px}}
</style></head><body><div class="preview-bar"><span><b>DEEPSEEK HARNESS</b>　/　插件开发预览　${demo?'· 演示数据，不会调用真实模型':'· 本地独立数据，测试模型可能消耗豆包工作额度'}</span><div class="preview-controls"><button id="theme" type="button">切换主题 ◐</button></div></div><main id="root"></main><section class="preview-composer" aria-label="输入框插件预览"><h2>输入框插件预览</h2><p class="preview-composer-note">账号入口与待处理事项 · ${demo?'演示数据，不会发送真实消息':'本机开发数据，仅用于查看账号入口'}</p><div id="preview-confirmation"></div><div class="preview-composer-box"><div class="preview-composer-placeholder">发送消息或创建任务…</div><div class="preview-composer-controls"><div id="preview-composer-slot"></div><span class="preview-model">豆包工作 · 输入框示意</span></div></div></section><script src="/runtime.js"></script><script src="/client.js"></script><script>document.getElementById('theme').onclick=()=>{const dark=document.documentElement.classList.toggle('dark');document.documentElement.dataset.theme=dark?'dark':'light';document.documentElement.style.colorScheme=dark?'dark':'light'};</script></body></html>`
const server=createServer((req,res)=>{
  const path=new URL(req.url || '/', 'http://localhost').pathname
  if(path.startsWith(ROUTE_PREFIX+'/')){void handleHttp(service,req,res);return}
  if(req.method!=='GET'){res.writeHead(405).end();return}
  if(path==='/'){res.setHeader('content-type','text/html; charset=utf-8');res.end(html)}
  else if(path==='/runtime.js'){res.setHeader('content-type','text/javascript');res.end(runtime.outputFiles[0].text)}
  else if(path==='/client.js'){res.setHeader('content-type','text/javascript');res.end(readFileSync(resolve('client.js')))}
  else{res.writeHead(404).end()}
})
const port=Number(process.env.PORT || 4173)
server.listen(port,'127.0.0.1',()=>{const address=server.address();const actualPort=address&&typeof address==='object'?address.port:port;console.log(`Doubao Dock preview: http://127.0.0.1:${actualPort}${demo?' (DEMO — no upstream calls)':''}`)})
