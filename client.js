/* Doubao Dock browser entry. React and slot services are owned by Harness. */
window.__ModuleLoader__.load({
  id: 'dsh-doubao-dock',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const ROUTE = '/plugins/dsh-doubao-dock'
    const REPOSITORY_URL = 'https://github.com/Jensen0925/dsh-doubao-dock'
    const ACCOUNT_BACKUP_MAX_BYTES = 2 * 1024 * 1024
    const ACCOUNT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
    const MIN_CONTEXT_WINDOW = 81920
    const MAX_CONTEXT_WINDOW = 1000000
    const WORK_TIMEOUT_FIELDS = [
      { key: 'firstResponseSeconds', label: '首段等待（秒）', max: 3600, initial: 180 },
      { key: 'idleSeconds', label: '空闲超时（秒）', max: 3600, initial: 180 },
      { key: 'totalMinutes', label: '单次总时限（分钟）', max: 240, initial: 30 },
    ]
    const DEFAULT_WORK_TIMEOUTS = Object.fromEntries(WORK_TIMEOUT_FIELDS.map(({ key, initial }) => [key, initial]))
    const CSS = `
.dbd{container:dbd-settings / inline-size;min-width:0;color:var(--dbd-ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;width:100%;max-width:none;padding:32px 0 26px;box-sizing:border-box;margin:0 auto}
/* Shared tokens include the credit portal, which is mounted directly under body.
   Host aliases win in auto mode; explicit plugin themes replace them below. */
.dbd,.dbd-chip,.dbd-credit-pop{
  color-scheme:light dark;
  --dbd-bg:var(--dsw-alias-bg-base,light-dark(#fff,#1c1d21));
  --dbd-panel:var(--dsw-alias-bg-layer-1,light-dark(#f6f7f8,#202126));
  --dbd-row:var(--dsw-alias-bg-layer-2,light-dark(#fff,#24262c));
  --dbd-overlay:var(--dsw-alias-bg-overlay,light-dark(#fff,#26282e));
  --dbd-ink:var(--dsw-alias-label-primary,light-dark(#111215,#e6e6e6));
  --dbd-secondary:var(--dsw-alias-label-secondary,light-dark(#646971,#b6b8be));
  --dbd-muted:var(--dsw-alias-label-tertiary,light-dark(#858a93,#999));
  --dbd-line:var(--dsw-alias-border-l2,light-dark(#dedfe3,#36373b));
  --dbd-divider:var(--dsw-alias-border-l1,light-dark(#ededf0,#2c2d31));
  --dbd-accent:var(--dsw-alias-brand-primary,#5686fe);
  --dbd-wash:color-mix(in srgb,var(--dbd-accent) 7%,transparent);
  --dbd-success:var(--dsw-alias-state-success-primary,light-dark(#24a950,#3fb950));
  --dbd-error:var(--dsw-alias-state-error-primary,light-dark(#dc4545,#f07272));
  --dbd-warning:var(--dsw-alias-state-warning-primary,light-dark(#a47724,#d8b974));
  --dbd-warning-bg:light-dark(#fff9ed,#373124);
  --dbd-warning-line:light-dark(#efddb7,#5c4e31);
  --dbd-hover:light-dark(#0000000c,#ffffff0d);
  --dbd-star:#eeb63d;
  --dbd-switch-thumb:#fff;
  --dbd-backdrop:#111a2580;
  --dbd-shadow-soft:0 5px 18px #00000007;
  --dbd-shadow-modal:0 25px 80px #0003;
  --dbd-shadow-popover:0 12px 35px #0002;
  --dbd-shadow-credit:0 16px 42px #0003;
  --dbd-shadow-thumb:0 1px 3px #0002;
}
/* Explicit light/dark from the host override the OS. auto (and an unset mode)
   follows the OS. Legacy .dark only applies without a recognized data-theme. */
:root:not([data-theme="auto"],[data-theme="light"],[data-theme="dark"]) :is(.dark .dbd,.dark .dbd-chip,.dark .dbd-credit-pop){color-scheme:dark}
:root[data-theme="light"] :is(.dbd,.dbd-chip,.dbd-credit-pop){color-scheme:light}
:root[data-theme="dark"] :is(.dbd,.dbd-chip,.dbd-credit-pop){color-scheme:dark}
/* The plugin's explicit theme is independent of host aliases and legacy .dark
   rules, while auto keeps the host palette and transparent surfaces. The repeated
   root selector ties legacy specificity and wins by appearing after host rules. */
:root:root .dbd[data-dbd-theme="light"],:root:root .dbd-chip[data-dbd-theme="light"],:root:root .dbd-credit-pop[data-dbd-theme="light"]{
  color-scheme:light;
  --dbd-bg:#fff;--dbd-panel:#f6f7f8;--dbd-row:#fff;--dbd-overlay:#fff;
  --dbd-ink:#111215;--dbd-secondary:#646971;--dbd-muted:#858a93;
  --dbd-line:#dedfe3;--dbd-divider:#ededf0;--dbd-accent:#5686fe;
  --dbd-success:#24a950;--dbd-error:#dc4545;--dbd-warning:#a47724;
  --dbd-warning-bg:#fff9ed;--dbd-warning-line:#efddb7;--dbd-hover:#0000000c;
}
:root:root .dbd[data-dbd-theme="dark"],:root:root .dbd-chip[data-dbd-theme="dark"],:root:root .dbd-credit-pop[data-dbd-theme="dark"]{
  color-scheme:dark;
  --dbd-bg:#1c1d21;--dbd-panel:#202126;--dbd-row:#24262c;--dbd-overlay:#26282e;
  --dbd-ink:#e6e6e6;--dbd-secondary:#b6b8be;--dbd-muted:#999;
  --dbd-line:#36373b;--dbd-divider:#2c2d31;--dbd-accent:#5686fe;
  --dbd-success:#3fb950;--dbd-error:#f07272;--dbd-warning:#d8b974;
  --dbd-warning-bg:#373124;--dbd-warning-line:#5c4e31;--dbd-hover:#ffffff0d;
}
:root:root .dbd[data-dbd-theme="light"],:root:root .dbd[data-dbd-theme="dark"],
:root:root .dbd-chip[data-dbd-theme="light"],:root:root .dbd-chip[data-dbd-theme="dark"]{
  background-color:var(--dbd-bg);
}
:root:root .dbd-chip[data-dbd-theme]{border-radius:9px}
:root:root .dbd-chip[data-dbd-theme="light"] .dbd-chip-trigger,
:root:root .dbd-chip[data-dbd-theme="dark"] .dbd-chip-trigger{background:var(--dbd-bg)}
:root:root .dbd-chip[data-dbd-theme="light"] .dbd-chip-trigger:hover,
:root:root .dbd-chip[data-dbd-theme="light"] .dbd-chip-trigger[aria-expanded=true]{background:var(--dbd-panel)}
:root:root .dbd-chip[data-dbd-theme="dark"] .dbd-chip-trigger:hover,
:root:root .dbd-chip[data-dbd-theme="dark"] .dbd-chip-trigger[aria-expanded=true]{background:var(--dbd-panel)}
.dbd *{box-sizing:border-box}
.dbd button,.dbd input,.dbd select{font:inherit}
.dbd button{cursor:pointer}
.dbd button:disabled{cursor:not-allowed;opacity:.5}
.dbd button:focus-visible,.dbd a:focus-visible,.dbd input:focus-visible,.dbd select:focus-visible{outline:3px solid var(--dbd-accent);outline-offset:3px}
.dbd a{color:var(--dbd-accent);text-decoration:none}
.dbd a:hover{text-decoration:underline}
.dbd h1,.dbd h2,.dbd h3,.dbd p{margin:0}
.dbd svg{display:block;flex-shrink:0}
.dbd .dbd-top,.dbd .dbd-brand,.dbd .dbd-row,.dbd .dbd-actions,.dbd .dbd-section-head,.dbd .dbd-account-top,.dbd .dbd-model-heading{display:flex;align-items:center}
.dbd-top{justify-content:space-between;gap:24px;margin-bottom:25px}
.dbd-brand{gap:13px}
.dbd-logo{overflow:hidden;width:44px;height:44px;border-radius:14px;background:var(--dbd-wash);color:var(--dbd-accent);display:grid;place-items:center;border:1px solid color-mix(in srgb,var(--dbd-accent) 15%,transparent)}
.dbd h1{font-size:20px;line-height:1.4;font-weight:650;letter-spacing:-.4px}
.dbd-subtitle{font-size:12px;color:var(--dbd-muted);margin-top:3px!important}
.dbd[data-dbd-theme="auto"] .dbd-link-button{--dbd-link-border:var(--dsw-alias-border-l3);--dbd-link-hover:var(--dsw-alias-interactive-bg-hover)}
.dbd a.dbd-link-button{display:inline-flex;align-items:center;flex:none;gap:5px;height:28px;padding:0 8.5px;border-radius:var(--dsw-radius-sm,5px);color:var(--dbd-secondary);font-size:12px;font-weight:400;line-height:16px;white-space:nowrap;
  /* Chromium rounds fractional borders up to 1 CSS pixel. */
  box-shadow:inset 0 0 0 .5px var(--dbd-link-border,var(--dbd-line))}
.dbd a.dbd-link-button:is(:hover,:focus-visible){color:var(--dbd-ink);--dbd-link-border:var(--dbd-muted);background:var(--dbd-link-hover,light-dark(#fafafb,var(--dbd-hover)));text-decoration:none}
@media(forced-colors:active){.dbd a.dbd-link-button{border:1px solid LinkText}}
.dbd-link-button .dbd-star{color:var(--dbd-muted);transition:color .12s ease}
.dbd-link-button:is(:hover,:focus-visible) .dbd-star{color:var(--dbd-star)}
.dbd-tabs{display:flex;gap:27px;border-bottom:1px solid var(--dbd-line);margin-bottom:27px;overflow-x:auto}
.dbd-tab{display:flex;align-items:center;gap:7px;white-space:nowrap;border:0;background:none;color:var(--dbd-muted);padding:0 1px 14px;font-size:13px;border-bottom:2px solid transparent;margin-bottom:-1px}
.dbd-tab[aria-selected=true]{color:var(--dbd-accent);border-bottom-color:var(--dbd-accent);font-weight:600}
.dbd-tab-count{min-width:18px;font-size:10px;line-height:18px;border-radius:5px;background:var(--dbd-panel);color:var(--dbd-muted);padding:0 5px;text-align:center}
.dbd-section-head{justify-content:space-between;gap:16px;margin-bottom:17px;flex-wrap:wrap}
.dbd h2{font-size:16px;font-weight:650;letter-spacing:-.2px}
.dbd-description{font-size:12px;color:var(--dbd-muted);margin-top:4px!important}
.dbd-actions{gap:8px;flex-wrap:wrap}
.dbd-btn{display:inline-flex;justify-content:center;align-items:center;gap:6px;min-height:34px;border-radius:7px;border:1px solid var(--dbd-line);background:var(--dbd-bg);color:var(--dbd-ink);padding:6px 11px;font-size:12px;line-height:20px;transition:background .15s,border-color .15s}
.dbd-btn:hover:not(:disabled){background:var(--dbd-panel);border-color:color-mix(in srgb,var(--dbd-ink) 24%,var(--dbd-line))}
.dbd-btn-primary{background:var(--dbd-ink);border-color:var(--dbd-ink);color:var(--dbd-bg)}
.dbd-btn-primary:hover:not(:disabled){background:var(--dbd-ink);border-color:var(--dbd-ink);opacity:.85}
.dbd-btn-quiet{background:transparent;border-color:transparent;color:var(--dbd-muted)}
.dbd-btn-danger{color:var(--dbd-error)}
.dbd-notice{display:flex;align-items:flex-start;gap:10px;background:var(--dbd-wash);border:1px solid color-mix(in srgb,var(--dbd-accent) 17%,transparent);padding:13px 15px;border-radius:9px;color:var(--dbd-accent);font-size:12px;margin-bottom:20px}
.dbd-notice strong{display:block;font-weight:600;margin-bottom:2px}
.dbd-notice p{color:var(--dbd-secondary)}
.dbd-notice,.dbd-model-profile{overflow-wrap:anywhere}
.dbd-notice svg{margin-top:2px}
.dbd-notice-warning{background:var(--dbd-warning-bg);border-color:var(--dbd-warning-line);color:var(--dbd-warning)}
.dbd-flash{display:flex;align-items:center;gap:9px;border-radius:8px;padding:11px 13px;margin-bottom:18px;background:var(--dbd-wash);color:var(--dbd-accent);font-size:12px}
.dbd-flash-error{background:color-mix(in srgb,var(--dbd-error) 8%,var(--dbd-bg));color:var(--dbd-error)}
.dbd-flash .dbd-icon-btn{margin-left:auto}
.dbd-icon-btn{display:inline-flex;align-items:center;justify-content:center;padding:4px;background:none;border:0;color:inherit;border-radius:5px}
.dbd-account-list{border:1px solid var(--dbd-line);border-radius:11px;overflow:hidden}
.dbd-account{position:relative;padding:21px 22px;background:var(--dbd-bg)}
.dbd-account+.dbd-account{border-top:1px solid var(--dbd-line)}
.dbd-account[data-active=true]{background:color-mix(in srgb,var(--dbd-accent) 3%,var(--dbd-bg))}
.dbd-account[data-active=true]:before{position:absolute;content:"";width:3px;left:0;top:16px;bottom:16px;background:var(--dbd-accent);border-radius:0 3px 3px 0}
.dbd-account-top{gap:9px;margin-bottom:10px;flex-wrap:wrap}
.dbd-account-name{font-size:14px;font-weight:600;min-width:0;max-width:100%;overflow-wrap:anywhere}
.dbd-badge{display:inline-flex;align-items:center;gap:5px;border-radius:5px;padding:2px 6px;font-size:10px;font-weight:500;background:var(--dbd-panel);color:var(--dbd-muted);white-space:nowrap}
.dbd-badge-green{color:var(--dbd-accent);background:var(--dbd-wash)}
.dbd-account-body{display:flex;justify-content:space-between;align-items:center;gap:20px}
.dbd-account-meta{display:flex;gap:12px;align-items:center;flex-wrap:wrap;color:var(--dbd-muted);font-size:11px}
.dbd-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dbd-endpoint{font-size:11px;color:var(--dbd-muted);margin-top:7px;word-break:break-all}
.dbd-health{display:inline-flex;align-items:center;gap:5px}
.dbd-dot{width:6px;height:6px;border-radius:50%;background:var(--dbd-muted);display:inline-block;flex:none}
.dbd-dot-good{background:var(--dbd-success)}
.dbd-dot-bad{background:var(--dbd-error)}
.dbd-account .dbd-actions{flex-wrap:nowrap}
.dbd-account .dbd-btn{min-height:29px;padding:3px 8px;font-size:11px}
.dbd-footnote{display:flex;gap:7px;align-items:flex-start;font-size:11px;color:var(--dbd-muted);margin-top:15px;line-height:1.7}
.dbd-footnote svg{margin-top:2px}
.dbd-empty{border:1px dashed var(--dbd-line);border-radius:11px;text-align:center;padding:45px 24px;background:var(--dbd-panel)}
.dbd-empty-icon{width:48px;height:48px;border:1px solid var(--dbd-line);border-radius:14px;display:grid;place-items:center;margin:0 auto 14px;background:var(--dbd-bg);color:var(--dbd-accent)}
.dbd-empty h3{font-size:14px;font-weight:600;margin-bottom:6px}
.dbd-empty p{font-size:12px;color:var(--dbd-muted);max-width:400px;margin:0 auto 17px}
.dbd-steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:27px;padding:20px 0;border-top:1px solid var(--dbd-line)}
.dbd-step{display:flex;gap:10px}
.dbd-step-number{width:21px;height:21px;flex:none;display:grid;place-items:center;background:var(--dbd-wash);border-radius:6px;font:11px ui-monospace,monospace;color:var(--dbd-accent)}
.dbd-step strong{font-size:12px;font-weight:550}
.dbd-step p{font-size:11px;color:var(--dbd-muted);margin-top:3px}
.dbd-bottom{display:flex;justify-content:space-between;gap:12px;align-items:center;margin-top:35px;padding-top:15px;border-top:1px solid var(--dbd-line);font-size:10px;color:var(--dbd-muted)}
.dbd-bottom-status{display:flex;align-items:center;gap:5px;white-space:nowrap}
.dbd-toolbar{display:flex;justify-content:space-between;gap:10px;margin-bottom:16px}
.dbd-search{position:relative;max-width:330px;flex:1}
.dbd-search svg{position:absolute;left:11px;top:10px;color:var(--dbd-muted)}
.dbd input,.dbd select{color:var(--dbd-ink);background:var(--dbd-bg);border:1px solid var(--dbd-line);border-radius:7px;padding:8px 10px;min-height:35px;font-size:12px;width:100%}
.dbd input::placeholder{color:var(--dbd-muted);opacity:.75}
.dbd-search input{padding-left:34px}
.dbd-toolbar select{width:auto}
.dbd-model-list{display:flex;flex-direction:column;border:1px solid var(--dbd-line);border-radius:10px;overflow:hidden}
.dbd-model{background:var(--dbd-bg);padding:18px 20px}
.dbd-model+.dbd-model{border-top:1px solid var(--dbd-line)}
.dbd-model-heading{gap:12px}
.dbd-model-title{flex:1;min-width:0;cursor:pointer}
.dbd-model-title strong{font-size:13px;font-weight:600;word-break:break-word}
.dbd input.dbd-model-check{width:16px;height:16px;min-height:16px;flex:none;margin:0;padding:0;accent-color:var(--dbd-accent);cursor:pointer}
.dbd input.dbd-model-check:disabled{cursor:not-allowed;opacity:.6}
.dbd-model-tags{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:12px 0 0 28px}
.dbd-model-fields{padding-top:14px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
.dbd-field{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--dbd-ink)}
.dbd-field span{font-size:11px;color:var(--dbd-muted)}
.dbd-checks{display:flex;gap:17px;margin-top:15px;flex-wrap:wrap}
.dbd-check{display:inline-flex;gap:7px;align-items:center;font-size:11px}
.dbd-check input{width:13px;min-height:13px;height:13px;margin:0;accent-color:var(--dbd-accent)}
.dbd-savebar{position:sticky;bottom:12px;border:1px solid var(--dbd-line);background:var(--dbd-bg);padding:12px 15px;border-radius:9px;display:flex;justify-content:space-between;align-items:center;gap:15px;margin-top:18px;box-shadow:var(--dbd-shadow-soft)}
.dbd-savebar-text{font-size:11px;color:var(--dbd-muted)}
.dbd-savebar-text[data-dirty=true]{color:var(--dbd-accent)}
.dbd-records{border:1px solid var(--dbd-line);border-radius:10px;overflow:hidden}
.dbd-record{display:grid;grid-template-columns:24px 1fr auto;gap:9px;align-items:start;padding:15px 17px}
.dbd-record+.dbd-record{border-top:1px solid var(--dbd-line)}
.dbd-record-icon{width:22px;height:22px;border-radius:6px;display:grid;place-items:center;background:var(--dbd-wash);color:var(--dbd-accent)}
.dbd-record-icon[data-status=error]{background:color-mix(in srgb,var(--dbd-error) 8%,var(--dbd-bg));color:var(--dbd-error)}
.dbd-record-title{font-size:12px}
.dbd-record-detail{font-size:11px;color:var(--dbd-muted);margin-top:3px;word-break:break-word}
.dbd-record-time{font-size:10px;color:var(--dbd-muted);padding-top:3px;white-space:nowrap}
.dbd-diagnostic-version{margin-left:8px;padding:2px 7px;border:1px solid var(--dbd-line);border-radius:6px;color:var(--dbd-muted);font-size:11px;white-space:nowrap}
.dbd-diagnostic-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.dbd-diagnostic-card:last-child{grid-column:1/-1}
.dbd-diagnostic-card{padding:19px;border:1px solid var(--dbd-line);border-radius:10px}
.dbd-diagnostic-card h3{font-size:11px;color:var(--dbd-muted);font-weight:400;margin-bottom:9px}
.dbd-diagnostic-card strong{font-size:13px;font-weight:550;word-break:break-all}
.dbd-diagnostic-card p{font-size:11px;color:var(--dbd-muted);margin-top:7px;word-break:break-all}
.dbd pre{font-size:11px;line-height:1.75;white-space:pre-wrap;word-break:break-all;background:var(--dbd-panel);border:1px solid var(--dbd-line);padding:15px;border-radius:8px;margin:17px 0 0;max-height:370px;overflow:auto}
.dbd-modal-backdrop{position:fixed;inset:0;background:var(--dbd-backdrop);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:24px;z-index:10000}
.dbd-modal{background:var(--dbd-bg);color:var(--dbd-ink);border:1px solid var(--dbd-line);box-shadow:var(--dbd-shadow-modal);border-radius:14px;width:460px;max-width:100%;max-height:calc(100vh - 48px);overflow:auto;padding:25px}
.dbd-modal-heading{display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:22px}
.dbd-modal h2{font-size:17px}
.dbd-form{display:flex;flex-direction:column;gap:17px}
.dbd-form input{font-size:12px;min-height:39px}
.dbd-key-field{position:relative}
.dbd-key-field input{padding-right:55px}
.dbd-key-field button{position:absolute;right:6px;top:7px;border:0;background:none;font-size:11px;color:var(--dbd-muted);padding:4px}
.dbd-modal-actions{display:flex;justify-content:flex-end;gap:8px;padding-top:8px;margin-top:6px}
.dbd-modal .dbd-footnote{margin-top:1px}
.dbd-modal .dbd-flash{margin-bottom:0}
.dbd textarea{font:11px/1.6 ui-monospace,SFMono-Regular,monospace;color:var(--dbd-ink);background:var(--dbd-bg);border:1px solid var(--dbd-line);border-radius:7px;padding:10px;width:100%;resize:vertical;min-height:82px}
.dbd-login-hint{flex:1;min-width:0}
.dbd-login-status{align-items:center}
.dbd-login-status .dbd-btn{margin-left:auto;white-space:nowrap}
.dbd-account-tools + .dbd-login-status{margin-top:12px}
.dbd-model-source{font-size:10px;color:var(--dbd-muted)}
.dbd-skeleton{height:122px;border:1px solid var(--dbd-line);border-radius:10px;margin-bottom:12px;background:linear-gradient(100deg,var(--dbd-panel) 20%,var(--dbd-bg) 50%,var(--dbd-panel) 80%);background-size:200% 100%;animation:dbd-loading 1.6s infinite}
.dbd-spinning{animation:dbd-spin 1.2s linear infinite}
@keyframes dbd-loading{to{background-position:-200% 0}}
@keyframes dbd-spin{to{transform:rotate(360deg)}}
.dbd .dbd-model-heading{justify-content:space-between;flex-wrap:wrap;gap:10px 16px}
.dbd-model-name{display:flex;align-items:center;gap:9px;flex-wrap:wrap;min-width:0;flex:1 1 auto}
.dbd-model-name .dbd-model-title{flex:0 1 auto}
.dbd-model-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.dbd-model-flag{display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border:1px solid var(--dbd-line);border-radius:6px;color:var(--dbd-muted);font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}
.dbd-model-flag[data-checked=true]{color:var(--dbd-ink);background:var(--dbd-panel)}
.dbd .dbd-model-flag input{width:13px;height:13px;min-height:13px;margin:0;padding:0;flex:none;accent-color:var(--dbd-ink)}
.dbd-model-flag:has(input:disabled){cursor:default;opacity:.65}
.dbd-model-meta{display:flex;align-items:center;flex-wrap:wrap;gap:8px 14px;margin:10px 0 0 28px;color:var(--dbd-muted);font-size:12px;font-variant-numeric:tabular-nums}
.dbd-model-option,.dbd-model-presets,.dbd-model-special-tests{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--dbd-muted);font-size:12px}
.dbd select.dbd-model-select{width:auto;max-width:200px;min-height:26px;padding:1px 8px;border-color:transparent;border-radius:12px;background:var(--dbd-panel);font-size:12px;cursor:pointer}
.dbd select.dbd-model-select:hover:not(:disabled){border-color:var(--dbd-line)}
.dbd select.dbd-model-select:disabled{cursor:default;opacity:.55}
.dbd-model-tools{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px 16px;margin:12px 0 0 28px}
.dbd-model-tools .dbd-model-select{border-color:var(--dbd-line);border-radius:8px}
.dbd-model-tools>.dbd-model-test-button{margin-left:auto}
@media(max-width:650px){.dbd-model{padding:16px}
.dbd-savebar{flex-wrap:wrap}
.dbd-savebar>.dbd-actions{margin-left:auto}}
@media(max-width:650px){.dbd{padding:23px 0}
.dbd-top{gap:12px}
.dbd h1{font-size:18px}

.dbd-tabs{gap:21px}
.dbd-tab{font-size:12px}
.dbd-account{padding:18px 16px}
.dbd-account-body{align-items:flex-start;flex-direction:column;gap:13px}
.dbd-account .dbd-actions{align-self:flex-end}
.dbd-model-fields,.dbd-diagnostic-grid{grid-template-columns:1fr}
.dbd-steps{gap:17px;grid-template-columns:1fr}
.dbd-model-tags{margin-left:0}
.dbd-record{grid-template-columns:24px 1fr}
.dbd-record-time{grid-column:2}
.dbd-bottom{align-items:flex-start}
.dbd-modal{padding:21px}
.dbd-toolbar{flex-wrap:wrap}
.dbd-search{max-width:none;min-width:190px}
.dbd-modal-backdrop{padding:16px}}
@media(prefers-reduced-motion:reduce){.dbd *{animation:none!important;transition:none!important}}
.dbd-chip{position:relative;display:inline-flex;align-items:center;color:var(--dbd-ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.dbd-chip-trigger{display:inline-flex;align-items:center;gap:7px;min-height:34px;padding:5px 10px;border:0;border-radius:9px;background:transparent;color:inherit;white-space:nowrap;cursor:pointer}
.dbd-chip-trigger:hover,.dbd-chip-trigger[aria-expanded=true]{background:transparent}
.dbd-chip-trigger:focus-visible,.dbd-credit-pop button:focus-visible{outline:3px solid var(--dbd-accent);outline-offset:2px}
.dbd-chip-mark{color:var(--dbd-secondary);font-size:15px}
.dbd-chip-label{max-width:min(9em,24vw);overflow:hidden;text-overflow:ellipsis}
.dbd-credit-pop{position:absolute;right:0;bottom:calc(100% + 12px);z-index:1000;width:360px;max-width:min(360px,calc(100vw - 28px));padding:18px 20px;border:1px solid var(--dbd-line);border-radius:16px;background:var(--dbd-overlay);color:var(--dbd-ink);box-shadow:var(--dbd-shadow-credit)}
.dbd-credit-head{display:flex;align-items:center;gap:8px;margin-bottom:13px}
.dbd-credit-title{flex:1;font-size:16px;font-weight:650}
.dbd-credit-head button{display:inline-flex;align-items:center;gap:5px;padding:6px 9px;border:0;border-radius:8px;background:transparent;color:var(--dbd-secondary);font-size:12px;cursor:pointer}
.dbd-credit-head button:hover:not(:disabled){background:var(--dbd-hover)}
.dbd-credit-head button:disabled{opacity:.55;cursor:wait}
.dbd-credit-refresh-icon{width:14px;height:14px}
.dbd-credit-spin{animation:dbd-spin 1s linear infinite}
.dbd-credit-table{width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed}
.dbd-credit-table th:last-child{width:36%}
.dbd-credit-table th{padding:8px 0;border-bottom:1px solid var(--dbd-divider);color:var(--dbd-secondary);font-size:12px;font-weight:500;text-align:left}
.dbd-credit-table th:last-child,.dbd-credit-table td:last-child{text-align:right}
.dbd-credit-table td{padding:9px 0 5px;vertical-align:top}
.dbd-credit-row{display:flex;align-items:flex-start;gap:8px;min-width:0}
.dbd-credit-account{display:flex;align-items:flex-start;gap:9px;min-width:0;flex:1;padding:2px 4px;border:0;border-radius:6px;background:transparent;color:inherit;text-align:left;cursor:default}
.dbd-credit-dot{width:8px;height:8px;flex:none;margin-top:5px;border-radius:50%;background:var(--dbd-muted)}
.dbd-credit-dot-current{background:var(--dbd-success)}
.dbd-credit-account-name{display:flex;flex-direction:column;min-width:0}
.dbd-credit-account-name strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.dbd-credit-current{color:var(--dbd-success);font-size:11px}
.dbd-credit-switch{flex:none;margin-top:1px;padding:3px 7px;border:1px solid var(--dbd-line);border-radius:7px;background:transparent;color:var(--dbd-ink);font:inherit;font-size:11px;line-height:1.4;cursor:pointer}
.dbd-credit-switch:hover:not(:disabled){background:var(--dbd-hover)}
.dbd-credit-switch:disabled{opacity:.55;cursor:default}
.dbd-credit-value{font-variant-numeric:tabular-nums;overflow-wrap:anywhere;font-size:14px}
.dbd-credit-expiring{display:block;color:var(--dbd-warning);font-size:11px;line-height:1.5}
.dbd-credit-updated{display:block;color:var(--dbd-muted);font-size:10px;line-height:1.5}
.dbd-credit-account-status{display:block;margin-top:3px;color:var(--dbd-warning);font-size:10px;line-height:1.4;white-space:normal}
.dbd-credit-account-status[data-error=true]{color:var(--dbd-error)}
.dbd-credit-recovery{display:inline-flex!important;margin-top:4px;padding:3px 7px!important;border:1px solid var(--dbd-line)!important;border-radius:6px!important;color:var(--dbd-ink)!important;font-size:10px!important}
.dbd-credit-meta{margin-top:10px;color:var(--dbd-secondary);font-size:11px}
.dbd-credit-error{color:var(--dbd-error)}
.dbd-credit-empty{padding:12px 0;color:var(--dbd-secondary);font-size:12px}
.dbd-credit-manage{display:inline-flex!important;margin-left:auto;color:var(--dbd-ink)!important}
@media(max-width:600px){.dbd-credit-pop{right:-8px;width:340px;padding:15px 16px}
.dbd-credit-account{max-width:190px}}
.dbd-chip,.dbd-chip *{box-sizing:border-box}
.dbd-credit-pop p{margin-bottom:0}
.dbd-credit-pop button{font-family:inherit}
@media(prefers-reduced-motion:reduce){.dbd-chip *{animation:none!important;transition:none!important}}
.dbd-credit-pop,.dbd-credit-pop *{box-sizing:border-box}
.dbd-credit-pop{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.dbd-credit-pop svg{flex:none}
.dbd-credit-pop button:focus-visible{outline:3px solid var(--dbd-accent);outline-offset:2px}
@media(prefers-reduced-motion:reduce){.dbd-credit-pop *{animation:none!important;transition:none!important}}
/* Keep account identity together and leave the action column easy to scan. */
.dbd-account{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"heading actions" "details actions" "quota quota";align-items:center;column-gap:24px;row-gap:8px}
.dbd-account-top{grid-area:heading;margin-bottom:0}
.dbd-account-body{display:contents}
.dbd-account-body>div:first-child{grid-area:details;min-width:0}
.dbd-account .dbd-actions{grid-area:actions;align-self:center;white-space:nowrap}
.dbd-account-meta{gap:7px 14px}
.dbd-account-quota{grid-area:quota;min-width:0;margin-top:5px;padding-top:12px;border-top:1px solid var(--dbd-line)}
.dbd-quota-head{display:flex;align-items:baseline;gap:8px 14px;flex-wrap:wrap}
.dbd-quota-label{color:var(--dbd-muted);font-size:11px;overflow-wrap:anywhere}
.dbd-quota-value{font-size:20px;line-height:1.4;font-weight:650;letter-spacing:-.4px;overflow-wrap:anywhere}
.dbd-quota-value small{font-size:11px;font-weight:400;color:var(--dbd-muted);letter-spacing:0;margin-left:7px}
.dbd-quota-windows{display:flex;flex-wrap:wrap;gap:10px 24px;margin-top:10px}
.dbd-quota-window{flex:0 1 auto;min-width:0;font-size:11px;color:var(--dbd-muted);overflow-wrap:anywhere}
.dbd-quota-window strong{display:block;color:var(--dbd-ink);font-size:12px;font-weight:550;margin-top:2px}
.dbd-account-quota .dbd-description{font-size:11px;overflow-wrap:anywhere}
.dbd-account-quota .dbd-quota-error{color:var(--dbd-error)}
.dbd-endpoint{overflow-wrap:anywhere}
.dbd-tabs{overflow-y:hidden}
.dbd-savebar-text{display:flex;align-items:flex-start;gap:7px;min-width:0;overflow-wrap:anywhere}
.dbd-savebar-text svg{margin-top:2px}
.dbd-savebar-text[data-state=success]{color:var(--dbd-accent)}
.dbd-savebar-text[data-state=error]{color:var(--dbd-error)}
.dbd-savebar .dbd-btn-saved:disabled{opacity:1;background:var(--dbd-wash);color:var(--dbd-accent);border-color:color-mix(in srgb,var(--dbd-accent) 20%,var(--dbd-line))}
.dbd-model-test-result{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;margin:0;font-size:11px;color:var(--dbd-muted);overflow-wrap:anywhere}
.dbd-model-test-result[data-state=success]{color:var(--dbd-accent)}
.dbd-model-test-result[data-state=error]{color:var(--dbd-error)}
.dbd-model-retest{min-height:28px!important;padding:3px 9px!important;font-size:11px!important}
.dbd-model-capability-note,.dbd-model-config-note,.dbd-model-profile,.dbd-model-batch-note{font-size:11px!important;color:var(--dbd-muted)!important;margin:6px 0 0 22px!important}
.dbd-model-test-result[data-state=not-tested]{color:var(--dbd-muted)}
.dbd-model-test-image{display:inline-flex;align-items:center;margin-top:4px;border:1px solid var(--dbd-line);border-radius:8px;overflow:hidden}
.dbd-model-test-image img{display:block;width:min(220px,45vw);max-height:220px;object-fit:contain;background:var(--dbd-panel)}
.dbd-model-batch-note{margin:0 0 9px!important}
.dbd-model-profile{margin:3px 0 0!important;color:var(--dbd-accent)!important}
.dbd-model-conflict{margin:12px 0;padding:13px 15px;border:1px solid color-mix(in srgb,var(--dbd-error) 35%,var(--dbd-line));border-radius:9px;background:color-mix(in srgb,var(--dbd-error) 4%,var(--dbd-bg));font-size:12px}
.dbd-model-conflict>p{margin-top:4px;color:var(--dbd-secondary);font-size:11px}
.dbd-model-conflict ul{margin:8px 0 10px;padding-left:19px;color:var(--dbd-secondary)}
.dbd-model-conflict li+li{margin-top:4px}
.dbd-model-rebase{font-size:11px!important;min-height:30px!important}
.dbd-model-badge{max-width:100%;border:1px solid var(--dbd-line);background:transparent;font-size:11px;white-space:normal;overflow-wrap:anywhere}
.dbd-model-badge[data-promo=false]{border:0;padding:0;font-weight:400}
.dbd-model-badge[data-promo=true]{border-color:transparent;background:color-mix(in srgb,var(--dbd-accent) 8%,var(--dbd-bg));color:color-mix(in srgb,var(--dbd-accent) 78%,var(--dbd-ink))}
@media(max-width:650px){.dbd-account{grid-template-columns:minmax(0,1fr);grid-template-areas:"heading" "details" "quota" "actions";row-gap:8px}
.dbd-account .dbd-actions{justify-self:end;align-self:auto}}
@media(max-width:650px){.dbd-account .dbd-actions{flex-wrap:wrap;justify-content:flex-end;white-space:normal}}
/* Match the same responsive layout in a narrow Harness settings panel. */
@container dbd-settings (max-width:650px){.dbd-model{padding:16px}
.dbd-savebar{flex-wrap:wrap}
.dbd-savebar>.dbd-actions{margin-left:auto}}
@container dbd-settings (max-width:650px){.dbd-top{gap:12px}
.dbd h1{font-size:18px}

.dbd-tabs{gap:21px}
.dbd-tab{font-size:12px}
.dbd-account{padding:18px 16px}
.dbd-account-body{align-items:flex-start;flex-direction:column;gap:13px}
.dbd-account .dbd-actions{align-self:flex-end}
.dbd-model-fields,.dbd-diagnostic-grid{grid-template-columns:1fr}
.dbd-steps{gap:17px;grid-template-columns:1fr}
.dbd-model-tags{margin-left:0}
.dbd-record{grid-template-columns:24px 1fr}
.dbd-record-time{grid-column:2}
.dbd-bottom{align-items:flex-start}
.dbd-modal{padding:21px}
.dbd-toolbar{flex-wrap:wrap}
.dbd-search{max-width:none;min-width:190px}
.dbd-modal-backdrop{padding:16px}}
@container dbd-settings (max-width:650px){.dbd-account{grid-template-columns:minmax(0,1fr);grid-template-areas:"heading" "details" "quota" "actions";row-gap:8px}
.dbd-account .dbd-actions{justify-self:end;align-self:auto}}
@container dbd-settings (max-width:650px){.dbd-account .dbd-actions{flex-wrap:wrap;justify-content:flex-end;white-space:normal}}
/* Prototype direction: compact blue settings layout, matching dsh-codearts-dock. */
.dbd .dbd-filter-switch-label{display:inline-flex;align-items:center;justify-content:flex-end;gap:9px;font-size:12px;color:var(--dbd-secondary);white-space:nowrap;cursor:pointer}
.dbd .dbd-filter-switch{appearance:none;position:relative;flex:none;width:34px;height:20px;min-height:20px;padding:0;border:0;border-radius:999px;background:var(--dbd-line);cursor:pointer;transition:background .18s}
.dbd .dbd-filter-switch:after{content:'';position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;background:var(--dbd-switch-thumb);box-shadow:var(--dbd-shadow-thumb);transition:transform .18s}
.dbd .dbd-filter-switch[aria-checked=true]{background:var(--dbd-accent)}
.dbd .dbd-filter-switch[aria-checked=true]:after{transform:translateX(14px)}
.dbd .dbd-toolbar{align-items:center;flex-wrap:wrap}
.dbd .dbd-pool-actions{min-width:104px}
.dbd .dbd-filter-switch-label:has(button:focus-visible){color:var(--dbd-ink)}
.dbd{padding:0;font-size:13px;line-height:1.6}
.dbd .dbd-top{padding:8px 0 10px;margin-bottom:25px;gap:18px}
.dbd .dbd-brand{gap:18px}
.dbd .dbd-logo{width:72px;height:72px;border-radius:14px;border:1px solid var(--dbd-line);background:transparent;flex:none}
.dbd .dbd-logo img{width:100%;height:100%}
.dbd .dbd-subtitle{margin-top:3px!important}
.dbd .dbd-tabs{gap:8px;margin-bottom:18px;overflow-x:auto;overflow-y:hidden}
.dbd .dbd-tab{padding:10px 12px 11px;font-size:13px;color:var(--dbd-secondary);gap:7px}
.dbd .dbd-tab[aria-selected=true]{color:var(--dbd-ink);border-bottom-color:var(--dbd-accent);font-weight:600}
.dbd .dbd-tab-count{background:transparent;min-width:0;padding:0 2px;font-size:11px;line-height:18px;color:var(--dbd-muted)}
.dbd .dbd-section-head{margin-bottom:15px;gap:10px}
.dbd h2{font-size:15px;font-weight:600;letter-spacing:0}
.dbd .dbd-section-summary{font-size:11px;color:var(--dbd-muted);display:flex;align-items:center;gap:6px}
.dbd .dbd-section-summary .dbd-dot{background:var(--dbd-success)}
.dbd .dbd-btn{min-height:32px;padding:5px 14px;border-radius:8px;font-size:12px;font-weight:500;line-height:20px;background:var(--dbd-panel);white-space:nowrap}
.dbd .dbd-btn:hover:not(:disabled){border-color:var(--dbd-muted);background:var(--dbd-panel)}
.dbd .dbd-btn-primary{background:var(--dbd-ink);border-color:var(--dbd-ink);color:var(--dbd-bg)}
.dbd .dbd-btn-primary:hover:not(:disabled){background:var(--dbd-ink);border-color:var(--dbd-ink);color:var(--dbd-bg);opacity:.85}
.dbd .dbd-btn-quiet{background:transparent}
.dbd button:focus-visible,.dbd a:focus-visible,.dbd input:focus-visible,.dbd select:focus-visible,.dbd summary:focus-visible{outline:2px solid var(--dbd-accent);outline-offset:2px}
.dbd .dbd-checkin-banner{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 14px;border:1px solid color-mix(in srgb,var(--dbd-accent) 36%,transparent);border-radius:12px;background:linear-gradient(180deg,color-mix(in srgb,var(--dbd-accent) 10%,transparent),color-mix(in srgb,var(--dbd-accent) 2%,transparent)),var(--dbd-row);margin-bottom:12px}
.dbd-checkin-copy{min-width:0}
.dbd-checkin-heading{display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px}
.dbd-checkin-heading svg{color:var(--dbd-accent)}
.dbd-checkin-copy p{font-size:12px;color:var(--dbd-secondary);margin-top:5px}
.dbd-checkin-count{flex:none;font-size:11px;color:var(--dbd-accent);border:1px solid color-mix(in srgb,var(--dbd-accent) 28%,transparent);padding:2px 8px;border-radius:999px;white-space:nowrap}
.dbd-checkin-banner{flex-wrap:wrap}
.dbd-checkin-summary{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:7px}
.dbd-checkin-summary-item{padding:2px 7px;border-radius:999px;background:var(--dbd-row);color:var(--dbd-secondary);font-size:10px;line-height:1.5}
.dbd-checkin-summary-item[data-state=success]{color:var(--dbd-success)}
.dbd-checkin-summary-item[data-state=review]{color:var(--dbd-error)}
.dbd-checkin-summary-item[data-state=retry]{color:var(--dbd-warning)}
.dbd-checkin-controls{display:flex;align-items:center;gap:8px;flex:none}
.dbd-checkin-next{font-size:11px!important}
.dbd #dbd-auto-checkin-hint{font-size:11px;font-weight:400;color:var(--dbd-secondary)}
.dbd-checkin-retry{display:inline-flex!important;align-items:center;gap:4px;margin-left:6px;padding:3px 7px!important;border:1px solid var(--dbd-line)!important;border-radius:7px!important;background:transparent!important;color:var(--dbd-ink)!important;font-size:10px!important;line-height:1.4!important}
.dbd-checkin-retry:hover:not(:disabled){background:var(--dbd-hover)!important}
.dbd-checkin-retry:disabled{opacity:.5}
.dbd-checkin-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.dbd .dbd-account:has(.dbd-checkin-message){grid-template-areas:'identity identity credits' 'probe probe actions' 'checkin checkin checkin'}
.dbd .dbd-account:has(.dbd-checkin-message) .dbd-checkin-row{justify-self:stretch}
.dbd .dbd-checkin-message{flex:1 1 220px;font-size:11px;line-height:1.6}
.dbd .dbd-checkin-message[data-state=retry]{color:var(--dbd-secondary)}
.dbd-checkin-message{grid-column:1/-1;margin-top:0!important;min-width:0;overflow-wrap:anywhere;color:var(--dbd-secondary)}
.dbd-checkin-message[data-state=review]{color:var(--dbd-error)}
.dbd-checkin-message[data-state=retry]{color:var(--dbd-warning)}
.dbd .dbd-pool-toolbar{margin:0 0 14px;gap:8px}
.dbd .dbd-account-list{border-radius:12px;overflow:visible;background:var(--dbd-row)}
.dbd .dbd-account{display:grid;grid-template-columns:minmax(0,1fr) auto auto;grid-template-areas:'identity identity credits' 'probe checkin actions';align-items:center;gap:8px 12px;padding:12px 14px;background:var(--dbd-row);min-width:0}
.dbd .dbd-account:first-child{border-radius:11px 11px 0 0}
.dbd .dbd-account:last-child{border-radius:0 0 11px 11px}
.dbd .dbd-account:only-child{border-radius:11px}
.dbd .dbd-account+.dbd-account{border-color:var(--dbd-divider)}
.dbd .dbd-account[data-active=true]{background:color-mix(in srgb,var(--dbd-accent) 7%,var(--dbd-row));box-shadow:inset 3px 0 0 var(--dbd-accent)}
.dbd .dbd-account[data-active=true]:before{display:none}
.dbd-pool-identity{grid-area:identity;display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.dbd .dbd-account-name{font-size:13px;font-weight:600}
.dbd-pool-current{font-size:11px;font-weight:600;color:var(--dbd-accent)}
.dbd .dbd-pool-rename{padding:2px 9px;min-height:26px;font-size:11px;background:var(--dbd-row)}
.dbd .dbd-pool-probe{grid-area:probe;display:flex;gap:7px;align-items:center;flex-wrap:wrap;font-size:11px;color:var(--dbd-muted);min-width:0}
.dbd-pool-probe .dbd-health{color:var(--dbd-success)}
.dbd-pool-probe .dbd-health:has(.dbd-dot-bad){color:var(--dbd-warning)}
.dbd-pool-session{font-size:10px;overflow-wrap:anywhere}
.dbd-pool-checkin{grid-area:checkin;justify-self:end}
.dbd .dbd-checkin-pill{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dbd-line);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dbd-muted);white-space:nowrap}
.dbd .dbd-checkin-pill[data-success=true]{color:var(--dbd-success);border-color:color-mix(in srgb,var(--dbd-success) 40%,transparent);background:color-mix(in srgb,var(--dbd-success) 5%,transparent)}
.dbd .dbd-checkin-error{grid-column:1/-1;margin-top:0!important;min-width:0;overflow-wrap:anywhere;color:var(--dbd-error)}
.dbd .dbd-pool-actions{grid-area:actions;justify-self:end;gap:6px}
.dbd .dbd-pool-actions .dbd-btn{min-height:26px;padding:2px 9px;font-size:11px;background:var(--dbd-row)}
.dbd .dbd-pool-actions .dbd-pool-export{padding:4px 6px;min-width:26px}
.dbd-pool-credits{grid-area:credits;position:relative;justify-self:end;margin:0!important;padding:0!important;border:0!important}
.dbd-pool-credits>summary{display:flex;gap:7px;align-items:baseline;cursor:pointer;font-size:11px;color:var(--dbd-muted);list-style:none;white-space:nowrap}
.dbd-pool-credits>summary::-webkit-details-marker{display:none}
.dbd-pool-credits>summary strong{font-size:16px;font-weight:650;color:var(--dbd-ink);font-variant-numeric:tabular-nums}
.dbd-pool-credits>summary svg{align-self:center;width:11px;height:11px;transform:rotate(90deg);transition:transform .15s}
.dbd-pool-credits[open]>summary svg{transform:rotate(270deg)}
.dbd-pool-credit-breakdown{position:absolute;top:calc(100% + 8px);right:0;z-index:20;min-width:min(250px,calc(100cqi - 28px),calc(100vw - 120px));width:min(360px,calc(100cqi - 28px),calc(100vw - 120px));max-width:min(calc(100cqi - 28px),calc(100vw - 120px));background:var(--dbd-overlay);border:1px solid var(--dbd-line);border-radius:10px;padding:14px;box-shadow:var(--dbd-shadow-popover);font-size:12px}
.dbd-pool-credit-breakdown h3{font-size:12px;margin-bottom:8px}
.dbd .dbd-pool-credit-breakdown .dbd-quota-windows{display:flex;flex-direction:column;gap:8px;margin:0}
.dbd .dbd-pool-credit-breakdown .dbd-quota-window{display:flex;justify-content:space-between;gap:14px;min-width:0;font-size:11px}
.dbd-pool-credit-breakdown .dbd-quota-window strong{font-size:11px}
.dbd-pool-credit-breakdown .dbd-description{font-size:10px;margin-top:10px!important;overflow-wrap:anywhere}
.dbd .dbd-pool-credit-breakdown .dbd-quota-error{color:var(--dbd-error)}
.dbd .dbd-account-tools{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;border:1px dashed var(--dbd-line);border-radius:12px;padding:7px 10px;margin-top:12px}
.dbd-account-tools-note{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--dbd-muted)}
.dbd .dbd-footnote{font-size:11px;line-height:1.8;margin-top:13px}
.dbd .dbd-model{padding:13px 14px}
.dbd .dbd-model-test-image img{width:min(220px,45cqi);max-height:220px}
.dbd .dbd-model-heading{gap:8px 12px}
.dbd .dbd-model-name{gap:8px}
.dbd .dbd-model-check{width:14px;height:14px;min-height:14px}
.dbd .dbd-model-meta{margin:6px 0 0 22px;gap:8px 14px;font-size:11px}
.dbd .dbd-model-tools{margin:8px 0 0 22px;gap:8px}
.dbd .dbd-model-extras{display:flex;flex-wrap:wrap;gap:8px 16px;margin:8px 0 0 22px}
.dbd .dbd-model-presets,.dbd .dbd-model-special-tests{font-size:11px}
.dbd .dbd-model-extras .dbd-btn{min-height:26px;font-size:11px;padding:2px 8px}
.dbd .dbd-model-filters{gap:16px;margin-left:auto}
.dbd .dbd-model-subscription{font-size:11px;color:var(--dbd-muted);overflow-wrap:anywhere;margin:0 0 8px}
.dbd .dbd-model-tools .dbd-model-test-button{min-height:26px;min-width:72px;font-size:12px;padding:2px 10px}
.dbd .dbd-model-flag{padding:2px 6px;line-height:18px;font-size:11px;background:var(--dbd-panel)}
.dbd .dbd-model-flag input{accent-color:var(--dbd-ink)}
.dbd .dbd-model-option{font-size:11px}
.dbd .dbd-model-select{font-size:11px!important;min-height:24px!important;padding:1px 6px!important;border-radius:6px!important}
.dbd .dbd-toolbar{margin-bottom:12px}
.dbd .dbd-search input,.dbd .dbd-toolbar select{font-size:12px;min-height:32px;padding-top:5px;padding-bottom:5px}
.dbd .dbd-search svg{top:8px}
.dbd .dbd-savebar{bottom:0;border:0;border-top:1px solid var(--dbd-line);border-radius:0;padding:12px 0 0;box-shadow:none;background:var(--dbd-bg);margin-top:18px}
.dbd .dbd-diagnostic-card{background:var(--dbd-row);padding:15px;border-radius:10px}
.dbd .dbd-record{padding:12px 14px}
.dbd .dbd-records{background:var(--dbd-row)}
/* Activity prototype: readable outcomes, account context and inline drill-down. */
.dbd .dbd-activity-heading{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dbd .dbd-activity-alert{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:0;border-radius:5px;background:color-mix(in srgb,var(--dbd-error) 8%,var(--dbd-bg));color:var(--dbd-error);font-size:11px}








.dbd .dbd-activity-day+.dbd-activity-day{margin-top:19px}
.dbd .dbd-activity-day-title{display:flex;gap:8px;align-items:center;margin-bottom:8px;font-size:11px;font-weight:500;color:var(--dbd-secondary)}
.dbd .dbd-activity-day-title span{color:var(--dbd-muted);font-weight:400}
.dbd .dbd-activity-list{border:1px solid var(--dbd-divider);border-radius:10px;background:var(--dbd-row);overflow:hidden}
.dbd .dbd-activity-event{display:grid;grid-template-columns:25px minmax(0,1fr);gap:10px;padding:14px}
.dbd .dbd-activity-event+.dbd-activity-event{border-top:1px solid var(--dbd-divider)}
.dbd .dbd-activity-icon{width:25px;height:25px;display:grid;place-items:center;border-radius:7px;background:var(--dbd-panel);color:var(--dbd-secondary)}
.dbd .dbd-activity-icon[data-outcome=success]{color:var(--dbd-success);background:color-mix(in srgb,var(--dbd-success) 8%,var(--dbd-bg))}
.dbd .dbd-activity-icon[data-outcome=error],.dbd .dbd-activity-icon[data-outcome=partial]{color:var(--dbd-error);background:color-mix(in srgb,var(--dbd-error) 8%,var(--dbd-bg))}
.dbd .dbd-activity-event-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:25px}
.dbd .dbd-activity-event-title{font-size:12px;font-weight:500;color:var(--dbd-ink);overflow-wrap:anywhere}
.dbd .dbd-activity-status{font-size:11px;color:var(--dbd-muted);white-space:nowrap}
.dbd .dbd-activity-status[data-outcome=success]{color:var(--dbd-success)}
.dbd .dbd-activity-status[data-outcome=error],.dbd .dbd-activity-status[data-outcome=partial]{color:var(--dbd-error)}
.dbd .dbd-activity-time{margin-left:auto;font-size:11px;font-variant-numeric:tabular-nums;color:var(--dbd-muted);white-space:nowrap}
.dbd .dbd-activity-description{margin-top:4px;font-size:12px;overflow-wrap:anywhere;color:var(--dbd-secondary)}
.dbd .dbd-activity-meta{display:flex;align-items:center;gap:5px 10px;flex-wrap:wrap;margin-top:6px;font-size:11px;color:var(--dbd-muted)}
.dbd .dbd-activity-meta>span{display:inline-flex;align-items:center;gap:4px;overflow-wrap:anywhere;min-width:0}
.dbd .dbd-activity-source{border:1px solid var(--dbd-divider);border-radius:4px;padding:0 5px}
.dbd .dbd-activity-details{margin-top:8px;font-size:11px}
.dbd .dbd-activity-details>summary{display:flex;align-items:center;gap:4px;width:fit-content;color:var(--dbd-accent);list-style:none;cursor:pointer;min-height:24px}
.dbd .dbd-activity-details>summary::-webkit-details-marker{display:none}
.dbd .dbd-activity-details>summary svg{transition:transform .15s}
.dbd .dbd-activity-details[open]>summary svg{transform:rotate(90deg)}
.dbd .dbd-activity-detail-panel{margin-top:8px;background:var(--dbd-panel);border-radius:7px;padding:12px;min-width:0;overflow-wrap:anywhere}
.dbd .dbd-activity-child{padding:9px 0}
.dbd .dbd-activity-child:first-child{padding-top:0}
.dbd .dbd-activity-child+.dbd-activity-child{border-top:1px solid var(--dbd-divider)}
.dbd .dbd-activity-child-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:3px}
.dbd .dbd-activity-child-name{font-weight:500;color:var(--dbd-ink)}
.dbd .dbd-activity-child p{font-size:11px;color:var(--dbd-secondary)}
.dbd .dbd-activity-suggestion{margin-top:5px!important;color:var(--dbd-secondary)}
.dbd .dbd-activity-detail-line{display:flex;align-items:flex-start;gap:8px;margin-bottom:7px;font-size:11px}
.dbd .dbd-activity-detail-line>span:first-child{min-width:64px;color:var(--dbd-muted);flex:none}
.dbd .dbd-activity-detail-line>span:last-child{min-width:0}
.dbd .dbd-activity-detail-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.dbd .dbd-activity-detail-actions .dbd-btn,.dbd .dbd-activity-child .dbd-btn{min-height:27px;padding:2px 9px;font-size:11px}
.dbd .dbd-activity-child .dbd-btn{margin-top:7px}
.dbd .dbd-activity-history-note{font-size:11px;color:var(--dbd-muted);margin-top:8px}
.dbd .dbd-activity-copy{display:block;width:100%;min-height:130px;margin-top:8px;background:var(--dbd-bg);color:var(--dbd-ink);border:1px solid var(--dbd-line);border-radius:6px;padding:8px;font-size:11px;resize:vertical}
.dbd .dbd-activity-copy-status{color:var(--dbd-accent);font-size:11px}
@container dbd-settings (max-width:650px){.dbd .dbd-activity-event{padding:12px;gap:8px}.dbd .dbd-activity-detail-panel{padding:10px}}
@container dbd-settings (max-width:390px){.dbd .dbd-activity-event-head{gap:4px 7px}.dbd .dbd-activity-time{flex-basis:100%;margin-left:0}.dbd .dbd-activity-detail-line{flex-wrap:wrap;gap:2px}.dbd .dbd-activity-detail-line>span:first-child{min-width:0;flex-basis:100%}}
@media(pointer:coarse){.dbd .dbd-activity-details>summary{min-height:44px}.dbd .dbd-activity-detail-actions .dbd-btn,.dbd .dbd-activity-child .dbd-btn{min-height:40px}}
/* Compact successes and an aligned action column for records needing attention. */
.dbd .dbd-activity-event[data-compact=true]{padding-top:10px;padding-bottom:10px;align-items:center}
.dbd .dbd-activity-event[data-compact=true] .dbd-activity-event-head{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;column-gap:18px}
.dbd .dbd-activity-compact-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;grid-column:1}
.dbd .dbd-activity-compact-context{grid-column:2;text-align:right;color:var(--dbd-secondary);font-size:11px;overflow-wrap:anywhere}
.dbd .dbd-activity-event[data-compact=true] .dbd-activity-time{grid-column:3}
.dbd .dbd-activity-event[data-compact=true] .dbd-activity-time{flex-basis:auto;margin-left:auto}
.dbd .dbd-activity-body{display:grid;grid-template-columns:minmax(0,1fr) 142px;column-gap:18px;min-width:0}
.dbd .dbd-activity-body>.dbd-activity-event-head,.dbd .dbd-activity-body>.dbd-activity-description,.dbd .dbd-activity-body>.dbd-activity-meta,.dbd .dbd-activity-body>.dbd-activity-next-hint{grid-column:1}
.dbd .dbd-activity-description[data-issue=true]{color:var(--dbd-ink)}
.dbd .dbd-activity-next-hint{font-size:11px;color:var(--dbd-secondary);margin-top:6px!important;overflow-wrap:anywhere}
.dbd .dbd-activity-side{grid-column:2;grid-row:1/5;display:flex;flex-direction:column;align-items:flex-end;justify-content:flex-start;gap:12px;padding-top:4px;min-width:0}
.dbd .dbd-activity-side .dbd-activity-time{margin:0;flex-basis:auto}
.dbd .dbd-activity-side .dbd-btn{min-height:30px;padding:4px 11px;font-size:11px;max-width:100%}
.dbd .dbd-activity-body>.dbd-activity-details{grid-column:1/-1;margin-top:4px}
.dbd .dbd-activity-body>.dbd-activity-details>summary{margin-left:auto;min-height:26px}
@container dbd-settings (max-width:560px){.dbd .dbd-activity-body{grid-template-columns:minmax(0,1fr);column-gap:0}.dbd .dbd-activity-side{grid-column:1;grid-row:auto;flex-direction:row;align-items:center;justify-content:space-between;gap:12px;padding-top:9px}.dbd .dbd-activity-side .dbd-btn{min-height:32px}.dbd .dbd-activity-body>.dbd-activity-details>summary{margin-left:0}.dbd .dbd-activity-event[data-compact=true] .dbd-activity-event-head{grid-template-columns:minmax(0,1fr) auto;column-gap:10px}.dbd .dbd-activity-event[data-compact=true] .dbd-activity-compact-context{grid-column:1/-1;grid-row:2;text-align:left}.dbd .dbd-activity-event[data-compact=true] .dbd-activity-time{grid-column:2;grid-row:1}}
@media(pointer:coarse){.dbd .dbd-activity-side .dbd-btn{min-height:40px}.dbd .dbd-activity-body>.dbd-activity-details>summary{min-height:40px}}
.dbd-chip{font-size:12px}
.dbd-chip-trigger{font-size:12px;min-height:30px;border:0;background:transparent;border-radius:8px}
.dbd-credit-pop{font-size:12px;border-radius:12px}
@container dbd-settings (max-width:640px){.dbd .dbd-top{gap:10px}
.dbd .dbd-brand{gap:12px}
.dbd .dbd-logo{width:48px;height:48px;border-radius:11px}
.dbd h1{font-size:18px}
.dbd .dbd-account{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:'identity credits' 'probe probe' 'checkin actions';gap:8px}
.dbd-pool-checkin{justify-self:start}
.dbd .dbd-account:has(.dbd-checkin-message){grid-template-areas:'identity credits' 'probe probe' 'checkin checkin' 'actions actions'}
.dbd .dbd-account:has(.dbd-checkin-message) .dbd-checkin-retry{margin-left:auto;min-height:30px}
.dbd .dbd-account:has(.dbd-checkin-message) .dbd-checkin-message{flex-basis:100%}
.dbd .dbd-tabs{gap:0}
.dbd .dbd-tab{padding:9px 10px;font-size:12px}
.dbd .dbd-diagnostic-grid{grid-template-columns:1fr}
.dbd-account-tools-note{display:none}}
@media(max-width:640px){.dbd .dbd-top{margin-bottom:18px}
.dbd .dbd-section-head{align-items:flex-start}
.dbd .dbd-section-summary{font-size:10px}
.dbd-checkin-count{font-size:10px}
.dbd .dbd-checkin-banner{padding:11px 12px;gap:8px;align-items:flex-start}
.dbd-checkin-copy p{font-size:11px}
.dbd .dbd-pool-toolbar .dbd-btn{padding:4px 10px;min-height:30px;font-size:11px}
.dbd .dbd-model{padding:12px}
.dbd .dbd-model-capability-note,.dbd .dbd-model-config-note{margin-left:0!important}
.dbd .dbd-savebar{gap:8px;flex-wrap:wrap}
.dbd .dbd-savebar>.dbd-actions{margin-left:auto}
.dbd .dbd-description{line-height:1.7}
.dbd .dbd-pool-identity{gap:6px}
.dbd .dbd-account{padding:11px 12px}
.dbd-pool-credits>summary{gap:5px}
.dbd-pool-credits>summary strong{font-size:14px}
.dbd-pool-credits .dbd-pool-plan{display:none}
.dbd-pool-credit-breakdown{min-width:min(220px,calc(100cqi - 28px),calc(100vw - 120px))}
.dbd .dbd-account-tools{padding:8px}
.dbd .dbd-account-tools .dbd-actions{gap:6px}
.dbd .dbd-account-tools .dbd-btn{padding:4px 10px;font-size:11px}}
@container dbd-settings (max-width:360px){.dbd .dbd-subtitle{font-size:10px}
.dbd .dbd-tab{padding:8px 4px;gap:5px}
.dbd .dbd-tab svg{width:13px}
.dbd .dbd-pool-rename{padding:2px 6px;font-size:10px}
.dbd .dbd-account-name{font-size:12px}
.dbd .dbd-section-summary{display:none}
.dbd-checkin-count{display:none}}
.dbd .dbd-pool-probe .dbd-health{color:var(--dbd-muted)}.dbd .dbd-pool-probe .dbd-health:has(.dbd-dot-good){color:var(--dbd-success)}.dbd .dbd-pool-probe .dbd-health:has(.dbd-dot-bad){color:var(--dbd-warning)}.dbd .dbd-pool-probe{min-width:0}.dbd .dbd-pool-session{overflow-wrap:anywhere;min-width:0}.dbd .dbd-pool-credit-breakdown{box-sizing:border-box}.dbd .dbd-pool-credits>summary .dbd-quota-error{color:var(--dbd-error)}


.dbd .dbd-account-switch-label{display:inline-flex;align-items:center;gap:9px;white-space:nowrap;cursor:pointer;color:var(--dbd-ink);font-size:12px}.dbd .dbd-auto-switch{appearance:none;position:relative;flex:none;width:38px;height:22px;min-height:22px;padding:0;border:0;border-radius:999px;background:var(--dbd-line);cursor:pointer;transition:background .18s}.dbd .dbd-auto-switch:after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dbd-switch-thumb);box-shadow:var(--dbd-shadow-thumb);transition:transform .18s}.dbd .dbd-auto-switch[aria-checked=true]{background:var(--dbd-accent)}.dbd .dbd-auto-switch[aria-checked=true]:after{transform:translateX(16px)}.dbd .dbd-auto-switch:disabled{cursor:default;opacity:.5}.dbd .dbd-routing-note{font-size:12px;color:var(--dbd-muted);margin:-2px 0 14px;line-height:1.7}.dbd .dbd-routing-note[data-enabled=true]{color:var(--dbd-secondary)}@container dbd-settings (max-width:360px){.dbd .dbd-account-switch-label{font-size:11px;gap:7px}.dbd .dbd-routing-note{font-size:11px}}

.dbd .dbd-pool-title{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.dbd .dbd-pool-member-count{font-size:11px;color:var(--dbd-muted);font-weight:400}.dbd input.dbd-pool-member{width:14px;height:14px;min-height:14px;margin:0;padding:0;flex:none;accent-color:var(--dbd-accent);cursor:pointer}.dbd input.dbd-pool-member:disabled{cursor:default;opacity:.5}.dbd .dbd-routing-last-switch{font-size:11px;color:var(--dbd-muted);line-height:1.7;margin:-4px 0 12px}
.dbd .dbd-preferences{display:flex;align-items:flex-start;flex-wrap:wrap;gap:6px 20px;margin:-2px 0 14px;color:var(--dbd-secondary);font-size:12px}
.dbd .dbd-preferences details{min-width:0;max-width:100%}
.dbd .dbd-preferences summary{cursor:pointer;line-height:26px;font-weight:500}
.dbd .dbd-preferences summary span{color:var(--dbd-muted);margin-left:8px;font-weight:400}
.dbd .dbd-preferences details[open]{flex-basis:100%;padding:10px 14px;border-radius:10px;background:var(--dbd-panel)}
.dbd .dbd-options{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;color:var(--dbd-secondary);font-size:12px;margin:10px 0}
.dbd .dbd-options label{display:inline-flex;align-items:center;flex-wrap:wrap;max-width:100%;overflow-wrap:anywhere;gap:6px}
.dbd .dbd-options input:not([type=checkbox]),.dbd .dbd-options select{appearance:auto;max-width:100%;width:auto;min-width:0;height:30px;min-height:30px;padding:3px 7px;font-size:12px;border-radius:7px;color:var(--dbd-ink);background:var(--dbd-row);border:1px solid var(--dbd-line)}
.dbd .dbd-options input[type=checkbox]{width:14px;height:14px;min-height:14px;accent-color:var(--dbd-accent);margin:0}
.dbd .dbd-options input[type=number]{width:107px}
.dbd .dbd-options input[type=text]{width:160px}
.dbd .dbd-options .dbd-btn,.dbd .dbd-btn.dbd-more{padding:3px 9px;font-size:12px;min-height:26px}
.dbd-chip .dbd-chip-trigger[data-low=true]{color:var(--dbd-warning);overflow-wrap:anywhere}
.dbd .dbd-model-bulk{gap:7px;margin:8px 0 12px}
.dbd .dbd-advanced{padding:10px 0 0;margin:10px 0 0 22px;border-top:1px solid var(--dbd-divider)}
.dbd .dbd-advanced .dbd-options{margin:0;gap:6px}
.dbd .dbd-grip{cursor:grab;user-select:none;padding:4px 0}
@container dbd-settings (max-width:480px){.dbd .dbd-model-tools,.dbd .dbd-advanced{margin-left:0;gap:6px}.dbd .dbd-model-tools .dbd-model-option{flex-wrap:wrap}}
.dbd.dbd-confirm{border:1px solid var(--dbd-warning-line);border-radius:12px;background:var(--dbd-warning-bg);padding:12px 16px;font-size:13px;overflow-wrap:anywhere;margin:6px 0}
.dbd.dbd-confirm p{font-size:12px;color:var(--dbd-secondary);margin:3px 0}
.dbd.dbd-confirm blockquote{margin:7px 0;padding:4px 10px;border-inline-start:2px solid var(--dbd-warning-line)}
.dbd.dbd-confirm .dbd-options{margin:8px 0 0;gap:8px}
.dbd.dbd-confirm .dbd-options span{margin-right:auto;font-size:11px}
.dbd .dbd-pool-credits>summary[data-low=true] :is(span:first-child,strong){color:var(--dbd-warning)}
.dbd .dbd-options.dbd-bulk-actions{gap:7px;margin:0}
@container dbd-settings (max-width:440px){.dbd.dbd-confirm .dbd-options>span{flex-basis:100%}.dbd .dbd-bulk-actions{flex-basis:100%}}
`
    // Shared icon artwork, copied unchanged from CodeArts Dock (MIT).
    const BRAND_ICON = 'data:image/png;base64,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4IOLf/0HT6jQMEwMgoDQIJRRwhSAI/NmGFBaqIydOqNCbSWcMAx6+zJhoKvVBoMWQjrpHChev2n13PxkVoxmUinboLNT84jyyPSvXF03jESnTI9BAwpAmC8flsJClMyKYvcRAEEkU/3YyX11mkkZsJ3Fi9vZGQlQmLZfbUweOHH+8eekZZMUSGRalg+WmUx95P13fO6Tvwdkfun7T3/9zoOHzzfASRqjA9uvWX7VdcuWr83Wm6o41wzLdSYUlpnLO0Y6KVJpM5lM9OUD15+6MNZseqtXjaTSqfm5GdMURPa5s9XHHj567vz8NTdd9XvveoNqlZ986oUbr7+qf2jlPXeftixLszY1DYQsDMCALAd0iwavmbn89aX5annKXTw0P798IFc/Dn/9jic9F01LhGEIiALNqGcHgRCl22oRCQDq7Stsu2zzYw8+lclmKuXS//ny3w+Prnr0/kecRGrlhsuLM2erxcUv/sc3SDv+sYFXXXXZ1EL5+JSarD12YPInSAaD7qQiojI1RBRkEhFxVJxGcesQokgm+9s9GtjONTIhceQcxfWvUbUppQaHF85emHz2gDQtKSUIsuxEIxBr1iz/2t996M23X3vn3Qf+9zee3neyJqXpOLJVyC3fNfT224Z2FpJun5XIW8VFt2c4m05abrHSmi36lRYGAYUessZQ9awdqi9Wps6PDw4NrhxZOTM9p7VOJExE++yZ6uMPHAaBf/BHb101lE8kjEx++aOPjkkpQw4yrr1seTO/s1w7nE1mOFTB1X84nu5vnilNnipV0eZCM/e/f++p4oxvJ0krRSTiutgI40IACL/67a8rgEMvHBaGuOMNr5wan7kwNkVITjo5OTF9/OCR5es2DK/b8tyDv7rh5muVcp+7c/YVO17R12M8crhS9k89ceprZMpcPm0a0nESpmGFYRjlgiDqtdNMzGEQsGatNGsNDCLp9C9V6UDcooSI7e5uJikRUCE5uVyrUhGCjHSSSACRcNKNAG+8dvu3v/SxfE/hr75473/9+qyrKekQArguNgh33jCQGMovA40hnQbILE/37hwevXJ09GWr+zb2SwxqEwtesQGBDypszFdEwEKI2amZZDK1YcO6+blF2RCmkpYQGuiF58ePHp547VteftnuzSdOzjz73GwULmUbMreyZfV6zWNJaVFubfHq352drMyfrCyUXH+Zk/7Wnx4++WI1kYEwAEKLyIzMILUBZkS9euPWq67d+ezep8ql1unT5/7skx8YuzB+5tT45p3rW9Vasebe8va3PvTjH15x5fbbX3/Tj7/63E2b7tixKffQi5WJyvEnz36l1iqOrFi5ddc223bWrFtnSDk3N5fL5DZvWT04kC+Wq0YmD6wGd2xM9vekh/tyywcNyxTJRH+8+pH4MwoUYVwPCwKJSGpG03HCMFRaIUogQwrDsJ26r37nNdd/458+emas/Km/v++Fw6VUJplKkddStdliZtC47t17BkYLkyEUfT6uQm6pp//1yf3/9fjYwwcWz88lBgvrb7tiw6t2SqEXT0yGrmbJbuC1Wi4DT81MhRq2joxebSavW7nCYVyoBiIpx8dqzz59fP2mYUR+7LEJUxgCoAcNUTOCaUew0B5sectk75a5F6bGZ6qNwZ7c8V8P/OJf96XzIgwitFzE5QpRe3hcpy7u/sWvKwvFj378/fuef3FqqrLvhf2f/PM/OXr0xOCyIa/lrb7yqn0PPrxyMPnGt7zh23//yGuuf+OWLUMPP108MP3Ic+Pf8qGVsLKh8pWCIFCe16qWK+VyZaC/x5LSsuxKpSYT6TD0BresFZZhZ9JWJhV6vkglB5Zq6uOWBwARoxJRqSoZFguhg1BKQwuShmnYds1Tb33NDV/63Ecef/bcZ//p4dlFlR9KjG7q8ev+7LELG+/YcMunb584Pv7Qj/cP9KTDlIV+cO6x8SPPT9B8MVgoFQ+cnrj76dMPPFN3/dE3XrXy5k31czPDU/aVhc1XLx/dZq3YYq9SJffWFYNvfuf6RCU7pHP1sHmh3LDSWKmER/ZPOEk6d7amACToXt928j4w6aZ08q2r3jcxG0wcn6smHLBa1x58ZO35A49RVLYeF4C1Yy4pUEokgYLyfQMnjp6p1Vrv+YO3HDx00nYKM3PT27ZtrtQa0rC0tOrzM+9+11u/88X73vSG1xZShfvvO/7c5E/PLN4thJlJDIZeU0haMbqir7/XtC3fDyqlKjDn85lWy52Zn2/W6xwEi+cmymPTxfOTC+cn6nOLIp0a7K4rocg+YLsrD4GElLYd+iEgojRIGJbt1H39mluv+Oo/fvzhp8/+739+rOVZuR6rb1l64sjs5KEzuz9y/ea3X3fXn3/v2e8+3tTOhVmuTYZnnl04/sIYlku2KZ1k0kwltGNA1U3va/Q8LO1ly1Z++JrVVl/6+QoGvlCQ1ok9vatXpQtA6C7wzCQEgX+ocr5aE07SavjhyRMlIa1Qhyk0EnVr+S3zyb7W9HOZkZfNb3jN2IsXZj0M0vWes8+8utlSJ576jZASkRw7LUgmEilm8H3fyWXzo6NmIlkYWT6wajSoto4cOXv5lVsqNX9kzZrAa9qmyYCAQti2YOWYGb+mNm/Z8O/fuvNU4+6Sdz5l9WQTQ5AIlPBNYTnpVKlYarZcBvK9sFZrzMwszC8sctSaxMxKoQbWWochq7igPy65Fu3+r8hsECErMJ1kENWmC0nSkLbthrRnx7ov//2fPX94/B++9rgXGpJc3TTGDzZrU1O7/vDa1a/Z/ZO3/cPc2VJ6sM+fnglKtQvHUkxsapcCn12/WW8IT+0wN1yd22VkrBOVw3v/4ov46LIr/ub98/mZhz76BVQaDbx68Io/tN+/+KjSjpqaCmld7dUffm7i2cHn7+v1GqlUwWIdIGsRaiMRnL8rZ0op0sHoVeWy2yzWm30D2X3f7KF82kosagaNhPFsDRWEIQKl8lkiKo9NIaJXbbjJugZKZbOeqxBF0rF0aBEZml0ASQJZEwCywANn956qPpjv6THBBjYgEfSs6StOkump4aFlZ06fRiH7+vpmJ2Z1qEjKCEoXAMyaBCFSlNoDZqk1U9zuil3zb+KiHWGaCBAGPgppGKYwrZChp5D5p7/98Gy59U9feswLZD6hqrWgGYK7WFz+itUb3nHzj9/4mdl9F7LrR5M91sjG4YGNw+kVvaKQsh1bo/LdOjeUU8GV8z3TB04/+szPJppjSrrhz44unjx/0zf//HU//odH/uSLZotPNMeen35hdWJXc9pHmw4cODNvzrz2g62r3zT74HcGDz+2QjgOUSi0VqxMS7IyzJ7asm31M/MlK2M0Xlx2+p78ZR+yKx5BXPkoG606EUgK0ZCE6NUCBMlAgc9hS5mWI4SxfvOGmfnaho2rpmaslGPnwqwb6ExPjxmGPYOF/pXlgZX9BhnIJjL6uqbKjdbRhm2li8WpJx971Pd9Rmw0mz3DfT3DvUEQJFLp4tRsuVSK689Bt9H/KB+gtWbVrqWO08FRDyUChkoRERCBkIgQKvifH33nipXLP/aXP52rKIH+LVeveOjpuZnpuuwJrvzEmx78+Ncq4wvb//QNg9duy6xebtiWX6s1pkutc7VmbczwsMfpC9LK6zfdDb59x6Ybw/WNczPTe09PPnr4whMHfnn7n932w79/xTc+8dgff1HX9Q/P3LU1dzpBiVK1uC517YE7t//VLw+87iPe2/68efZ6/z+/tLwRWKYE1mHT0yLEVbvqmC9PnatnzcLeH+aYkmQAuG1YEQiQWOj1168M0SWyzz4yLw1LM6MwTMtuNoKNG1Zu2b59sdTcsHlDbipnGBYDV+tuT2+fkEbfylUeGoX+FXYmF4YNIoPIYK3Y1z40Wq6fTCULvb0LCwumaQ4M9dVrtWZV9Q/1VmcWdNMjR6ogFKZJol1SNdS/nVlrQCOR8/0ahKrdHkyGNFEaUYWctBPCtOueet1t133zS5/6+nce/a+fnLBs4Ye+0EDCWbhw8pp/eCumrH0/emrTe98kDbt65Gzp0MnK8bHm5HRYabRa9UKYuty+rNSaOaEOoy2tnmx21aCzebhw9dq+7ctNx6gcHTvyb3dPPXnypq//Lfruk3/2FdtMNJp18P2GW3nrpveuym74l8NfqNaqO14Gf/I1g6pDX//0oFwcyifU29+35e4fTmx85bn+N+w7X6k1n1zzwD8MmDZu+b3XqvDItz/7MSORjmrugHSyYBuG7BkYPX3gdDqdBBBkOJrF69/8yvUbNhYrntKsmTwvCPyw5fl+ECrNOghZhWEQNn1fueH5M0dnzh90LDtqi683aus2rmUQM2PjtXq1sGzYsK1WqRyGKC0w0ilN5NdqdtJyi43QdTGaGRcBrcCUygxWyyoMqksdRQygtWI2nQQIGTD09OT+x4ff/uLhyZ/fdVpYRsttgUAUsjo9lt84kL9s84FHT616zavn7nvmwq/vb03OW07O1CoAEcpgNLfyCvvaE6VDp+RxJ5NSoHW16h+sTTx9AP/LsAdyPVevWXH7jqu+/Hvzzx468dPv7fjAR3Z+5K37v/iDZD5roxA1+ejUXdeueNnVA1fvzTx5+nn5uXd4n/x26VNfcL7xx6YXpI+fmPGw2r+xOteqJcLs83dlTMvU7NqmdBImMBBFlRpaMPlFbrH/jre/0i3Wz54aT6azbrm0fHR0dM3639x3kBTWW64wyPc9xQAgAr8Z+j77gd+sh6FLwtAqyA8M6ZDLtUXTSYahb9ry03/3Fz/9f//93FOPvvtPPySHBicmZ8dfOKkCw0jx8mu3oymnXji4bOvqk3c9UR1rCJMAMKoLIgBdmjnGUcPN0rQ9VkojkZSGEuS2vA+++47RVSOf+MyPms3ANDQBKl+13OrwpnWbPvDy4qzrn5g6ft+3Z188LFMiv2q75wWaDKBgOY9cpa47PPfUbOHosjXZsGXqcsKmjCGS2V4DGdxGo/Hf8wfu+lViZ3rd712++SN7zp66Z8MrXzf44pELdz+XWdtveMnp1uThxSdvWH/VMy88n1nuNBYLX/xQ+bP/sfCuv3S+87/48b2NwgDaw1VfKvd4fuqYTPdxrYS9eSv0ULV7PA3DIIZms+757i9/+pP3fuhdTzz6dLXc2rJjY/+K1eMTJcs0UynbnQ1N25a5VAgE0pCBF7ZaYaXKyOxyMpurlebLC7O7brxly5bRM4cO+oH7xre89nvf+M4vf/LLD3z8Txngh3/3JdMwhCGYGTRPPf88AJBJ048/j0IKK2rlAJFO9AODbZpKKUIkFIZhRJgiEYUMpp1ggJBx2WDv5/76I888f/6HP9kvCLRSqLXvu1tv3LP6hitgQ//JH/ziyNf+FWF23csKbnOIrJQgZaQTiVr+6sTuyvpn3N1H8oXeZG1lT7CxYCw32VBhw2tVVdAyTStbWJXNrsM5a/KeM7WxOWNdvZWkdZe9bOq55+ZOL/QO5UhgsVp8+arbTi6cnPFKfYV8s+icOlb9nT+SrZY+O4HrdjV79kx6Go/9oE95thbArnnlq3a3GhOP3H2PnUjWquXfefeH3vz+DwsMr7n+6icfffL5p1/cuGkDsFq1drVMJOs1NTY2Xa81RcKp+bppJMJ8T5hIuYbdVFCpNYADDFWjUtShh8LM9feNrl7RKJd7+/seuufRe++5/48/+WHP9b73lX/L5XIM3HI9wzCFaZIhpWUAITJqraNMIICWXsu9bPe2wA9yuexjTzy7desm05SmLaemy1PTc4adkIahCP0Wv+H2Gwu9hZ/8/Fe+p3rypBjKteblr7sp1T88V6tkZ82TP7jTFiqbzgXCtNKDIHzEPrfm3XJ9NrH9idmxRfH8lmxzk4bW+NzeieLBSnPSC2saFDAQCtPIp9PDA4OX9w/sDE4Ec8dPyKvv63/3+qs/9+4D//Yd//maY9oTzQvz1dL6/Max1jhKyvYmJ471P/jLxivfYT5/qJofQXZ8fToxcVT2LNPlBbCttBSEcezFCSfxzGMPnz97evLcsZ07d/zV//7zBx54eHp2VgW6WFrMkOmHpJklYdNX/SsKl129QSdsMoTnB2HLc+cH7v/1s2HgkydCxQjs18uLs1OL83OlRUpnU3/+d5+amZj65Y/u2XntbcW5qUJ/fsee3Q/96uelUtmQkpUWiURyRW+iP6cangYIWw0ppRgdXXb/fY/f8LKrE45l2bJULCeTzpo1w+fGJ5J2XqMOWeZz1htfd9Mzz506fmROSNGo+wjh5ltutnuXH/zNM4O3bCkdH2/Uyj09hcZ8UKn1p0ZM7eLa9c1dL593g/LBH6XN8StWDAyfrN6//+xddXdWkEkoicx4vAujH1bmFxbm5l9IJgZXrbl5ZPiW8fuOHar8+IqPvWfog7vlrvPHvjHeDPyz3rH1Q6OPnSEjQ9TS2QHjmSf4xlc3dr/cFbmWbauFowk0dWlBBU2ZsVIogFCjBlTaMq2x00fPHHnRtJNnjp25cP780IrlHocEAaOhyHL9ZrPRsDPphuHcduPWxnXr5gJIWxRqnGv5O2jNpvOLzz97wrI8Uh6zQjRIGIYpiKRpmI/d99jRg2fWbb/8/MlDXrNcq8616pXS/KKUAEwMrD2vMT3fXFhsz8RUMtRqemZhxcjyWq3mea7vBT2FgmGYU5NzhmFG/QF+y7/56p0jq0e/94Mf11vuutWFhflqfueey25pJPt+XCwfMXHrwqlZycpToJCHVi+vlHBo5eQXvrI5Yab+x3vms1NX9o2G9z77j2dn91mWZZtZAMmgmP32pAdElqY0AITvV44cvnN6+uDWXe8qHa6Unj5rj2yjm1t3bBr+8Ud/c2zq5KadO8xWolEJRlYkUj1B1amdOGnedIM537QCV5WmdbrfcOuBDVkR2IYAAiTTEMkEM6dSaemYhmH19A2ePnxco9k/3B9oZUiBgH7Lb7kts6cghvp9254LcTAphw1UQEWlZlqBUegx+4cobOl6CQGEISzbQjKBKNCc61v2nk++cfzYsUJekjRUyKEb9A8t//2P/ckLTzz1b//4uUwuo3wX3XbXNrM0DfuFfUdsxz57ZgJJnjpzwbRMImq5gW0nOeqeg+Dmm66cma2/uP+MlTDn5uaSQ5sGrg97tzwgGFa8ZS6c2nfq7gYZBmltZfKthrN228Rr39d46rlzys3mGruhL/jJw59dbEymnbxmIBJKRUUYolMM0C5YZ4GWkFZp8eRzT35+05b3jD85tn79VYd/cm/Pe1e/9Vu3PffJc35d5JP5GnuVVmlowBoYtNYNLB/OLevPTsyUXZlaNLMNr5F0jKzSGNXGqTDUrs+sFfl+o95oNMoTcwTouW6jUvVdz222RMJXYaBB63gaKhiS+gVeTuAinTKkHZrg2GwiAwoiRlDabzUbjVqFEQnID4JHf/r/wjC0M1lJIqryD8Pw4L7D506fFULEbUfUiXZRmklSPjRajVyvDZhoVHSt7EmDpGMJw1BhCNLoyad379n1/L4zCwueaQsP7cHNOzj51DMLx5wwt1gDm06oiqmQEjYGYc+abfPv+lT5rq/j6d+sGMkt60tl73zq42W36Fg5ZiIipRWDRgYEEZUI6Gh6UDSbCYAALDsb+I2jh/9jNb+rVbzCgdWPfuQ3t33vbdd/Pl37RjFN6TJWRUJcKI6/88bBFYVlTvBmwH3p3F2rR3Nz5z3LdkSYVOAbEg2CzuRbHYbpdOrmW19erTXtjMOhAkYVhtneHiefD04XOVRaK61ZadbIitFH0shx847SrBkpGkgdElqZVL7Q36sZCIUKlZvNFvr6n7rvvtmpccM2iVGBPvL801JaTtKJpuy168EZEclM21bKzvZZu162etnaXLrPGdme7xtNg0YhCBA8P1i7annv0NCLL5xmxUGrNbR9u5FNjN03uzhnnG+6FWQ4vZFbaBhcKcPKTY0P/6/W3d929/6sd0XPylWDa+45+MViY86SCQQBhKHyEfVSL2Y0vUIKlIKQJFJU6kMopEyFqnH+4J2TjxwYvvXGhWdrj//Zfd6uLLx3GjAUgIFSZCGwaEGpDE+V+IxAoRVLkpITCAaCMKSUFE2A0qw5bLqpdOqqG25i1LVipVKqVCuVSrm0uDBfWiwyaFYhey42G0JxPQiPeOFdjfA3zeCCGwbs6UY1qFUDt645JMagVV9cXJidmp6dnJqenCyVim6r2bd8Za5/IJPLr1y7Jtffn+0ZGVy5rTA0imZSM0XTnaJkGSLJ2mLLkIYI5YuPjdUrTYGmCpTymDW7rZZpJ1quu3nzujAQp09OaRUm+gq9G7bNnD04+4OJ1Old07ueDM+bK/qvshMTpGlo1Pz4Pyeeubvy6+/ytqHRjQOb95374anpZ9J2j4EpRuXrGpHB0cgHg9rgK3YGuEPcPsihcqUwBVpea/rUr789/MbvDr/iurPf+01uuHDjZ68svIYv/LenleU16ekTUyuGw1zfvVLYZ08ZZ8bKqpXDMMcABglTgAAlbdvuzSdyWaeQmTt4/C//+IMq5FUbt4ysWyOE0Ibs6e0z0hkOZ7Tn+uVS09X1ieE9u5fNN8ASiJq3MS8P/OfHZvTcNNdrxJqZpeUk8z19/UNasTDwxP6DF06PHXz6eRJsWNbM+DwzSCPwqovMQAKFYehQ+0Er7j1hlsgUeEqF7LZYpnuBsdkCMqSVA6UUAhDR5s3rZhfKc7MlBNW7aQuiPPfE/asTaxoviMP3Ljpm5vr36Vy6p9lofuzvrw69yve/2Myk+9fmtxF4Tx7/qW0mpXAcK1NuTgII1hoFkZBIF0/aZY7GWKIgSaC1CpUvhUVOduHE4/MvHOi7/Irpex8c+/a5yZ3r1/7RutnTiwtTblbnT52euCd/7KprxAtPWJPTZmO2JygXKEwy66TpSEKBDL7SDc/jelCrC9vK9g32DoxkevNu02s0G0r5U5NTiQJqzYHf9OqCPHXvfz0w/MIZ6utBy5aCdMt9aHJq4sR5J3BdrwlaSVM2Go2F6Zn5qUmllGk7t7/9bS888dzJ4+cMSwa+Z9qkVShsOz0wgAB+vS7RQCIAhYQ6VE5SSBKkgdOFhCKz//LrCQgIyTSDymJjerw0vpCwzJGRFROTi41qI1noy63cMHPiUHXifH/+5ePNQ3ZfEhUGraIDy97x3s3X31D44HvOuX5heaawum/rs6e+XWnMOFYi56yoeNMMWqBEgShEd3VGhAPGLQnEGoAYCEUtrNy+7Y3HJg8eqzwz88T9q97+fpkrJIKs+a3c/Jbm5R/advdf7fVaVqtqrx1y5upT9z/W7EusNIoFXetnFrYQWUoZRIIIQ2XajtXba+lAo2gUK1YmfWDv4wjq9W95g+8HK5YPUqL//Ik5rULPa0qltNc8sa9hFHqFndCgdbOpi/OW9vxWlTUD+zo0k6nc4PLhYmmRjcTBB35z8Jm97//YJ0KlDr+430kmGCSwMhDtVJYAIWTTTAlpRKMudBj0DOSl8hQClKerALoyficwohRMQGSS5QhpJRJ2vq/32NPnmo1W77blJK2ZA88QmVnZc0q5khzQenZ8fOeWXW/6xOaf//eRg08nzQysSG4wTTw09ggRJ8w+RMv1S0KYgAiCuoeXxaMkGYDbk5Pa/XppM/PoiQeU8i0rsXjkuTXyT+zBwcSi6A+GHvr8L27616u237qqdqJMBu3ZOPSrR2vNMSsoZEVzUOsEAjtkOEACGJQiYbiLlcZ8GaQEgN7VqxvNmuMYn/zLTx8/evLc2QtWKp8oyMDzBErHStWq80LaNoeiFEaFqCIM0auHKgiDVibdX61MaRTNZq20UG/NuanlK/7gy9/7xec+/n+/9IU3f+DDa3bu3LNn1z9/9jO1Ur3mVqvzs54XkASlmirKxZvRJCeWyWW90QDnqJBCkHBrjdAN0TCAOQzDXC6VSKdmpxdZGNnlo7XpsdL0WcdMJQybCCxhgQzPnN/3/o/1eOb097+6mMttCLE50rt2sTU2Xx6TZAvhNIK5KPsaDceAdhlmrPcRealXrGu0CoEXNolQGKY7M+7XyubIimSxmhhOnn/o2LEHBza/ac19f37/Tddmkwnc+7DyG06AA5Y/6IaVlJVIoSWIUQBrDSiiQggWIE27sTBTmZt6+++9+Zknn7nzh7/IpvJ7H36iZ2DF9a/9faX3NapzDKCVp3wO3FZU3ax0SKyRNTJXKtNItuNkjux98PTjz6Aw1GP7Fmeqr/wfX//FX733zq9/eWD1+qnTRxv1OgL5itN5a83qnOcGOshq1rYtJs7UVagYUV79R2+JphWQlNpXlm0f+Nk9E/unjEQmqBW15nTaMQ1rYaFkZbNmvn/q+YfDhmtYSQCVMQutVkihnVh+csu1Az/8f6XzB+C6V1mzk05Peujc7JMtr2yYthdUlfLa1d5Ls4Db3WNLfch4EXFCNPONmFkYVliveLPT6eEVA2fmm27Jp/DEncdGr105dFP+tTckDh6fO3VY2mQHteSGzZnpmVajLFIZwxCAhJpZIDKCmRwwreyy1ata9erluzau2brtXz/4sRXDy8NQJ1OJVqt6+tAzQ6PbigsziJ2R3lFPIcho4jgzaa20Ngy7NHcyJQuDhV0heyrvzz794qFlm6547989/IUPlWamF2aKTsIG21u+bAWJxR1X9ruef+F0OZGwlo3Y0+N130VhgHziS/8BmlAabrFsFnpICASRGMwF9QagUDpMJhyUolZt2D19rFV58kJuwK7XwgY2cmaPAwYGcPvvDHpYqzx0bV/qqRdPjG/KX2nbyXJ9PuTAxIQhDaVa0GaziAdvRAwBeBEdBrdHv1H3XE9EBAqboVeck+nMYMpaaC1QAZMl99hz51/3mtE12erX/mY+bObJzBuYyNhUl2YrgIRlSkJEYhXVCYpmeaKux8qzh5XW5yB8du9zvf39YRi1pINpmCcPPpRM977jw588cuCFQl9ftbjopFOB77YarXxf//SF84MjI4uzC4PLV//q2/8nYeQHU7uV5oHUuppf5qycefTR5JoPrbvlXSd+861kPodkBkFQmZtXofvwLy4oDtx6KCWePSLdpiJJwEjZ5f2ZkaHC2pUy4fRs3dp/+ZU9Oy/r3X15YnAQwxCZDcNiRN8LrVyvXy23Sosbr8qiieVgfnl6BQVmKsU3vrbvyUemExNXXbl8j9dsFJL9COj5TWREEA2vqFFFncrdsyXiLtSuHqm4aKSjnZYGYiICqFYtmcwNOGvGaqezeZNNEvuO3p4179l7/olHwoTZo0JZSBSee3xh4mSQlk7acUwBqDRoTQiswmzPQP+K1X3Dw/mBgcHRjawpGqImhBBE0jCSTqpVncllQ4O8XMqQZpBMSjshhKF6C0nL5LRtJkyddiB0W74uK2oWkqNhEPQ4Qxl7AH21uG9f767bk4NrGrUFZiKyNRiBD40S1+ZYeejWeH7co2gWpdZy5rljjKiVMh178r67mUExEpKRSBhOkhteZ6C8kc43SvOsghceFp6COZjc3rOb3NyKndXlw+JznznQXzlwy7ZXP/nM06ZhhSo0yYyADAoQiIQwtFbt2cbI8Sy+eFgHYWeW5dJUFR2xFXE0yw806IHUiCmas/pYOpvwZOVPX7GnyQvfezGFTc4MJP2G5chsIGbWr8tS3UylnIW5ahgziXCgwlShJ98zELq1xcX5geXLm/Vqa3FOSiPwAwAQUlhOstXyzx8+MHXupJT6wvR4tVGptbxapZYiPTN+PnTDenGOmw0SUghjovhUzl6Vd0YIgoLV7wUt//x5feWe4ctecfKefw1aC/EqS+n7LhJoYCGlKaVmFsisWZJtMJMkCoOAhZSGZQgJwCRMrTnqHABmI5kkaTcWpkGSnUupon/ePYtSrrO377z+hbnm4ol9/vHiz16x9ZWvGnlVi7VSXsLKEUoOQ2nZABB6vrBkPBOro/4hGq7K0JlWsNSRABTPZkQhtRICU04v5ueDQ15iFlF++J1bL9+S+NRjpcmhy9PpfV7TH0yugzAUPg72J9h0EjZVa75hi8APmElIsTh+3luYDzWHyr9QrTKwIU0FKjPUBwCtYhkRfd8fXDbgnDyTyWeSjZSZtpO2qYFTKTvhOIZlp7KJXF9PoPwec6imF8bLT+YHVmaT+VqjmUv01mvlcLaYWXO5mc77rpvKpJZvXSst20zajcVFofjcsdN+y6M2ZQixImBUoerv71k+PJBwTBUEWrFSITAjUqvlktbJdEYzuNVSMp/O9PakUo5rV4+W910+cN3luweOnZirz1iLwcTdZ394y4pb+0V/uVwuZJYnjKTW4c7P/dWN3/2qnc1wqJemQkbTBzjGaKIhCNE44ZhtCIAwKtvUliTDtKzefrvpj7sv1rn6jtetftut675x597Hf1FbuXYE8+mgLgaTK5vFUlrYh+6rWeAg6kbDcxLUqDUYNLOy0e5J9KcSqUKmP2FnCvkBBEz3FXrXrkz15IFhfnbujW+9vZDLnD19PmlbaBAKkrYpDGkQNZtVQ1injh1bu2nzjj3XlUoLjp1r+NN1bzqT6HNsJ23mREjhwryZ7U32jLLvqjAMg1AaaFmmNE235cbEUcwqGogkJBFBoZDZsH61KeXmzets2y4MLyusHAlDXwiq1WoqDPOFtFZB0KhL08gO9PgBGUb+mYXHINUaXpc6daTqujKX7X3g/K/PlY7u7lvjupWks6w3N6zY04ksbtqeWbtK+R52zXJCHU3oRxKiPeYdkOO5q8CgQgWAhil81xfZXHZolTs3daTx6Pvfvu0Pf2fbDx585Ec/cXE6GCkMJocKK1LrW3PVDZusa2/rN00aWVWYm6kCse1geb6kQRMaVbd0ZvrYxMy58ekTswtj45NntACv2lo4dHLu5LmFmdm3vPO1N9x8zd/+1ed7ejJpx2g0AxBUnVsMgFLJrG3I/c8+Nrh8x79/9Z9uf/Pbtl91TWlhVoPfCmYd2zalYZElyQzqdSAj2TsMwH7Lnzt7/uTe/YcefGL88ImzR097LTcaOx6PsDZNaZpSSJJCSCEEoPL9IPBVoBFQCCqXK/V6o68/H3oesPabbjKfVkoKkSj5i4f1fbKnsXje1MyCzACC/zz8XcNtrUnlgxA3rLy+5VYufOkr3pGTrWoDCIFZEAGiDpSIAakO51UEyyEz+56PgJm+vApDRAyDVnb95qSzfOzkfe/7k9E/eueWb9517ze/WWVvRM0g1Boja9Zbrt1qzlUm4OiTpZEVuYQtxs6WUzlbmjw/u0gkAdlVriAaLoz0Fpb39Yz09g6NrNq4cs36+vyiJeD3/+Rdl1+5+1Mf+5t8Ifu773nzXT/+b1RaEU8eOE4h/uaXv3zTO99tWuHs9Ml839pv/OPfvOIt7/qjv/0KoSbQKSdjGkYumZVkkB9qACPbh0hN173191+/fNPKXTft2X3rNUGj1T0SFQHIbQW+H87PlY6dOO2HweEjJ1zfr87OViYnUJAgqFbqpcX5oaGC9lwmcmstK2lbGcc0HGmkqs6FgOqD9WtWJ3a1uJGyCmeqp38+/+Sq5LJBMNYvuyGbHZh6bu/pL3xhaMN67fpMqJUOfT+Rz3qup5XqZqZSYei1XFaqd8Xg5ut273zFtbmhHhUo1JC56rWOP/bRjzfe8uZV//DDh37wg1aSVgjqazZZNFWqN12ZH7Ol5ddFfUFv2TK4MFsuFVuF4QSCmp6aJ4HALFForUMdKK38wPPDAFCbllFuVv/gI+97z0c+/rd/+Xmh9Xve947//snd506NGY4Z+iFJyvXmLpw99/1//877PvwJgV6zVnLSg/f8+PuaIVBBPtljGwlmsqQtUQARsJZmklknncRv/u2nE4fPPHvvU0/96uFEOhmN6ukMopYduqfpqXnN7NiOk3ACrUBwRBHSaLYmzo0v27LHEtxCI3DDVq3Wu3rFzIlJYSXtVBVYu63g2p63P+Z/s2TVe6CwV5wY4nU35UcTbmLP6O0P+z+aev75zbfletatWTw/YaXs0U0bh9evPrv/aL1YblRrHLfmcq6vkF/Wv2rz+mq5KqVYnJjKFXKzpy/0b976O69e9rrd/10vFj/612ePHzcdMWhTrtlQ62l9JszOyJJF5kBfqrWgRlf1DPSn73nghElWz6pEq1mZnZ6Xhoj6Kd2wNV2caCNRYmF2UhJmUpmfff/nd//i/tB1t122nRK5YwdO5fN5HSpm8Ou12RMn8v1Dk+Mzv/zJz1/9+rd/5xtf6e0fObn/mWPPPQlCjvavB61YMQlBINiyGeLpsiDQq7koRVQNakgjcjB0m65QRtPimNkw486mWrFp2abhKCQBzEEYHj96Ytv1N2dTVGJybHPy8PlVa0dEwRwPHICWgc45eFiFI28Y+eAT7n+dnDmdDvSv1f5lVd42tCPY+f4jU0+U6/PHH3x8w/U7tN8oT1Vb9brvtbZdt8f1PLfW8BsNFiRJ2LmUIYXbaKpGo95wzx05XSu5Oy5f/pkv7dxy+a/uvm/iR9+v1suZTCaLbM9O+pf37XZMq649EDKBNLzCmag0Lt85MjZWmplpZZOJgbXJ+YmpucWiNEipgAEQBEWUBBEnpCBgkIY5du4CIYfK337FtduvvjmT/3roefW5xUa5JGyDLKkUpws9pfmZSq1pJ7LSNKWVEKbKGOm1y3YslmoGEoBCRpFMMWqtAgZmUEwAoAR1xmJfzCoH7RGpiBAGnOnBD3xmw7ptlu/qMAy1ConEwYOHbYkrlmUAiSy7NlX8yJt2fP0f32aC8AIgUIV+cf/sv82r8df3vWeFXuVVS5C3vnL0e2dmj1yxbMeHrvtrQYYbeiefPDS6dXDNrt4LR04//fNHnvrlvceefS6s19O5VLYnW61WJo+fnjhx5rn7Hnnx8RdfeGxfYdD8+Be2f/HXV89vyPzFzwpf/VyzWe4zILNQ9rZtXvnZD745XbcOzr2gbPRKvonW8b3lbRuXZRP208+N21bSylLfuuzx/SeqzSYjC8OC9oTCeF55e6QAa22ZlmHbqVT6rjt/+NkPvs93PVAcMTgKISzbQBJCOtIwpWFoDrUOBAjPbVy+5vqcPVyuFC20OAy1gSKfRU1es4iA7PpXf+cLI2+4za/WUQjsRr2iEUocsYICImGroa64Zfh//c/Lv75i/1+/76CdTIdhaBny2NGTxbmZzRuXP/bQITNtC40PPXYymUvamVS9XmzW9cjqrLC9X479W7ny1jePfvCZ5pOTIjEzYnz+0S9+5pWfedXm17fC5r88/JfNVv3wI6c2XT306t/feu7owtjJyuJ0ae7suDYUaNMQqJTmkJ2kvXpn7vo7tmzaZoW9/V9/YeQsXOM+eH+CUp6P+Yz58q2XjfrDM6cWXrzwokhblEv74zUj4NVrclfsWnn/w6dqDe7NWtkVItFP+/buVwAmUcLqr9TPdzDYaMin0kwkEFiFITIiSa/pNmqTpmG4nmf1Zpx8tjExmykUtHdMu/XQ4NmpSWTlVYuMmHIyN69/4+Ji0ZAybTlTs/OYz+hMwgiUW5xGFCjp3Hd/1LgwIWy7M2u6Q7CDiCKV7OvwfwhJ89Ot2VrjgZ9MlBc1SUREKUS5WN68ae22y3c/tfeo73mWTU89e+HkeJNMIwjU1deLwf7E/T9bACN1rnWoFNausK5aXrbZMk8VD++78PT6wrrrV988OrT1zOKRudrEzJlqs6E27Om5/g3Dd3xwxVs/tO6D7792obR4+rjrOEbPUGrbFQMDK8X5Y7MHTw4dVVe4K66n4+erv3lEkWm1cretefnbfmfPf3z/kb2PjfVbBWN1Pv/6HZPffXHEt97yhqsOH5/Z++LMwFCfCHHDyzPZFc1/+dz/LbsNKe10YlmtMR2Lf8TMqXU8kr6dHNUMQgjDMLTWJFCFsr5QJ7fOIOrFmmNnGs1yuV5XnmtKq9IsvnXP727uffWp8dNDgwNaBRPTF4ItK6m/l7h54emfgtcg0ywfPhFW62QaLx2kCwAileqPJhFozSTAbeq9986UF9lOGNHYFEAI/IBVcMdb3nDu/NzRQxPgBZZDQhpatQLf6RkuXXG9+fwjleK0lU73LYRT+yv7BszBdQsr15hrF8Lig2fuGU4OXLPyZTtX3SRssxpMj0+OHXtu9uyRUq7XuezGvtXrkycOlp97YlYIapUbF07Oz08nh695c2rT1euvv9xOmIf//ntJP782ecXu1PXFC5X/PvPLVhW3rlgDdd+4ea0/klHf3f+Hb35lsdr8+T2H+/oHbcuyrODK9yw/su/ZH/zgl2STZWT9oOb5JRJGPL5Nx/REEX8FCRExhUVkmUACQaMwlBtalh4cHmy5bugxS073D3iLpYZfv2zF9vdc85kj58acVCLpOLOTk3PQ1JetF5bVKp2afPoX0jCVCs2kQ0KA5oi3uGv0OQOwSCUGuycWI0IiZZKAoF4DzWSYrEIp5dTE5A23XD+wbMWzz53VnisAXM9HFXh1T8nElbdVyZMP/Kq4YePgO99x6/2P75tdVjfetlss8IZgU14OPnVmrzTF1t4tGwf2rBy5sm/ZaCor69XWU/edv/s/T//4348+9dBUIpHIFHrW7Lr8+re/84q3vWO+DL1r+hM7Nhz49G+WzQ6s7LncCuFU7fkJcaaw3RMnh7KZhEYU77va3zf57uR6NK3/+NGT+cKyXC6ta2poh7nzjr5//dy/Hjl5XpicTq5otOaV8qOm1K5pm9gelsHQlY5gYCShA89v1ROWs3LT6qrXaCy0pIHpoaH5C6cGMj2fee0/FRfNutfM5/KtemN84kJt8xD0Za1UYvrFuyrnDqDlyFSag5CVQiEAX0oVxtFsn5gFRSkFACpUzDxy5c1uuTp7+oDhJIQQ1VLl7p/89L2f/OzGjSteeLqMykukUi2/hegdf5qeepZueqt9389Tpw8Vf6r3ZZevbc6UF3PVqXfak999YpW7Iqs337N//0Kx9eoNV+5OrEsNZkZ6b/Gvbmmz1HBLDXCNvG3lc3Yqx8KYm6o89pMXN962cfimq/b95cPpY4ZO6Rq+MK/KtpEd3CykQq2dqYP17Hu3pG3rdeURoOp3//uhgS2jaTdjMJo2bL29//zJU489/qLtCEEJAtPzK0IIrSMKCGTWhumkMhmtNQhyaw3XbcY8Haw7g2YNyywuLE4vTnnFhjQscMuzRw8lLeev7/jHrLly3J3LpHKgVGl+sZg3YPUwEgVcmjv8qLQc1oqiZlSM2Xy6srAx1ivSqYElLgUAIBF6rYH1O2/7h38bvf7l80eOVqbOCWlKISfGxl9x263Z/v7nnzuN2tchGo5EU7jFVjVYueFl81dfnX7qnuLELGWX9Sq0pAuD1+0u++WD1VNzzvxia/yF2pmjc0fX2Imrti8zWu7hE2eOTM61QhPMTL2Gs+fLEyemDz7y4uLZM9d++OUDN17x6Ke/N/XI083EXEjFVIFSubSThd6di/WjfepMpvfW3rWf3bP+LDUenrjzwUcsJ7Nm7SpVDy1f5jfgFe8c+vYXv/343gNkqFxyfdOdCVSNSMbjkyIyCkQAjJy9IAyUVoSgQw+FAYBIEpFCP8gNF6xUcvbkVMI2q61SEs3Pv/1LG4auOHh6NgiQJHjNxun5qcblK8CW5mBh9uDdMy/cb1pJaVgcKBV6RPIlPHZxZqqrS7I9cV6pMN27cvmVN1r5pGMNndv7awA2DGN+ruRYeMdb7jh9dmrszLxJyKAFghRQqg5UzOGt11645obe/U/MzVXz1uhIvRH2LO/LrRltTpY9w/BtbOnyObP6yOlnSqcmr16587bVl2VV7cjJZ5/d//iZ04cqMxcq4+eH1mRf9o/vb/UMP/TRLy3sfdEuJJJmwslS36i65V3B5tcuOL166u7B1beu2vrp6+iAPvmtfY8+8YKU5vL8iOWaSdNAHe754GCxPvZ3n/maD74psgk7X6yeFCQjLh/EmP2dWXueFwR+4PnMWpDhN0oj17xpy6s/MHP0KQ5cv+Wblswt65k7OSNJLNbnV+dHv/reL68t7Ny7f8wPJAlChLHJscl1GR4ukCXRbp340Rc4DAkFGEIYRhi4EQVL92ztpZRftAFtHmiK8lZ+pTi47io3lOlc7+yRfZXZMTItwzSPHz587cuu33LZ1uefOuKWw74d0rBFfQpY1zzz+gtnS1uvm3/VmwaLU1iB4WvfddXabYV8IYGUnDs/L3N5KWwKtO4r7G+eeeTZu6rFxRtWvfxtW157zfDGgpVqKDXylhuGP/rOw0+de/qT/xBemMREdrg/0b/MrIeV3/20feuVG5u9c6XesRV7VuR3vHHynrEXvvbg1MGxVKLQm8mtX92L2iafl11nbHvj4Bf//IvPvnBEmLqQ2VSsnVXsIgmtw5hmAjCmiYtrpCQhevVi35Ybt7/xo1MHH58/+RyHum/7ekqazbH5IAxrreqrNr/8Xz7wBYeHH9k3qcFBoSVgpVI61hvojcMYBMZI38Qj35/f/7iRSDFq0Drw3Wgs2SUEInG6EzjegO5cFZJwmxUBNLDxqhCFqfyz+x4x7ISQolqpLU6Nv+l338ZCHNx3WtXMRgmkaYS1ppm3a+GWR7+3t7BNv+p3rYFtV6zZubuQdU4w92STjbJanFqwc1mSImj5Ts9wLZt+8uxTv37y/40VJ4bXrL1xw2Wv3Xz1lr4t8NSc+8OHch6msr0mAwag6vbGTZnV75hpqaYDxplWvWqVDn1+7uidx7kW5NMDrOSq/hX5VEI30enVV31s1XMPPfaFf/oPtHTSHglUWG+dI7Q1K0ZmN2REISRjh+eLWOvQbQ1tvWl0z6uP3v2tC3t/IqWplc6vWh5Um7NTY5lE7hO3fvizb/rE2TH/iUNFw0oChBhq12vuS1WCDUMi0NyTbRVPnvrRP5NlcRja2RwIAaHqlD8tcaR3e0HJRP8lM/2QQZjm4vmjA6NbRG4o3zcweeBJt1EWZCac5InjJ/ryqde87Y6piakzpxcTtlS+ktLw5ud7L9tSnDLu/Zf9Re7n7bdOQzJlw0KDTs20koZi12+UqmbCMQwSulZYntr4qm1r3jw4e+PCM+tPPnnq6RP3HnWmqtvc9C1rXnbLyMuuyV91dd91V/Vcc0XuqrVyY/my/cfN0xea7gVdG6gm9v3nTMod6cnnfE8N53Ir8iPKIwrDrR/oMwv1j3/wr+ZrJdvMCZEu148SRjodgqa7/o5b7FSqNj5jObaOJmTrUJrOsq3XG07uxAPfq8+cNuw0EhimOX3yVLNUesXW2774zr+9Ye3N9z8/e2q25SRtDAN2lYv8fLbaXJU3NIQpIZJ04vt/XS9NS2kIQ2ZXrGvMjqEQFzNodMZ6xjPQJYBGpA6BmVYqomvUrJ+/80vXfPDz5sDIxhvuePpHX7bstNah4yT/9UtfXb915+996I0zE9+cGG+ZtuF7oecGc088u+oVNzTnx+79Pr1io+dt1HNz/uQiqNAb2rB/zy5QZV860nayQqZNR5I0FhbT9QP9c0/XT9z/xKNHzv9UW9lMf39moM/pTZkZU9gkhNcKF7yZHXuqK97QV6fgWt74wj1zQZAwySxX/bQ01w6sMQzyK62Vr3dWX5v75O9/+sT58WQmySAq9WMEhBHNHWvDdkrHzms/JMuuN91cPh36LIThZPqKY8fq8+OGlbBT+VB7XuiBdnet3fOOa9/1mi03Tk02fnLsAms7lU0EDQ8aatEOD/b5Xj5nKu2m0OjNXPjVVxfOHXKyBb9WXLbn5a3SvFahlLKbiVVrFRuD9mRFHOzfErlD0eQKreOJZgTCbZSGNly15z1/w8CPf+1PSzNnnUQegZuN+ujK5V/83n8u1tWX/9f3azVAghwai7Vyds/2/LqhFx940Nm4dvPrrpwxMkG5ufjznyWss2ve8TKVT3nTk17V0w0on5ytL4hGzQlcYefT2aE+qpfh5DH/2DFvoQpSCsOSUkKTzL6g73XKmzLWLevbsj03fr5x+JBnzq9M15YLDq8bvbI309sqN/qvoes/se5b/+dfPv/Fb2dyaT8IvbAmwRBoAoVKKxKCNDfKNVaqf+Oqt77vza+59cY/fvf/nLowJXXArNBwgsBttZqmaWwb3f3yTXdcNXhDRlin3bkTg5CtytQkuq5SjWB6EE4McijRVBzmyBzsmXvozqM//oqZyoaNSmrF+v7tV5+59/um7TAohA4PPHeYQnTsnQIO9G25VANxTM6AQri1yujlr9r11r+YO7n3qe98xrSSCEBSVEqVa6676q++/o0zZ+a/+bkfVZq4pzB4vDxTatVHX36tnXOefuRJTCWzfdnK2IQ3PRsulAsjg6MffEtQyJ175EBjvmqwr90m5ZPpwR4wLUQUjiMtaftN8+wF/+gZ//w8VsP09rDwCmg+39s6Z/r5JhsstDRamZQ7ZATy2tFdq3tG6qVaYRte/xfr773zZ//j439npJI6DAPlKw56EqtAQ6l6WgUhhNrpKazas/2KO266fM/OxtjM3T+86+AzB3XLDULtBa1Q+T2Z3svWXnnt6G1rrZ3Cw7lEdXqbqPWI7GGVPK7Cpt+kYHy9Odsrg4YSAqCAsr9QeuzXh77399JMKOUKM7nx9z5y5pff9RYmhOXEzC7M3VxeDMzxOHXA/t7N7bnQ8WT19rC6aMw0uW519eWv2fb6j5948PvHH/h2MtujFBNBpVy+5dZbPvWFr546MfGtf/55uaLNhKk9Nwz1qpuvMFL2vgcfatTq0jaFCnodWDw7YafM3R9/V+GVVx/Ze3z89JxA8Ot1HQRmMsXSFIKkxJAwkc84BlilqvAnCrkz83dWgiO2ZdssQ3CkFA4oy0bzmpHL1uRW1SuVvsvwmo+tffBXv/nER/8qMCWrQIdKK58DLcgQlukM5Aa3rF9+xbbBjesshrnnDx+457GxE+dBK8sxDTKdlLNh5Y7tg3s2pXfl1FDLa86uCBb3OK1h2zreSD/YMOd0qMOF5WJya6JqACy00Bai3xCJVOmJ3xz47v8RlggDbaCx7ZN/t/DCUxfu+r6V7WMddkxuZ/ZqzBmjkVlrZuzv3Rozs+poIKtgHfEsUaebwK9XVu66ffPtHz74669NHLzfSeVZaSGgUq7cfOvLP/kPX5iYqnz7K7+YmfTMpMFh4Lnu8BVbsyNDp559duHMRNKUGzb2HTk45pXntNva+u7bNn70bZOz1aN7T7nNAJUKW+7wUFZLc6EeAKioNshIJhI5J5NKFUQgFxfCw7PBqYo+77pzbhrNG1buHnSWuaq+7FZ7+7tX/urOH3/mzz+nTZOiql/LNDOJVP9AavlQqr+QzqX9VrN44tzUiwcXTo+HyndS2cLw4LKRkVUjG9f3b12uV2WbvYEHpZwqr+fKrmQra5onm6kHKqmjLhJX8ubsFnthlRnUAygFIkOcNy3Dmbznpyf+658N0wwC30lkd/3vzwf15rN/+aeWY8fjt7FNrNdVacbMyO3BxEMDO9qFaVGdmkAgrVVUwh9PuCT06rWB9VdvffkfHn/g/04efziR7g1VKCRVK7Urr7riU//4pVA4P/jazw7sn06kkkTg1mqpkaHh7Zubter00eMLE5N9WStotaqLc36lNrBrzZ4//z3auuH4/vOzZxZd1x/MWzdu6z10oXpksmoYEiQIIUCDMNjJJwuDuVSvkxRgNr1wqjJUTfTP23i+unpPcsONfXd+9Rtf+qdvCMsBIiAyEqYwDMMyNbB2W36txk1feYGVS2dXrBhctWp45drly0ZXZlfn1ACVqVUParaurQV3k90aMt2WDM/UzZOec87Nnm41Cubc2lR9hdUyFLdCUBqkJsc2yLjws++c+tm3LMdmpazegSu/9mU7O/jou97uzU0Jx44o6xAQNHfK8KEz/ZZBRMnwaAO62KBRkARgzZojah1EBiYUrXolO7R55ys+eG7/PecP/CaRyGhGFNCoNVevHv3E3/396u2X/+pHDz306xerTRhakfVqNbfq59csT4wM+16AzWJtrlhbrLSK4958RUja8Ls3r/7D19ekPH9wcu5CCUI/6UhfCNMUoVKuHxASCpREKIQ0wMkk7KztpG3TloYFjiBHkOOrxQsXZBgG1bJfqYa1hmo0Q99HrYVhUtJxshkzlzN7CxnM9PqphLKkJ8FTvvLchPYGCQbNMG/VfWwsBkGRoexDKMRCkLzQrA8kS4OGlcA0+sV5pQQqDkFaKUOc+M7nz/3mF2YqBQSq3rjp+/+evf6aJ976B4vPPSMzCQ5jOpKYx46hw8WqdTSpg6Pe2XgDumh04pFyUZJWK+iMThfSDL2KdHq33/gHtdLE8ad/JBBQOoKg1Wg6jv0Hf/yRO975+yfPztx158MnD08jSssUYavBCEYhZxayRipBtlCBtzA93Ww2udpIDmbW3L5j8DWXN1lOHp2aODvnNTw7ZacytmGbGsBtup4XxNS1kgxTWqY0DRIyAqgQJThJmwVLQxqmMIgMg6LBOgZwPGRGM7GWzcAMWBCSCdJEtmQoyGvpWkV5LS2YEclyZK3iz09rdElbOgREl23TRxKBp5ueThSydnPq8Ff/cerJJ41UMuIHYRUse/kN3kxpdt+zVjanQtUGNzUhE8U8jFEhClwS9w4N7Oj+9pJR9lHqeAlCItS+r7Rad9nrkrnlp/b/d2XhrGk40rCDIGg1Ktdcd+P7PvqpZZu2vPDM8cfufu7CmTlmYRumCDlQPgMjMkkJCK16LQg8dJWq1TPbB0d//4b8rTtcEONHJqdOznluIGwrmXWyuYRhQBioVtNvuUEzgOGcYUqcr4aJRHRnE1CHShECGUgSJAAhEJFtyqQpTAkJKWyDDEkCBQOAQq3BDbUXAhBYhhDCaDaU6euZUthqIIcARMwqdBUjA1Hoe1Yi1dtvlfbe+8KXv1KZnDAzOVKstUIkQeTXqyiFkUgqHc3/JALUWjPoNpsyE4MCJiLSoClqR0Qc7N9+MUdGNE8RNKt2bTKFoYrpxVQ8d8htVgqDm1asu7FenR4/9bjvlkwrhYS1ajWddF7zhjff/o73ZgZHjh0689zDB8aOTbnNQEjHtKQkAlagNTG2amXPbSAK3QxDz01v6x1+25W9r9oVJsyZseLC+fLU5CISOWk7lbEyGWlbhlLgu36rETRafhhoEigkCdOQphRJYVrSNIUkNoQgQBQEpCwhNYAgMBFNICI0BdkIkthBZCnKLZyfV40GC2bQBgMRICulVWjIMAx0S4nhlWlj/tyL//KNE79+AKUpHZM9j4VhWXbgu4hE0Ry6aEZiG3kGABV1PzC3B6ErJBQRQXbUKDnQt617UnRM6IYdokfZLtdEpVVETBJNdwr8BqI5NLo717thfu74/OQLoJSQUmvdqDf6ewdufvVrX/7G3xkYWTc3Xzm+7/Tpg+dnp4p+zdOKBBGRMEnowGu2KlqFkmXQbAWNhjOS7X31tqHXXiZG+8o1f26ysjBdajYUEDuOzGStVMZJJKVhilCz54ahHwau7wU6AMWCkAShNgQYJFEKaYuEQX0WZIXhCJGQkAYsMniEKSZXQ01ztUl+iI4hpcBmzVeBANAmAVCIBlqJpFGbO/ujH+37jx/Viw0nm9JK6dC30zmr0FefmcTIT2nHtt0MvcysOxxS7fQiABDEdPYcbUCMRS85qR1GKSSUkizFSisthBGELQZFaGitmENGCNyWYaSXrb7BSC+bnXrGW7wQhA1ErcLQd1U2m91x+Z5rb331lsuvTucHKmV34tzs9IWZhYnF6kLDr/nKV6HvufWG77fAIDvloGFZyVRu++rMVWvsNQnoN8KEs7BYXRwvFxfrrVYAWhsWOQkzlTGTaSuRsWxLSEIJHBGzRB4cxfTVYCIvlyKJglGHAD5DXYkWoiDSIMIgjKnpFAND6IfAKE1hJpxQaX9i4txvfnP0P3++eGHSzmVIShWEACzNhJnKeq2adhsRr3Q7k9aeyY0YM68hx3ScwKxBRGBsuygIAGIVFBNeiDhr2UkdGNIGFrvXv7Yvs+LeZ7+p0PODJiERGQBCq0Cj1qELZA2M3pQsrA28UrM83qpO+q1iGNYC3wvcFiL0DSzbvG3X1t17Vm/e0b9spZHKaUQdchBwECittBuqYlNX/TBU4HnN2vT0wslTEyeeLzcnl79sz8pX3pjfvomTyVLVm5suFmcrraqrAl9IMh3LSArLsWzHtGzDcTDhSFMKEigj3F9rApBAIesoB4waEKnpqVZDh16QyycMk5BRGiQdw5QyrDWL+w+f/OU9J+59qDS9YCcS0jG9cs0QkmwDAYS0Ar9FkZqLkspLZPcd/k7UHBISAWmIGe0FEFFMFRtXJw70bV0iB+vq0opHSwsT2Nq15pX9udEHXvy/iltB4AJETIZsGlnNXhiGoXYhVMnsyuzAViPRHyo/dGuhVw39auhXdNBwW3W3WdNKWbaVy+UK/UM9vQPZfE8y12PaNgtUgWo0WtPTM6XZxdriYqteDvwmoIEklddCUpmhzPKrLx+64eq+XduM/mUNhaViszxfrZarXsvVmoHQcRwySEgUhFKQZRjSkJLQMciyhEYQAgxpIBOh8AJfGjKbcaRjSNMkhLBSrhw7Nfbo0xcefWbx5DnP9w3HICEgVEGltuYNL6/PLMw9s99IOqAABSIgKo0IgMTcrjVcIkwiZkXQLrpAAZrbnj0joYgoeiIsKKJP67DG6zaVLAAYlBTxnNnAV25Mph5NGgcgklKaYegqVn69KQzTyQ4ls6ulnSM0FKsgaIBWqIIwaGgdKL/lB34Yhir0I+6sGCZkRmRBBhJJKYQ0GBC00rrB2mXtKz9QrYAFJrPZ/Po1y3Zt6925Jb1ujdHT75uOG3LLDVXIiCAMQtbEqACBWTMggSAQgoSUlmUapmGY0pEkVagqlfr0VPHEybl9h2cPHq1cmPT8QBgmSIGhUp4nDGFIGTTry/bsapXL5VPnDdNSrKPWE1IIBIIkMCjU3Fl/iF8N250PESUHt4vgIv1DADjYv7WNVmOnXk5rjRT3byEISRYghVH/fDR4itv8q1EqUxB7asMrrzn37P76/DySYVpZJzVg2DlEGwmVChmIVaBCNyrV11oBaAAV4+McYSPIOoDQ06wY/MBv6qCJiEJYJASSQEBWOnQ9FfgIKJOJ1EB/dvlQZuVwYvlys2+A8lnKpISTCkgKYbAkBhLApJUKA2y5Yb3GxZI3N9cYn6iPTdamZ9z5hVajgSQMJ0GWLSw7tay/d8f67NqRsNE684v7G2OTQlBQbxGRsAzQzAgdVYYIUprAGOggil6jZGdMXhrPxI32RsTZ32gDmAkg9oK688UXE5XjUsUKAKJgjprpLuK80szA4OQzrWoNFGittHa1VoDSkAkhHWkkSdiIgiHynSMOUYXArJXSHgIo7bP2OQyYQwQQRsJ0UmBaodcKamUVBEJIIQ2S0XnHiCRKBYEOQx1oZEYpUUppmmhIkpIMgUIgArNipTlUOvCVH3IYQsjMQIaQpoGGFEAqVCKVKuzaMfqamwdetlsM9gRBmO3Jnf7G95759BftdIIAgjDEqMeQGQENYUbV3TH3QDSRkhlfwlqlmXU7G9zxkmT07WD/dr6YJ7I7c9YVo0XOUexlKaUigu5ueisVhNFI9phgSWsGpZQCVlFBKkPEk2K0qUE4Ysxr3wE1hhENGQIrpZm1YacS+T4rldaBalUWvUpR+Z40DJKCkdp8RBCNI4gG0rLWzBq0jsiMuxi8NUQNaoQQMivNrCUQOlZyYFnv7suHbr0pf/V2czBvI7YCL2g2WkeP7/8/32gcOc2gCSlu42EQQEiCGZhVJ1DlmEeTI8b1bnwh4hQnbBMxI0ZjZIkw3oBuqV+aHdCuFGqrpk5emaI9eCm//FL6TbOUhtJ+VJMshRlj4h3G9I4oxONDIn4hHYG0UbFeNPIdlSLDdgoDqf4BI5EMQ98tzrUWF9xqJfRdJCGESYAgBUkBiIp1NJSTyADR4WMFBCZEsixhOlYiZRV6E/1D6eEVydWr02vXcG9GCY1BA0I3LJVqFy4UXzw0+/Q+LldBhcr3AWLOMoEUVbWEYZsMu83g3XFhYhpdpZbczfZM6MgoRTUBwDqGIpZatLpOQLQBHSJbanPTdhiymXUYqkso5qPEG4OWwgzDlmX1Wka6Uj8rhKVVJwDsYpqO1YliVvF8qC7YJC7l1KxDX2ttJJLp/uH08hXJgQHpGL5brxUXGhPTJMAvNfz5cqAC07KAmIhIGjKZtlJ5K5mVyYxM5mQqLZOOSCbItKQQDDr0mn6t6leKfrnot2o69CEMFSvthez7oJR2Xe160YuLiLlL6yjH2VlwJN2N4ixx0Wrd1fxDCEJrFbFZxT0p0IUFdf60UyjXXcQbbUB7b+NZUBi1OGrmKHvT/iwDAyhmZB3aiX7HzBfLJwiN9sdjkmyttRCiTewa2ZKoM5XbhYIKARglQ0Q8DCpUHASgwTCdxNBAdvVodsNKa6hv3TtvP/nvPzr4xe8tv2bn+JMvkhFxIDFr3abfBaKINE0DaNCglQKtKOaCI0IiwxCOIxyHbBsB2A+U50OoNGuIzGnMz93hteOo0RCQuxubLyk/icPjKPEe9QNgm/60g4Z2I3SXqKPO3nb+QAhxCfcks9YKO6zbiBhx/wFHqQUthNF+GEaKmiNIaxZCAKDWYXuo8kWX1agZNLEEBEQdxy8c0y/qwA/8Fikgy8mvG/FrjaDeygz2l8cmo0K0iGruooE4WjO0J8RHlHSwRNQIKOKJ/RBx9UUJERUP8eqSws7KxiOp28qjQ7cZKe2O/ohCNSLSMatwfLKBGQf7ty/1rV8Mi0opOzZgiUv7Yq6xpQ3niChaR4kdzSG0DRP+lqJU0DGvPEfFatE6IBACMWhAHTOfAQOLmGodYwKomPOPMLKNwKi8FgpDCOEFvmEa2LZ1ETtLuzscuO0/xU4FLE2niA1FTEYaSQih5vYkE+5+/e7VWGrzJ+qOn7r3A9s0kRzXBcfkJAgkL95PeOnicvtf9xJ2sI6uzUMERkJJhIChjqxNR+lz184RAMSDyQARZDv+i45zrKOYGSMRjm9B8Xg/5qi8HzRHTNuaNVo2agiZDcPkiOh7aRY8LEGPEW4DXb9qNyR3MAQGhih40mGHYLBbPXQza3YsX3ej58VDFqJdiVmF27EV6pi6Gi45UF2ZgK4zcYnUa607IrC0c3GlVzTXgIXAmJeu7QMs7SgoJB3TNXY1bGIbD4euQ8NdYrH0VPFtuJtRsiOnnYLDSySJCDsKpEOj3m7Q4k6tWieLfkl4dHFpLbyUcvASbxBBIFAcMkO7ITdOixFwzJ0lo7XhTrkutzlV24nkaK27T1zHNkTbu4RjR8TwkX7HaE6JhoimBTTr6FV1NJApyv4vvRshRzhtjEy0waloMdpcyJ34u83yEUsuXtxyvLToiESCdVyKzPHoA4q4+DoZKs0xdSQxQzvOxHaU81tl9CV7AJ2ESvs7VEq3zW/sxEd3iAkCkCIiN6Mzr60dU0QnP3ahhBDYNb7kt7E/d84AA2sUApGQVUcbMmsEwWKJVVSzbkNUkURw56QjITAgyLbeR2aO16Jt3KKw7xLS9Uso76EDC+u2Dx4ZEIwuEksYx8QOvITjRwvTPkeX0LlHLb2XyB9why+MOvePO5BQRO8bs6LGRGERl61GQpFK9cXgDEe8yCo+1126qEMprLtyPd1C0dEHS46m0h1y1g7tPMbptqhhsz0NiLBdNBYdvmhjVPRI3Qy7S3TUHOW5Yw+kE4hcRHDfYbeHeOANxHyBHOPGkUfEF+3hJS7fSz3DS50JREKCKCZniB1yraOykviq8aGHNkQKUVNM1KEm2505sY3TS6oGIy/opUBFd7C29PMYCo9jUNCKu9Y+Dr81L0WFemloVnT2IoPBMYEyR021GhRFvL6d7Ucdnem2HoKOMF6yTPGeIcSN4J2aEB2dJhSxTHTWAF7qjHRf/BJHDkBEfn3kCMQGm5d416NgGNt4SftWOp6fy8waZVsXRLBGrKSiN4lW/xKt2mUGdHu82JK1AAC8OCfXsXvdlPSX1mN3QJLOqi2RgkNbZ8ZX0zHvY5QKFIi645nQxVp76ZGiGykmQRBRlEdHCy96mI6e+a36tlvZLnkPXS8cubwUQQztu3eGkESHVbejh4jYnBkltsGd2ArEugCXiuhiH58v9iuid1Rt46ZjN6v9Lpc4VF0J54sO0CUOXLt1CqLamc5LIi0FQZ0DwdTGsbvimO4+iCVLQJGaFgjIoBBRoOCIWxCxe9te0kPR5Yx1aXdgiibgdptm0YWudAlrx9owxRhBXAYX8cfJdtN+h2aY2hNlYocPO4SLF+n9TvqeAJCj/EHk3nThUx0t8f/lsV2iuy9JB3VWoVsjX+IZR4ZP/7bun66xmNgNihFFkEBcod8tB5eqe2akDsAbLWfXqKNI6KgTu0UKQXdIy9vwYxzxtXVGpGYwakaSGBHKR+EOIRKBUvGtQBJQ5DgCv9QAtQf/IyJR277RRUoydjOWwM/fBm9g58xeckReeoy6lp611oJkpN/htyo3Hb15FL5hG8/AjnjFyuKSOyLqpZFSbe8XkaLVjt3KCLJFFAI7xQ5RlRaKKIbQGE1rFBSx9GC7GxyAhAyVAgRBMUFVrKSICTpdnPGDxn7Lb42K27pSxzEOd45FexorRyWO8FKco4OlIEXAPnbLfscCXXJ6IpA8YmHvcA11b8ySAtE6FnDAmCQcua2u+KXh/SVBbJdv35ZajgbbxQ2nQojYy+io006IgkREAiLlEC/F0n2YQEdFG6y1lm0LiO2DhBoFAEphIqLSYcTBfYma7t6DjniSINYXuQodc/pSmO9Sb+7iGKp9fnXsTb4kZ9dxYrkNDHC3IxA7w/Hdu2JtiCsKlswVdMt+53Zthw0IkJA0dn+iM1eWNOtIdywN2OwwA8dqv6PGESIlGeXl24pRMiIyRF30OloyHcUpmskAiIpYkFBoUL81CrtoS/C3JGcu8aA7zlK7iKCNxF1sD9p01FHgxi+5afQ1d2MVXasfefsYp3mos4UU3zGum13yz18C7FBbfaEAiRj3uESsg0vxUHv4LwN34RzADDF1IcMlTkdHF8WJSWg771ENVzTCmKPwEXSs37qUxyUK+pJcAuulcOz/D3LS7fl11u4lAFSsfxkuNdHd6gK7dMqSZY4uwu2iqIvDkaX4hLsK0joCET8VEGOEWLcn/MQ5qA7zQXQT6op+uw4HEsS2ZCmtFO8Nd4ofonE1oAkEIGlGJAZQEWIOAgF1dIDisyaishbEMEIto22/ZOH4YoP9Ut//pda1A6ZfrGqi7Bh2rRpf7N5BBIAD6k6gEFkHYBRAv/WOgJGzEE0WA9V20QkEt9VFO+svOh2mF+m9rrNNEGG21HG4OgdYMUcAYPc0zu5zgFHRCsR9YW3sIUruA2rmUKmOoxYviCCgKKMGJOilYhhLLnQQrd+eMX6p93mJUL/UVFxi+TkGGAiAWMf6PcYxGOiiEk3oxj6XjBMwAwgh2vA9dErTEKUg+f/llS2Z+sjLQuqW8SUgGmnJJGC3H4wUuZwMBPj/A96/pGpV6wXzAAAAAElFTkSuQmCC'
    function BrandIcon({ size = 18 }) {
      return h('img', { src: BRAND_ICON, width: size, height: size, alt: '', draggable: false, style: { display: 'block', objectFit: 'contain' } })
    }
    const ICONS = {
      github: 'M12 .3a12 12 0 0 0-3.793 23.387c.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.725-4.043-1.61-4.043-1.61-.546-1.386-1.333-1.755-1.333-1.755-1.09-.745.083-.729.083-.729 1.205.084 1.839 1.236 1.839 1.236 1.07 1.835 2.808 1.305 3.492.998.108-.776.418-1.306.762-1.606-2.665-.303-5.466-1.334-5.466-5.933 0-1.31.469-2.38 1.236-3.22-.124-.303-.536-1.524.117-3.176 0 0 1.008-.323 3.301 1.23A11.52 11.52 0 0 1 12 6.1c1.02.005 2.045.138 3.003.404 2.291-1.553 3.297-1.23 3.297-1.23.655 1.652.243 2.873.12 3.176.769.84 1.234 1.91 1.234 3.22 0 4.61-2.805 5.627-5.478 5.924.43.372.814 1.102.814 2.222 0 1.604-.015 2.898-.015 3.292 0 .321.216.694.825.576A12 12 0 0 0 12 .3Z',
      star: 'M12 1.5 15.3 8.2 22.7 9.3 17.35 14.5 18.6 21.9 12 18.4 5.4 21.9 6.65 14.5 1.3 9.3 8.7 8.2Z',
      accounts: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm8-7.87a4 4 0 0 1 0 7.75',
      models: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
      activity: 'M3 12h4l3-8 4 16 3-8h4',
      diagnostics: 'M9.17 4.83a4 4 0 0 1 5.66 0l4.34 4.34a4 4 0 0 1 0 5.66l-4.34 4.34a4 4 0 0 1-5.66 0l-4.34-4.34a4 4 0 0 1 0-5.66l4.34-4.34ZM12 8v4m0 4h.01',
      plus: 'M12 5v14M5 12h14', upload: 'M12 16V4m0 0L7 9m5-5 5 5M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5', close: 'm6 6 12 12M6 18 18 6', check: 'm5 12 4 4L19 6',
      download: 'M12 4v12m0 0 5-5m-5 5-5-5M4 16v4h16v-4',
      refresh: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5',
      arrow: 'M7 17 17 7M7 7h10v10', shield: 'm12 3 8 4v5c0 5-8 9-8 9s-8-4-8-9V7l8-4Zm-4 9 3 3 5-5',
      search: 'M21 21l-5-5m2-6a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
      copy: 'M9 9h12v12H9zM15 5V3H3v12h2', info: 'M12 10v6m0-10h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
      chevron: 'm9 5 7 7-7 7', clock: 'M12 7v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
    }
    function Icon({ name, size = 16, ...props }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props }, h('path', { d: ICONS[name] || ICONS.info }))
    }
    const healthNames = { available: '登录有效', credentials: '需要重新登录', rate_limited: '请求受限', network: '网络异常', error: '检查异常', unknown: '尚未检查' }
    const actionNames = { 'account.login': '登录豆包账号', 'account.rename': '修改账号名称', 'account.activate': '切换账号', 'account.autoswitch': '自动切换账号', 'account.switchsettings': '自动切换设置', 'account.remove': '移除账号', 'account.save': '保存账号', 'account.import': '导入账号备份', 'account.export': '导出账号备份', 'models.save': '保存模型配置', 'models.discover': '同步工作模型目录', 'models.test': '测试工作模型', 'model.request': '模型请求异常', 'models.request': '模型请求异常', 'connection.check': '检查账号登录', 'quota.refresh': '刷新工作额度', 'checkin.manual': '手动签到', 'checkin.auto': '自动签到', 'checkin.unavailable': '检查签到活动', 'checkin.settings': '自动签到设置', 'plugin.start': '插件已启动' }
    const isLoggingIn = (login) => login?.state === 'starting' || login?.state === 'waiting'
    const localTimeFormatter = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    const creditFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
    const beijingDayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    const beijingTimeFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' })
    const beijingFullTimeFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    const beijingShortTimeFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
    function prettyTime(value) {
      const date = new Date(value)
      return Number.isFinite(date.getTime()) ? localTimeFormatter.format(date) : '未记录'
    }
    function prettyBeijingTime(value) {
      const date = new Date(value)
      return Number.isFinite(date.getTime()) ? beijingShortTimeFormatter.format(date) : '未记录'
    }
    function themeMode(state) { return state?.theme === 'light' || state?.theme === 'dark' ? state.theme : 'auto' }
    function formatCredits(value) {
      return Number.isFinite(value) ? creditFormatter.format(value) : '—'
    }
    const isRow = (row) => !!row && typeof row === 'object' && !Array.isArray(row)
    const validRows = (value) => Array.isArray(value) && value.every(isRow)
    const validQuota = (quota) => isRow(quota) && (quota.windows == null || validRows(quota.windows))
    function validateAccounts(accounts) {
      if (!validRows(accounts) || accounts.some((account) => typeof account.id !== 'string' || typeof account.label !== 'string' || (account.quota != null && !validQuota(account.quota)))) {
        throw new Error('插件返回的账号列表不完整，请刷新后重试。')
      }
    }
    function validateState(data) {
      // Check the collections consumed by render before publishing any part of the snapshot.
      validateAccounts(data.accounts)
      if (data.workTimeouts !== undefined && workTimeoutError(data.workTimeouts)) throw new Error('插件返回的生成超时设置无效，请刷新后重试。')
      if (!validRows(data.models) ||
          data.models.some((model) => typeof model.id !== 'string' || typeof model.name !== 'string' || (model.reasoningLevels != null && !validRows(model.reasoningLevels))) ||
          [data.accountPoolIds, data.accountCheckingIds].some((ids) => ids != null && !Array.isArray(ids))) {
        throw new Error('插件返回的账号或模型列表不完整，请刷新后重试。')
      }
    }
    function checkinToday(status) {
      const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
      return status?.date === today
    }
    function checkinFailureMessage(value) {
      const message = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
      return message ? message.length > 160 ? message.slice(0, 160) + '…' : message : '未返回失败原因，请在豆包官方页面检查。'
    }
    function validateAccountBackup(backup) {
      if (!backup || typeof backup !== 'object' || Array.isArray(backup) || backup.format !== 'dsh-doubao-dock.accounts' || backup.version !== 1 || typeof backup.exportedAt !== 'string' || !Number.isFinite(Date.parse(backup.exportedAt))) throw new Error('账号备份格式或版本不受支持，请选择豆包驿站导出的 JSON 文件。')
      if (!Array.isArray(backup.accounts) || !backup.accounts.length || backup.accounts.length > 50) throw new Error('账号备份必须包含 1–50 个账号。')
      if (backup.accounts.some((account) => !account || typeof account !== 'object' || Array.isArray(account) || typeof account.label !== 'string' || !account.label.trim() || !account.session || typeof account.session !== 'object' || Array.isArray(account.session))) throw new Error('账号备份内容不完整，请重新导出后再导入。')
      return backup
    }
    async function readAccountBackup(file) {
      if (!file || typeof file.text !== 'function' || !Number.isFinite(file.size) || file.size <= 0 || file.size > ACCOUNT_BACKUP_MAX_BYTES) throw new Error('请选择不超过 2 MiB 的账号 JSON 备份文件。')
      let content
      try { content = await file.text() } catch { throw new Error('无法读取账号备份文件，请重新选择文件。') }
      let backup
      try { backup = JSON.parse(content) } catch { throw new Error('账号备份不是有效的 JSON 文件。') }
      return validateAccountBackup(backup)
    }
    function downloadAccountBackup(backup) {
      validateAccountBackup(backup)
      const blob = new Blob([JSON.stringify(backup, null, 2) + '\n'], { type: 'application/json;charset=utf-8' })
      if (blob.size > ACCOUNT_BACKUP_MAX_BYTES) throw new Error('账号备份超过 2 MiB，请分别导出账号。')
      const url = URL.createObjectURL(blob), anchor = document.createElement('a')
      const filename = `dsh-doubao-dock-accounts-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
      try {
        anchor.href = url; anchor.download = filename
        document.body.appendChild(anchor); anchor.click()
      } finally {
        anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      return filename
    }
    function accountImportFeedback(result) {
      const added = Number.isInteger(result.added) ? result.added : 0
      const updated = Number.isInteger(result.updated) ? result.updated : 0
      const failures = (result.results || []).filter((row) => !row.ok)
      const failed = Number.isInteger(result.failed) ? result.failed : failures.length
      const details = failures.slice(0, 3).map((row) => `${row.label || `第 ${row.index + 1} 项`}：${row.error || '登录状态验证失败'}`).join('；')
      return { text: `账号导入完成：新增 ${added} 个，更新 ${updated} 个，失败 ${failed} 个。${details}${failures.length > 3 ? `；另有 ${failures.length - 3} 项失败。` : ''}`, error: failed > 0 }
    }
    const accountListeners = new Set()
    function accountsChanged(source) { for (const listener of accountListeners) if (listener !== source) listener() }
    function supportsDesktopSwitch(state) { return state?.desktopAccountSwitchSupported === true && !state.preview }
    function switchRequest(id, syncDesktop) { return syncDesktop ? { id, syncDesktop: true } : { id } }
    function desktopConfirmed(result) { return result.ok === true && result.desktopSynced === true }
    function switchLabel(account, current) { return current ? `同步到豆包 — ${account.label}` : `一起切换至 ${account.label}` }
    function switchSuccess(account) { return `插件和豆包已同步至「${account.label}」。` }
    const syncUnconfirmed = '未确认豆包客户端切换成功，请核对两边的账号。'
    function confirmedSelection(previous, id) {
      return { ...previous, activeAccountId: id, errors: { ...previous.errors, [id]: '' } }
    }
    function ConfirmationDock(props) {
      const selection = props?.useProjection?.('modelSelection')
      const active = (selection?.next ?? selection?.lastUsed)?.provider
      const sessionId = (!active || active === 'doubao') && typeof props?.sessionId === 'string' ? props.sessionId : ''
      const [view, setView] = useState(null)
      const [feedback, setFeedback] = useState('')
      const [busy, setBusy] = useState(false)
      const action = useRef(null)
      const revision = useRef(0)
      useEffect(() => {
        setView(null); setFeedback(''); setBusy(false)
        if (!sessionId) return
        const controller = new AbortController()
        let polling = false
        const refresh = async () => {
          if (polling || action.current || globalThis.document?.visibilityState === 'hidden') return
          const version = revision.current
          polling = true
          try {
            const result = await request('/confirmations/list', { sessionId }, controller.signal)
            if (controller.signal.aborted || version !== revision.current) return
            const items = [...(result.cards || []), ...(result.transfers || []).map(item => ({ ...item, transfer: true }))]
            const current = items.filter(item => item.id && Date.parse(item.expiresAt) > Date.now())
            setView(previous => !previous && !current.length ? null : { sessionId, items: current, theme: result.theme })
          } catch {
            if (!controller.signal.aborted) setView(previous => previous?.items?.length ? null : previous)
          } finally { polling = false }
        }
        void refresh()
        const timer = setInterval(refresh, 2000)
        globalThis.document?.addEventListener?.('visibilitychange', refresh)
        return () => {
          clearInterval(timer)
          globalThis.document?.removeEventListener?.('visibilitychange', refresh)
          controller.abort()
          revision.current++; action.current = null
        }
      }, [sessionId])
      if (!sessionId || view?.sessionId !== sessionId) return null
      const item = view.items[0]
      if (!item && !feedback) return null
      const decide = async positive => {
        if (!item || action.current || Date.parse(item.expiresAt) <= Date.now()) return
        const version = ++revision.current
        action.current = item.id
        setBusy(true); setFeedback('')
        try {
          if (item.transfer) await request('/conversations/transfer', { id: item.id, sessionId, allow: positive })
          else await request('/confirmations/answer', { id: item.id, sessionId, action: positive ? 'handled' : 'stop' })
          if (version !== revision.current) return
          setView({ ...view, items: view.items.slice(1) })
          if (item.transfer && positive) setFeedback('已允许一次历史传递，请手动重试原消息。')
        } catch (error) { if (version === revision.current) setFeedback(error.message) }
        finally { if (version === revision.current) { action.current = null; setBusy(false) } }
      }
      return h('section', { className: 'dbd dbd-confirm', 'data-dbd-theme': themeMode(view), role: 'region', 'aria-label': '豆包待处理事项' },
        item ? h(React.Fragment, null,
          h('strong', { role: 'status' }, item.transfer ? '确认跨账号发送历史' : '豆包等待你处理 · ' + item.label,
            view.items.length > 1 ? '（另有 ' + (view.items.length - 1) + ' 项）' : ''),
          item.transfer ? h('p', null, '将「' + item.from + '」的本次会话完整历史和工具结果发送给「' + item.to + '」。仅在手动重试时发送。确认编号 ' + item.id)
            : h(React.Fragment, null,
              item.environment ? h('p', null, '操作环境 · ', item.environment) : null,
              item.title ? h('blockquote', { dir: 'auto' }, item.title) : null,
              h('p', null, '请在豆包客户端核对并处理授权，再回来继续。这里只恢复接收本轮回复，不授予权限。')),
          h('div', { className: 'dbd-options' },
            h('span', null, '北京时间 ' + prettyBeijingTime(item.expiresAt) + ' 前有效'),
            h(Button, { disabled: busy, onClick: () => decide(false) }, item.transfer ? '拒绝传递' : '停止本轮'),
            h(Button, { variant: 'primary', disabled: busy, onClick: () => decide(true) }, item.transfer ? '仅允许一次传递' : '已在豆包处理，继续'))) : null,
        feedback ? h('div', { className: 'dbd-options', role: 'status' }, feedback, h(Button, { onClick: () => setFeedback('') }, '关闭')) : null)
    }
    function ComposerAccountChip(props) {
      const [snapshot, setSnapshot] = useState(null)
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [problem, setProblem] = useState('')
      const [syncedId, setSyncedId] = useState(null)
      const [switchingId, setSwitchingId] = useState(null)
      const [position, setPosition] = useState(undefined)
      const container = useRef(null)
      const popup = useRef(null)
      const sequence = useRef(0)
      const loadController = useRef(null)
      const actionBusy = useRef(false)
      const mounted = useRef(true)
      const projection = typeof props?.useProjection === 'function' ? props.useProjection('modelSelection') : undefined
      const selected = projection?.next ?? projection?.lastUsed
      const selectedProvider = typeof selected?.provider === 'string' ? selected.provider : undefined
      const ownsSelection = selectedProvider === 'doubao'
      useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
      const load = useCallback(async (refresh = false, activation = null) => {
        const current = ++sequence.current
        setSyncedId(null)
        loadController.current?.abort()
        const controller = new AbortController()
        loadController.current = controller
        try {
          let result = await request(refresh ? '/quotas/refresh' : '/state', refresh ? {} : undefined, controller.signal)
          if (current !== sequence.current) return null
          validateAccounts(result.accounts)
          setSnapshot(result)
          if (!refresh && result.activeAccountId) {
            try {
              const quota = await request('/quota', undefined, controller.signal)
              if (quota.accountId === result.activeAccountId) result = { ...result, accounts: result.accounts.map((account) => account.id === quota.accountId ? { ...account, quota: quota.quota } : account) }
            } catch (error) { result = { ...result, errors: { [result.activeAccountId]: error.message } } }
          }
          if (current !== sequence.current) return null
          setSnapshot(result)
          const errors = Object.values(result.errors || {}).filter(Boolean)
          const matched = activation?.confirmed && result.activeAccountId === activation.id
          if (matched) setSyncedId(activation.id)
          setProblem(activation && !matched ? syncUnconfirmed : errors[0] || '')
          return result
        } catch (error) {
          if (current === sequence.current) setProblem(activation?.confirmed ? `${switchSuccess(activation)}积分刷新失败。${error.message}` : error.message)
          return null
        }
      }, [])
      useEffect(() => {
        if (!ownsSelection) { setOpen(false); return undefined }
        void load(false)
        const sync = () => { if (!actionBusy.current) void load(false) }
        accountListeners.add(sync)
        const interval = setInterval(sync, 60 * 1000)
        return () => { clearInterval(interval); accountListeners.delete(sync); sequence.current += 1; loadController.current?.abort() }
      }, [load, ownsSelection])
      useEffect(() => {
        if (!open) return undefined
        const win = globalThis.window
        if (typeof win?.addEventListener !== 'function') return undefined
        const place = () => {
          const rect = container.current?.getBoundingClientRect()
          if (!rect) return
          if (rect.bottom < 0 || rect.top > win.innerHeight) { setOpen(false); return }
          const width = Math.min(360, win.innerWidth - 28)
          const above = rect.top - 24, below = win.innerHeight - rect.bottom - 24
          const up = above >= 180 || above >= below
          setPosition({ position: 'fixed', width, left: Math.max(14, Math.min(rect.right - width, win.innerWidth - width - 14)), right: 'auto', bottom: up ? win.innerHeight - rect.top + 10 : 'auto', top: up ? 'auto' : rect.bottom + 10, maxHeight: Math.max(80, up ? above : below), overflowY: 'auto' })
        }
        place()
        const onScroll = (event) => { if (!popup.current?.contains(event.target)) place() }
        const observer = typeof globalThis.ResizeObserver === 'function' ? new globalThis.ResizeObserver(place) : undefined
        if (globalThis.document?.body) observer?.observe(globalThis.document.body)
        win.addEventListener('resize', place)
        win.addEventListener('scroll', onScroll, true)
        return () => { observer?.disconnect(); win.removeEventListener('resize', place); win.removeEventListener('scroll', onScroll, true) }
      }, [open])
      useEffect(() => {
        const doc = globalThis.document
        if (!open || typeof doc?.addEventListener !== 'function') return undefined
        popup.current?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
        const onDown = (event) => { if (container.current && !container.current.contains(event.target) && !popup.current?.contains(event.target)) setOpen(false) }
        const onKey = (event) => { if (event.key === 'Escape') { setOpen(false); container.current?.querySelector('.dbd-chip-trigger')?.focus() } }
        doc.addEventListener('mousedown', onDown)
        doc.addEventListener('keydown', onKey)
        return () => { doc.removeEventListener('mousedown', onDown); doc.removeEventListener('keydown', onKey) }
      }, [open])
      const refresh = async () => {
        if (actionBusy.current) return
        actionBusy.current = true; setBusy(true)
        try { await load(true); accountsChanged(load) }
        finally { actionBusy.current = false; if (mounted.current) setBusy(false) }
      }
      const syncDesktop = supportsDesktopSwitch(snapshot)
      const activate = async (account) => {
        if (!account || actionBusy.current || (syncDesktop ? isLoggingIn(snapshot.login) : account.id === snapshot?.activeAccountId)) return
        actionBusy.current = true
        const current = ++sequence.current
        loadController.current?.abort()
        setBusy(true); setSwitchingId(account.id); setProblem(''); setSyncedId(null)
        try {
          const result = await request('/accounts/activate', switchRequest(account.id, syncDesktop))
          // A confirmed mutation still informs other views after this view leaves.
          accountsChanged(load)
          if (!mounted.current || current !== sequence.current) return
          const confirmed = desktopConfirmed(result)
          // The prior headline belongs to the old account even if the next read fails.
          if (!syncDesktop || confirmed) setSnapshot((previous) => previous ? confirmedSelection(previous, account.id) : previous)
          await load(false, syncDesktop ? { id: account.id, label: account.label, confirmed } : null)
        } catch (error) { if (mounted.current && current === sequence.current) setProblem(error.message) }
        finally { actionBusy.current = false; if (mounted.current) { setBusy(false); setSwitchingId(null) } }
      }
      if (!ownsSelection) return null
      const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : []
      const active = accounts.find((account) => account.id === snapshot?.activeAccountId)
      const activeRequest = snapshot?.accountRequests?.[active?.id]
      const balance = active?.quota?.available
      const low = lowCredit(balance, snapshot?.creditWarning)
      const refreshLabel = snapshot?.accountSwitchSupported === false ? '刷新当前账号积分' : '刷新所有账号积分'
      const accountStatus = (account) => {
        const requestStatus = snapshot?.accountRequests?.[account.id]
        if (requestStatus?.state === 'paused') return { label: '模型请求已暂停', detail: requestStatus.message || '完成官方验证后可手动重试。', error: true, recovery: true, retryAt: requestStatus.retryAt }
        if (requestStatus?.state === 'cooldown') return { label: '模型请求冷却中', detail: requestStatus.retryAt ? `预计 ${prettyTime(requestStatus.retryAt)} 后可手动重试` : '冷却结束后请手动重试。', error: false }
        const health = account.health
        if (health?.state === 'credentials') return { label: '需要重新登录', detail: health.message || '请在账号设置中重新登录。', error: true, recovery: true }
        if (health?.state === 'rate_limited') return { label: '请求受限', detail: health.message || '请在豆包官方页面检查账号状态。', error: true, recovery: true }
        if (active?.id === account.id && snapshot?.errors?.[account.id]) return { label: '余额刷新失败', detail: snapshot.errors[account.id], error: true, recovery: false }
        return null
      }
      const switchText = (account, current) => current ? syncDesktop ? '同步到豆包' : '当前账号' : syncDesktop ? '同步并切换' : '切换账号'
      return h('div', { className: 'dbd-chip', 'data-dbd-theme': themeMode(snapshot), ref: container },
        h('button', { type: 'button', className: 'dbd-chip-trigger', 'data-low': low, 'aria-haspopup': 'dialog', 'aria-expanded': open, onClick: () => { setOpen((value) => !value); if (!open && !actionBusy.current) void load(false) } },
          h('span', { className: 'dbd-chip-mark', 'aria-hidden': true }, '◈'),
          accounts.length ? h(React.Fragment, null, h('span', { className: 'dbd-chip-label', title: active?.label }, active?.label || '工作号'), ` · 积分 ${formatCredits(balance)}${low ? ' · 余额低' : ''}${activeRequest?.state === 'paused' ? ' · 已暂停' : activeRequest?.state === 'cooldown' ? ' · 冷却中' : ''}`) : snapshot ? '未添加豆包账号' : '豆包积分'),
        open ? createPortal(h('section', { className: 'dbd-credit-pop', 'data-dbd-theme': themeMode(snapshot), ref: popup, style: position, role: 'dialog', 'aria-label': '豆包账号与积分' },
          h('div', { className: 'dbd-credit-head' },
            h('strong', { className: 'dbd-credit-title' }, '豆包账号与积分'),
            h('button', { type: 'button', disabled: busy, title: refreshLabel, 'aria-label': refreshLabel, onClick: refresh },
              h(Icon, { name: 'refresh', size: 14, className: `dbd-credit-refresh-icon${busy && !switchingId ? ' dbd-credit-spin' : ''}` }), '刷新'),
            h('button', { type: 'button', className: 'dbd-credit-manage', onClick: () => { setOpen(false); props?.openSettings?.() } }, '⚙ 设置')),
          accounts.length ? h('p', { className: 'dbd-credit-meta' }, syncDesktop ? '切换会同时同步豆包桌面账号。请选择「同步并切换」或「同步到豆包」后确认结果。' : '选择「切换账号」会切换插件当前账号。') : null,
          accounts.length ? h('table', { className: 'dbd-credit-table' },
            h('thead', null, h('tr', null, h('th', { scope: 'col' }, '账号'), h('th', { scope: 'col' }, '积分'))),
            h('tbody', null, accounts.map((account) => {
              const current = account.id === snapshot?.activeAccountId
              const points = account.quota?.available
              const expiring = account.quota?.expiringSoon
              const status = accountStatus(account)
              const updatedAt = account.quota?.updatedAt
              return h('tr', { key: account.id },
                h('td', null, h('div', { className: 'dbd-credit-row' },
                  h('div', { className: 'dbd-credit-account', 'aria-current': current ? 'true' : undefined },
                    h('span', { className: `dbd-credit-dot${current ? ' dbd-credit-dot-current' : ''}`, 'aria-hidden': true }),
                    h('span', { className: 'dbd-credit-account-name' }, h('strong', null, account.label), h('span', { className: 'dbd-credit-current' }, current ? '插件当前账号' : '已保存账号'))),
                  h('button', { type: 'button', className: 'dbd-credit-switch', disabled: busy || (current && !syncDesktop) || isLoggingIn(snapshot.login), 'aria-busy': switchingId === account.id,
                    'aria-label': switchText(account, current) + ' — ' + account.label,
                    title: switchText(account, current), onClick: () => activate(account) }, switchingId === account.id ? '同步中…' : switchText(account, current)))),
                h('td', null, h('span', { className: 'dbd-credit-value' }, formatCredits(points), Number.isFinite(expiring) && expiring > 0 ? h('span', { className: 'dbd-credit-expiring', title: '未来 7 天内到期的活动积分' }, `${formatCredits(expiring)} 积分即将到期`) : null),
                  lowCredit(points, snapshot.creditWarning) ? h('span', { className: 'dbd-credit-expiring' }, '余额低 · 警戒线 ' + formatCredits(snapshot.creditWarning)) : null,
                  nextReset(account.quota) ? h('span', { className: 'dbd-credit-updated' }, nextReset(account.quota)) : null,
                  updatedAt ? h('span', { className: 'dbd-credit-updated' }, `更新于 ${prettyTime(updatedAt)}`) : h('span', { className: 'dbd-credit-updated' }, '尚无余额更新时间'),
                  status ? h('span', { className: 'dbd-credit-account-status', 'data-error': status.error, role: status.error ? 'status' : undefined }, status.label, status.detail ? ` · ${status.detail}` : '') : null,
                  status?.recovery ? h('button', { type: 'button', className: 'dbd-credit-recovery', disabled: busy, onClick: () => { setOpen(false); props?.openSettings?.() } }, '打开设置处理') : null))
            }))) : h('p', { className: 'dbd-credit-empty' }, snapshot ? '还没有已连接的豆包账号。' : problem ? '暂时无法读取账号信息，请刷新重试。' : '正在读取账号信息…'),
          !busy && active && active.id === syncedId && !problem ? h('p', { className: 'dbd-credit-meta', role: 'status', style: { overflowWrap: 'anywhere' } }, switchSuccess(active)) : null,
          problem ? h('p', { className: 'dbd-credit-meta dbd-credit-error', role: 'status', style: { overflowWrap: 'anywhere' } }, problem) : null,
          active?.quota?.updatedAt ? h('p', { className: 'dbd-credit-meta' }, `当前账号积分更新于 ${prettyTime(active.quota.updatedAt)} · 来自豆包工作服务`) : null,
        ), globalThis.document?.body) : null)
    }
    function lowCredit(amount, limit) {
      return Number.isFinite(amount) && Number.isFinite(limit) && amount <= limit
    }
    function resetLabel(value, now = Date.now()) {
      const minutes = Math.ceil((Date.parse(value) - now) / 60000)
      if (!Number.isFinite(minutes)) return ''
      if (minutes <= 0) return '已到重置时间，请刷新'
      const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24
      return (days ? days + ' 天 ' : '') + (hours ? hours + ' 小时 ' : '') + (minutes % 60 ? minutes % 60 + ' 分钟' : '') + '后重置'
    }
    function nextReset(quota) {
      const next = quota?.windows?.filter(row => Number.isFinite(Date.parse(row.resetAt))).sort((a, b) => Date.parse(a.resetAt) - Date.parse(b.resetAt))[0]
      return next ? (next.name || '额度') + ' · ' + resetLabel(next.resetAt) : ''
    }
    function currentCheckin(account) {
      const claim = checkinToday(account.checkin) ? account.checkin : null
      const query = checkinToday(account.checkinCheck) ? account.checkinCheck : null
      if (['success', 'already'].includes(claim?.status)) return claim
      if (['already', 'unavailable'].includes(query?.status)) return query
      if (claim?.status === 'unavailable') return claim
      return claim && (!query || Date.parse(claim.checkedAt) >= Date.parse(query.checkedAt)) ? claim : query
    }
    function CheckinSummary({ state, busy, login, run, checkinAll }) {
      if (state?.checkinEnabled !== true) return null
      const accounts = Array.isArray(state.accounts) ? state.accounts : []
      const current = accounts.map((account) => {
        const checkin = currentCheckin(account)
        const done = ['already', 'success', 'unavailable'].includes(checkin?.status)
        return { checkin, plan: done ? undefined : state.checkinPlans?.[account.id] }
      })
      const success = current.filter((row) => row.checkin?.status === 'success')
      const already = current.filter((row) => row.checkin?.status === 'already').length
      const unavailable = current.filter((row) => row.checkin?.status === 'unavailable').length
      const review = current.filter((row) => row.plan?.state === 'review').length
      const blocked = current.filter((row) => row.plan?.state === 'blocked').length
      const retry = current.filter((row) => row.plan?.state === 'retry').length
      const points = success.reduce((total, row) => total + (Number.isFinite(row.checkin.reward) ? row.checkin.reward : 0), 0)
      const hasResults = success.length + already + unavailable + review + blocked + retry > 0
      const retryAt = current.map((row) => row.plan?.state === 'retry' ? row.plan.retryAt : null).filter(value => value && Number.isFinite(Date.parse(value))).sort((left, right) => Date.parse(left) - Date.parse(right))[0]
      const enabled = state.autoCheckin === true
      const toggleDisabled = !!busy || isLoggingIn(login) || !accounts.length
      const toggle = () => {
        if (toggleDisabled) return null
        const next = !enabled
        return run('/checkin/settings', { enabled: next }, next ? '已开启自动签到，每天北京时间 09:00 起补签今日未完成的账号。' : '已关闭自动签到。')
      }
      return h('section', { className: 'dbd-checkin-banner', 'aria-label': '签到汇总' },
        h('div', { className: 'dbd-checkin-copy' },
          h('div', { className: 'dbd-checkin-heading' }, h(Icon, { name: 'check', size: 15 }), '签到与可领取奖励'),
          h('p', null, review ? `${review} 个账号的提交结果待核对，已排除重试。点击对应账号的「检查状态」核对今日签到情况。` : '一键签到会跳过已完成、待核对及需要先处理的账号，避免重复提交。'),
          hasResults ? h('div', { className: 'dbd-checkin-summary', role: 'status', 'aria-label': '今日签到结果汇总' },
            success.length ? h('span', { className: 'dbd-checkin-summary-item', 'data-state': 'success' }, `新增领取 ${success.length} 个 · +${formatCredits(points)} 积分`) : null,
            already ? h('span', { className: 'dbd-checkin-summary-item' }, `今日已签 ${already} 个`) : null,
            unavailable ? h('span', { className: 'dbd-checkin-summary-item' }, `暂无活动 ${unavailable} 个`) : null,
            retry ? h('span', { className: 'dbd-checkin-summary-item', 'data-state': 'retry' }, `安全可重试 ${retry} 个`) : null,
            review ? h('span', { className: 'dbd-checkin-summary-item', 'data-state': 'review' }, `待核对 ${review} 个 · 不会自动重提`) : null,
            blocked ? h('span', { className: 'dbd-checkin-summary-item', 'data-state': 'review' }, `需先处理 ${blocked} 个`) : null) : null,
          enabled && retryAt ? h('p', { className: 'dbd-checkin-next', role: 'status' }, `自动签到最早重试时间为北京时间 ${prettyBeijingTime(retryAt)}；安全失败账号也可单独手动重试。`) : null),
        h('div', { className: 'dbd-checkin-controls' },
          h(Button, { variant: 'primary', disabled: !!busy || isLoggingIn(login) || !accounts.length, busy: busy === '/checkin/all', 'aria-busy': busy === '/checkin/all', onClick: checkinAll }, busy === '/checkin/all' ? '逐个签到中…' : '一键签到'),
          h('label', { className: 'dbd-account-switch-label' }, '自动签到', h('button', { type: 'button', role: 'switch', className: 'dbd-auto-switch', 'aria-label': '自动签到', 'aria-checked': enabled, 'aria-busy': busy === '/checkin/settings', 'aria-describedby': 'dbd-auto-checkin-hint', disabled: toggleDisabled, onClick: toggle }))),
        h('p', { id: 'dbd-auto-checkin-hint', className: 'dbd-checkin-copy', 'data-enabled': enabled, style: { flexBasis: '100%' } }, '默认关闭。每天北京时间 09:00 起为全部账号自动签到；9 点后开启或启动插件会立即补签，已签到账号自动跳过。'))
    }
    function AccountCheckinStatus({ account, checkin, checking, queryFailed, plan, busy, login, run, checkHint }) {
      const today = checkinToday(checkin)
      const signed = today && ['success', 'already'].includes(checkin?.status)
      const claimError = !signed && checkin?.status !== 'unavailable' && checkinToday(account.checkin) && account.checkin?.status === 'error'
      const isError = claimError || (today && checkin?.status === 'error')
      const review = plan?.state === 'review' && isError
      const blocked = plan?.state === 'blocked' && isError
      const retryable = plan?.state === 'retry' && claimError
      const retryConfirmed = retryable && checkin?.status === 'pending' && Date.parse(checkin.checkedAt) > Date.parse(account.checkin.checkedAt)
      const message = retryConfirmed ? '已核对今日未签到，可以手动重试。' : checkinFailureMessage((claimError ? account.checkin : checkin)?.message)
      const label = signed ? '今日已签' : checking ? '检查中…' : review ? '待核对' : blocked ? '需先处理' : retryable ? '可安全重试' : isError ? queryFailed && !claimError ? '签到查询失败' : '签到失败' : today && checkin?.status === 'unavailable' ? '暂无活动' : today && checkin?.status === 'pending' ? '今日未签' : '待检查'
      const retry = () => run('/checkin', { id: account.id }, result => {
        const status = result?.checkin
        if (status?.status === 'success') return `「${account.label}」签到成功，新增领取 ${Number.isFinite(status.reward) ? formatCredits(status.reward) + ' 积分' : '奖励已确认'}。`
        if (status?.status === 'already') return `「${account.label}」今日已签到。`
        if (status?.status === 'unavailable') return `「${account.label}」暂无可领取活动。`
        return `「${account.label}」签到状态已更新，请查看账号行。`
      })
      const inspectStatus = () => run('/checkin/status', { id: account.id }, result => {
        if (result?.confirmedPending) return `「${account.label}」官方状态已确认今日未签到，可安全重试。`
        if (result?.checkinCheck?.status === 'already') return `「${account.label}」官方状态已确认今日已签到。`
        if (result?.checkinCheck?.status === 'unavailable') return `「${account.label}」目前没有可领取的签到活动。`
        return `「${account.label}」签到状态已重新查询，请查看账号行。`
      })
      return h('div', { className: 'dbd-pool-checkin dbd-checkin-row' },
        h('span', { className: 'dbd-checkin-pill', 'data-success': signed, title: checkin?.message || (checking ? '正在检查今日签到状态' : checkHint || '签到状态按北京时间更新') }, signed ? h(Icon, { name: 'check', size: 11 }) : null, label),
        retryable ? h(Button, { className: 'dbd-checkin-retry', disabled: !!busy || isLoggingIn(login), busy: busy === '/checkin', 'aria-label': `单独重试签到 — ${account.label}`, title: '仅对已确认可安全重试的失败开放', onClick: retry }, busy === '/checkin' ? '重试中…' : '重试签到') : null,
        review ? h(Button, { className: 'dbd-checkin-retry', disabled: !!busy || isLoggingIn(login), busy: busy === '/checkin/status', 'aria-label': `检查豆包签到状态 — ${account.label}`, title: '只读检查官方今日签到状态，不会提交领取', onClick: inspectStatus }, busy === '/checkin/status' ? '检查中…' : '检查状态') : null,
        isError ? h('p', { className: 'dbd-checkin-message dbd-checkin-error', 'data-state': review ? 'review' : blocked ? 'blocked' : retryable ? 'retry' : undefined, role: 'status', 'aria-label': account.label + (queryFailed && !claimError ? '的签到查询失败原因' : '的签到失败原因') }, message, review && !/重[复提]|再次提交/.test(message) ? ' 请先检查状态，确认前不要再次提交。' : '') : null)
    }
    function parseQuery(value) {
      let query
      try { query = JSON.parse(value) } catch { throw new Error('请求查询参数必须是有效的 JSON 对象。') }
      if (!query || typeof query !== 'object' || Array.isArray(query)) throw new Error('请求查询参数必须是 JSON 对象。')
      if (!query.aid || !query.device_id || Object.values(query).some((v) => typeof v !== 'string' || !v.trim())) throw new Error('请填写同一次豆包工作请求的 aid、device_id，所有参数值都必须是字符串。')
      return query
    }
    function formatModelTokens(value) {
      const count = Number(value)
      if (!Number.isFinite(count)) return '—'
      const unit = count >= 1_000_000 ? 1_000_000 : count >= 1_000 ? 1_000 : 1
      return `${Number((count / unit).toFixed(1))}${unit === 1_000_000 ? 'M' : unit === 1_000 ? 'K' : ''}`
    }
    function modelBadges(model) {
      const tags = String(model?.badge || '').split(' · ').map((text) => text.trim()).filter(Boolean)
      return [...new Set(tags)].map((text) => ({ text, promo: /新上线|限时优惠|小额免费/.test(text) }))
    }
    function requiresSubscription(model) {
      return model?.subscriptionRequired === true || /^(?:豆包|doubao)\s*2[.．]1\s*pro$/iu.test(String(model?.name || '').trim())
    }
    function modelCreditCost(model) {
      const match = String(model?.badge || '').match(/(\d+(?:\.\d+)?)\s*(?:x|×)/i)
      if (!match) return modelBadges(model).some((tag) => /^(免费|free)$/i.test(tag.text)) ? { value: 0, label: '免费', free: true } : null
      const value = Number(match[1])
      return Number.isFinite(value) ? { value, label: `${match[1]}x`, free: false } : null
    }
    function validateModels(models) {
      const ids = new Set()
      for (const model of models) {
        if (!model.id?.trim() || !model.modelItemKey?.trim()) return '请填写模型 ID 和工作模型 Key。'
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model.id) || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model.modelItemKey)) return '模型 ID 和 Key 只能包含字母、数字及 . _ : / -。'
        if (ids.has(model.id.trim())) return `模型 ID 重复：${model.id}`
        ids.add(model.id.trim())
        if (model.displayName !== undefined && (!model.displayName.trim() || model.displayName.length > 60)) return '请填写有效的模型别名，或清空恢复原名。'
        if (!model.name?.trim()) return '请填写模型显示名称。'
        if (!Number.isInteger(Number(model.contextWindow)) || Number(model.contextWindow) < MIN_CONTEXT_WINDOW || Number(model.contextWindow) > MAX_CONTEXT_WINDOW) return '上下文长度必须为 81,920–1,000,000 之间的整数。'
        if (!Number.isInteger(Number(model.maxTokens)) || Number(model.maxTokens) < 1 || Number(model.maxTokens) > 8192) return '最大输出必须为 1–8,192 之间的整数。'
        if (model.id === 'image-gen' && model.images) return 'Seedream 生图入口暂未接入图片输入。'
        if (model.mode !== 'work' || !['remote', 'fallback', 'manual'].includes(model.source)) return '工作模型来源无效。'
        if (!['auto', 'enabled', 'disabled'].includes(model.thinking)) return '请选择有效的思考模式。'
        if (model.defaultReasoningEffort !== undefined && (!model.reasoning || !model.reasoningLevels?.some((level) => level.id === model.defaultReasoningEffort))) return '请选择目录提供的默认推理强度。'
      }
      return null
    }
    function workTimeoutError(values) {
      for (const { key, label, max } of WORK_TIMEOUT_FIELDS) {
        if (!Number.isInteger(values?.[key]) || values[key] < 1 || values[key] > max) return `${label}须为 1–${max} 的整数。`
      }
      if (values.totalMinutes * 60 < Math.max(values.firstResponseSeconds, values.idleSeconds)) return '单次总时限不能短于首段等待或空闲超时。'
      return null
    }
    function updateTimeoutDraft(previous, saved, edits = {}) {
      const draft = { ...previous }
      for (const [key, value] of Object.entries(edits)) {
        // Remember the first edit's baseline even across background refreshes.
        draft[key] = { value, base: previous[key]?.base ?? saved[key] }
      }
      for (const key of Object.keys(draft)) if (Number(draft[key].value) === saved[key]) delete draft[key]
      return draft
    }
    async function request(path, body, signal) {
      const method = body === undefined ? 'GET' : 'POST'
      let response
      try {
        response = await fetch(ROUTE + path, { method, credentials: 'same-origin', headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) })
      } catch (error) { if (error?.name === 'AbortError') throw error; throw new Error('无法连接插件服务，请检查插件是否已启用。') }
      const mediaType = response.headers?.get?.('content-type')?.split(';', 1)[0].trim().toLowerCase()
      const contentType = mediaType && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType) ? mediaType : '未提供'
      const detail = `${method} ${(ROUTE + path).split(/[?#]/, 1)[0]}；HTTP ${Number.isInteger(response.status) ? response.status : '未知'}；Content-Type: ${contentType}`
      const unloaded = () => new Error(`插件接口尚未加载（${detail}）。请在插件管理中重新加载豆包驿站。`)
      let result
      try { result = await response.json() } catch (error) {
        if (error?.name === 'AbortError') throw error
        if (response.status === 404) throw unloaded()
        if (contentType === 'text/html' || contentType === 'application/xhtml+xml') throw new Error(`插件 API 返回了网页（${detail}）。请检查宿主路由或登录状态。`)
        throw new Error(`插件服务未返回有效 JSON（${detail}），请检查宿主日志。`)
      }
      if (response.status === 404) throw unloaded()
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`插件服务返回的 JSON 格式无效（${detail}）。`)
      if (!response.ok || result.ok === false) {
        const error = new Error(result.error || `请求失败（HTTP ${response.status}）。`)
        error.code = result.code
        throw error
      }
      if (path === '/quota' && (typeof result.accountId !== 'string' || !validQuota(result.quota))) throw new Error('插件返回的额度信息不完整，请刷新后重试。')
      return result
    }
    function Button({ children, icon, variant, className = '', busy, ...props }) {
      return h('button', { type: 'button', ...props, className: `dbd-btn ${variant ? `dbd-btn-${variant}` : ''} ${className}` }, busy ? h(Icon, { name: 'refresh', size: 13, className: 'dbd-spinning' }) : icon ? h(Icon, { name: icon, size: 13 }) : null, children)
    }
    function Field({ label, hint, children }) { return h('label', { className: 'dbd-field' }, label, children, hint ? h('span', null, hint) : null) }
    function Empty({ icon, title, text, action }) { return h('div', { className: 'dbd-empty' }, h('div', { className: 'dbd-empty-icon' }, h(Icon, { name: icon, size: 22 })), h('h3', null, title), h('p', null, text), action) }
    function Modal({ title, description, busy, onClose, children }) {
      const ref = useRef(null)
      const current = useRef(null)
      current.current = { busy, onClose }
      useEffect(() => {
        const previous = document.activeElement
        const node = ref.current
        const focusable = () => Array.from(node?.querySelectorAll('input,textarea,select,button,[href],[tabindex="0"]') || []).filter((el) => !el.disabled)
        ;(focusable().find((el) => el.tagName === 'INPUT') || node)?.focus()
        const keydown = (event) => {
          if (event.key === 'Escape') { event.preventDefault(); if (!current.current.busy) current.current.onClose(); return }
          if (event.key !== 'Tab') return
          const els = focusable()
          if (current.current.busy || !els.length) { event.preventDefault(); node?.focus(); return }
          if (!els.includes(document.activeElement)) { event.preventDefault(); (event.shiftKey ? els.at(-1) : els[0]).focus() }
          else if (event.shiftKey && document.activeElement === els[0]) { event.preventDefault(); els.at(-1).focus() }
          else if (!event.shiftKey && document.activeElement === els.at(-1)) { event.preventDefault(); els[0].focus() }
        }
        document.addEventListener('keydown', keydown)
        return () => { document.removeEventListener('keydown', keydown); previous?.focus?.() }
      }, [])
      useEffect(() => { if (busy || !ref.current?.contains(document.activeElement)) ref.current?.focus() }, [busy])
      return h('div', { className: 'dbd-modal-backdrop', onMouseDown: (e) => { if (e.target === e.currentTarget && !busy) onClose() } }, h('section', { className: 'dbd-modal', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'dbd-modal-title', tabIndex: -1, ref }, h('div', { className: 'dbd-modal-heading' }, h('div', null, h('h2', { id: 'dbd-modal-title' }, title), description ? h('p', { className: 'dbd-description' }, description) : null), h('button', { type: 'button', className: 'dbd-icon-btn', 'aria-label': '关闭弹窗', disabled: busy, onClick: onClose }, h(Icon, { name: 'close', size: 18 }))), children))
    }
    function AccountForm({ account, onSave, onClose, busy }) {
      const [label, setLabel] = useState(account.label || '')
      const [error, setError] = useState('')
      const submit = async (event) => {
        event.preventDefault()
        const data = { id: account.id, label: label.trim() }
        if (!data.label) { setError('请填写账号名称。'); return }
        setError('')
        await onSave(data, setError)
      }
      return h(Modal, { title: '修改账号名称', description: '只修改本机显示名称，不修改豆包账号。', onClose, busy }, h('form', { className: 'dbd-form', onSubmit: submit },
        h(Field, { label: '账号名称' }, h('input', { value: label, onChange: (e) => setLabel(e.target.value), placeholder: '例如：日常开发 / 备用账号', maxLength: 80, autoComplete: 'off', disabled: busy, required: true })),
        error ? h('div', { className: 'dbd-flash dbd-flash-error', role: 'alert' }, error) : null,
        h('div', { className: 'dbd-modal-actions' }, h(Button, { onClick: onClose, disabled: busy }, '取消'), h(Button, { type: 'submit', variant: 'primary', busy, disabled: busy }, busy ? '处理中…' : '保存名称'))))
    }
    function testResultLabel(testResult) {
      return testResult.capability === 'image-input' ? '图片输入识别通过' : testResult.capability === 'reasoning' ? testResult.reasoningVisible ? '思考请求完成，已返回思考内容' : '思考请求完成，豆包未返回可见思考内容' : testResult.capability === 'image-generation' ? '生图通过' : '文本请求通过'
    }
    function profileKey(state) {
      return state?.modelProfilesSupported === true && state.autoSwitch !== true ? state.activeAccountId : null
    }
    function afterSelection(previous, next) {
      if (profileKey(previous) === profileKey(next)) return next
      // The completed write confirms only the selected account. Never display
      // the previous account's settings under a different account label.
      return { ...next, models: [], modelStatePending: true }
    }
    function SettingsPage() {
      const [tab, setTab] = useState('accounts')
      const [state, setState] = useState(null)
      const stateRef = useRef(state)
      stateRef.current = state
      const [models, setModels] = useState([])
      const [timeoutDraft, setTimeoutDraft] = useState({})
      const [modelSaveStatus, setModelSaveStatus] = useState(null)
      const [modelConflict, setModelConflict] = useState(null)
      const [modelTestResults, setModelTestResults] = useState({})
      const [modelTestRun, setModelTestRun] = useState(null)
      const [modelTestStopRequested, setModelTestStopRequested] = useState(false)
      const [login, setLogin] = useState({ state: 'idle' })
      const [quota, setQuota] = useState(null)
      const [quotaError, setQuotaError] = useState('')
      const [quotaLoading, setQuotaLoading] = useState(false)
      const [desktopSyncRevision, setDesktopSyncRevision] = useState(0)
      const [loadError, setLoadError] = useState('')
      const [flash, setFlash] = useState(null)
      const [busy, setBusy] = useState('')
      const [switchingId, setSwitchingId] = useState(null)
      const [checkingInId, setCheckingInId] = useState(null)
      const [exportingAccountId, setExportingAccountId] = useState(null)
      const [exportFallback, setExportFallback] = useState(false)
      const [exportSelection, setExportSelection] = useState('')
      const [modal, setModal] = useState(null)
      const [search, setSearch] = useState('')
      const [modelFilter, setModelFilter] = useState('all')
      const [capabilityFilter, setCapabilityFilter] = useState('all')
      const [priceFilter, setPriceFilter] = useState('all')
      const [advancedModel, setAdvancedModel] = useState(null)
      const dragModel = useRef(null)
      const [warningDraft, setWarningDraft] = useState(null)
      const [showModelExtras, setShowModelExtras] = useState(false)
      const [activityOnlyErrors, setActivityOnlyErrors] = useState(false)
      const [activityCopy, setActivityCopy] = useState(null)
      const [diagnostic, setDiagnostic] = useState(null)
      const mounted = useRef(true)
      const busyRef = useRef(false)
      const openingCheckStarted = useRef(false)
      const loginRef = useRef(login)
      loginRef.current = login
      const stateRevision = useRef(0)
      const stateReadSequence = useRef(0)
      const quotaRevision = useRef(0)
      const quotaReadSequence = useRef(0)
      const stateQuotaReads = useRef(new WeakMap())
      const latestQuota = useRef(null)
      // Every state refresh must see edits made while its request was pending.
      const modelDraftDirty = useRef(false)
      const modelDraftRevision = useRef(0)
      const modelDraftBase = useRef([])
      const modelDrafts = useRef(new Map())
      const modelsRef = useRef(models)
      modelsRef.current = models
      const modelTestController = useRef(null)
      const modelTestStopRequestedRef = useRef(false)
      const accountImportInput = useRef(null)
      const modalRef = useRef(null)
      modalRef.current = modal
      const applyState = useCallback((data, replaceModels = false) => {
        validateState(data)
        const previousKey = profileKey(stateRef.current)
        const nextKey = profileKey(data)
        const switched = stateRef.current && (previousKey !== nextKey || stateRef.current.modelStatePending)
        const adoptModels = replaceModels || switched || !modelDraftDirty.current
        const drafts = modelDrafts.current
        for (const key of drafts.keys()) if (key && !data.accounts.some(account => account.id === key)) drafts.delete(key)
        let restored
        if (switched) {
          if (modelDraftDirty.current && (!previousKey || data.accounts.some(account => account.id === previousKey))) {
            drafts.set(previousKey, { models: modelsRef.current, base: modelDraftBase.current, revision: modelDraftRevision.current })
          }
          if (!data.modelStatePending) { restored = drafts.get(nextKey); drafts.delete(nextKey) }
          setModelConflict(null)
          setModelTestResults({})
          const message = restored ? '已恢复此配置的本地草稿，请核对后保存。'
            : drafts.has(previousKey) ? previousKey ? '模型草稿已暂存，切回原账号可继续编辑。' : '默认模型草稿已暂存，切回默认配置可继续编辑。' : ''
          setModelSaveStatus(message ? { state: 'info', text: message } : null)
          modelDraftDirty.current = Boolean(restored)
        }
        const sequence = stateQuotaReads.current.get(data) ?? ++quotaReadSequence.current
        const previous = latestQuota.current
        // State and quota requests can complete in either order, including around passive effects.
        if (previous?.accountId === data.activeAccountId && sequence < previous.sequence) {
          data = { ...data, accounts: data.accounts.map((account) => account.id === data.activeAccountId ? { ...account, quota: previous.quota } : account), errors: { ...data.errors, [data.activeAccountId]: previous.error } }
        } else {
          const nextQuota = data.accounts.find((account) => account.id === data.activeAccountId)?.quota || null
          const error = data.errors?.[data.activeAccountId] || ''
          latestQuota.current = { sequence, accountId: data.activeAccountId, quota: nextQuota, error }
          setQuota(nextQuota); setQuotaError(error); setQuotaLoading(false)
        }
        // Keep only unsaved fields so a refresh can pick up other changes.
        if (data.workTimeouts) setTimeoutDraft(previous => updateTimeoutDraft(previous, data.workTimeouts))
        setState(data)
        setFlash(previous => previous?.syncedId && previous.syncedId !== data.activeAccountId ? null : previous)
        // A directory refresh can replace the configuration behind an existing ID.
        setModelTestResults((previous) => {
          const entries = Object.entries(previous)
          if (!entries.length) return previous
          const saved = new Map(data.models.map((model) => [model.id, model]))
          const valid = entries.filter(([id, result]) => !result.config || result.config === JSON.stringify(saved.get(id)))
          return valid.length === entries.length ? previous : Object.fromEntries(valid)
        })
        if (adoptModels) {
          const revision = Number.isSafeInteger(data.modelRevision) && data.modelRevision >= 0 ? data.modelRevision : 0
          modelDraftRevision.current = restored && JSON.stringify(restored.base) !== JSON.stringify(data.models) ? restored.revision : revision
          modelDraftBase.current = restored?.base || data.models
          setModels((restored?.models || data.models).map((model) => ({ ...model })))
        }
        loginRef.current = data.login || { state: 'idle' }
        setLogin(loginRef.current)
      }, [])
      const readState = useCallback(async (signal) => {
        const revision = stateRevision.current, sequence = ++stateReadSequence.current
        const quotaSequence = ++quotaReadSequence.current
        const current = () => mounted.current && !signal?.aborted && revision === stateRevision.current && sequence === stateReadSequence.current
        try {
          const data = await request('/state', undefined, signal)
          stateQuotaReads.current.set(data, quotaSequence)
          return current() ? data : null
        } catch (error) { if (current()) throw error; return null }
      }, [])
      const initialLoad = useCallback(async (signal) => {
        try { const data = await readState(signal); if (!data) return false; applyState(data); setLoadError(''); return true }
        catch (error) { if (error?.name !== 'AbortError') setLoadError(error.message); return false }
      }, [applyState, readState])
      useEffect(() => { mounted.current = true; const controller = new AbortController(); void initialLoad(controller.signal); return () => { mounted.current = false; controller.abort(); modelTestController.current?.abort(); modalRef.current = null } }, [initialLoad])
      useEffect(() => {
        let disposed = false, controller
        const listener = async () => {
          if (busyRef.current) return
          controller?.abort()
          controller = new AbortController()
          const current = controller
          try {
            const next = await readState(current.signal)
            if (disposed || !next) return
            applyState(next); setLoadError('')
          } catch (error) {
            // A focus refresh can supersede the first load before we have anything to show.
            if (!stateRef.current && !disposed && error?.name !== 'AbortError') setLoadError(error.message)
          }
        }
        accountListeners.add(listener)
        const interval = setInterval(listener, 60 * 1000)
        window.addEventListener?.('focus', listener)
        return () => { disposed = true; clearInterval(interval); controller?.abort(); accountListeners.delete(listener); window.removeEventListener?.('focus', listener) }
      }, [applyState, readState])
      useEffect(() => {
        if (!state?.accountCheckingIds?.length) return
        let disposed = false, timer, controller
        const poll = async () => {
          if (!busyRef.current) {
            controller = new AbortController()
            try {
              const next = await readState(controller.signal)
              if (disposed || !mounted.current) return
              if (next) {
                applyState(next)
                if (!next.accountCheckingIds?.length) return
              }
            } catch { if (disposed) return }
          }
          if (!disposed) timer = setTimeout(poll, 2000)
        }
        timer = setTimeout(poll, 2000)
        return () => { disposed = true; clearTimeout(timer); controller?.abort() }
      }, [Boolean(state?.accountCheckingIds?.length), applyState, readState])
      useEffect(() => {
        if (!isLoggingIn(login)) return
        let disposed = false, timer
        const controller = new AbortController()
        const poll = async () => {
          try {
            const revision = stateRevision.current, verificationPolling = loginRef.current?.verification === true
            const response = await request('/login/status', undefined, controller.signal)
            if (disposed || !mounted.current) return
            if (verificationPolling && revision !== stateRevision.current) { timer = setTimeout(poll, 2000); return }
            const next = response.login || response
            // Reload before publishing the terminal state: changing login.state first
            // would dispose this polling effect and abort its own state refresh.
            if (next.state === 'success') {
              const verification = next.verification === true || loginRef.current?.verification === true
              const refreshed = await initialLoad(controller.signal)
              if (!mounted.current) return
              if (refreshed) { setFlash({ text: verification ? '账号已重新验证，本地暂停已解除；如仍处于请求冷却，请稍后手动重试。' : '豆包账号已连接，可前往「模型」页查看或同步模型目录。', error: false }); accountsChanged(); return }
              if (disposed) return
            } else {
              loginRef.current = next
              setLogin(next)
              if (!isLoggingIn(next)) return
            }
          } catch (error) { if (disposed || error?.name === 'AbortError') return }
          if (!disposed) timer = setTimeout(poll, 2000)
        }
        timer = setTimeout(poll, 2000)
        return () => { disposed = true; clearTimeout(timer); controller.abort() }
      }, [login.state, login.startedAt, initialLoad])
      useEffect(() => {
        setQuota(null); setQuotaError(''); setModelTestResults({}); modelTestController.current?.abort()
        if (!state?.activeAccountId) return
        let disposed = false
        const controller = new AbortController()
        const revision = quotaRevision.current
        const sequence = ++quotaReadSequence.current
        const current = () => !disposed && revision === quotaRevision.current && latestQuota.current?.accountId === state.activeAccountId && sequence >= latestQuota.current.sequence
        setQuotaLoading(true)
        void request('/quota', undefined, controller.signal).then((result) => {
          if (!current() || result.accountId !== state.activeAccountId) return
          latestQuota.current = { sequence, accountId: result.accountId, quota: result.quota, error: '' }
          setQuota(result.quota); setQuotaError('')
          setState((previous) => ({ ...previous, accounts: previous.accounts.map((account) => account.id === result.accountId ? { ...account, quota: result.quota } : account), errors: { ...previous.errors, [result.accountId]: '' } }))
        }).catch((error) => {
          if (current() && error?.name !== 'AbortError') {
            latestQuota.current = { ...latestQuota.current, sequence, accountId: state.activeAccountId, error: error.message }
            setQuotaError(error.message)
          }
        }).finally(() => { if (current()) setQuotaLoading(false) })
        return () => { disposed = true; controller.abort() }
      }, [state?.activeAccountId, state?.accountVersions?.[state.activeAccountId], desktopSyncRevision])
      const dirty = state ? JSON.stringify(models) !== JSON.stringify(state.models) : false
      const activeQuota = quota || state?.accounts.find((account) => account.id === state.activeAccountId)?.quota || null
      modelDraftDirty.current = dirty
      const closeModal = useCallback(() => { if (!busyRef.current) { modalRef.current = null; setModal(null) } }, [])
      const run = async (path, data, success, replaceModels = false, signal) => {
        const syncing = path === '/accounts/activate' && data.syncDesktop === true
        if (busyRef.current || ((syncing || ['/login/start', '/accounts/verify'].includes(path)) && isLoggingIn(loginRef.current))) return null
        if (path === '/login/confirm' && (!isLoggingIn(loginRef.current) || !loginRef.current.verification || !loginRef.current.awaitingConfirmation)) return null
        busyRef.current = true; stateRevision.current += 1; setBusy(path); setFlash(null)
        if (syncing) setSwitchingId(data.id)
        if (path === '/checkin' || path === '/checkin/status') setCheckingInId(data.id)
        if (path.startsWith('/quota') || path === '/accounts/check' || path.startsWith('/checkin')) {
          // The superseded GET can no longer release its loading indicator, even on failure.
          quotaRevision.current += 1
          setQuotaLoading(false)
        }
        const reportSuccess = (result) => { if (success) { const feedback = typeof success === 'function' ? success(result) : success; setFlash(typeof feedback === 'string' ? { text: feedback, error: false, path } : feedback) } }
        let confirmed = null
        try {
          let result
          try { result = await request(path, data, signal) }
          catch (error) {
            if (path !== '/accounts/remove' || error.code !== 'GALLERY_DELETE_CONFIRMATION_REQUIRED') throw error
            if (!mounted.current || signal?.aborted || !window.confirm('移除账号还会永久删除此账号本机画廊中的全部作品、收藏和提示词，无法撤销。账号备份不包含作品。如需保留，请取消并先备份插件数据目录下的 gallery 文件夹。仍要移除账号并删除作品吗？')) return null
            result = await request(path, { ...data, deleteGallery: true }, signal)
          }
          if (!mounted.current || signal?.aborted) {
            if (syncing) accountsChanged()
            return null
          }
          if (syncing) {
            quotaRevision.current += 1
            setQuotaLoading(false)
          }
          // Full state responses include the last login status even for unrelated actions.
          if ((path.startsWith('/login/') || path === '/accounts/verify') && result.login) {
            loginRef.current = result.login; setLogin(result.login)
            if (result.login.state === 'error') throw new Error(result.login.message || '登录验证失败，请重新登录。')
          }
          confirmed = syncing && !desktopConfirmed(result) ? null : result
          if (path === '/activities/clear') {
            setActivityOnlyErrors(false); setActivityCopy(null)
            setState((previous) => ({ ...previous, activities: [] }))
          }
          // Notify other views as soon as the write is confirmed, even if our refresh fails.
          if (path.startsWith('/accounts/') || path.startsWith('/quota') || path.startsWith('/checkin')) accountsChanged()
          // Confirmed transitions need no state read; polling loads the saved account.
          if ((['/login/start', '/accounts/verify', '/login/confirm'].includes(path) && isLoggingIn(result.login)) || (path === '/login/cancel' && result.login?.state === 'cancelled')) { reportSuccess(result); return result }
          const next = (path === '/quota/warning' || path === '/quotas/refresh' || path.startsWith('/checkin') || path === '/accounts/auto-switch' || path === '/conversations/transfer' || path === '/work-timeouts') && Array.isArray(result.accounts) ? result : await readState(signal)
          if (!mounted.current || signal?.aborted) return null
          if (path === '/work-timeouts' && Object.entries(data.changes).some(([key, value]) => next?.workTimeouts?.[key] !== value)) {
            confirmed = null
            throw new Error('未能确认生成超时设置，请刷新后核对。')
          }
          // Check-in errors describe claims. Only quota refresh errors belong in balance details.
          if (next) applyState(path === '/checkin/all' && next === result ? { ...next, errors: undefined } : next, replaceModels)
          if (result.quota) { setQuota(result.quota); setQuotaError('') }
          if (!syncing) reportSuccess(result)
          else if (!confirmed || next?.activeAccountId !== data.id) setFlash({ text: syncUnconfirmed, error: true })
          else {
            setFlash({ text: success, error: false, syncedId: data.id })
            // Repairing a mismatch leaves the plugin account unchanged, so its quota needs a fresh read too.
            if (state?.activeAccountId === data.id) setDesktopSyncRevision(previous => previous + 1)
          }
          return result
        } catch (error) {
          if (!mounted.current || signal?.aborted) return null
          if (path === '/work-timeouts' && error.code === 'WORK_TIMEOUT_CONFLICT') {
            // Refresh the conflicting fields without retrying the write.
            try { const next = await readState(signal); if (next) applyState(next) } catch { /* Keep the draft for the next refresh. */ }
            if (mounted.current && !signal?.aborted) setFlash({ text: error.message, error: true, path })
            return null
          }
          // A successful account edit is durable even if the following GET fails.
          if (confirmed && path === '/accounts/save') {
            setState((previous) => ({ ...previous, accounts: previous.accounts.map((account) => account.id === data.id ? { ...account, label: data.label } : account) }))
          } else if (confirmed && path === '/accounts/activate') {
            applyState(afterSelection(stateRef.current, { ...confirmedSelection(stateRef.current, data.id), login: loginRef.current }))
          } else if (confirmed && path === '/accounts/remove') {
            const current = stateRef.current
            const accounts = current.accounts.filter((account) => account.id !== data.id)
            const accountPoolIds = (current.accountPoolIds || []).filter((id) => id !== data.id)
            const activeAccountId = current.activeAccountId === data.id ? accounts[0]?.id ?? null : current.activeAccountId
            const accountCheckingIds = current.accountCheckingIds?.filter((id) => id !== data.id)
            applyState(afterSelection(current, { ...current, accounts, accountPoolIds, accountCheckingIds, activeAccountId, autoSwitch: current.autoSwitch && !!accountPoolIds.length, login: loginRef.current }))
          }
          if (path === '/checkin') {
            // A failed POST may already have crossed the submission barrier.
            // Invalidate the old retry affordance even if the read also fails.
            setState(previous => ({ ...previous, checkinPlans: { ...previous.checkinPlans, [data.id]: { state: 'review' } } }))
            try { const next = await readState(signal); if (next) applyState(next) } catch { /* Keep the conservative local state. */ }
          }
          if (syncing && confirmed) setFlash({ text: `${success}页面状态刷新失败。${error.message}`, error: true, syncedId: data.id })
          else setFlash({ text: confirmed ? `操作已完成，但页面状态刷新失败。请刷新页面确认结果。${error.message}` : error.message, error: true, path })
          return confirmed
        }
        finally { busyRef.current = false; if (mounted.current) { setBusy(''); if (syncing) setSwitchingId(null); setCheckingInId(null) } }
      }
      useEffect(() => {
        if (!state || openingCheckStarted.current) return
        openingCheckStarted.current = true
        if (!state.accounts.length || isLoggingIn(loginRef.current)) return
        const now = Date.now()
        const accounts = state.accountSwitchSupported === false ? state.accounts.filter((account) => account.id === state.activeAccountId) : state.accounts
        const needsCheck = accounts.some((account) => {
          const age = now - Date.parse(account.health?.checkedAt || '')
          const needsHealth = !account.health || account.health.state === 'unknown' || !Number.isFinite(age) || age < 0 || age >= ACCOUNT_CHECK_INTERVAL_MS
          const signed = checkinToday(account.checkin) && ['success', 'already'].includes(account.checkin.status)
          return needsHealth || (state.checkinEnabled === true && !signed && !checkinToday(account.checkinCheck))
        })
        if (!needsCheck) return
        const controller = new AbortController()
        void run('/accounts/check', { automatic: true, ...(state.accountSwitchSupported === false ? { id: state.activeAccountId } : {}) }, null, false, controller.signal)
        return () => controller.abort()
      }, [Boolean(state)])
      const saveAccount = async (data, setError) => {
        const result = await run('/accounts/save', data, '账号名称已保存。')
        if (result) setModal(null)
        else setError('保存失败，请查看页面错误提示后重试。')
      }
      const importAccounts = async (event) => {
        const input = event.currentTarget || event.target
        const file = input.files?.[0]
        input.value = ''
        if (!file || busyRef.current || isLoggingIn(login)) return null
        busyRef.current = true; stateRevision.current += 1; setBusy('/accounts/import-file'); setFlash(null)
        try {
          const backup = await readAccountBackup(file)
          if (!mounted.current) return null
          const result = await request('/accounts/import-file', { backup })
          if (!mounted.current) return null
          if (!Array.isArray(result.accounts) || !Array.isArray(result.models)) throw new Error('导入结果无法识别，请刷新账号列表确认导入结果。')
          applyState(result)
          setQuota(result.accounts.find((account) => account.id === result.activeAccountId)?.quota || null); setQuotaError('')
          setFlash(accountImportFeedback(result)); accountsChanged()
          return result
        } catch (error) { if (mounted.current) setFlash({ text: error.message, error: true }); return null }
        finally { busyRef.current = false; if (mounted.current) setBusy('') }
      }
      const exportAccounts = async (account) => {
        if (busyRef.current || !state?.accounts.length) return
        if (!window.confirm(`导出${account ? `「${account.label}」` : '全部账号'}的 JSON 备份将包含 Cookie 等明文登录凭据。请仅保存在可信设备，不要分享或上传。继续导出？`)) return
        busyRef.current = true; stateRevision.current += 1; setBusy('/accounts/export'); setExportingAccountId(account?.id || null); setFlash(null)
        try {
          const result = await request('/accounts/export', account ? { id: account.id } : {})
          if (!mounted.current) return
          downloadAccountBackup(result.backup)
          if (!account) setExportFallback(false)
          setFlash({ text: '账号备份已导出，文件包含明文登录凭据，请妥善保管。', error: false })
        } catch (error) { if (mounted.current) { if (!account && error.code === 'BACKUP_TOO_LARGE') setExportFallback(true); setFlash({ text: error.message, error: true }) } }
        finally { busyRef.current = false; if (mounted.current) { setBusy(''); setExportingAccountId(null) } }
      }
      const startLogin = () => run('/login/start', {}, '登录已启动，请在浏览器中完成豆包登录。')
      const refreshQuota = () => run('/quotas/refresh', {}, (result) => {
        const errors = Object.values(result.errors || {}).filter(Boolean)
        if (state.accountSwitchSupported === false) return { text: errors.length ? `当前账号工作额度刷新失败，已保留上次结果。${errors[0]}` : '当前账号工作额度已刷新。', error: errors.length > 0 }
        return { text: errors.length ? `工作额度已刷新，${errors.length} 个账号未能更新，已保留上次结果。${errors[0]}` : '工作额度已刷新。', error: errors.length > 0 }
      })
      const checkinAll = () => {
        const accounts = state?.accounts || []
        if (busyRef.current || !state?.checkinEnabled || !accounts.length) return
        void run('/checkin/all', {}, (result) => {
          const rows = Array.isArray(result.results) ? result.results : []
          const count = (status) => rows.filter((row) => row.ok && row.checkin?.status === status).length
          const failedRows = rows.filter((row) => !row.ok)
          const reviewCount = Number.isSafeInteger(result.reviewCount) && result.reviewCount > 0 ? result.reviewCount : 0
          const blockedCount = Number.isSafeInteger(result.blockedCount) && result.blockedCount > 0 ? result.blockedCount : 0
          const labels = failedRows.slice(0, 5).map((row) => result.accounts?.find((account) => account.id === row.accountId)?.label || '账号')
          const remainder = failedRows.length > labels.length ? `等 ${failedRows.length} 个账号` : ''
          const reasons = [...new Set(failedRows.map((row) => checkinFailureMessage(row.error)))]
          const failureDetails = reasons.slice(0, 3).map((reason) => reason.replace(/[。；;]+$/, '')).join('；') + (reasons.length > 3 ? '；其余原因请查看对应账号行' : '')
          const skipped = `${reviewCount ? `待核对 ${reviewCount} 个（不会重提），` : ''}${blockedCount ? `需先处理 ${blockedCount} 个，` : ''}`
          return { text: `多账号签到完成：新增领取 ${count('success')} 个，今日已签到 ${count('already')} 个，无可领取活动 ${count('unavailable')} 个，${skipped}失败 ${failedRows.length} 个。${failedRows.length ? `未完成：${labels.join('、')}${remainder}。失败原因：${failureDetails}。请查看账号行中的安全重试或状态核验操作。` : ''}`, error: failedRows.length > 0 }
        })
      }
      const creditWarningSettings = () => {
        const limit = warningDraft ?? String(state.creditWarning ?? '')
        const validLimit = limit === '' || (/^\d+$/.test(limit) && Number(limit) <= 1e9)
        return h('div', { className: 'dbd-preferences' },
          h('details', null,
            h('summary', null, '积分预警', h('span', null, Number.isFinite(state.creditWarning) ? '≤ ' + formatCredits(state.creditWarning) : '未开启')),
            h('div', { className: 'dbd-options' }, h('label', null, '余额不高于',
              h('input', { type: 'number', min: 0, max: 1e9, step: 1, placeholder: '留空关闭', 'aria-label': '积分警戒线', value: limit, disabled: !!busy, onChange: e => setWarningDraft(e.target.value) }), '积分'),
              h(Button, { disabled: !!busy || !validLimit || warningDraft === null, onClick: async () => {
                if (await run('/quota/warning', { limit: limit === '' ? null : Number(limit) }, limit === '' ? '已关闭积分预警。' : '已保存积分警戒线。')) setWarningDraft(null)
              } }, '保存预警')),
            h('p', null, validLimit ? '按各账号最近一次余额提醒。留空并保存即可关闭。' : '请填写 0 至 10 亿之间的整数。')))
      }
      const beginModelEdit = () => {
        // Bind the first edit before a pending state read can publish a newer version.
        if (!modelDraftDirty.current) {
          modelDraftRevision.current = Number.isSafeInteger(state.modelRevision) && state.modelRevision >= 0 ? state.modelRevision : 0
          modelDraftBase.current = state.models
        }
        modelDraftDirty.current = true
        setModelConflict(null)
        setModelSaveStatus(null)
      }
      const editModel = (id, property, value) => {
        beginModelEdit()
        setModels((list) => list.map((m) => m.id === id ? { ...m, [property]: value, ...(property === 'reasoning' && !value ? { defaultReasoningEffort: undefined } : {}) } : m))
        setModelTestResults((previous) => { const next = { ...previous }; delete next[id]; return next })
      }
      const moveModel = (id, target, pin) => {
        if (busyRef.current || id === target) return
        const from = models.findIndex(m => m.id === id), to = models.findIndex(m => m.id === target)
        if (from < 0 || (pin === undefined && (to < 0 || !!models[from].pinned !== !!models[to].pinned))) return
        const next = [...models], [row] = next.splice(from, 1)
        if (pin === undefined) next.splice(to, 0, row)
        else next.splice(pin ? 0 : next.filter(m => m.pinned).length, 0, { ...row, pinned: pin || undefined })
        beginModelEdit()
        setModels(next.map((m, order) => ({ ...m, order })))
        dragModel.current = null
      }
      const applyModelPreset = (model, preset) => {
        if (!model.reasoning || !model.reasoningLevels?.length) return
        const levels = model.reasoningLevels
        const selected = preset === 'low' ? levels[0] : preset === 'deep' ? levels.at(-1) : levels[Math.floor((levels.length - 1) / 2)]
        editModel(model.id, 'thinking', 'enabled')
        if (selected) editModel(model.id, 'defaultReasoningEffort', selected.id)
      }
      const saveModels = async () => {
        if (busyRef.current || !dirty) return
        const error = validateModels(models)
        if (error) { setModelSaveStatus({ state: 'error', text: error }); return }
        const baseModels = modelDraftBase.current.map((model) => ({ ...model }))
        const submitted = models.map((m) => ({ ...m, contextWindow: Number(m.contextWindow), maxTokens: Number(m.maxTokens) }))
        const expectedRevision = modelDraftRevision.current
        busyRef.current = true; stateRevision.current += 1; setBusy('/models/save'); setFlash(null)
        setModelSaveStatus({ state: 'saving', text: '正在保存模型配置…' })
        let saved = false
        try {
          const result = await request('/models/save', { models: submitted, expectedRevision, expectedAccountId: state.activeAccountId })
          saved = true
          if (!mounted.current) return
          if (profileKey(stateRef.current) !== profileKey(state)) {
            modelDrafts.current.delete(profileKey(state))
            return
          }
          // The POST confirms persistence; a failed follow-up read must not imply another save is needed.
          const revision = Number.isSafeInteger(result.modelRevision) && result.modelRevision >= 0 ? result.modelRevision : expectedRevision + 1
          modelDraftRevision.current = revision
          modelDraftDirty.current = false
          setState((previous) => ({ ...previous, models: submitted, modelRevision: revision }))
          setModels(submitted.map((m) => ({ ...m })))
          setModelSaveStatus({ state: 'saving', text: '配置已保存，正在刷新列表…' })
          const next = await readState()
          if (!mounted.current) return
          if (next) { applyState(next, true); if (profileKey(next) !== profileKey(state)) return }
          setModelConflict(null)
          setModelSaveStatus({ state: 'success', text: '工作模型配置已保存，已通知 Harness 更新列表。' })
        } catch (error) {
          if (!saved && error.code === 'MODEL_CONFIG_CONFLICT') {
            // Refresh only the remote baseline; the conflicting local draft keeps
            // its original version until the user explicitly discards it.
            let latestModels
            try { const next = await readState(); if (mounted.current && next) { applyState(next); if (profileKey(next) !== profileKey(state)) return; latestModels = next.models } } catch { /* A later read can refresh the baseline. */ }
            if (latestModels && mounted.current) {
              const labels = { displayName: '显示名称', pinned: '置顶', order: '排序', tools: '工具调用', enabled: '启用状态', images: '图片输入', reasoning: '思考能力', thinking: '思考设置', defaultReasoningEffort: '默认推理强度', contextWindow: '上下文预算', maxTokens: '默认输出' }
              const valueLabel = (model, field) => {
                const value = model[field]
                if (value === undefined) return '未设置'
                if (field === 'pinned' || field === 'tools' || field === 'enabled' || field === 'images' || field === 'reasoning') return value ? '开启' : '关闭'
                if (field === 'thinking') return ({ auto: '豆包默认', enabled: '开启', disabled: '关闭' })[value] || String(value)
                if (field === 'contextWindow' || field === 'maxTokens') return formatModelTokens(value)
                if (field === 'defaultReasoningEffort') return model.reasoningLevels?.find((level) => level.id === value)?.name || String(value)
                return String(value)
              }
              const differences = []
              for (const local of submitted) {
                const remote = latestModels.find((item) => item.id === local.id)
                if (!remote) { differences.push(`${local.name}：最新配置中已移除该模型`) ; continue }
                for (const field of Object.keys(labels)) if (JSON.stringify(local[field]) !== JSON.stringify(remote[field])) differences.push(`${local.name} · ${labels[field]}：你的草稿「${valueLabel(local, field)}」；最新配置「${valueLabel(remote, field)}」`)
              }
              for (const remote of latestModels) if (!submitted.some((item) => item.id === remote.id)) differences.push(`${remote.name}：最新配置中新加入该模型`)
              setModelConflict({ differences: differences.length ? differences : ['模型目录或账号偏好版本已更新，当前可编辑选项没有差异。'], baseModels, submitted })
            }
            if (mounted.current) setModelSaveStatus({ state: 'error', text: '模型配置已在其他页面或目录同步中更新，本次未保存，草稿已保留。' + (latestModels ? '请先查看差异，再决定放弃修改或手动重新调整。' : '最新配置读取失败，请重新加载页面后确认；本次不会自动重试保存。') })
            return
          }
          if (mounted.current) setModelSaveStatus({ state: saved ? 'warning' : 'error', text: saved ? `配置已保存，但页面状态刷新失败。请重新加载页面确认。${error.message}` : `保存失败：${error.message}` })
        } finally { busyRef.current = false; if (mounted.current) setBusy('') }
      }
      const rebaseModelDraft = () => {
        if (!modelConflict || !Array.isArray(state?.models)) return
        const editable = ['displayName', 'pinned', 'order', 'tools', 'enabled', 'images', 'reasoning', 'thinking', 'defaultReasoningEffort', 'contextWindow', 'maxTokens']
        const nextModels = state.models.map((remote) => {
          const base = modelConflict.baseModels.find((item) => item.id === remote.id)
          const local = modelConflict.submitted.find((item) => item.id === remote.id)
          if (!base || !local) return { ...remote }
          const changes = Object.fromEntries(editable.filter((field) => JSON.stringify(base[field]) !== JSON.stringify(local[field])).map((field) => [field, local[field]]))
          return { ...remote, ...changes }
        })
        modelDraftRevision.current = Number.isSafeInteger(state.modelRevision) && state.modelRevision >= 0 ? state.modelRevision : 0
        modelDraftDirty.current = true
        modelDraftBase.current = state.models
        nextModels.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (a.order ?? 201) - (b.order ?? 201))
        setModels(nextModels)
        setModelConflict(null)
        setModelSaveStatus({ state: 'warning', text: '已把本地改动合并到最新配置。请核对后保存。' })
      }
      const discover = () => { if (dirty && !window.confirm('同步目录将重新载入模型列表，未保存的修改会丢失。继续？')) return; setModelConflict(null); setModelSaveStatus(null); setModelTestResults({}); void run('/models/discover', {}, (r) => `工作模型目录已同步${r.count !== undefined ? ` · ${r.count} 个模型` : ''}。`, true) }
      const testModels = async (targets, batch = false, capability = targets[0]?.id === 'image-gen' ? 'image-generation' : 'text') => {
        if (busyRef.current || !targets.length || !state?.accounts.some((account) => account.id === state.activeAccountId)) return
        const accountId = state.activeAccountId
        const accountSessionVersion = state.accountVersions?.[accountId]
        // Older services do not publish versions. Send the binding fields as a
        // pair so a cached legacy snapshot cannot produce an incomplete request.
        const accountBinding = typeof accountSessionVersion === 'string' && accountSessionVersion ? { accountId, accountSessionVersion } : {}
        const expectedRevision = Number.isSafeInteger(state.modelRevision) && state.modelRevision >= 0 ? state.modelRevision : undefined
        const savedModels = new Map(state.models.map((model) => [model.id, model]))
        if (!['text', 'image-input', 'reasoning', 'image-generation'].includes(capability)) return
        if (capability === 'image-input' && targets.some((model) => model.id === 'image-gen' || !model.images)) return
        if (capability === 'reasoning' && targets.some((model) => !model.reasoning)) return
        if (capability === 'image-generation' && targets.some((model) => model.id !== 'image-gen')) return
        if ((batch && dirty) || targets.some((model) => JSON.stringify(model) !== JSON.stringify(savedModels.get(model.id)))) {
          setFlash({ text: '请先保存模型配置，再进行测试。', error: true }); return
        }
        const controller = new AbortController()
        modelTestController.current = controller
        busyRef.current = true; stateRevision.current += 1; setBusy('/models/test'); setFlash(null)
        modelTestStopRequestedRef.current = false; setModelTestStopRequested(false)
        setModelTestRun({ batch, completed: 0, total: targets.length })
        setModelTestResults((previous) => ({ ...previous, ...Object.fromEntries(targets.map((model) => [model.id, { state: 'waiting', capability }])) }))
        const results = []
        let singleTestResult
        let stopReason = ''
        try {
          for (const model of targets) {
            if (modelTestStopRequestedRef.current) { stopReason = '已按你的要求停止后续测试'; break }
            if (!mounted.current || controller.signal.aborted) return
            setModelTestResults((previous) => ({ ...previous, [model.id]: { state: 'testing', capability } }))
            let result
            try {
              const response = await request('/models/test', { id: model.id, ...(capability !== 'text' ? { capability } : {}), ...accountBinding, expectedRevision }, controller.signal)
              if ((response.accountId !== undefined && response.accountId !== accountId) || (accountBinding.accountSessionVersion && response.accountSessionVersion !== undefined && response.accountSessionVersion !== accountSessionVersion)) {
                const error = new Error('模型测试返回的账号或登录会话与本批次不一致，请刷新后重试。')
                error.code = 'ACCOUNT_CHANGED'
                throw error
              }
              if ((capability !== 'text' || response.capability !== undefined) && response.capability !== capability) throw new Error('返回的测试类型不匹配，请更新插件并重新测试。')
              const images = (capability === 'image-generation' && Array.isArray(response.images) ? response.images : []).filter((image) => {
                if (typeof image?.url !== 'string' || image.url.length > 8192) return false
                try {
                  const url = new URL(image.url)
                  return url.protocol === 'https:' && !url.port && url.pathname.length > 1 && !url.username && !url.password
                    && /(?:^|\.)(?:byteimg\.com|bytedance\.com|bytedancevod\.com|bytecdn\.cn|volces\.com|doubao\.com)$/.test(url.hostname)
                } catch { return false }
              }).slice(0, 4)
              if (capability === 'image-generation' && !images.length) throw new Error('生图测试未返回有效的豆包图片，请稍后重试。')
              result = { state: 'success', capability: response.capability || capability, latencyMs: response.latencyMs, accountId: response.accountId || accountId, ...(typeof response.reasoningVisible === 'boolean' ? { reasoningVisible: response.reasoningVisible } : {}), ...(images.length ? { images } : {}) }
            } catch (error) {
              if (error?.name === 'AbortError' || controller.signal.aborted || !mounted.current) return
              if (error?.code === 'ACCOUNT_CHANGED' || error?.code === 'MODEL_CONFIG_CONFLICT') {
                stopReason = error.code === 'ACCOUNT_CHANGED' ? '账号或登录会话已变化，请确认当前账号后重新测试' : '模型配置已更新，请确认最新配置后重新测试'
                setModelTestResults((previous) => Object.fromEntries(Object.entries(previous).filter(([, value]) => !['waiting', 'testing'].includes(value.state))))
                break
              }
              result = { state: 'error', capability, error: error.message }
            }
            if (!mounted.current || controller.signal.aborted) return
            results.push({ model, ...result })
            setModelTestResults((previous) => ({ ...previous, [model.id]: { ...result, config: JSON.stringify(model) } }))
            if (!batch) singleTestResult = result
            setModelTestRun({ batch, completed: results.length, total: targets.length })
          }
          if (modelTestStopRequestedRef.current && results.length < targets.length) stopReason = '已按你的要求停止后续测试'
          const completedIds = new Set(results.map((result) => result.model.id))
          const skipped = targets.filter((model) => !completedIds.has(model.id))
          if (skipped.length && modelTestStopRequestedRef.current) setModelTestResults((previous) => ({ ...previous, ...Object.fromEntries(skipped.map((model) => [model.id, { state: 'not-tested', capability, config: JSON.stringify(model) }])) }))
          let refreshError = ''
          try {
            const next = await readState(controller.signal)
            if (!mounted.current || controller.signal.aborted) return
            if (next) applyState(next)
          } catch (error) {
            if (error?.name === 'AbortError' || controller.signal.aborted || !mounted.current) return
            refreshError = `${stopReason ? '' : '测试结果已保留，但'}刷新状态失败：${error.message}`
          }
          const passed = results.filter((result) => result.state === 'success').length
          const failed = results.length - passed
          const first = results[0]
          const text = stopReason ? `测试已停止，${stopReason}。${batch ? `已测 ${results.length} 个，剩余模型未发送（${skipped.length} 个）。` : ''}` : batch ? `启用模型测试完成：${passed} 个通过，${failed} 个失败。` : passed ? `${testResultLabel(first)} · ${first.model.name}${Number.isFinite(first.latencyMs) ? ` · ${first.latencyMs} ms` : ''}。` : `「${first.model.name}」测试失败：${first.error}`
          setFlash({ text: `${text}${refreshError ? ` ${refreshError}` : ''}`, error: (!!stopReason && !modelTestStopRequestedRef.current) || failed > 0 || !!refreshError })
        } finally {
          if (modelTestController.current === controller) modelTestController.current = null
          busyRef.current = false
          modelTestStopRequestedRef.current = false
          if (mounted.current) { setBusy(''); setModelTestRun(null); setModelTestStopRequested(false) }
        }
        return batch ? undefined : singleTestResult
      }
      const copyDiagnostic = async () => {
        if (busyRef.current) return
        busyRef.current = true; setBusy('diagnostics')
        try { const result = await request('/diagnostics'); const report = JSON.stringify(result.report, null, 2); if (!mounted.current) return; setDiagnostic(report); try { await navigator.clipboard.writeText(report); setFlash({ text: '已复制脱敏诊断信息。', error: false }) } catch { setFlash({ text: '自动复制未成功，请从下方手动复制诊断信息。', error: false }) } }
        catch (error) { if (mounted.current) setFlash({ text: error.message, error: true }) }
        finally { busyRef.current = false; if (mounted.current) setBusy('') }
      }
      const syncDesktop = supportsDesktopSwitch(state)
      const accountPanel = () => h(React.Fragment, null,
        h('input', { ref: accountImportInput, type: 'file', hidden: true, accept: '.json,application/json', 'aria-label': '账号备份文件', disabled: !!busy || isLoggingIn(login), onChange: importAccounts }),
        h('div', { className: 'dbd-section-head' },
          h('div', null, h('div', { className: 'dbd-pool-title' }, h('h2', null, state.accountSwitchSupported === false ? '账号库' : '账号池'), state.accountSwitchSupported !== false && state.autoSwitch === true ? h('span', { className: 'dbd-pool-member-count' }, '已入池 ' + (state.accountPoolIds || []).length + ' / ' + state.accounts.length) : null)),
          state.accountSwitchSupported !== false ? h('label', { className: 'dbd-account-switch-label' }, '自动切换', h('button', { type: 'button', role: 'switch', className: 'dbd-auto-switch', 'aria-label': '账号自动切换', 'aria-checked': state.autoSwitch === true, 'aria-busy': busy === '/accounts/auto-switch', 'aria-describedby': 'dbd-pool-routing-description dbd-pool-routing-hint', disabled: !!busy || isLoggingIn(login) || !state.accounts.length, onClick: () => { const enabled = state.autoSwitch !== true; return run('/accounts/auto-switch', { enabled }, enabled ? '已开启自动切换。' : '已关闭自动切换。') } })) : null),
        syncDesktop && state.accountSwitchSupported === false ? h(React.Fragment, null,
          h('p', { id: 'dbd-pool-routing-description', className: 'dbd-routing-note' }, '「一起切换」会先在豆包客户端选择账号，核对成功后插件再切换。两边账号不一致时，点「同步到豆包」。'),
          h('p', { id: 'dbd-pool-routing-hint', className: 'dbd-routing-note' }, '账号检查和额度刷新仅针对当前账号。暂不支持自动切换。'))
        : h(React.Fragment, null,
        h('p', { id: 'dbd-pool-routing-description', className: 'dbd-routing-note', 'data-enabled': state.autoSwitch === true }, state.accountSwitchSupported === false ? '当前请求使用手动选择的账号，请保持官方客户端登录同一账号。' : '仅在尚未开始回复、推理或工具处理时，遇到明确的账号额度不足或账号级限流才从勾选账号中重试；每个账号每轮最多尝试一次。'),
        h('p', { id: 'dbd-pool-routing-hint', className: 'dbd-routing-note' }, state.accountSwitchSupported === false ? (state.accountSwitchUnsupportedReason || '当前连接仅支持官方客户端已登录的同一账号，多账号自动接续暂不可用。') : !state.accounts.length ? '请先添加账号，再开启自动切换。' : state.autoSwitch !== true ? '关闭时使用手动选择的当前账号；开启后可勾选参与账号，检查和签到仍覆盖全部账号。' : !(state.accountPoolIds || []).includes(state.activeAccountId) ? '当前账号未入池，新请求仅使用勾选账号；已运行请求保持原账号，自动选择不会改变手动当前账号。' : '仅使用勾选账号，池内当前账号优先；至少保留一个成员，新增账号默认不入池。自动选择不会改变手动当前账号。'),
        state.accountSwitchSupported === false ? h('p', { className: 'dbd-routing-note', role: 'status' }, `当前连接所选账号：${state.accounts.find((account) => account.id === state.activeAccountId)?.label || '尚未选择'}。账号检查和额度刷新仅查询当前所选账号，请保持官方客户端登录同一账号。保存的其他账号可分别管理和签到。`) : null),
        state.lastAccountSwitch ? h('p', { className: 'dbd-routing-last-switch', title: prettyTime(state.lastAccountSwitch.at) }, '上次自动选择：' + (state.accounts.find(a => a.id === state.lastAccountSwitch.fromId)?.label || '原账号') + ' → ' + (state.accounts.find(a => a.id === state.lastAccountSwitch.toId)?.label || '备用账号') + ' · ' + ({ selection: '当前账号未入池', insufficient: '账号额度不足', rate_limited: '账号级限流' }[state.lastAccountSwitch.reason] || '账号选择')) : null,
        h('div', { className: 'dbd-actions dbd-pool-toolbar' },
          h(Button, { disabled: !!busy || !state.accounts.length || (state.accountSwitchSupported === false && !state.accounts.some((account) => account.id === state.activeAccountId)), busy: busy === '/accounts/check', onClick: () => run('/accounts/check', state.accountSwitchSupported === false ? { id: state.activeAccountId } : {}, state.accountSwitchSupported === false ? '当前账号的登录、额度和今日签到状态检查已完成。' : '登录、额度和今日签到状态检查已完成，请查看各账号结果。') }, state.accountSwitchSupported === false ? '检查当前账号' : '检查全部账号'),
          h(Button, { icon: 'refresh', disabled: !!busy || !state.accounts.length || quotaLoading, busy: busy === '/quotas/refresh', onClick: refreshQuota }, state.accountSwitchSupported === false ? '刷新当前账号额度' : '刷新额度')),
        state.checkinEnabled === true ? CheckinSummary({ state, busy, login, run, checkinAll }) : null,
        state.accounts.length && Object.hasOwn(state, 'creditWarning') ? creditWarningSettings() : null,
        state.accounts.length ? h('div', { className: 'dbd-account-list' }, state.accounts.map((account) => {
          const active = account.id === state.activeAccountId, health = account.health || { state: 'unknown' }
          const requestState = state.accountRequests?.[account.id]
          const requestBlocked = requestState?.state === 'paused' || requestState?.state === 'cooldown'
          const accountQuota = active ? activeQuota : account.quota
          const accountQuotaError = (active ? quotaError : '') || state.errors?.[account.id]
          const checkin = currentCheckin(account)
          const checking = (state.accountCheckingIds || []).includes(account.id)
          const queryFailed = checkin === account.checkinCheck && checkin?.status === 'error'
          const quotaHint = state.accountSwitchSupported === false ? active ? '暂未获取额度，请点击「刷新当前账号额度」重试。' : '暂未获取额度，请先切换到此账号，再点击「刷新当前账号额度」。' : '暂未获取额度，请点击「刷新额度」重试。'
          return h('article', { className: 'dbd-account', 'data-account-id': account.id, 'data-active': active, key: account.id },
            h('div', { className: 'dbd-pool-identity' },
              state.accountSwitchSupported !== false && state.autoSwitch === true ? h('input', { type: 'checkbox', className: 'dbd-pool-member', 'aria-label': '将' + account.label + '加入自动切换账号池', 'aria-describedby': 'dbd-pool-routing-description dbd-pool-routing-hint', checked: (state.accountPoolIds || []).includes(account.id), disabled: !!busy || isLoggingIn(login) || ((state.accountPoolIds || []).length === 1 && (state.accountPoolIds || []).includes(account.id)), onChange: event => { const included = event.target.checked; const accountIds = included ? [...new Set([...(state.accountPoolIds || []), account.id])] : (state.accountPoolIds || []).filter(id => id !== account.id); return run('/accounts/auto-switch', { accountIds }, `${account.label} 已${included ? '加入' : '移出'}自动切换账号池。`) } }) : null,
              active ? h('span', { className: 'dbd-pool-current' }, '当前') : null,
              h('span', { className: 'dbd-account-name' }, account.label),
              h(Button, { className: 'dbd-pool-rename', disabled: !!busy, 'aria-label': '修改名称 ' + account.label, onClick: () => { if (!busyRef.current && !modalRef.current) setModal({ type: 'account', account }) } }, '修改名称')),
            h('details', { className: 'dbd-pool-credits', 'aria-label': account.label + '的积分明细', onKeyDown: event => { if (event.key === 'Escape') event.currentTarget.open = false } },
              h('summary', { title: '展开积分明细', 'data-low': lowCredit(accountQuota?.available, state.creditWarning) }, h('span', null, lowCredit(accountQuota?.available, state.creditWarning) ? '余额低' : '积分'), h('strong', null, Number.isFinite(accountQuota?.available) ? formatCredits(accountQuota.available) : active && quotaLoading ? '读取中' : '—'), h('span', { className: 'dbd-pool-plan' }, accountQuota?.planName || '工作模式'), accountQuotaError ? h(Icon, { name: 'info', size: 12, className: 'dbd-quota-error', title: '积分刷新失败 · ' + accountQuotaError }) : null, h(Icon, { name: 'chevron', size: 11 })),
              h('div', { className: 'dbd-pool-credit-breakdown' }, h('h3', null, '工作积分明细'),
                h('div', { className: 'dbd-quota-windows' }, (accountQuota?.windows || []).map((window, index) => h('div', { className: 'dbd-quota-window', key: index }, window.name,
                  h('strong', null, Number.isFinite(window.remaining) ? '剩余 ' + formatCredits(window.remaining) + (Number.isFinite(window.total) ? ' / ' + formatCredits(window.total) : '') + ' ' + (window.unit || '积分') : Number.isFinite(window.used) ? '已用 ' + formatCredits(window.used) + (Number.isFinite(window.total) ? ' / ' + formatCredits(window.total) : '') + ' ' + (window.unit || '积分') : '暂未获取数值'),
                  window.resetAt ? h('span', null, prettyTime(window.resetAt) + ' 重置 · ' + resetLabel(window.resetAt)) : null))),
                accountQuotaError ? h('p', { className: 'dbd-description dbd-quota-error', role: 'status' }, '积分刷新失败 · ' + accountQuotaError) : null,
                h('p', { className: 'dbd-description' }, accountQuota?.updatedAt ? '缓存 · 更新于 ' + prettyTime(accountQuota.updatedAt) : Number.isFinite(accountQuota?.available) ? '缓存 · 未记录更新时间' : quotaHint))),
            h('div', { className: 'dbd-pool-probe' },
              h('span', { className: 'dbd-health', title: requestBlocked ? requestState.message : health.message || '' }, h('span', { className: 'dbd-dot ' + (requestBlocked ? 'dbd-dot-bad' : health.state === 'available' ? 'dbd-dot-good' : health.state === 'unknown' ? '' : 'dbd-dot-bad') }), requestBlocked ? requestState.state === 'paused' ? '请求已暂停' : '请求冷却中' : healthNames[health.state] || '尚未检查'),
              h('span', null, health.checkedAt ? prettyTime(health.checkedAt) : '未检查'),
              h('span', { className: 'dbd-mono dbd-pool-session' }, account.sessionHint || '登录会话已保存')),
            state.checkinEnabled === true ? AccountCheckinStatus({ account, checkin, checking, queryFailed, checkHint: state.accountSwitchSupported === false ? (active ? '点击「检查当前账号」查询今日签到状态' : '请先切换到此账号，再点击「检查当前账号」查询今日签到状态') : undefined, plan: state.checkinPlans?.[account.id], busy: checkingInId && checkingInId !== account.id ? 'other' : busy, login, run }) : null,
            requestBlocked ? h('div', { className: 'dbd-notice dbd-notice-warning', role: 'status', 'aria-label': account.label + '的请求状态', style: { gridColumn: '1 / -1', minWidth: 0, overflowWrap: 'anywhere' } }, h(Icon, { name: 'info', size: 15 }), h('div', { className: 'dbd-login-hint' },
              h('p', null, requestState.message),
              requestState.state === 'cooldown' && requestState.retryAt ? h('p', null, '预计可重试时间：' + prettyTime(requestState.retryAt) + '。到期后请手动重试。') : null,
              requestState.state === 'paused' ? h('div', { className: 'dbd-actions' }, h(Button, { disabled: !!busy || isLoggingIn(login), busy: busy === '/accounts/verify', 'aria-label': '打开官方验证页面 — ' + account.label, onClick: () => run('/accounts/verify', { id: account.id }) }, '打开官方验证页面')) : null)) : null,
            h('div', { className: 'dbd-actions dbd-pool-actions' },
              h(Button, { disabled: !!busy || (syncDesktop ? isLoggingIn(login) : active), busy: switchingId === account.id, 'aria-busy': switchingId === account.id,
                'aria-label': syncDesktop ? switchLabel(account, active) : '切换至 ' + account.label,
                onClick: () => run('/accounts/activate', switchRequest(account.id, syncDesktop), syncDesktop ? switchSuccess(account) : '当前工作账号已切换，后续请求使用新账号。') },
                switchingId === account.id ? '同步中…' : syncDesktop ? active ? '同步到豆包' : '一起切换' : '切换'),
              h(Button, { className: 'dbd-btn-danger', disabled: !!busy, 'aria-label': '移除账号 ' + account.label, onClick: () => { if (window.confirm('移除「' + account.label + '」及其本机登录会话？不会注销你的豆包账号。')) void run('/accounts/remove', { id: account.id }, '本机账号与登录会话已移除。') } }, '移除')))
        })) : h(Empty, { icon: 'accounts', title: '添加你的第一个豆包账号', text: '使用独立的 Chrome 或 Edge 窗口登录，连接后即可同步工作模型目录并查看额度。' }),
        h('div', { className: 'dbd-account-tools' },
          h('div', { className: 'dbd-actions' },
            h(Button, { variant: 'primary', icon: 'plus', disabled: !!busy || isLoggingIn(login), busy: busy === '/login/start', onClick: startLogin }, '添加账号'),
            h(Button, { disabled: !!busy || isLoggingIn(login), busy: busy === '/accounts/import-file', 'aria-busy': busy === '/accounts/import-file', onClick: () => { if (!busyRef.current && !modalRef.current && !isLoggingIn(login)) accountImportInput.current?.click() } }, '导入'),
            h(Button, { disabled: !!busy || !state.accounts.length, busy: busy === '/accounts/export' && !exportingAccountId, onClick: () => exportAccounts() }, '导出全部')),
          h('span', { className: 'dbd-account-tools-note' }, h(Icon, { name: 'shield', size: 12 }), '会话仅保存在本机')),
        exportFallback && state.accounts.length ? h('div', { className: 'dbd-form', role: 'group', 'aria-label': '逐个导出账号' },
          h('p', { className: 'dbd-description' }, '全部备份超过文件上限，请选择账号逐个导出；每个文件均可单独导入。'),
          h('select', { 'aria-label': '选择导出账号', disabled: !!busy, value: state.accounts.some(account => account.id === exportSelection) ? exportSelection : state.accounts[0].id, onChange: event => setExportSelection(event.target.value) }, state.accounts.map(account => h('option', { key: account.id, value: account.id }, account.label))),
          h('div', { className: 'dbd-actions' }, h(Button, { disabled: !!busy, onClick: () => exportAccounts(state.accounts.find(account => account.id === exportSelection) || state.accounts[0]) }, '导出所选账号'), h(Button, { disabled: !!busy, onClick: () => setExportFallback(false) }, '收起逐个导出'))) : null,
        isLoggingIn(login) || login.state === 'error' || login.state === 'cancelled' ? h('div', { className: `dbd-notice dbd-login-status ${login.state === 'error' ? 'dbd-notice-warning' : ''}`, role: 'status' }, h(Icon, { name: isLoggingIn(login) && !login.awaitingConfirmation ? 'refresh' : 'info', size: 17, className: isLoggingIn(login) && !login.awaitingConfirmation ? 'dbd-spinning' : '' }), h('div', { className: 'dbd-login-hint' },
          h('strong', null, login.verification ? isLoggingIn(login) ? '核对账号并完成官方验证' : login.state === 'cancelled' ? '账号验证已取消' : '账号验证未完成' : isLoggingIn(login) ? '在浏览器中完成豆包登录' : login.state === 'cancelled' ? '登录已取消' : '登录未完成'),
          h('p', null, login.message || '请在独立窗口扫码或使用手机号登录。'),
          isLoggingIn(login) ? h('p', null, login.verification ? '先在官方客户端确认上一笔生成已结束，再在打开的独立页面完成实际出现的验证，最后点击「已完成核对，重新验证」。打开或取消页面不会解除暂停；同一账号核验并保存成功后才恢复。' : '登录后切到「工作」模式；如提示缺少工作请求信息，请在该窗口手动发送一条消息。') : null,
          login.verification && isLoggingIn(login) ? h('div', { className: 'dbd-actions' }, h(Button, { disabled: !!busy || login.awaitingConfirmation !== true, busy: busy === '/login/confirm', onClick: () => run('/login/confirm', {}) }, '已完成核对，重新验证')) : null),
          isLoggingIn(login) ? h(Button, { disabled: !!busy, onClick: () => run('/login/cancel', {}, login.verification ? '账号验证已取消，本地暂停保持不变。' : '登录已取消。') }, login.verification ? '取消验证' : '取消登录') : login.verification ? null : h(Button, { disabled: !!busy, onClick: startLogin }, '重新登录')) : null,
        h('div', { className: 'dbd-footnote' }, h(Icon, { name: 'info', size: 13 }), h('span', null, (state.accountSwitchSupported === false ? '打开设置时，自动检查仅查询当前账号的登录、额度和今日签到状态。' : '添加账号后自动检查登录、额度和今日签到状态。') + '自动登录检查按账号每 24 小时最多一次；签到状态按北京时间每日更新，也可随时手动检查。点击积分可查看套餐明细。检查账号不会领取签到奖励或发送模型对话；模型测试会发送实际请求，可能消耗工作额度。账号备份含明文登录凭据，请妥善保管。')))
      const workTimeoutPanel = () => {
        const saved = state.workTimeouts
        if (!saved) return null
        const changes = Object.fromEntries(Object.entries(timeoutDraft).map(([key, edit]) => [key, Number(edit.value)]))
        const payload = { ...saved, ...changes }
        const conflicts = WORK_TIMEOUT_FIELDS.filter(({ key }) => timeoutDraft[key] && timeoutDraft[key].base !== saved[key])
        const changed = Object.keys(changes).length > 0
        const defaults = WORK_TIMEOUT_FIELDS.every(({ key, initial }) => payload[key] === initial)
        const error = workTimeoutError(payload)
        const changeDraft = (next) => {
          setTimeoutDraft(next)
          setFlash(previous => previous?.path === '/work-timeouts' ? null : previous)
        }
        const edit = (key, value) => changeDraft(previous => updateTimeoutDraft(previous, saved, { [key]: value }))
        const resolve = (keepLocal) => {
          const draft = { ...timeoutDraft }
          for (const { key } of conflicts) {
            if (keepLocal) draft[key] = { ...draft[key], base: saved[key] }
            else delete draft[key]
          }
          changeDraft(draft)
        }
        const canSave = changed && !error && !conflicts.length
        const save = () => {
          if (!canSave) return
          return run('/work-timeouts', { expected: saved, changes }, '生成超时设置已保存，对所有模型的新请求生效。')
        }
        return h('details', { className: 'dbd-activity-details dbd-work-timeouts', style: { marginBottom: 10 } },
          h('summary', null, h(Icon, { name: 'chevron', size: 12 }), '生成超时', h('span', { style: { color: 'var(--dbd-muted)' } }, changed ? '· 有未保存的修改' : `· 单次最长 ${saved.totalMinutes} 分钟`)),
          h('div', { className: 'dbd-activity-detail-panel' },
            h('div', { className: 'dbd-actions' }, WORK_TIMEOUT_FIELDS.map(({ key, label, max }) =>
              h('label', { key, className: 'dbd-field', style: { flex: '1 1 132px', minWidth: 0 } }, label,
                h('input', { type: 'number', min: 1, max, step: 1, required: true, 'aria-label': label, value: timeoutDraft[key]?.value ?? saved[key], disabled: !!busy, onChange: e => edit(key, e.target.value) })))),
            h('p', { className: 'dbd-description' }, '所有模型共用，保存后对新请求生效。收到新的思考内容、正文或图片时，空闲计时重新开始。单次总时限保持不变。'),
            error ? h('p', { role: 'alert', style: { color: 'var(--dbd-error)' } }, error) : null,
            conflicts.length ? h('div', { className: 'dbd-actions' },
              h('span', { role: 'alert' }, '其他页面已更新', conflicts.map(({ key, label }) => label + '为 ' + saved[key]).join('、'), '。请选择这些字段要使用的值。'),
              h(Button, { disabled: !!busy, onClick: () => resolve(false) }, '采用最新值'),
              h(Button, { disabled: !!busy, onClick: () => resolve(true) }, '保留本地值')) : null,
            h('div', { className: 'dbd-actions', style: { marginTop: 10, justifyContent: 'flex-end' } },
              h(Button, { disabled: !!busy || defaults, onClick: () => changeDraft(updateTimeoutDraft({}, saved, DEFAULT_WORK_TIMEOUTS)) }, '恢复默认值'),
              h(Button, { variant: 'primary', disabled: !!busy || !canSave, busy: busy === '/work-timeouts', onClick: save }, '保存超时设置'))))
      }
      const modelsPanel = () => {
        if (state.modelStatePending) return h(Empty, { icon: 'models', title: '需要重新读取模型配置', text: '账号选择已变更，尚未读取到对应的模型配置。', action: h(Button, { disabled: !!busy, onClick: () => initialLoad() }, '重新读取') })
        const rates = [...new Set(models.map(m => modelCreditCost(m)?.value).filter(Number.isFinite))].sort((a,b) => a-b)
        const filtered = models.filter(model => {
          if (modelFilter === 'enabled' && !model.enabled) return false
          if (capabilityFilter !== 'all' && !model[capabilityFilter]) return false
          if (priceFilter !== 'all' && String(modelCreditCost(model)?.value ?? 'unknown') !== priceFilter) return false
          return [model.name, model.displayName, model.id, model.modelItemKey].join(' ').toLowerCase().includes(search.trim().toLowerCase())
        })
        const filteredText = filtered.filter(m => m.enabled && m.id !== 'image-gen')
        const setFiltered = enabled => {
          if (busyRef.current) return
          const ids = new Set(filtered.map(m => m.id))
          beginModelEdit()
          setModels(list => list.map(m => ids.has(m.id) ? { ...m, enabled } : m))
          setModelTestResults(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.has(id))))
        }
        const subscriptionModels = filtered.filter(requiresSubscription)
        const enabledModels = models.filter((model) => model.enabled)
        const batchModels = enabledModels.filter((model) => model.id !== 'image-gen')
        const savedModels = new Map(state.models.map((model) => [model.id, model]))
        const hasAccount = state.accounts.some((account) => account.id === state.activeAccountId)
        const activeAccount = state.accounts.find((account) => account.id === state.activeAccountId)
        return h(React.Fragment, null,
          h('div', { className: 'dbd-section-head' }, h('div', null, h('h2', null, '工作模型'), h('p', { className: 'dbd-description' }, `已启用 ${enabledModels.length} / ${models.length} 个 · 保存后更新 Harness 模型列表`), profileKey(state) ? h('p', { className: 'dbd-model-profile', role: 'status' }, '按账号保存 · ', activeAccount?.label || '当前账号') : state.autoSwitch === true ? h('p', { className: 'dbd-model-profile' }, '账号池共用默认配置') : null), h('div', { className: 'dbd-actions' }, h(Button, { className: 'dbd-model-batch-action', icon: 'check', disabled: (!!busy && !modelTestRun?.batch) || dirty || !batchModels.length || !hasAccount || modelTestStopRequested, busy: !!modelTestRun?.batch, title: modelTestRun?.batch ? '当前请求完成后停止后续模型测试' : dirty ? '请先保存模型配置再测试' : !hasAccount ? '请先登录并选择账号' : !batchModels.length ? '没有可批量测试的文本模型，生图需单独试生成' : `依次发送 ${batchModels.length} 个实际文本请求，可能消耗工作额度`, onClick: () => { if (modelTestRun?.batch) { modelTestStopRequestedRef.current = true; setModelTestStopRequested(true); return } void testModels(batchModels, true, 'text') } }, modelTestRun?.batch ? modelTestStopRequested ? '当前项完成后停止' : `停止后续测试 ${modelTestRun.completed}/${modelTestRun.total}` : `测试 ${batchModels.length} 个文本模型`), h(Button, { icon: 'refresh', disabled: !!busy || !state.accounts.length, busy: busy === '/models/discover', onClick: discover }, '同步在线目录'),)),
          h('p', { className: 'dbd-model-batch-note' }, modelTestRun?.batch ? '正在按列表顺序逐一发送文本请求。停止会等当前请求结束，不再发送下一项。' : '模型测试会发送真实工作请求，可能消耗额度。批量测试只测文本连通性，不包含生图；生图与图片输入均由你单独触发。'),
          workTimeoutPanel(),
          h('div', { className: 'dbd-toolbar' },
            h('div', { className: 'dbd-search' }, h(Icon, { name: 'search', size: 15 }), h('input', { type: 'search', 'aria-label': '搜索模型名称', placeholder: '搜索模型名称…', value: search, onChange: (e) => setSearch(e.target.value) })),
            h('div', { className: 'dbd-actions dbd-model-filters' },
              models.some(model => model.reasoning || model.images) ? h('label', { className: 'dbd-filter-switch-label' }, '预设与专项测试', h('button', { type: 'button', role: 'switch', className: 'dbd-filter-switch', 'aria-label': '预设与专项测试', 'aria-checked': showModelExtras, onClick: () => setShowModelExtras(value => !value) })) : null,
              h('label', { className: 'dbd-filter-switch-label' }, '仅显示已启用', h('button', { type: 'button', role: 'switch', className: 'dbd-filter-switch', 'aria-label': '仅显示已启用模型', 'aria-checked': modelFilter === 'enabled', onClick: () => setModelFilter(modelFilter === 'enabled' ? 'all' : 'enabled') })))),
          models.length ? h('div', { className: 'dbd-options dbd-model-bulk' },
            h('select', { value: capabilityFilter, 'aria-label': '按能力筛选', onChange: e => setCapabilityFilter(e.target.value) },
              Object.entries({ all: '全部能力', images: '图片已开启', reasoning: '支持推理', tools: '工具已开启', pinned: '已置顶' }).map(([value,label]) => h('option', { key: value, value }, label))),
            h('select', { value: priceFilter, 'aria-label': '按积分倍率筛选', onChange: e => setPriceFilter(e.target.value) },
              h('option', { value: 'all' }, '全部倍率'), rates.map(rate => h('option', { key: rate, value: String(rate) }, rate + '×')), h('option', { value: 'unknown' }, '未标倍率')),
            h('span', null, '匹配 ' + filtered.length + ' 个'),
            h('div', { className: 'dbd-options dbd-bulk-actions' },
            h(Button, { disabled: !!busy || !filtered.some(m => !m.enabled), onClick: () => setFiltered(true) }, '启用匹配项'),
            h(Button, { disabled: !!busy || !filtered.some(m => m.enabled), onClick: () => setFiltered(false) }, '停用匹配项'),
            filtered.length < models.length ? h(Button, { disabled: !!busy || dirty || !hasAccount || !filteredText.length, title: '只测试匹配且已启用的文本模型，会消耗额度', onClick: () => testModels(filteredText, true, 'text') }, '测试匹配项（' + filteredText.length + '）') : null)) : null,
          h('p', { className: 'dbd-description' }, '上下文与输出数值为插件的请求预算，实际限制以豆包服务为准。工具调用需在 Harness 任务中验证。'),
          subscriptionModels.length ? h('p', { className: 'dbd-model-subscription', id: 'dbd-model-subscription' },
            subscriptionModels.map(model => model.name).join('、'), ' 为订阅专享模型。请确认账号已订阅后再启用，目录可见或有积分余额不代表已取得订阅资格。') : null,
          models.length ? filtered.length ? h('div', { className: 'dbd-model-list' }, filtered.map((model, index) => {
            const before = filtered[index - 1], after = filtered[index + 1]
            const expanded = advancedModel === model.id
            const levels = model.reasoningLevels || []
            const savedModel = savedModels.get(model.id)
            const changed = JSON.stringify(model) !== JSON.stringify(savedModel)
            const testResult = Object.hasOwn(modelTestResults, model.id) ? modelTestResults[model.id] : undefined
            const contexts = [...new Set([81920, 102400, 128000, 256000, 512000, MAX_CONTEXT_WINDOW, Number(model.contextWindow)])].filter((value) => Number.isInteger(value) && value >= MIN_CONTEXT_WINDOW && value <= MAX_CONTEXT_WINDOW).sort((a, b) => a - b)
            const defaultCapability = model.id === 'image-gen' ? 'image-generation' : 'text'
            const testDisabled = !!busy || changed || !hasAccount
            const testTitle = model.id === 'image-gen' ? '发送一次真实图片生成请求，可能消耗工作额度；只在你点击时执行' : changed ? '请先保存该模型配置再测试' : !hasAccount ? '请先登录并选择账号' : `发送一次文本请求测试「${model.name}」，可能消耗工作额度`
            const showPresets = showModelExtras && model.reasoning && levels.length > 0
            const showSpecialTests = showModelExtras && (model.images || model.reasoning) && !changed && hasAccount
            return h('article', { className: 'dbd-model', 'data-enabled': model.enabled, key: model.id,
              onDragOver: e => { if (dragModel.current) e.preventDefault() },
              onDrop: e => { if (dragModel.current) { e.preventDefault(); moveModel(dragModel.current, model.id) } } },
              h('div', { className: 'dbd-model-heading' },
                h('div', { className: 'dbd-model-name' },
                  h('input', { type: 'checkbox', id: `dbd-model-check-${model.id}`, className: 'dbd-model-check', 'aria-label': `启用 ${model.name}`, 'aria-describedby': requiresSubscription(model) ? 'dbd-model-subscription' : undefined, checked: model.enabled, disabled: !!busy, onChange: (e) => editModel(model.id, 'enabled', e.target.checked) }),
                  h('label', { className: 'dbd-model-title', htmlFor: `dbd-model-check-${model.id}` }, h('strong', { title: model.name }, (model.pinned ? '★ ' : '') + (model.displayName || model.name))),
                  modelBadges(model).map((tag) => h('span', { className: 'dbd-badge dbd-model-badge', 'data-promo': tag.promo, key: tag.text }, tag.text))),
                h('div', { className: 'dbd-model-controls' },
                  model.id === 'image-gen'
                    ? h('span', { className: 'dbd-model-flag', 'data-checked': true, title: '此入口通过 Seedream 生图，暂未接入图片输入', 'aria-label': `生图输出 — ${model.name}` }, '生图输出')
                    : h('label', { className: 'dbd-model-flag', 'data-checked': model.images, title: '能力未知时默认关闭。仅在确认该模型支持图片输入后开启，再单独测试' }, h('input', { type: 'checkbox', checked: model.images, disabled: !!busy || !model.enabled, 'aria-label': `图片输入 — ${model.name}`, onChange: (e) => editModel(model.id, 'images', e.target.checked) }), '图片'),
                  h('label', { className: 'dbd-model-flag', 'data-checked': model.reasoning && model.thinking !== 'disabled', title: model.reasoning ? '仅在模型目录明确支持时可开启；实际效果由豆包服务决定' : '当前目录未标记该模型支持思考' }, h('input', { type: 'checkbox', checked: model.reasoning && model.thinking !== 'disabled', disabled: !!busy || !model.reasoning, 'aria-label': `开启思考 — ${model.name}`, onChange: (e) => editModel(model.id, 'thinking', e.target.checked ? 'enabled' : 'disabled') }), '开启思考'))),
              h('div', { className: 'dbd-model-meta' },
                h('span', null, `上下文预算 ${formatModelTokens(model.contextWindow)}`),
                h('span', null, `默认输出 ${formatModelTokens(model.maxTokens)}`),
                model.reasoning && levels.length ? h('label', { className: 'dbd-model-option' }, h('span', null, '默认推理强度'), h('select', { className: 'dbd-model-select', 'aria-label': `默认推理强度 — ${model.name}`, value: model.defaultReasoningEffort || '', disabled: !!busy || model.thinking === 'disabled', onChange: (e) => editModel(model.id, 'defaultReasoningEffort', e.target.value || undefined) }, h('option', { value: '' }, `默认（${levels.at(-1).name}）`), levels.map((level) => h('option', { key: level.id, value: level.id }, level.name)))) : null),
              h('div', { className: 'dbd-model-tools' },
                h('label', { className: 'dbd-model-option' }, h('span', null, '上下文长度'), h('select', { className: 'dbd-model-select', 'aria-label': `上下文长度 — ${model.name}`, value: model.contextWindow, disabled: !!busy, onChange: (e) => editModel(model.id, 'contextWindow', Number(e.target.value)) }, contexts.map((value) => h('option', { key: value, value }, value === 128000 ? `默认（${formatModelTokens(value)}）` : formatModelTokens(value))))),
                h(Button, { className: 'dbd-more', 'aria-expanded': expanded, 'aria-label': '高级设置 — ' + model.name, onClick: () => setAdvancedModel(expanded ? null : model.id) }, expanded ? '收起' : '高级'),
                h(Button, { className: 'dbd-model-test-button', 'aria-label': `测试模型 — ${model.name}`, 'aria-busy': testResult?.state === 'testing', disabled: testDisabled, busy: testResult?.state === 'testing', title: testTitle, onClick: () => void testModels([model], false, defaultCapability) }, testResult?.state === 'testing' ? '测试中…' : defaultCapability === 'image-generation' ? '试生成图片' : '测试模型')),
              expanded ? h('div', { className: 'dbd-options dbd-advanced' },
                h('label', null, '显示名称', h('input', { type: 'text', 'aria-label': '显示名称 — ' + model.name, placeholder: model.name, maxLength: 60, disabled: !!busy, value: model.displayName || '', onChange: e => editModel(model.id, 'displayName', e.target.value || undefined) })),
                h('label', null, '默认输出', h('input', { type: 'number', min: 1, max: 8192, 'aria-label': '默认输出 — ' + model.name, value: model.maxTokens, disabled: !!busy, onChange: e => editModel(model.id, 'maxTokens', e.target.value) })),
                model.id !== 'image-gen' ? h('label', null, h('input', { type: 'checkbox', 'aria-label': '工具调用 — ' + model.name, checked: !!model.tools, disabled: !!busy, onChange: e => editModel(model.id, 'tools', e.target.checked) }), '工具调用（含内置生图）') : null,
                h('div', { className: 'dbd-options' },
                  h('span', { className: 'dbd-grip', draggable: !busy, title: '拖到同组模型上排序', onDragStart: e => { dragModel.current = model.id; e.dataTransfer.setData('text/plain', model.name); e.dataTransfer.effectAllowed = 'move' }, onDragEnd: () => { dragModel.current = null } }, '⠿ 拖动排序'),
                  h(Button, { disabled: !!busy, 'aria-pressed': !!model.pinned, onClick: () => moveModel(model.id, null, !model.pinned) }, model.pinned ? '取消置顶' : '置顶'),
                  h(Button, { disabled: !!busy || !before || !!before.pinned !== !!model.pinned, onClick: () => moveModel(model.id, before.id) }, '上移'),
                  h(Button, { disabled: !!busy || !after || !!after.pinned !== !!model.pinned, onClick: () => moveModel(model.id, after.id) }, '下移'))) : null,
              testResult ? h('div', { className: 'dbd-model-test-result', role: 'status', 'aria-label': `测试结果 — ${model.name}`, 'data-state': testResult.state },
                h('span', null, testResult.state === 'waiting' ? '等待测试…' : testResult.state === 'testing' ? '正在测试…' : testResult.state === 'not-tested' ? '未测试（已停止后续测试）' : testResult.state === 'success' ? `${testResult.capability === 'text' ? '测试通过' : testResultLabel(testResult)}${Number.isFinite(testResult.latencyMs) ? ` · ${testResult.latencyMs} ms` : ''}` : `测试失败：${testResult.error}`),
                testResult.state === 'error' ? h(Button, { className: 'dbd-model-retest', disabled: testDisabled, onClick: () => void testModels([model], false, testResult.capability || defaultCapability) }, '重测') : null,
                testResult.images?.map((image, index) => h('a', { className: 'dbd-model-test-image', href: image.url, target: '_blank', rel: 'noreferrer', key: image.url, 'aria-label': `查看生成图片 ${index + 1}` }, h('img', { src: image.url, alt: `${model.name} 生图测试结果 ${index + 1}`, loading: 'lazy', referrerPolicy: 'no-referrer' })))) : null,
              changed ? h('p', { className: 'dbd-model-config-note' }, '修改后请先保存，再测试该模型。') : null,
              model.id === 'image-gen' ? h('p', { className: 'dbd-description dbd-model-capability-note' }, '此入口通过 Seedream 生图。每次点击会真实生成图片，可能消耗工作额度，不会随批量测试自动触发。') : null,
              showPresets || showSpecialTests ? h('div', { className: 'dbd-model-extras' },
                showPresets ? h('div', { className: 'dbd-model-presets', 'aria-label': `模型推理预设 — ${model.name}` },
                  h('span', null, '推理预设'), ...[['daily', '日常'], ['low', '低消耗'], ['deep', '深度推理']].map(([preset, label]) =>
                    h(Button, { key: preset, className: 'dbd-model-preset', disabled: !!busy, title: `${label}预设会开启思考并设置推理档位，图片输入保持不变`, onClick: () => applyModelPreset(model, preset) }, label))) : null,
                showSpecialTests ? h('div', { className: 'dbd-model-special-tests' },
                  model.images ? h(Button, { className: 'dbd-model-special-test', disabled: testDisabled, title: '发送真实图片与识别问题，上传本插件提供的红色样例图，可能消耗工作额度', onClick: () => void testModels([model], false, 'image-input') }, '测试图片输入') : null,
                  model.reasoning ? h(Button, { className: 'dbd-model-special-test', disabled: testDisabled, title: '显式开启最高可用思考档位并发送真实工作请求，可能消耗工作额度', onClick: () => void testModels([model], false, 'reasoning') }, '测试思考') : null) : null) : null)
          })) : h(Empty, { icon: 'search', title: '没有符合条件的模型', text: '换个关键词，或清除筛选。', action: h(Button, { onClick: () => { setSearch(''); setModelFilter('all'); setCapabilityFilter('all'); setPriceFilter('all') } }, '清除筛选') }) : h(Empty, { icon: 'models', title: '同步你的工作模型目录', text: '登录豆包后读取工作模式的模型菜单。查看当前账号可见的模型，并勾选需要在 Harness 中使用的模型。', action: h(Button, { icon: 'refresh', variant: 'primary', disabled: !!busy || !state.accounts.length, onClick: discover }, '同步在线目录') }),
          h('p', { className: 'dbd-footnote' }, '模型列表来自豆包「工作」菜单，目录可见不代表一定有调用权限。文本测试只验证一次实际文本请求；图片输入测试会发送红色样例图并核对识别结果；思考测试会显式开启当前模型最高可用档位。生图需单独点击，且必须收到可用图片才算通过。实际测试可能消耗工作额度。'),
          modelConflict ? h('div', { className: 'dbd-model-conflict', role: 'alert' }, h('strong', null, '配置已在其他页面或模型目录中更新'), h('p', null, '下面列出本地草稿与最新配置的差异。你可以保留自己的改动并合并到最新版本，再核对后保存。'), h('ul', null, modelConflict.differences.map((difference, index) => h('li', { key: index }, difference))), h(Button, { className: 'dbd-model-rebase', disabled: !!busy, onClick: rebaseModelDraft }, '把本地改动合并到最新配置')) : null,
          h('div', { className: 'dbd-savebar' }, h('span', { className: 'dbd-savebar-text', role: 'status', 'aria-label': '模型保存状态', 'aria-live': 'polite', 'aria-atomic': true, 'data-dirty': dirty, 'data-state': modelSaveStatus?.state || 'idle' }, modelSaveStatus ? h(Icon, { name: modelSaveStatus.state === 'success' ? 'check' : modelSaveStatus.state === 'saving' ? 'refresh' : 'info', size: 14, className: modelSaveStatus.state === 'saving' ? 'dbd-spinning' : '' }) : null, h('span', null, modelSaveStatus?.text || (dirty ? '● 有尚未保存的修改' : ''))), h('div', { className: 'dbd-actions' }, h(Button, { disabled: !!busy || !dirty, onClick: () => { modelDraftRevision.current = Number.isSafeInteger(state.modelRevision) && state.modelRevision >= 0 ? state.modelRevision : 0; modelDraftDirty.current = false; setModels(state.models.map((model) => ({ ...model }))); setModelConflict(null); setModelSaveStatus(null); setFlash({ text: '未保存的模型修改已放弃。', error: false }) } }, '放弃修改'), h(Button, { variant: 'primary', icon: 'check', className: !dirty && ['success', 'warning'].includes(modelSaveStatus?.state) ? 'dbd-btn-saved' : '', disabled: !!busy || !dirty, busy: busy === '/models/save', 'aria-busy': busy === '/models/save', onClick: saveModels }, busy === '/models/save' ? '保存中…' : !dirty && ['success', 'warning'].includes(modelSaveStatus?.state) ? '已保存' : '保存模型配置'))))
      }
      const activitiesPanel = () => {
        const outcomeNames = { success: '已完成', error: '失败', partial: '部分完成', info: '已记录', already: '当日已签', unavailable: '无可领取活动' }
        const categoryOf = (record) => record.category || ({ models: 'model', checkin: 'checkin', account: 'account', quota: 'quota', connection: 'connection' }[String(record.action || '').split('.')[0]] || 'account')
        const activities = (Array.isArray(state.activities) ? state.activities : []).filter((record) => record && typeof record === 'object').map((record) => ({ ...record, items: Array.isArray(record.items) ? record.items.filter((item) => item && typeof item === 'object') : [] }))
        const outcomeOf = (record) => {
          const outcome = ['success', 'error', 'partial', 'info'].includes(record.outcome) ? record.outcome : record.status === 'error' ? 'error' : 'success'
          if (['error', 'partial'].includes(outcome)) return outcome
          if (record.status === 'error') return 'error'
          const failed = (record.items || []).filter((item) => item.outcome === 'error').length
          return failed ? failed === record.items.length ? 'error' : 'partial' : outcome
        }
        const records = activities.filter((record) => !activityOnlyErrors || ['error', 'partial'].includes(outcomeOf(record))).map((record) => ({ record, items: record.items }))
        const validDate = (value) => { if (!['string', 'number'].includes(typeof value) || value === '') return null; const date = new Date(value); return Number.isFinite(date.getTime()) ? date : null }
        const dayKey = (value) => { const date = validDate(value); return date ? beijingDayFormatter.format(date) : 'unknown' }
        const formatTime = (value, full = false) => { const date = validDate(value); return !date ? '未记录' : full ? beijingFullTimeFormatter.format(date) + ' · 北京时间' : beijingTimeFormatter.format(date) }
        const today = dayKey(Date.now()), yesterday = dayKey(Date.now() - 86400000)
        const groups = []
        const groupsByKey = new Map()
        for (const entry of records) {
          const key = dayKey(entry.record.time)
          let group = groupsByKey.get(key)
          if (!group) { group = { key, label: key === today ? '今天' : key === yesterday ? '昨天' : key === 'unknown' ? '时间未记录' : key, entries: [] }; groupsByKey.set(key, group); groups.push(group) }
          group.entries.push(entry)
        }
        const errorCount = activities.filter((record) => ['error', 'partial'].includes(outcomeOf(record))).length
        const openModelSettings = () => { setTab('models'); setFlash(null) }
        const copyRecord = async (record) => {
          const pick = (value, keys) => Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]))
          const content = pick(record, ['id', 'time', 'action', 'status', 'category', 'title', 'detail', 'outcome', 'source', 'accountId', 'accountLabel', 'modelName', 'durationMs', 'reward', 'repeatCount', 'errorCode', 'suggestion', 'fromId', 'toId', 'fromLabel', 'toLabel', 'switchReason', 'requestResult'])
          if (record.items.length) content.items = record.items.map((item) => pick(item, ['id', 'accountId', 'accountLabel', 'outcome', 'detail', 'reward', 'errorCode', 'suggestion']))
          const text = JSON.stringify(content, null, 2)
          try { if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) throw new Error('clipboard unavailable'); await navigator.clipboard.writeText(text); if (mounted.current) setActivityCopy({ id: record.id, ok: true, text: '' }) }
          catch { if (mounted.current) setActivityCopy({ id: record.id, ok: false, text }) }
        }
        const detailLine = (label, value) => value ? h('div', { className: 'dbd-activity-detail-line', key: label }, h('span', null, label), h('span', null, value)) : null
        const renderEvent = ({ record, items }) => {
          const outcome = outcomeOf(record), category = categoryOf(record), isBatch = record.items.length > 0, isCheckinBatch = isBatch && category === 'checkin'
          const hasSwitch = record.action === 'account.autoswitch' && (record.fromLabel || record.toLabel)
          const isIssue = ['error', 'partial'].includes(outcome)
          const isCompact = !isIssue && ['success', 'info', 'already', 'unavailable'].includes(outcome) && !(record.items || []).some((item) => item.outcome === 'error')
          const time = h('time', { className: 'dbd-activity-time', dateTime: validDate(record.time)?.toISOString(), title: formatTime(record.time, true) }, formatTime(record.time))
          const icon = isIssue ? 'info' : hasSwitch ? 'refresh' : 'check'
          if (isCompact) {
            const context = []
            let status = record.action === 'checkin.unavailable' ? '无可领取活动' : outcomeNames[outcome] || '已记录'
            if (isBatch) {
              context.push(items.length === 1 ? items[0].accountLabel || record.accountLabel || '1 个账号' : record.items.length + ' 个账号')
              if (isCheckinBatch) {
                if (items.every((item) => item.outcome === 'already')) status = '当日已签'
                else if (items.every((item) => item.outcome === 'unavailable')) status = '无可领取活动'
                const claimed = items.filter((item) => item.outcome === 'success')
                const known = claimed.filter((item) => Number.isFinite(item.reward))
                if (known.length) {
                  const reward = known.reduce((sum, item) => sum + item.reward, 0)
                  if (reward > 0) context.push((known.length === claimed.length ? '+' : '已确认 +') + reward + ' 积分')
                }
                if (claimed.length && items.some((item) => item.outcome === 'already')) context.push(items.filter((item) => item.outcome === 'already').length + ' 个当日已签')
                if (items.some((item) => item.outcome === 'unavailable') && !items.every((item) => item.outcome === 'unavailable')) context.push(items.filter((item) => item.outcome === 'unavailable').length + ' 个无活动')
              }
            } else {
              if (record.accountLabel) context.push(record.accountLabel)
              if (record.modelName) context.push(record.modelName)
              if (outcome === 'success' && Number.isFinite(record.reward) && record.reward > 0) context.push('+' + record.reward + ' 积分')
            }
            return h('article', { className: 'dbd-activity-event', key: record.id, 'data-activity-id': record.id, 'data-compact': true, 'aria-label': (record.title || actionNames[record.action] || record.action) + '，' + status },
              h('span', { className: 'dbd-activity-icon', 'data-outcome': outcome, role: 'img', 'aria-label': status }, h(Icon, { name: icon, size: 14 })),
              h('div', { className: 'dbd-activity-event-head' }, h('div', { className: 'dbd-activity-compact-title' }, h('strong', { className: 'dbd-activity-event-title' }, record.title || actionNames[record.action] || record.action), status !== '已完成' ? h('span', { className: 'dbd-activity-status' }, status) : null), context.length ? h('span', { className: 'dbd-activity-compact-context' }, context.join(' · ')) : null, time))
          }
          const failures = (record.items || []).filter((item) => item.outcome === 'error')
          const focusedFailure = items.find((item) => item.outcome === 'error') || failures[0] || record
          const errorCode = focusedFailure.errorCode || record.errorCode
          const actor = focusedFailure.accountLabel || record.accountLabel
          const reason = errorCode === 'SESSION_EXPIRED' ? (category === 'checkin' ? '登录已过期，签到未完成。' : '登录已过期，操作未完成。') : errorCode === 'NETWORK_TIMEOUT' ? (category === 'quota' ? '网络连接超时，额度未更新。' : '网络连接超时，操作未完成。') : focusedFailure.detail || record.detail || '操作未完成，请展开详情检查。'
          const failureReason = (isBatch ? '批次异常 · ' : '') + (actor ? actor + '：' : '') + reason
          const suggestion = errorCode === 'SESSION_EXPIRED' ? (category === 'checkin' ? '重新登录后，再检查签到状态。' : '重新登录后，再执行此操作。') : errorCode === 'NETWORK_TIMEOUT' ? (category === 'quota' ? '检查网络后，可在账号页重新刷新额度。' : '检查网络后，再执行此操作。') : focusedFailure.suggestion || record.suggestion
          const title = isCheckinBatch ? (record.source === 'auto' ? '自动签到' : '一键签到') : isIssue ? actionNames[record.action] || record.title || record.action : record.title || actionNames[record.action] || record.action
          const count = (value) => (record.items || []).filter((item) => item.outcome === value).length
          const batchSummary = isBatch ? ['共 ' + record.items.length + ' 个账号', count('success') ? (isCheckinBatch ? '新增领取 ' : '成功 ') + count('success') : '', count('already') ? '当日已签 ' + count('already') : '', count('unavailable') ? '无活动 ' + count('unavailable') : '', count('error') ? '失败 ' + count('error') : ''].filter(Boolean).join(' · ') : ''
          const target = record.followup || (isIssue ? category === 'model' ? 'model' : 'account' : null)
          const actionLabel = '检查模型配置'
          return h('article', { className: 'dbd-activity-event', key: record.id, 'data-activity-id': record.id, 'data-compact': false, 'aria-label': title },
            h('span', { className: 'dbd-activity-icon', 'data-outcome': outcome }, h(Icon, { name: icon, size: 14 })),
            h('div', { className: 'dbd-activity-body' },
              h('div', { className: 'dbd-activity-event-head' }, h('strong', { className: 'dbd-activity-event-title' }, title), h('span', { className: 'dbd-activity-status', 'data-outcome': outcome }, outcomeNames[outcome] || '已记录')),
              h('p', { className: 'dbd-activity-description', 'data-issue': isIssue }, isIssue ? failureReason : (record.fromLabel || '原账号') + ' → ' + (record.toLabel || '备用账号') + ' · ' + (record.switchReason || '自动选择账号')),
              h('div', { className: 'dbd-activity-meta' },
                batchSummary ? h('span', null, batchSummary) : null,
                record.modelName ? h('span', null, record.modelName) : null,
                record.source ? h('span', null, record.source === 'auto' ? '自动触发' : '手动操作') : null,
                record.repeatCount > 1 ? h('span', null, '已连续发生 ' + record.repeatCount + ' 次') : null),
              isIssue && suggestion ? h('p', { className: 'dbd-activity-next-hint' }, suggestion) : null,
              h('div', { className: 'dbd-activity-side' }, time, target === 'model' ? h(Button, { onClick: openModelSettings }, actionLabel) : null),
              h('details', { className: 'dbd-activity-details' },
                h('summary', null, h(Icon, { name: 'chevron', size: 12 }), isBatch ? '查看 ' + record.items.length + ' 个账号明细' : hasSwitch ? '查看切换经过' : '技术详情'),
                h('div', { className: 'dbd-activity-detail-panel' },
                  isBatch ? items.map((item) => h('div', { className: 'dbd-activity-child', key: item.id || item.accountId || item.accountLabel, 'data-outcome': item.outcome },
                    h('div', { className: 'dbd-activity-child-head' }, h('span', { className: 'dbd-activity-child-name' }, item.accountLabel || '未记录账号'), h('span', { className: 'dbd-activity-status', 'data-outcome': item.outcome === 'already' || item.outcome === 'unavailable' ? 'info' : item.outcome }, outcomeNames[item.outcome] || '已记录')),
                    item.outcome === 'error' ? h(React.Fragment, null, h('p', null, item.detail), item.errorCode ? h('p', { className: 'dbd-activity-suggestion' }, '错误代码：' + item.errorCode) : null, item.suggestion ? h('p', { className: 'dbd-activity-suggestion' }, item.suggestion) : null) : isCheckinBatch && item.outcome === 'success' && Number.isFinite(item.reward) && item.reward > 0 ? h('p', null, '+' + item.reward + ' 积分') : null)) : null,
                  hasSwitch ? h(React.Fragment, null, detailLine('本次请求', (record.fromLabel || '原账号') + ' → ' + (record.toLabel || '备用账号')), detailLine('切换原因', record.switchReason || '未记录'), detailLine('后续结果', record.requestResult || '未记录后续结果'), h('p', { className: 'dbd-activity-history-note' }, '自动选择只影响本次请求，不改变手动选择的当前账号。')) : null,
                  !isBatch && !hasSwitch ? h(React.Fragment, null, detailLine('关联账号', record.accountLabel || '未记录账号'), detailLine('关联模型', record.modelName), detailLine('完整记录', record.detail), detailLine('错误代码', record.errorCode), detailLine('发生次数', record.repeatCount > 1 ? record.repeatCount + ' 次（同类记录已合并）' : null)) : null,
                  detailLine('记录时间', formatTime(record.time, true)),
                  h('div', { className: 'dbd-activity-detail-actions' }, h(Button, { icon: 'copy', onClick: () => copyRecord(record), 'aria-label': '复制活动详情：' + (record.title || actionNames[record.action] || record.action) }, '复制详情'), activityCopy?.id === record.id ? h('span', { className: 'dbd-activity-copy-status', role: 'status' }, activityCopy.ok ? '活动详情已复制' : '请选择下方内容手动复制') : null),
                  activityCopy?.id === record.id && !activityCopy.ok ? h('textarea', { className: 'dbd-activity-copy', readOnly: true, 'aria-label': '可手动复制的活动详情', value: activityCopy.text }) : null))))
        }
        return h(React.Fragment, null,
          h('div', { className: 'dbd-section-head' }, h('div', null,
            h('div', { className: 'dbd-activity-heading' }, h('h2', null, '活动记录'), errorCount ? h('span', { className: 'dbd-activity-alert' }, h(Icon, { name: 'info', size: 12 }), errorCount + ' 条异常') : null),
            h('p', { className: 'dbd-description' }, '查看账号、签到和模型操作的具体结果。仅本机记录，不含登录凭据或对话内容。')),
            h('div', { className: 'dbd-actions' }, h('label', { className: 'dbd-filter-switch-label' }, '仅看异常', h('button', { type: 'button', role: 'switch', className: 'dbd-filter-switch', 'aria-label': '仅看异常', 'aria-checked': activityOnlyErrors, onClick: () => setActivityOnlyErrors((value) => !value) })), h(Button, { icon: 'refresh', disabled: !!busy, onClick: async () => { if (busyRef.current) return; busyRef.current = true; setBusy('refresh'); setFlash(null); try { const next = await readState(); if (next) { applyState(next); setFlash({ text: '活动记录已刷新。', error: false }) } } catch (e) { if (mounted.current) setFlash({ text: e.message, error: true }) } finally { busyRef.current = false; if (mounted.current) setBusy('') } } }, '刷新'), h(Button, { disabled: !!busy || !activities.length, onClick: () => { if (window.confirm('清空本机全部活动记录？此操作无法撤销。')) void run('/activities/clear', {}, '活动记录已清空。') } }, '清空记录'))),
          records.length ? groups.map((group) => h('section', { className: 'dbd-activity-day', key: group.key, 'aria-label': group.label + '的活动记录' }, h('h3', { className: 'dbd-activity-day-title' }, group.label, h('span', null, group.entries.length + ' 条')), h('div', { className: 'dbd-activity-list' }, group.entries.map(renderEvent)))) : h(Empty, { icon: 'activity', title: activityOnlyErrors ? '暂无异常记录' : '这里会记录你的操作', text: activityOnlyErrors ? '当前没有失败或部分完成的操作。' : '账号登录、签到和模型配置完成后会显示在这里。' }))
      }
      const diagnosticsPanel = () => h(React.Fragment, null,
        h('div', { className: 'dbd-section-head' },
          h('div', null,
            h('div', { className: 'dbd-row' },
              h('h2', null, '状态与诊断'),
              h('span', { className: 'dbd-mono dbd-diagnostic-version', title: '插件版本' }, `v${state?.version || '0.12.2'}`)),
            h('p', { className: 'dbd-description' }, '查看本机配置和已记录状态，复制不含登录凭据的诊断信息。')),
          h(Button, { icon: 'copy', disabled: !!busy, busy: busy === 'diagnostics', onClick: copyDiagnostic }, '复制脱敏诊断')),
        h('div', { className: 'dbd-diagnostic-grid' },
          h('div', { className: 'dbd-diagnostic-card' }, h('h3', null, '凭证来源'), h('strong', null, state.accounts.length ? '已保存豆包登录会话' : '尚未添加账号'), h('p', null, `${state.accounts.length} 个本机账号 · 常规状态查询不返回登录凭据`)),
          h('div', { className: 'dbd-diagnostic-card' }, h('h3', null, '模型路由'), h('strong', { className: 'dbd-mono' }, 'doubao'), h('p', null, `${state.models.filter((m) => m.enabled).length} 个已启用工作模型 · Harness 工具桥接`)),
          h('div', { className: 'dbd-diagnostic-card' }, h('h3', null, '本机配置目录'), h('strong', { className: 'dbd-mono', style: { fontSize: 11 } }, state.configDir || '由宿主环境决定'), h('p', null, '登录会话存于本机文件，请妥善保护。'))),
        h('div', { className: 'dbd-notice', style: { marginTop: 19 } }, h(Icon, { name: 'info', size: 16 }), h('div', null, h('strong', null, '遇到登录失效或验证提示？'), h('p', null, '在「账号」页重新登录，并在独立浏览器窗口中完成验证。模型目录和额度以豆包服务返回为准；服务更新后可能需要更新插件。'))), diagnostic ? h('pre', { tabIndex: 0, 'aria-label': '脱敏诊断信息' }, diagnostic) : null)
      const firstUsePanel = () => {
        const active = state.accounts.find((account) => account.id === state.activeAccountId)
        if (!state.accounts.length) return h('section', { className: 'dbd-notice', role: 'region', 'aria-label': '首次连接引导', style: { marginTop: 15 } },
          h(Icon, { name: 'info', size: 16 }), h('div', { style: { flex: 1, minWidth: 0 } },
            h('strong', null, '连接豆包工作'),
            h('p', { className: 'dbd-description' }, '先添加豆包账号，再核对客户端账号、同步模型并验证一次文本对话。'),
            h('div', { className: 'dbd-actions', style: { marginTop: 10 } }, h(Button, { variant: 'primary', disabled: !!busy || isLoggingIn(login), onClick: startLogin }, isLoggingIn(login) ? '登录进行中…' : '添加豆包账号'))))
        if (!active || state.modelStatePending) return null
        const enabledText = state.models.find((model) => model.enabled && model.id !== 'image-gen' && !requiresSubscription(model)) || state.models.find((model) => model.enabled && model.id !== 'image-gen')
        const activityTests = (state.activities || []).filter((entry) => entry.action === 'models.test' && entry.status === 'success' && entry.accountId === active?.id && entry.detail?.includes('文本对话') && entry.modelName === enabledText?.name)
        const localTest = enabledText && modelTestResults[enabledText.id]
        const testedText = !!enabledText && ((localTest?.state === 'success' && localTest.capability === 'text' && localTest.accountId === active?.id)
          || activityTests.some((entry) => {
            const latestCatalogChange = (state.activities || []).find((row) => ['models.save', 'models.discover'].includes(row.action))
            return !latestCatalogChange || Date.parse(entry.time) >= Date.parse(latestCatalogChange.time)
          }))
        const checkedAt = active?.health?.checkedAt
        const connectionChecked = active?.health?.state === 'available' && Number.isFinite(Date.parse(checkedAt))
          && Date.now() - Date.parse(checkedAt) >= 0 && Date.now() - Date.parse(checkedAt) < ACCOUNT_CHECK_INTERVAL_MS
        const runConnectionCheck = async () => {
          if (syncDesktop) {
            const switched = await run('/accounts/activate', switchRequest(active.id, true), `豆包桌面账号已同步至「${active.label}」，正在检查连接状态。`)
            if (!mounted.current || !switched || !desktopConfirmed(switched) || stateRef.current?.activeAccountId !== active.id) return
          }
          await run('/accounts/check', { id: active.id }, '当前账号连接检查已完成，请查看账号状态。')
        }
        const checkModel = () => enabledText && !dirty ? void testModels([enabledText]) : setTab('models')
        const currentStep = !connectionChecked ? 'connection' : !state.models.length ? 'catalog' : !enabledText ? 'enable' : !testedText ? 'test' : 'ready'
        if (currentStep === 'ready') return null
        const step = (done, title, detail) => h('li', { style: { margin: '4px 0', color: done ? 'var(--dbd-success)' : 'var(--dbd-ink)' } }, `${done ? '✓' : '○'} ${title}`, h('span', { style: { display: 'block', marginLeft: 20, color: 'var(--dbd-secondary)' } }, detail))
        let action
        if (currentStep === 'connection') action = h(Button, { disabled: !!busy || isLoggingIn(login), busy: busy === '/accounts/check' || busy === '/accounts/activate', onClick: runConnectionCheck }, syncDesktop ? '同步豆包并检查' : '检查账号连接')
        else if (currentStep === 'catalog') action = h(Button, { icon: 'refresh', variant: 'primary', disabled: !!busy, busy: busy === '/models/discover', onClick: discover }, '同步在线模型目录')
        else if (dirty) action = h(Button, { disabled: !!busy, onClick: () => setTab('models') }, '先核对模型草稿')
        else if (currentStep === 'enable') action = h(Button, { onClick: () => setTab('models') }, '选择一个文本模型')
        else action = h(Button, { icon: 'check', variant: 'primary', disabled: !!busy || !!modelTestRun || !enabledText, busy: !!modelTestRun, title: '测试会发送一条真实文本请求，可能消耗工作额度。', onClick: checkModel }, '验证首个文本模型')
        return h('section', { className: 'dbd-notice', role: 'region', 'aria-label': '首次使用引导', style: { marginTop: 15, color: 'var(--dbd-ink)' } },
          h(Icon, { name: 'info', size: 16 }), h('div', { style: { flex: 1, minWidth: 0 } },
            h('strong', null, '准备第一次对话'),
            h('ol', { style: { paddingLeft: 4, margin: '8px 0 10px', listStyle: 'none', fontSize: 12 } },
              step(true, `豆包账号已保存 · ${active?.label || '当前账号'}`, '账号凭据保存在本机。'),
              step(connectionChecked, '核对豆包桌面账号', connectionChecked ? `最近检查于 ${prettyTime(checkedAt)}。实际请求仍会重新核对。` : syncDesktop ? '同步后会在本次切换时核验账号身份。' : '请先在豆包桌面客户端选中相同账号。'),
              step(state.models.length > 0, '同步工作模型', state.models.length ? `已加载 ${state.models.length} 个模型。` : '读取当前账号可见的工作模型。'),
              step(testedText, '验证一个文本模型', testedText ? `${enabledText.name} 的文本对话已通过。` : enabledText ? `将使用「${enabledText.name}」发送真实文本请求，可能消耗工作额度。` : '请先在模型页启用并保存一个文本模型。')),
            action,
          ))
      }
      const historyTransferCards = () => {
        if (!state) return null
        const requests = Array.isArray(state.historyTransfers) ? state.historyTransfers.filter(request => request?.id && Date.parse(request.expiresAt) > Date.now()) : []
        if (!requests.length) return null
        return requests.map((request) => {
          const from = state.accounts.find((account) => account.id === request.fromAccountId)?.label || '其他账号'
          const to = state.accounts.find((account) => account.id === request.toAccountId)?.label || '当前账号'
          return h('section', { className: 'dbd-notice dbd-notice-warning', role: request.approved ? 'status' : 'alert', key: request.id, 'aria-label': '跨账号会话历史确认' },
            h(Icon, { name: 'info', size: 16 }), h('div', { style: { flex: 1, minWidth: 0 } },
              h('strong', null, request.approved ? '已允许一次跨账号续聊' : '发送前请确认会话历史'),
              h('p', null, request.approved
                ? `已允许将当前 Harness 会话历史发送给「${to}」一次。回到原对话手动重试，授权在 ${prettyTime(request.expiresAt)} 过期。`
                : `此 Harness 会话此前使用「${from}」，当前目标账号为「${to}」。继续会把本对话的历史消息和工具结果发送给目标账号。若不需要共享，请切回原账号，或在 Harness 新建对话。授权仅限这个会话和账号，5 分钟内有效，至 ${prettyTime(request.expiresAt)}。`),
              h('p', { className: 'dbd-mono', style: { overflowWrap: 'anywhere' } }, '确认编号 ' + request.id),
              !request.approved ? h('div', { className: 'dbd-actions', style: { marginTop: 9 } },
                h(Button, { variant: 'primary', disabled: !!busy, busy: busy === '/conversations/transfer', onClick: () => run('/conversations/transfer', { id: request.id, allow: true }, '已允许一次发送会话历史，请回到原对话手动重试。') }, '仅允许一次'),
                h(Button, { disabled: !!busy, onClick: () => run('/conversations/transfer', { id: request.id, allow: false }, '已拒绝本次跨账号历史传递。请切回原账号或新建对话。') }, '拒绝本次传递')) : null))
        })
      }
      return h('main', { className: 'dbd', 'data-dbd-theme': themeMode(state) },
        h('header', { className: 'dbd-top' },
          h('div', { className: 'dbd-brand' },
            h('div', { className: 'dbd-logo' }, h(BrandIcon, { size: 42 })),
            h('div', null, h('h1', null, '豆包驿站'), h('p', { className: 'dbd-subtitle' }, '豆包工作模型 · 账号与积分管理'))),
          h('a', { className: 'dbd-link-button', href: REPOSITORY_URL, title: REPOSITORY_URL, target: '_blank', rel: 'noopener noreferrer' },
            h(Icon, { name: 'github', size: 14, fill: 'currentColor', stroke: 'none' }),
            '点个 Star',
            h(Icon, { name: 'star', className: 'dbd-star', size: 13, fill: 'currentColor', stroke: 'none' }))),
        h('div', { className: 'dbd-tabs', role: 'tablist', 'aria-label': '豆包驿站设置' }, [['accounts', 'accounts', '账号'], ['models', 'models', '模型'], ['activities', 'activity', '活动记录'], ['diagnostics', 'diagnostics', '诊断']].map(([id, icon, label], index, list) => h('button', { type: 'button', role: 'tab', id: `dbd-tab-${id}`, 'aria-selected': tab === id, 'aria-controls': `dbd-panel-${id}`, tabIndex: tab === id ? 0 : -1, className: 'dbd-tab', key: id, onClick: () => setTab(id), onKeyDown: (event) => { if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return; event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length; setTab(list[next][0]); event.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next]?.focus() } }, h(Icon, { name: icon, size: 15 }), label, state && (id === 'accounts' || id === 'models') ? h('span', { className: 'dbd-tab-count' }, id === 'accounts' ? state.accounts.length : state.models.filter((m) => m.enabled).length) : null))),
        state?.preview ? h('div', { className: 'dbd-notice dbd-notice-warning dbd-preview-notice' }, h(Icon, { name: 'info', size: 15 }), h('div', null, h('strong', null, '独立预览模式'), h('p', null, '此页面用于本地开发预览，不代表已在 Harness 中启用插件。'))) : null,
        state?.credentialRecovery?.accountCount ? h('div', { className: 'dbd-notice dbd-notice-warning', role: 'status' }, h(Icon, { name: 'info', size: 15 }), h('div', null, h('strong', null, `${state.credentialRecovery.accountCount} 个账号需要重新登录`), h('p', null, state.credentialRecovery.pendingBackup ? '部分登录凭据无法解密，原配置仍保留。请先检查配置目录的写入权限，完成备份后再重新登录。' : '部分登录凭据无法解密，原配置已隔离备份在配置目录中。请保留恢复备份，并在「账号」页重新登录受影响账号。'))) : null,
        flash ? h('div', { className: `dbd-flash ${flash.error ? 'dbd-flash-error' : ''}`, role: flash.error ? 'alert' : 'status' }, h(Icon, { name: flash.error ? 'info' : 'check', size: 15 }), h('span', null, flash.text), h('button', { className: 'dbd-icon-btn', type: 'button', 'aria-label': '关闭提示', onClick: () => setFlash(null) }, h(Icon, { name: 'close', size: 13 }))) : null,
        historyTransferCards(),
        loadError ? h(Empty, { icon: 'diagnostics', title: '暂时无法读取插件状态', text: loadError, action: h(Button, { icon: 'refresh', onClick: () => initialLoad() }, '重新连接') }) : !state ? h('div', { role: 'status', 'aria-label': '正在加载插件设置' }, h('div', { className: 'dbd-skeleton' }), h('div', { className: 'dbd-skeleton' })) : tab === 'accounts' ? h(React.Fragment, null, firstUsePanel(), h('section', { role: 'tabpanel', id: `dbd-panel-${tab}`, 'aria-labelledby': `dbd-tab-${tab}` }, accountPanel())) : h('section', { role: 'tabpanel', id: `dbd-panel-${tab}`, 'aria-labelledby': `dbd-tab-${tab}` }, tab === 'models' ? modelsPanel() : tab === 'activities' ? activitiesPanel() : diagnosticsPanel()),
        modal?.type === 'account' ? h(AccountForm, { account: modal.account, onSave: saveAccount, onClose: closeModal, busy: !!busy }) : null)
    }
    const IMAGE_DOWNLOAD_CSS = `
.dbd-image-download{pointer-events:none;z-index:30}
.dbd-image-download-mask{position:absolute;inset:0;border-radius:inherit;background:linear-gradient(transparent 60.14%,rgba(0,0,0,.4) 99.9%);pointer-events:none}
.dbd-image-download button{position:absolute;box-sizing:border-box;display:flex;align-items:center;justify-content:center;width:28px;height:28px;min-height:0;padding:0;border:0;border-radius:8px;background:transparent;color:#fff;box-shadow:none;cursor:pointer;pointer-events:auto;appearance:none}
.dbd-image-download button:hover{background:rgba(0,0,0,.25)}.dbd-image-download button:focus-visible{outline:2px solid #fff;outline-offset:2px}.dbd-image-download button:disabled{cursor:wait}
.dbd-image-download button svg{display:block;width:18px;height:18px;pointer-events:none}
.dbd-image-download-tooltip{position:absolute;bottom:38px;left:14px;transform:translateX(-50%);box-sizing:border-box;width:max-content;padding:3px 6px;border-radius:6px;background:#000;color:#fff;font:400 12px/18px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;white-space:nowrap;pointer-events:none;opacity:0;visibility:hidden;transition:opacity .1s ease-out,visibility .1s}
.dbd-image-download button:hover .dbd-image-download-tooltip,.dbd-image-download button:focus-visible .dbd-image-download-tooltip{opacity:1;visibility:visible}
.dbd-image-download-toast{position:fixed;top:32px;left:50%;transform:translateX(-50%);z-index:1000;box-sizing:border-box;display:flex;align-items:center;gap:12px;width:max-content;max-width:calc(100vw - 32px);padding:15.5px 19.5px;border:.5px solid rgba(0,0,0,.1);border-radius:12px;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#000);box-shadow:0 2px 4px #00000005,0 4px 16px #0000000a,0 8px 32px #00000014;font:500 14px/24px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;pointer-events:none}
.dbd-image-download-toast svg{display:block;flex-shrink:0;width:16px;height:16px}
@media(hover:none){.dbd-image-download-tooltip{display:none}}
`
    function generatedImageSource(image) {
      if (image?.tagName !== 'IMG' || image.getAttribute('alt') !== '生成图片') return null
      try {
        const url = new URL(image.currentSrc || image.src)
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !/(^|\.)byteimg\.com$/i.test(url.hostname)) return null
        const extension = /\.(png|jpe?g|webp|gif|avif)(?:$|[~!])/i.exec(url.pathname)?.[1]?.toLowerCase() || 'png'
        return { url: url.href, name: `doubao-image.${extension}` }
      } catch { return null }
    }
    function GeneratedImageDownload({ saveImage }) {
      const [target, setTarget] = useState(null)
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState('')
      const active = useRef(null), button = useRef(null), pending = useRef(false), mounted = useRef(false), toastTimer = useRef(null)
      useEffect(() => {
        const doc = globalThis.document, win = globalThis.window
        if (!doc?.addEventListener || !win?.addEventListener) return undefined
        mounted.current = true
        let timer, pointerInside = false
        const hide = () => { clearTimeout(timer); pointerInside = false; active.current = null; setTarget(null) }
        const inside = (node) => node && (node === active.current?.image || button.current?.contains(node) || active.current?.trigger?.contains?.(node))
        const hideLater = () => { clearTimeout(timer); timer = setTimeout(() => { if (!pointerInside && !inside(doc.activeElement)) hide() }, 120) }
        const show = (image, trigger) => {
          const source = generatedImageSource(image)
          if (!source || image.isConnected === false) return
          const rect = image.getBoundingClientRect()
          const viewportWidth = doc.documentElement?.clientWidth || win.innerWidth, viewportHeight = doc.documentElement?.clientHeight || win.innerHeight
          const left = Math.max(0, rect.left ?? rect.right - rect.width), right = Math.min(viewportWidth, rect.right)
          const top = Math.max(0, rect.top), bottom = Math.min(viewportHeight, rect.bottom ?? rect.top + rect.height)
          const width = right - left, height = bottom - top
          if (width < 40 || height < 40) return
          clearTimeout(timer)
          if (active.current?.image === image) { if (trigger) active.current.trigger = trigger; return }
          const inset = Math.min(8, (rect.width - 28) / 2, (rect.height - 28) / 2)
          const next = { image, source, trigger, top: rect.top, left: rect.left ?? rect.right - rect.width, width: rect.width, height: rect.height, inset, borderRadius: win.getComputedStyle?.(image).borderRadius || '0px' }
          active.current = next; setTarget(next)
        }
        const over = (event) => {
          if (event.pointerType === 'touch') return
          if (inside(event.target)) { pointerInside = true; clearTimeout(timer); return }
          if (!generatedImageSource(event.target)) return
          show(event.target); pointerInside = active.current?.image === event.target
        }
        const out = (event) => {
          if (event.pointerType === 'touch') return
          if (!inside(event.target) || inside(event.relatedTarget)) return
          pointerInside = false; hideLater()
        }
        const focus = (event) => {
          if (inside(event.target)) { clearTimeout(timer); return }
          const trigger = event.target
          const image = generatedImageSource(trigger) ? trigger : trigger?.matches?.('a,button,[tabindex]:not([tabindex="-1"])') ? trigger.querySelector('img[alt="生成图片"]') : null
          show(image, trigger)
        }
        const unfocus = (event) => { if (inside(event.target) && !inside(event.relatedTarget)) hideLater() }
        const key = (event) => { if (event.key === 'Escape') hide() }
        doc.addEventListener('pointerover', over)
        doc.addEventListener('pointermove', over)
        doc.addEventListener('pointerout', out)
        doc.addEventListener('focusin', focus)
        doc.addEventListener('focusout', unfocus)
        doc.addEventListener('keydown', key)
        win.addEventListener('scroll', hide, true)
        win.addEventListener('resize', hide)
        win.addEventListener('blur', hide)
        return () => {
          mounted.current = false; active.current = null; clearTimeout(timer); clearTimeout(toastTimer.current)
          doc.removeEventListener('pointerover', over); doc.removeEventListener('pointermove', over); doc.removeEventListener('pointerout', out)
          doc.removeEventListener('focusin', focus); doc.removeEventListener('focusout', unfocus); doc.removeEventListener('keydown', key)
          win.removeEventListener('scroll', hide, true); win.removeEventListener('resize', hide); win.removeEventListener('blur', hide)
        }
      }, [])
      const notifyDownload = (text, duration = 3000) => {
        clearTimeout(toastTimer.current); setStatus(text)
        if (text && duration > 0) toastTimer.current = setTimeout(() => { if (mounted.current) setStatus('') }, duration)
      }
      const download = async (event) => {
        event.preventDefault(); event.stopPropagation()
        const current = active.current, source = generatedImageSource(current?.image)
        if (!source || current.image.isConnected === false || pending.current) return
        pending.current = true; setBusy(true); notifyDownload('正在下载...', 0)
        try {
          const result = await saveImage(source)
          if (mounted.current) notifyDownload(result?.status === 'cancelled' ? '' : result?.status === 'saved' ? '下载完成，已保存到下载文件夹' : '已开始下载')
        } catch {
          if (mounted.current) notifyDownload('下载失败，请重试')
        } finally { pending.current = false; if (mounted.current) setBusy(false) }
      }
      if (!target && !status) return null
      const saved = status === '下载完成，已保存到下载文件夹'
      return h(React.Fragment, null,
        target ? h('div', { className: 'dbd-image-download', style: { position: 'fixed', top: target.top, left: target.left, width: target.width, height: target.height, borderRadius: target.borderRadius } },
          h('div', { className: 'dbd-image-download-mask', 'aria-hidden': true }),
          h('button', { type: 'button', ref: button, style: { left: target.inset, bottom: target.inset }, disabled: busy, 'aria-label': '下载生成图片', 'aria-busy': busy, 'aria-describedby': 'dbd-image-download-tooltip', onClick: download },
            h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true }, h('path', { d: 'M20.375 14.8535C20.9273 14.8535 21.375 15.3012 21.375 15.8535V18.5059C21.375 20.1627 20.0319 21.5059 18.375 21.5059H5.625C3.96815 21.5059 2.625 20.1627 2.625 18.5059V15.8535C2.625 15.3012 3.07272 14.8535 3.625 14.8535C4.17728 14.8535 4.625 15.3012 4.625 15.8535V18.5059C4.625 19.0581 5.07272 19.5059 5.625 19.5059H18.375C18.9273 19.5059 19.375 19.0581 19.375 18.5059V15.8535C19.375 15.3012 19.8227 14.8535 20.375 14.8535ZM12.001 1.99219C12.5529 1.99264 13.001 2.44018 13.001 2.99219V13.5146L17.8027 8.71289C18.1932 8.32272 18.8263 8.32274 19.2168 8.71289C19.607 9.10335 19.607 9.73649 19.2168 10.127L12.708 16.6367C12.5207 16.8241 12.2659 16.9295 12.001 16.9297C11.736 16.9297 11.4814 16.824 11.2939 16.6367L4.78418 10.127C4.3938 9.73642 4.3937 9.10336 4.78418 8.71289C5.17469 8.32281 5.80784 8.32265 6.19824 8.71289L11.001 13.5156V2.99219C11.001 2.4399 11.4487 1.99219 12.001 1.99219Z' })),
            h('span', { id: 'dbd-image-download-tooltip', className: 'dbd-image-download-tooltip', role: 'tooltip' }, '下载原图'))) : null,
        status ? h('div', { className: 'dbd-image-download-toast', role: 'status' },
          h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': true }, h('circle', { cx: 12, cy: 12, r: 11.5, fill: saved ? '#24a950' : status === '下载失败，请重试' ? '#e5484d' : '#0065FD' }), h('path', saved ? { d: 'M7 12l3 3 7-7', fill: 'none', stroke: '#fff', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } : { d: 'M12 9.2998C12.6627 9.2998 13.2002 9.83726 13.2002 10.5V15.7998H14C14.6627 15.7998 15.2002 16.3373 15.2002 17C15.2002 17.6627 14.6627 18.2002 14 18.2002H10C9.33726 18.2002 8.7998 17.6627 8.7998 17C8.7998 16.3373 9.33726 15.7998 10 15.7998H10.7998V11.7002H10.5C9.83726 11.7002 9.2998 11.1627 9.2998 10.5C9.2998 9.83726 9.83726 9.2998 10.5 9.2998H12ZM12 5.41797C12.8284 5.41797 13.5 6.08954 13.5 6.91797C13.5 7.7464 12.8284 8.41797 12 8.41797C11.1716 8.41797 10.5 7.7464 10.5 6.91797C10.5 6.08954 11.1716 5.41797 12 5.41797Z', fill: '#fff' })), status) : null)
    }
    function apply(ctx) {
      ctx.effect(() => { const id = 'dsh-doubao-dock-styles'; let tag = document.getElementById(id); if (!tag) { tag = document.createElement('style'); tag.id = id; document.head.appendChild(tag) }; tag.textContent = CSS + IMAGE_DOWNLOAD_CSS; return () => tag.remove() }, 'doubao: settings stylesheet')
      ctx.inject?.(['fileActions'], (child) => child.slots.inject('shell.overlay', () => child.slots.register({ name: 'shell.overlay', id: 'dsh-doubao-image-download', inject: () => ({ saveImage: (source) => child.fileActions.save(source, 'download') }) }, GeneratedImageDownload)))
      ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'dsh-doubao-dock', order: 37, label: () => '豆包' }, SettingsPage))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name: 'settings.section.icon', id: 'dsh-doubao-dock' }, () => h(BrandIcon, { size: 18 })))
      const openSettings = () => {
        try {
          const slots = typeof ctx.get === 'function' ? ctx.get('slots') : undefined
          const seat = slots?.entries?.('sidebar.settings')?.[0]?.store
          const openSection = seat?.create?.()?.actions?.openSection
          if (typeof openSection === 'function') { openSection('dsh-doubao-dock'); return }
        } catch { /* The host settings shell may not be mounted yet. */ }
        try {
          const panelSelector = '[data-shortcut-modal="settings"]'
          const panel = document.querySelector(panelSelector)
          if (!panel) {
            const trigger = Array.from(document.querySelectorAll('button[aria-haspopup="dialog"][aria-expanded]')).find((button) => button.getAttribute('aria-expanded') !== 'true')
            trigger?.click()
          }
          window.setTimeout(() => {
            const scope = document.querySelector(panelSelector) || document
            Array.from(scope.querySelectorAll('button')).find((button) => button.textContent?.trim() === '豆包')?.click()
          }, 0)
        } catch { /* Leave the composer usable when settings navigation is unavailable. */ }
      }
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'dsh-doubao-dock-confirmations', order: 6 }, ConfirmationDock))
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'dsh-doubao-dock-credits', order: 6, inject: () => ({ openSettings }) }, ComposerAccountChip))
    }
    return { name: 'dsh-doubao-dock-client', inject: ['slots'], apply, __test: { SettingsPage, AccountForm, ConfirmationDock, lowCredit, resetLabel, ComposerAccountChip, CheckinSummary, AccountCheckinStatus, GeneratedImageDownload, generatedImageSource, CSS, request, validateModels, parseQuery, modelBadges, modelCreditCost, isLoggingIn, prettyTime, prettyBeijingTime, readAccountBackup, downloadAccountBackup, accountImportFeedback, ACCOUNT_BACKUP_MAX_BYTES, ROUTE } }
  },
})
