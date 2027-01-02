/**
 * dsh-environment-manager 客户端 UI 模块（零构建、零外部依赖）
 *
 * 挂载 4 个官方扩展位：
 *   1. plugins.tab             -> 「插件」页顶部「环境管理」总览页（三色列表 + 应用修复 + GitHub 私有库推送 + 即时安装指定新版）
 *   2. plugins.detail.badge    -> 插件详情页标题旁的 🟡 跨版放行 / 🔴 已暂停 小徽章
 *   3. plugins.detail.section  -> 插件详情页下方的状态小卡与「用着有小 bug，先暂停」/「恢复」/「AI 诊断」按钮
 *   4. shell.overlay           -> 顶部提醒横幅（自检失败红条 / 升级续签后「立即重启」提示 / 黑匣子运行报错预警）
 */
window.__ModuleLoader__.load({
  id: '@autner/dsh-environment-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/api/plugin-guard'
    const REPO_URL = 'https://github.com/Autner/dsh-environment-manager'
    const TAB_ID = 'dsh-environment-manager'
    // DSH loads client.js without a stable asset base URL. Keep in sync with assets/logo.svg.
    const BRAND_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 96 96" fill="none"><title>11 · 晴空蓝</title><defs><linearGradient id="sky11" x1="0.12" y1="0.96" x2="0.73" y2="0.03"><stop offset="0" stop-color="#9DDEFF" stop-opacity="1"/><stop offset="0.25" stop-color="#7ACBFF" stop-opacity="1"/><stop offset="0.5" stop-color="#579FFF" stop-opacity="1"/><stop offset="0.75" stop-color="#4885FC" stop-opacity="1"/><stop offset="1" stop-color="#416CF2" stop-opacity="1"/></linearGradient></defs><path fill-rule="evenodd" stroke-linejoin="round" stroke-linecap="round" d="M38.8 7.9Q48 3.3 57.2 7.9L84.6 21.6Q95.4 27 84.6 32.4L57.2 46.1Q48 50.7 38.8 46.1L11.4 32.4Q0.6 27 11.4 21.6ZM43.4 20.4Q48 18.1 52.6 20.4L60.8 24.5Q65.8 27 60.8 29.5L52.6 33.6Q48 35.9 43.4 33.6L35.2 29.5Q30.2 27 35.2 24.5ZM12.1 42.7Q15.3 41.1 18.5 42.7L40.8 53.85Q48 57.45 55.2 53.85L77.5 42.7Q80.7 41.1 83.9 42.7L84.9 43.2Q94.5 48 84.9 52.8L57.4 66.55Q48 71.25 38.6 66.55L11.1 52.8Q1.5 48 11.1 43.2ZM12.1 63.7Q15.3 62.1 18.5 63.7L40.8 74.85Q48 78.45 55.2 74.85L77.5 63.7Q80.7 62.1 83.9 63.7L84.9 64.2Q94.5 69 84.9 73.8L57.4 87.55Q48 92.25 38.6 87.55L11.1 73.8Q1.5 69 11.1 64.2Z" fill="url(#sky11)" stroke="none" stroke-width="0" /></svg>'
    const BRAND_URI = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(BRAND_SVG)
    const brandIcon = size => h('img', {
      className: 'env-brand', src: BRAND_URI, width: size, height: size,
      style: { flex: 'none', display: 'block' }, alt: '', 'aria-hidden': true, draggable: false,
    })
    const STYLE_ID = 'dsh-environment-manager-styles'

    // ===== 轻量样式注入（高区分度现代卡片风格，自适应浅色/深色主题） =====
    function ensureStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
        .dpg-wrap{width:100%;max-width:none;padding:20px 28px 44px;box-sizing:border-box;font-size:13.5px;line-height:1.5;color:var(--dsw-alias-label-primary, inherit)}
        .dpg-sdot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}
        .dpg-sdot.green{background:#10b981}
        .dpg-sdot.amber{background:#f59e0b}
        .dpg-sdot.red{background:#ef4444}
        .dpg-sdot.blue{background:#2563eb}
        .dpg-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;line-height:1.35;border:none;vertical-align:middle;white-space:nowrap}
        .dpg-badge.amber{background:rgba(245,158,11,.14);color:#b45309}
        .dpg-badge.red{background:rgba(239,68,68,.12);color:#dc2626}
        .dpg-badge.green{background:rgba(16,185,129,.12);color:#047857}
        .dpg-badge.blue{background:rgba(37,99,235,.11);color:#1d4ed8}
        .dpg-check-circle{width:26px;height:26px;border-radius:50%;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.35);color:#059669;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:13px;flex:none}
        .dpg-check-circle.err{background:rgba(239,68,68,.12);border-color:rgba(239,68,68,.38);color:#dc2626}
        .dpg-card{border-radius:12px;padding:14px 18px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.10));background:var(--dsw-alias-bg-primary, #ffffff);box-shadow:0 1px 3px rgba(15,23,42,.04),0 4px 12px rgba(15,23,42,.025);margin-bottom:14px}
        .dpg-card.amber{background:rgba(245,158,11,.09);border-color:rgba(245,158,11,.32);box-shadow:none}
        .dpg-card.red{background:rgba(239,68,68,.08);border-color:rgba(239,68,68,.32);box-shadow:none}
        .dpg-card.green{background:rgba(16,185,129,.08);border-color:rgba(16,185,129,.30);box-shadow:none}
        .dpg-strip{border-radius:12px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.10));background:var(--dsw-alias-bg-primary, #ffffff);box-shadow:0 1px 3px rgba(15,23,42,.04),0 4px 12px rgba(15,23,42,.025);margin-bottom:14px;overflow:hidden}
        .dpg-strip.green-accent{border-left:4px solid #10b981}
        .dpg-strip.red-accent{border-left:4px solid #ef4444;background:rgba(239,68,68,.05)}
        .dpg-strip.blue-accent{border-left:4px solid #2563eb}
        .dpg-strip-head{padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
        .dpg-strip-left{display:flex;align-items:center;gap:12px;min-width:0;flex:1}
        .dpg-strip-title{font-weight:700;font-size:14px;letter-spacing:-.01em;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
        .dpg-strip-sub{font-size:12.5px;color:var(--dsw-alias-label-secondary, #64748b);margin-top:2px}
        .dpg-code-tag{font-family:ui-monospace,Consolas,monospace;font-size:12px;padding:1px 6px;border-radius:5px;background:rgba(37,99,235,.08);color:#1d4ed8}
        .dpg-drawer{border-top:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.08));background:var(--dsw-alias-bg-secondary, rgba(15,23,42,.025));padding:16px 20px;display:flex;flex-direction:column;gap:12px}
        .dpg-list{border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.09));border-radius:10px;background:var(--dsw-alias-bg-primary, #ffffff);overflow:hidden}
        .dpg-list-row{padding:11px 14px;border-bottom:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.07));display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
        .dpg-list-row:last-child{border-bottom:none}
        .dpg-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
        .dpg-grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
        .dpg-radio-card{display:flex;align-items:flex-start;gap:7px;padding:9px 11px;border-radius:9px;border:1.5px solid var(--dsw-alias-border-primary, rgba(15,23,42,.12));background:var(--dsw-alias-bg-primary, #ffffff);cursor:pointer;font-size:12px;transition:border-color .14s,background .14s}
        .dpg-radio-card.selected{border-color:#2563eb;background:rgba(37,99,235,.07)}
        .dpg-steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px}
        .dpg-step{padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.10));background:var(--dsw-alias-bg-primary, #ffffff);font-size:12px;font-weight:600;text-align:center;opacity:.65}
        .dpg-step.done{border-color:rgba(16,185,129,.40);background:rgba(16,185,129,.12);color:#047857;opacity:1}
        .dpg-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
        .dpg-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
        .dpg-btn{border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.15));background:var(--dsw-alias-bg-primary, #ffffff);color:inherit;padding:6px 13px;border-radius:8px;font-size:12.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;transition:background .14s,border-color .14s}
        .dpg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.05));border-color:rgba(15,23,42,.24)}
        .dpg-btn:disabled{opacity:.48;cursor:not-allowed}
        .dpg-btn.primary{background:#2563eb;border-color:#2563eb;color:#ffffff}
        .dpg-btn.primary:hover:not(:disabled){background:#1d4ed8;border-color:#1d4ed8}
        .dpg-btn.ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary, #475569);padding:5px 9px}
        .dpg-btn.ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.06));color:inherit}
        .dpg-btn.soft-active{background:rgba(37,99,235,.10);border-color:rgba(37,99,235,.38);color:#1d4ed8}
        .dpg-btn.danger{background:rgba(239,68,68,.10);border-color:rgba(239,68,68,.32);color:#dc2626}
        .dpg-btn.amber{background:rgba(245,158,11,.10);border-color:rgba(245,158,11,.35);color:#b45309}
        .dpg-btn.star{border-color:rgba(245,158,11,.32);background:rgba(245,158,11,.06);color:#b45309}
        .dpg-btn.star:hover:not(:disabled){background:rgba(245,158,11,.14)}
        .dpg-btn.sm{padding:4.5px 10.5px;font-size:12px;border-radius:7px}
        .dpg-split{display:inline-flex;align-items:stretch}
        .dpg-split .dpg-btn:first-child{border-top-right-radius:0;border-bottom-right-radius:0;border-right:none}
        .dpg-split .dpg-btn:last-child{border-top-left-radius:0;border-bottom-left-radius:0;padding:4px 7px}
        .dpg-plugins-card{border-radius:12px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.10));background:var(--dsw-alias-bg-primary, #ffffff);box-shadow:0 1px 3px rgba(15,23,42,.04),0 4px 12px rgba(15,23,42,.025);overflow:visible}
        .dpg-plugins-toolbar{padding:12px 18px;border-bottom:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.08));display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
        .dpg-filter-group{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
        .dpg-filter-btn{border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary, #475569);padding:5px 11px;border-radius:8px;font-size:12.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:all .14s}
        .dpg-filter-btn:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.05));color:inherit}
        .dpg-filter-btn.active{background:rgba(37,99,235,.10);color:#1d4ed8;border-color:rgba(37,99,235,.28)}
        .dpg-menu-wrap{position:relative;display:inline-block}
        .dpg-menu-pop{position:absolute;right:0;top:calc(100% + 6px);z-index:50;min-width:168px;padding:5px;border-radius:10px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.12));background:var(--dsw-alias-bg-primary, #ffffff);box-shadow:0 10px 28px rgba(15,23,42,.14);display:flex;flex-direction:column;gap:2px}
        .dpg-menu-item{border:none;background:transparent;color:inherit;text-align:left;padding:7px 10px;border-radius:7px;font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap}
        .dpg-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.06))}
        .dpg-kpi{padding:5px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.14));background:transparent;color:inherit;cursor:pointer;font-size:12px;font-weight:600}
        .dpg-kpi.active{border-color:#2563eb;background:rgba(37,99,235,.09);color:#1d4ed8}
        .dpg-table-scroll{overflow-x:auto;border-bottom-left-radius:12px;border-bottom-right-radius:12px}
        .dpg-table{width:100%;border-collapse:collapse}
        .dpg-table th{text-align:left;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary, #64748b);padding:10px 18px;background:var(--dsw-alias-bg-secondary, rgba(15,23,42,.025));border-bottom:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.08));white-space:nowrap}
        .dpg-table td{padding:13px 18px;border-bottom:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.06));vertical-align:middle;font-size:13px}
        .dpg-table tbody tr:last-child td{border-bottom:none}
        .dpg-table tbody tr:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(15,23,42,.02))}
        .dpg-notice-bar{border-radius:10px;padding:10px 14px;border:1px solid rgba(37,99,235,.24);background:rgba(37,99,235,.07);margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12.5px}
        .dpg-input{width:100%;padding:7px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-primary, rgba(15,23,42,.18));background:var(--dsw-alias-bg-primary, #ffffff);color:inherit;font-size:12.5px;box-sizing:border-box;outline:none}
        .dpg-input:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.12)}
        .dpg-pre{background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:9px;font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre-wrap;max-height:260px;overflow:auto;line-height:1.5}
        .dpg-banner{position:fixed;bottom:20px;right:24px;z-index:99999;max-width:560px;width:calc(100% - 48px);padding:12px 15px;border-radius:11px;display:flex;align-items:center;gap:10px;box-shadow:0 12px 32px rgba(0,0,0,.18);font-size:12.5px;border:1px solid transparent;pointer-events:auto;-webkit-app-region:no-drag;app-region:no-drag}
        .dpg-banner *{pointer-events:auto;-webkit-app-region:no-drag;app-region:no-drag}
        .dpg-banner.info{background:#eff6ff;color:#1e3a8a;border-color:#93c5fd}
        .dpg-banner.warn{background:#fffbeb;color:#92400e;border-color:#fcd34d}
        .dpg-banner.danger{background:#fef2f2;color:#991b1b;border-color:#fca5a5}
        .dpg-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#3b82f6;margin-left:3px}
        .dpg-list-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none;margin-left:6px;box-sizing:border-box}
        .dpg-list-dot.green{background:#10b981;opacity:.8}
        .dpg-list-dot.amber{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.22)}
        .dpg-list-dot.red{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.24)}
        .dpg-list-dot.gray{background:#94a3b8;opacity:.75}
        @media (prefers-color-scheme: dark){
          .dpg-badge.amber{color:#fcd34d}
          .dpg-badge.red{color:#fca5a5}
          .dpg-badge.green{color:#6ee7b7}
          .dpg-badge.blue{color:#93c5fd}
          .dpg-code-tag{background:rgba(96,165,250,.15);color:#93c5fd}
          .dpg-filter-btn.active{color:#93c5fd}
          .dpg-btn.soft-active{color:#93c5fd}
        }
        /* 修复 DSH 插件页顶栏标签过多时横向溢出遮挡右侧工具栏按钮的问题 */
        [class*="pageTabs"]:has([role="tablist"]){overflow-x:auto!important;max-width:100%!important;min-width:0!important;scrollbar-width:none}
        [class*="pageTabs"]:has([role="tablist"])::-webkit-scrollbar{display:none}
        [class*="pageTabList"]{gap:14px!important}
.env15{color-scheme:light;--bg:#f5f7fc;--bar:#ffffffea;--ink:#182238;--sub:#63718a;--line:#e8ecf4;--border:#dfe5ef;--paper:#fff;--hover:#f7f9fd;--muted:#f1f4f9;--blue:#365fdb;--tint:#ebf1ff;--violet:#7152c5;--purple:#f2efff;--green:#098261;--mint:#e8f8f2;--orange:#ad580e;--gold:#fff3e2;--red:#c04443;--rose:#fff0ee;--wash:linear-gradient(107deg,#eff5ff,#e7eeff 61%,#e0e7ff);--shadow:0 6px 16px -8px #1b377113,0 1px 2px #19337004;--heroedge:#dce6ff;--veil:#18244142;--tag:#e1eafc}
.env15.night{color-scheme:dark;--bg:#121621;--bar:#1a202eea;--ink:#f1f5ff;--sub:#aebbd3;--line:#30394b;--border:#39455a;--paper:#1c2332;--hover:#222b3c;--muted:#283244;--blue:#9bb8ff;--tint:#283c65;--violet:#c2aafa;--purple:#362d56;--green:#62ddbc;--mint:#183e3b;--orange:#ffc282;--gold:#493324;--red:#ff9c96;--rose:#4e2b35;--wash:linear-gradient(106deg,#243354,#253658 60%,#303967);--shadow:0 6px 20px #0001;--heroedge:#344972;--veil:#080d18a0;--tag:#394766}

.env15.dpg-wrap{container:env / inline-size;background:var(--bg);color:var(--ink);padding:16px 22px 36px;min-width:0;overflow-wrap:anywhere}
.env15 {
*{box-sizing:border-box}
button,input,textarea,select{font:inherit;color:inherit}
button:where(:not(.dpg-btn)){border:0;background:none;cursor:pointer;padding:0;transition:background .16s,color .16s,border-color .16s;white-space:nowrap}
button:disabled{opacity:.48;cursor:default}
button:active:not(:disabled){transform:translateY(1px)}
:focus-visible{outline:3px solid #6089ff80;outline-offset:2px}
h1,h2,h3,h4,p{margin:0}
h1{font-size:27px;letter-spacing:-.65px;font-weight:650;line-height:1.4}
strong,h2,h3,h4,b{font-weight:600}
h2{font-size:20px}h3{font-size:16px}h4{font-size:14px}
svg{display:block;flex:none}
.i{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.i.sm{width:14px;height:14px}.i.big{width:20px;height:20px}
.flex,.btn,.bar,.line,.label,.actions,.tabs,.title,.tool,.finder,.pill,.icon,.name,.tab,.counter,.segment,.motion{display:flex;align-items:center;gap:9px}
.flex>*{min-width:0}.end{margin-left:auto}.wrap{flex-wrap:wrap}.spread{justify-content:space-between}.grow{flex:1;min-width:0}.cut{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sub,p{color:var(--sub);font-size:13px}.small{font-size:12px;color:var(--sub)}.blue{color:var(--blue)}.ok{color:var(--green)}.warn{color:var(--orange)}.bad{color:var(--red)}.violet{color:var(--violet)}
.icon{width:34px;height:34px;justify-content:center;border-radius:10px;color:var(--sub);flex:none}
.icon:hover,.link:hover,.filter:hover,.tab:hover{background:var(--muted);color:var(--ink)}
.bar .icon{margin:0 -3px}
.btn{justify-content:center;border:1px solid var(--border);border-radius:10px;background:var(--paper);min-height:36px;padding:7px 14px;box-shadow:0 1px 2px #172f6207;font-size:13px;font-weight:550;gap:7px}
.btn:hover:not(:disabled){color:var(--blue);border-color:#7399ed;background:var(--hover)}
.btn.primary{color:white;background:#3f6bef;border-color:#3f6bef;box-shadow:0 3px 7px #426bf228}
.btn.primary:hover:not(:disabled){color:white;background:#305ad6;border-color:#305ad6}
.btn.tint{background:var(--tint);color:var(--blue);border-color:transparent;box-shadow:none}
.btn.danger{background:#c14141;color:white;border-color:#c14141}.btn.danger:hover:not(:disabled){background:#aa3434;color:white;border-color:#aa3434}
.link{border-radius:8px;color:var(--blue);font-size:13px;font-weight:550;padding:6px 9px}
.dot{height:7px;width:7px;border-radius:50%;background:currentColor;display:inline-block;flex:none}
.pill{display:inline-flex;font-size:12px;color:var(--sub);background:var(--muted);padding:4px 9px;border-radius:20px;gap:6px;line-height:1.4;white-space:nowrap;font-weight:500}
.pill.info{color:var(--blue);background:var(--tint)}.pill.ok{background:var(--mint);color:var(--green)}.pill.warn{background:var(--gold);color:var(--orange)}.pill.bad{background:var(--rose);color:var(--red)}
.pill .dot{width:6px;height:6px}
main{padding:27px 0 24px}
.overview{display:grid;grid-template-columns:1.33fr 1fr;gap:18px;margin-bottom:22px}
.card{background:var(--paper);border:1px solid var(--line);border-radius:20px;box-shadow:var(--shadow)}
.feature{position:relative;isolation:isolate;overflow:hidden;padding:23px 26px;display:flex;flex-direction:column;align-items:flex-start}
.hero{background:var(--wash);border-color:var(--heroedge)}
.feature .label{font-size:13px;font-weight:550;color:var(--sub);gap:8px;height:23px}
.label .i{width:19px;height:19px}
.feature h1,.feature h2{margin-top:11px;line-height:1.38;font-size:25px;letter-spacing:-.4px}
.feature p{margin:5px 0 22px;font-size:13px;line-height:1.6}
.feature .actions{gap:10px;margin-top:auto}
.feature .actions .btn{min-height:38px}
.hero .actions .btn:not(.primary){border-color:transparent;box-shadow:0 2px 4px #193e920c}
.hero .wave{position:absolute;z-index:-1;right:-3%;width:77%;height:96%;bottom:0;mask-image:linear-gradient(102deg,transparent 16%,#000 68%);pointer-events:none}
.cloudart{width:41%;max-width:192px;position:absolute;right:3%;top:5px;z-index:-1;pointer-events:none}
.cloudcard .label{color:var(--ink);font-size:14px}.cloudcard .label .i{width:18px;color:var(--blue)}
.cloudcard .icon{position:absolute;top:14px;right:14px;width:28px;height:28px}
.cloudcard h2{font-size:23px;line-height:1.5}
.dark .wave,.dark .cloudart{opacity:.82}
.tabs{border-bottom:1px solid var(--line);padding:0 22px;min-height:66px;gap:22px}
.tab{position:relative;align-self:stretch;padding:0 4px;gap:7px;font-size:15px;font-weight:550;color:var(--sub)}
.tab.active{color:var(--blue)}
.tab.active:after{content:"";position:absolute;inset:auto 0 -1px;height:3px;border-radius:3px;background:var(--blue)}
.tab:hover{background:none}
.counter{font-size:12px;justify-content:center;color:var(--sub);background:var(--muted);padding:1px 7px;border-radius:7px;font-weight:600}
.active .counter{background:var(--tint);color:var(--blue)}
.toolbar{display:flex;align-items:center;justify-content:space-between;padding:16px 24px;gap:14px;flex-wrap:wrap}
.filters{display:flex;gap:6px;flex-wrap:wrap}
.filter{border-radius:9px;color:var(--sub);font-size:13px;padding:7px 12px;display:flex;align-items:center;gap:7px}
.filter b{font-size:12px;opacity:.9;font-variant-numeric:tabular-nums}.filter.active{color:var(--blue);background:var(--tint);font-weight:600}
.finder{height:35px;width:228px;padding:0 10px;border-radius:9px;border:1px solid var(--border);color:var(--sub);background:var(--hover)}
.finder input{width:100%;min-width:0;font:inherit;font-size:13px;border:none;background:transparent;outline:none;color:var(--ink)}
.finder:focus-within{border-color:var(--blue);box-shadow:0 0 0 3px var(--tint)}
input::placeholder,textarea::placeholder{color:var(--sub);opacity:.87}
.grid{display:grid;grid-template-columns:minmax(205px,1.45fr) minmax(132px,1fr) minmax(100px,.72fr) 124px;align-items:center;column-gap:22px;padding:0 27px}
.head{color:var(--sub);font-size:12px;font-weight:500;background:var(--hover);height:38px;border-block:1px solid var(--line)}
.head span:last-child{text-align:right;padding-right:9px}
.item{min-height:72px;border-bottom:1px solid var(--line);cursor:pointer}
.item:hover,.history:hover{background:var(--hover)}
.name{gap:12px;min-width:0;text-align:left;width:100%;overflow:hidden}
.name b{font-size:14px;display:block}.name .small{display:block;margin-top:2px;font-size:12px}
.tile{flex:none;width:38px;height:38px;display:grid;place-items:center;background:var(--tint);color:var(--blue);border-radius:12px}
.tile .i{width:21px;height:21px;stroke-width:1.8}
.t1{background:var(--purple);color:var(--violet)}.t2{color:var(--orange);background:var(--gold)}.t3{background:var(--mint);color:var(--green)}.t4{background:var(--rose);color:var(--red)}
.version{gap:7px;font-size:13px;color:var(--sub);font-variant-numeric:tabular-nums}
.status{display:inline-flex;align-items:center;gap:7px;font-size:13px;white-space:nowrap;font-weight:500}
.rowactions{gap:5px;justify-content:flex-end}.rowactions .icon{width:30px;height:30px}.rowactions .link{padding:5px 10px}.rowactions .link.sub{color:var(--sub)}.rowactions .link:hover{color:var(--blue);background:var(--tint)}
.pager{display:flex;align-items:center;justify-content:space-between;padding:14px 24px;gap:12px}
.pager .icon{width:29px;height:29px;font-size:13px}
.pager .active{color:var(--blue);background:var(--tint)}
.block{border:1px solid var(--line);border-radius:14px;overflow:hidden}
.rec{padding:14px;display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--line)}
.rec:last-child{border:0}.rec .grow{overflow-wrap:anywhere}.rec p{font-size:12.5px;margin-top:3px}

  .pill.connected{background:var(--mint);color:var(--green)}
  .env-title{margin:0 0 16px;font-size:17px}
  .item{min-height:64px}
  .listArea{overflow:hidden}
  .tabs{gap:14px;row-gap:6px;padding-block:6px}
  .tab{min-height:40px}
  .tab.active:after{bottom:-7px}
  .filter{padding:6px 9px}
  .records,.empty{padding:22px}
  .records .dpg-card{margin:16px 0 0}
  .records .dpg-card>div{padding:10px 0;border-top:1px solid var(--line);display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  .stack{display:grid;gap:14px;white-space:pre-line}
  .stack>*{min-width:0}
  .stack label input{margin-top:6px}
  .stack .rec.wrap{display:flex;gap:8px;padding:12px}
  .stack .rec{white-space:pre-line;display:block;background:var(--hover);border-radius:12px}
  dialog{width:min(570px,100vw - 24px);height:calc(100dvh - 24px);margin:12px 12px 12px auto;border:none;padding:0;border-radius:20px;background:var(--paper);color:var(--ink);box-shadow:0 24px 70px #0a173440;max-width:none;max-height:none}
  dialog[open]{display:flex;flex-direction:column}
  dialog::backdrop{background:var(--veil);backdrop-filter:blur(3px)}
  .sheetTop{padding:16px 21px;border-bottom:1px solid var(--line)}
  .sheetBody{overflow:auto;overscroll-behavior:contain;padding:20px;scrollbar-width:thin}
  .sheetBody .dpg-drawer{padding:0;border:0;margin:0;background:none}
  .sheetBody button.dpg-btn{width:auto;min-width:max-content;min-height:31px;flex-shrink:0;overflow-wrap:normal}
  .sheetBody .dpg-actions{max-width:100%}
  .sheetBody .dpg-card{border-radius:12px}
  .sheetBody .dpg-card:has(.decision){background:var(--hover);border-color:var(--line);color:var(--ink)}
  .sheetBody .dpg-drawer>.dpg-row:first-child .dpg-actions button:last-child,.sheetBody .dpg-drawer>.dpg-row:first-child>button:last-child{display:none}
  .sheetBody .dpg-drawer>.dpg-row:first-child .dpg-actions,.sheetBody .dpg-drawer>.dpg-row:first-child select{width:100%!important}
  .sheetBody .dpg-row>*,.sheetBody .dpg-list-row>*{min-width:0!important}
  .sheetBody .decision>div{font-size:13px}
  .sheetBody .decision label{font-size:13px!important}
  .sheetBody .dpg-drawer>.dpg-row:last-child{position:sticky;bottom:-20px;padding-block:12px;background:var(--paper);border-top:1px solid var(--line);margin-bottom:0}
  .dpg-card,.dpg-list,.dpg-list-row,.dpg-drawer,.dpg-row{min-width:0;max-width:100%;color:inherit}
  .dpg-list,.dpg-card,.dpg-input,.dpg-btn{background:var(--paper);color:var(--ink);border-color:var(--border)}
  .dpg-card.amber,.dpg-card.red{background:var(--gold);color:var(--orange)}
  .dpg-card.red{background:var(--rose);color:var(--red)}
  .dpg-input,select{max-width:100%;background:var(--hover)}
  .dpg-row,.dpg-actions,.dpg-list-row{flex-wrap:wrap}
  .dpg-row>*,.dpg-list-row>*,.dpg-actions>*{max-width:100%;min-width:0}
  .dpg-btn{border-radius:9px;padding:7px 11px;white-space:normal;height:auto}
  .dpg-btn.primary{color:white;background:#406bf3}
  .dpg-btn.danger{color:white;background:#bb4141}
  .dpg-btn:hover{box-shadow:0 0 0 2px var(--border)}
  .dpg-notice-bar{background:var(--tint);color:var(--ink);max-height:140px;overflow:auto}
  .sheetBody .dpg-drawer>div{margin-bottom:14px}
  .sheetBody .dpg-drawer{overflow:visible;max-height:none}
  .decision{border:1px solid var(--line);border-radius:12px;padding:12px;background:var(--paper);color:var(--ink);overflow-wrap:anywhere}
  .decision label{cursor:pointer;padding:6px;border-radius:7px}
  .decision label:has(:checked){background:var(--tint);color:var(--blue)}
  input{accent-color:#416cf2}
  @container env (max-width:980px){
    .overview{grid-template-columns:1.08fr 1fr;gap:12px}
    .feature{padding:18px}
    .feature h1,.feature h2{font-size:21px}
    .feature .btn{padding:6px 10px}
    .cloudart{width:32%;top:30px;opacity:.6}
    .grid{padding:0 17px;column-gap:12px;grid-template-columns:minmax(0,1.6fr) minmax(90px,1fr) 84px 106px}
    .tabs{padding-inline:14px}
    .toolbar{padding:12px 14px}
  }
  @container env (max-width:700px){
    .overview{grid-template-columns:1fr;margin-bottom:12px}
    .feature p{margin-bottom:11px}
    .feature .btn{min-height:32px}
    .cloudart{height:85%;width:28%;top:10px}
    .head{display:none}
    .item{grid-template-columns:minmax(0,1fr) auto;gap:5px;padding:12px}
    .version{grid-row:2;grid-column:1;padding-left:48px}
    .status{grid-row:1;grid-column:2;justify-self:end}
    .tile{width:32px;height:32px}
    .tabs{gap:10px}
    .tabs .end{margin-left:0}
    .tab{font-size:13px;padding:0}
    .tab .i{display:none}
    .pager{padding:12px}
    .finder{width:100%}
    .env-title .small{display:none}
  }
}
      `
      document.head.appendChild(style)
    }

    // ===== API 通信与全局前端缓存 =====
    let cachedState = null
    let dismissedStamp = null
    const listeners = new Set()

    function notifyListeners() {
      for (const fn of listeners) {
        try { fn(cachedState) } catch { /* ignore */ }
      }
      scheduleSyncListDots()
    }

    // ===== 在「我的 → 已安装」每行插件右侧同步渲染 🟢/🟡/🔴 状态圆点 =====
    let dotSyncTimer = null
    function scheduleSyncListDots() {
      if (typeof document === 'undefined') return
      if (dotSyncTimer) return
      dotSyncTimer = setTimeout(() => {
        dotSyncTimer = null
        syncInstalledListDots()
      }, 60)
    }

    function readRowReactKey(rowEl) {
      try {
        for (const k of Object.keys(rowEl)) {
          if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
            let fiber = rowEl[k]
            for (let depth = 0; depth < 4 && fiber; depth++) {
              if (typeof fiber.key === 'string' && fiber.key.length > 0) return fiber.key
              fiber = fiber.return
            }
          }
        }
      } catch { /* ignore */ }
      return null
    }

    function matchPluginForRow(rowEl, labelText, plugins, byId, byDisplay) {
      // 1. 优先读 React Fiber key（精确匹配包名，不受中英文/繁简翻译影响）
      const rKey = readRowReactKey(rowEl)
      if (rKey) {
        const cleaned = rKey.replace(/^(?:bundle|pkg|package|plugin|row):/i, '')
        if (byId.has(cleaned)) return byId.get(cleaned)
        for (const p of plugins) {
          if (cleaned === p.id || cleaned.endsWith(`/${p.id}`) || cleaned.startsWith(`${p.id}:`)) return p
        }
      }
      // 2. 按展示文字匹配（包名或本地化标题）
      const txt = String(labelText || '').trim()
      if (!txt) return null
      if (byId.has(txt)) return byId.get(txt)
      if (byDisplay.has(txt.toLowerCase())) return byDisplay.get(txt.toLowerCase())
      // 括号里带包名的情况，如 "上下文 (dsh-context)"
      const paren = txt.match(/\(([^)]+)\)/)
      if (paren && byId.has(paren[1].trim())) return byId.get(paren[1].trim())
      return null
    }

    function syncInstalledListDots() {
      if (typeof document === 'undefined' || !cachedState?.plugins) return
      const plugins = cachedState.plugins
      const byId = new Map()
      const byDisplay = new Map()
      for (const p of plugins) {
        byId.set(p.id, p)
        for (const dn of p.displayNames || []) {
          byDisplay.set(String(dn).toLowerCase(), p)
        }
      }

      const rows = document.querySelectorAll('[class*="entryRow"]')
      for (const row of rows) {
        const btn = row.querySelector('[class*="entry"]:not([class*="entryRow"]):not([class*="entryTitle"])') || row.querySelector('button')
        const labelEl = row.querySelector('[class*="label"]')
        if (!btn || !labelEl) continue

        const matched = matchPluginForRow(row, labelEl.textContent, plugins, byId, byDisplay)
        const existing = btn.querySelector('.dpg-list-dot')
        if (!matched) {
          if (existing) existing.remove()
          continue
        }

        const cls = (matched.status === 'paused' || matched.status === 'issue')
          ? 'red'
          : matched.status === 'disabled'
          ? 'gray'
          : matched.status === 'bridged'
          ? 'amber'
          : 'green'
        const statusLabel = matched.status === 'paused'
          ? '🔴 已暂停'
          : matched.status === 'issue'
          ? (matched.issueKind === 'pending-deps' ? '🔴 等待依赖' : '🔴 启动异常')
          : matched.status === 'disabled'
          ? '⚪ 主动停用'
          : matched.status === 'bridged'
          ? '🟡 跨版放行'
          : '🟢 原生兼容'
        const tip = `${statusLabel}：${matched.reason}`

        if (existing) {
          const wantClass = `dpg-list-dot ${cls}`
          if (existing.className !== wantClass) existing.className = wantClass
          if (existing.title !== tip) existing.title = tip
        } else {
          const dot = document.createElement('span')
          dot.className = `dpg-list-dot ${cls}`
          dot.title = tip
          dot.setAttribute('aria-label', statusLabel)
          btn.appendChild(dot)
        }
      }
    }

    function installListDotObserver() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      if (window.__dshPluginGuardDotObs__) return
      const obs = new MutationObserver(() => {
        if (cachedState?.plugins) scheduleSyncListDots()
      })
      obs.observe(document.body || document.documentElement, { childList: true, subtree: true })
      window.__dshPluginGuardDotObs__ = obs
    }

    async function apiCall(method, endpoint, body) {
      const headers = { 'x-dsh-plugin-guard': '1' }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const opts = { method, headers, credentials: 'same-origin' }
      if (body !== undefined) opts.body = JSON.stringify(body)
      const res = await fetch(`${API}${endpoint}`, opts)
      const data = await res.json()
      if (!data || data.ok !== true) {
        throw new Error(data?.error?.message || `请求失败 (${res.status})`)
      }
      return data.value
    }

    async function refreshState() {
      try {
        cachedState = await apiCall('GET', '/state')
        notifyListeners()
      } catch { /* host may still be booting */ }
      return cachedState
    }

    function useGuardState() {
      const [state, setState] = useState(cachedState)
      useEffect(() => {
        const fn = s => setState(s ? { ...s } : null)
        listeners.add(fn)
        if (!cachedState) void refreshState()
        return () => { listeners.delete(fn) }
      }, [])
      return state
    }

    function subjectPkgName(subject) {
      if (!subject || typeof subject !== 'object') return null
      if (typeof subject.pkg?.name === 'string') return subject.pkg.name
      if (typeof subject.name === 'string') return subject.name
      if (typeof subject.packageName === 'string') return subject.packageName
      return null
    }

    async function copyToClipboard(text) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }

    // ===== 1. 全局浮动提醒横幅（shell.overlay） =====
    function TopGuardBanner() {
      const state = useGuardState()
      const [localDismissed, setLocalDismissed] = useState(dismissedStamp)
      const [busy, setBusy] = useState(false)
      const [copied, setCopied] = useState(false)

      if (!state) return null
      const stamp = `${state.lastRunAt || ''}|${Boolean(state.pendingRestart)}|${state.selfCheck?.ok !== false}`
      if (localDismissed === stamp || dismissedStamp === stamp) return null

      const scFailed = state.selfCheck && state.selfCheck.ok === false
      const issuePlugins = (state.plugins || []).filter(p => p.status === 'issue')
      const bridgedWithErrors = (state.plugins || []).find(
        p => p.status === 'bridged' && (p.runtimeErrorCount || 0) >= 2
      )

      const doRestart = async () => {
        setBusy(true)
        try {
          const r = await apiCall('POST', '/restart')
          if (!r.scheduled && r.message) window.alert(r.message)
        } catch (err) {
          window.alert(err.message)
        } finally {
          setBusy(false)
        }
      }

      const dismiss = () => {
        dismissedStamp = stamp
        setLocalDismissed(stamp)
      }

      if (scFailed) {
        return h('div', { className: 'dpg-banner danger' },
          h('span', null, '🚨'),
          h('div', { style: { flex: 1 } },
            h('strong', null, '环境管理器自检失败（已锁定全部配置写入）：'),
            ' 检测到 DSH 结构变化，为保护配置安全已停止写入。请复制诊断简报交给 AI 快速修复本插件。'
          ),
          h('button', {
            className: 'dpg-btn danger sm',
            onClick: async () => {
              await copyToClipboard(state.selfCheck?.brief || 'dsh-environment-manager 自检失败')
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            },
          }, copied ? '✓ 已复制' : '📋 复制给 AI 修复'),
          h('button', { className: 'dpg-btn sm', onClick: dismiss }, '✕')
        )
      }

      if (state.pendingRestart) {
        const bridgedCount = (state.plugins || []).filter(p => p.status === 'bridged').length
        const pausedCount = (state.plugins || []).filter(p => p.status === 'paused').length
        return h('div', { className: 'dpg-banner info' },
          brandIcon(24),
          h('div', { style: { flex: 1 } },
            h('strong', null, `DSH ${state.lastDshVersion || ''} 插件配置已更新：`),
            `当前跨版放行 ${bridgedCount} 个`,
            pausedCount > 0 ? `，已暂停 ${pausedCount} 个` : '',
            '。重启后即可生效。'
          ),
          h('button', { className: 'dpg-btn primary sm', disabled: busy, onClick: doRestart }, busy ? '正在重启…' : '⚡ 立即重启'),
          h('button', { className: 'dpg-btn sm', onClick: dismiss }, '稍后')
        )
      }

      if (issuePlugins.length > 0) {
        const names = issuePlugins.slice(0, 3).map(p => p.id).join('、')
        const first = issuePlugins[0]
        return h('div', { className: 'dpg-banner warn' },
          h('span', null, '🔴'),
          h('div', { style: { flex: 1 } },
            h('strong', null, `检测到 ${issuePlugins.length} 个插件未正常运行：`),
            `${names}${issuePlugins.length > 3 ? ' 等' : ''}（${first.issueKind === 'pending-deps' && first.missingServices?.length ? `等待依赖 ${first.missingServices.join(', ')}` : '启动异常'}），请前往「插件 → 环境管理」查看详情。`
          ),
          h('button', { className: 'dpg-btn sm', onClick: dismiss }, '知道了')
        )
      }

      if (bridgedWithErrors) {
        return h('div', { className: 'dpg-banner warn' },
          h('span', null, '🕵️'),
          h('div', { style: { flex: 1 } },
            h('strong', null, `黑匣子捕获运行报错：`),
            `跨版插件 ${bridgedWithErrors.id} 连续报错 ${bridgedWithErrors.runtimeErrorCount} 次（${bridgedWithErrors.lastRuntimeError || '运行异常'}）`
          ),
          h('button', {
            className: 'dpg-btn danger sm',
            onClick: async () => {
              await apiCall('POST', '/pause', { id: bridgedWithErrors.id, reason: `运行期报错：${bridgedWithErrors.lastRuntimeError}` })
              await refreshState()
              dismiss()
            },
          }, '一键暂停'),
          h('button', { className: 'dpg-btn sm', onClick: dismiss }, '忽略')
        )
      }

      return null
    }

    // ===== 2. 详情页标题旁徽章（plugins.detail.badge） =====
    function DetailBadge({ subject }) {
      const state = useGuardState()
      const pkgName = subjectPkgName(subject)
      if (!state || !pkgName) return null
      const item = (state.plugins || []).find(p => p.id === pkgName)
      if (!item || item.status === 'native') return null
      if (item.status === 'paused') {
        return h('span', { className: 'dpg-badge red' }, '🔴 已暂停')
      }
      if (item.status === 'issue') {
        return h('span', { className: 'dpg-badge red' }, item.issueKind === 'pending-deps' ? '🔴 等待依赖' : '🔴 启动异常')
      }
      if (item.status === 'disabled') {
        return h('span', { className: 'dpg-badge blue' }, '⚪ 主动停用')
      }
      return h('span', { className: 'dpg-badge amber' }, '🟡 跨版放行')
    }

    // ===== 3. 详情页状态小卡（plugins.detail.section） =====
    function DetailSection({ subject }) {
      const state = useGuardState()
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const pkgName = subjectPkgName(subject)
      if (!state || !pkgName) return null
      const item = (state.plugins || []).find(p => p.id === pkgName)
      if (!item) return null

      const scFailed = state.selfCheck && state.selfCheck.ok === false
      const cardCls = (item.status === 'paused' || item.status === 'issue')
        ? 'red'
        : item.status === 'disabled'
        ? ''
        : item.status === 'bridged'
        ? 'amber'
        : 'green'
      const heading = item.status === 'paused'
        ? '🔴 环境管理器状态：已暂停（保留配置，未卸载）'
        : item.status === 'issue'
        ? (item.issueKind === 'pending-deps'
          ? '🔴 环境管理器状态：卡在「等待依赖」（未实际运行）'
          : '🔴 环境管理器状态：启动异常（加载失败）')
        : item.status === 'disabled'
        ? '⚪ 环境管理器状态：主动停用（保留配置，已做静态预检）'
        : item.status === 'bridged'
        ? '🟡 环境管理器状态：跨版放行中'
        : '🟢 环境管理器状态：原生兼容'

      const onPause = async () => {
        setBusy(true); setMsg('')
        try {
          await apiCall('POST', '/pause', { id: item.id })
          await refreshState()
          setMsg('已暂停，重启 DSH 后生效。')
        } catch (e) { setMsg(e.message) } finally { setBusy(false) }
      }

      const onResume = async () => {
        setBusy(true); setMsg('')
        try {
          await apiCall('POST', '/resume', { id: item.id })
          const next = await refreshState()
          const after = (next?.plugins || []).find(p => p.id === item.id)
          if (after?.status === 'paused') {
            setMsg(`体检发现该插件暂不兼容，已自动隔离暂停以保护稳定：${after.reason}`)
          } else {
            setMsg('已重新体检并启用，重启 DSH 后生效。')
          }
        } catch (e) { setMsg(e.message) } finally { setBusy(false) }
      }

      const onCopyBrief = async () => {
        try {
          const r = await apiCall('GET', `/brief?id=${encodeURIComponent(item.id)}`)
          await copyToClipboard(r.brief)
          setMsg('已复制给 AI 的修复诊断简报到剪贴板。')
        } catch (e) { setMsg(e.message) }
      }

      const onCrossUpdate = async () => {
        if (!item.availableUpdate?.latest) return
        setBusy(true); setMsg(`正在跨版更新到 v${item.availableUpdate.latest}（已自动记录旧版以备回退）…`)
        try {
          const r = await apiCall('POST', '/update-plugin', { id: item.id, version: item.availableUpdate.latest })
          cachedState = r.state
          notifyListeners()
          setMsg(`已更新至 v${r.toVersion} 并自动续签通行证，点击右下角「立即重启」生效。`)
        } catch (e) { setMsg(`更新失败：${e.message}`) } finally { setBusy(false) }
      }

      const onRollback = async () => {
        if (!item.previousVersion) return
        setBusy(true); setMsg(`正在回退到上一版本 v${item.previousVersion}…`)
        try {
          const r = await apiCall('POST', '/update-plugin', { id: item.id, version: item.previousVersion, rollback: true })
          cachedState = r.state
          notifyListeners()
          setMsg(`已回退至 v${r.toVersion}，点击右下角「立即重启」生效。`)
        } catch (e) { setMsg(`回退失败：${e.message}`) } finally { setBusy(false) }
      }

      const onDismissRollback = async () => {
        setBusy(true); setMsg('')
        try {
          cachedState = await apiCall('POST', '/dismiss-rollback', { id: item.id })
          notifyListeners()
          setMsg('已确认新版稳定，回退记录已清理。')
        } catch (e) { setMsg(e.message) } finally { setBusy(false) }
      }

      const extraBtns = []
      if (!scFailed && item.availableUpdate?.latest) {
        extraBtns.push(
          h('button', { key: 'upd', className: 'dpg-btn primary sm', disabled: busy, onClick: onCrossUpdate },
            item.availableUpdate.blockedByOfficial
              ? `⬆ 跨版更新到 v${item.availableUpdate.latest}`
              : `⬆ 更新到 v${item.availableUpdate.latest}`
          )
        )
      }
      if (!scFailed && item.previousVersion) {
        extraBtns.push(
          h('span', { key: 'rb', className: 'dpg-split' },
            h('button', { className: 'dpg-btn amber sm', disabled: busy, onClick: onRollback }, `↩ 回退到 v${item.previousVersion}`),
            h('button', {
              className: 'dpg-btn amber sm',
              disabled: busy,
              title: '确认不需要回退，移除此按钮并清理回退记录',
              'aria-label': '清理回退记录',
              onClick: onDismissRollback,
            }, '×')
          )
        )
      }

      return h('div', { className: `dpg-card ${cardCls}`, style: { marginTop: '14px' } },
        h('div', { className: 'dpg-row', style: { marginBottom: '6px' } },
          h('strong', null, heading),
          h('span', { style: { fontSize: '11px', opacity: 0.75 } }, `声明：${item.declared}`)
        ),
        h('div', { style: { fontSize: '12.5px', marginBottom: '10px', opacity: 0.9 } }, item.reason),
        item.availableUpdate
          ? h('div', { style: { fontSize: '12px', marginBottom: '10px', color: '#1d4ed8' } },
              `检测到新版本 v${item.availableUpdate.latest}（新版声明：${item.availableUpdate.declared}${item.availableUpdate.blockedByOfficial ? '，官方更新器已拦截，可在此跨版更新并自动续签通行证' : ''}）。`
            )
          : null,
        h('div', { className: 'dpg-actions' },
          scFailed
            ? h('span', { style: { fontSize: '12px', color: '#dc2626' } }, '环境管理器自检未通过，已锁定修改。')
            : item.status === 'paused' || item.status === 'disabled'
            ? [
                ...extraBtns,
                h('button', { key: 'res', className: 'dpg-btn primary sm', disabled: busy, onClick: onResume }, item.status === 'disabled' ? '▶ 启用并体检' : '↻ 重新体检并恢复'),
                h('button', { key: 'ai', className: 'dpg-btn sm', onClick: onCopyBrief }, '📋 复制给 AI 的修复诊断'),
              ]
            : item.status === 'issue'
            ? [
                ...extraBtns,
                h('button', { key: 'pau', className: 'dpg-btn danger sm', disabled: busy, onClick: onPause }, '⏸ 暂停此插件'),
                h('button', { key: 'ai', className: 'dpg-btn primary sm', onClick: onCopyBrief }, '📋 复制给 AI 的修复诊断'),
              ]
            : item.status === 'bridged'
            ? [
                ...extraBtns,
                h('button', { key: 'pau', className: 'dpg-btn danger sm', disabled: busy, onClick: onPause }, '⏸ 用着有小 bug，先暂停'),
                h('button', { key: 'ai', className: 'dpg-btn sm', onClick: onCopyBrief }, '📋 复制诊断信息'),
              ]
            : extraBtns.length > 0
            ? extraBtns
            : h('span', { style: { fontSize: '12px', opacity: 0.8 } }, '版本完全匹配，无需干预。')
        ),
        msg ? h('div', { style: { marginTop: '8px', fontSize: '12px', fontWeight: 600 } }, msg) : null
      )
    }

    // ===== 4. 「插件」页顶部「环境管理」总览标签页（plugins.tab） =====
const paths={
right:'M9 5l7 7-7 7',down:'M5 9l7 7 7-7',back:'M15 5l-7 7 7 7',close:'M6 6l12 12M6 18L18 6',
chip:'M7 4h10q3 0 3 3v10q0 3-3 3H7q-3 0-3-3V7q0-3 3-3ZM9 9h6v6H9zM9 1v3m6-3v3M9 20v3m6-3v3M1 9h3m-3 6h3m16-6h3m-3 6h3',
gear:'M4 7h4m4 0h8M4 17h9m4 0h3M12 7a2 2 0 1 1 -4 0 2 2 0 1 1 4 0ZM17 17a2 2 0 1 1 -4 0 2 2 0 1 1 4 0Z',
moon:'M21 14A9.3 9.3 0 0 1 10 3a9.1 9.1 0 1 0 11 11Z',sun:'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0Z',
check:'M5 12l4.5 4.5L19 7',ok:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6',
info:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v5m0-9v.5',
stop:'M7 5h10q2 0 2 2v10q0 2-2 2H7q-2 0-2-2V7q0-2 2-2Z',
download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
cloud:'M7 18h11a4.6 4.6 0 0 0 .2-9.2A6.6 6.6 0 0 0 5.5 10 4.1 4.1 0 0 0 7 18Z',
shield:'M12 2 3.8 5v6c0 5.4 4.8 9.1 8.2 11 3.4-1.9 8.2-5.6 8.2-11V5L12 2Zm-4 9 3 3 5-5',
refresh:'M20 5v5h-5M4 19v-5h5M20 10a8.3 8.3 0 0 0-15-3M4 14a8.3 8.3 0 0 0 15 3',
arrow:'M4 12h16m-6-6 6 6-6 6',up:'M12 19V4m-6 6 6-6 6 6',upload:'M12 15V3M7 8l5-5 5 5M4 16v4h16v-4',
undo:'M4 10a8.2 8.2 0 1 1 1 6M4 5v5h5M12 7v5l3 2',
folder:'M3 6q0-2 2-2h5l2 3h8q1.5 0 1.5 2v9q0 2-2 2H5q-2 0-2-2Z',
search:'M17 17l5 5M19 11a8 8 0 1 1-16 0 8 8 0 1 1 16 0Z',
grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
book:'M5 3h14v18H5q-2 0-2-2V5q0-2 2-2Zm3 0v18m3-14h5m-5 4h3',
flow:'M4 14h5v6H3v-6Zm11 0h6v6h-6ZM9 3h6v5H9zM12 8v3M6 14v-3h12v3',
terminal:'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2Zm2 5 3 3-3 3m6 0h5',
browser:'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM2 9h20M6 6.5h.2m3 0h.2',
layers:'m2 8 10-5 10 5-10 5ZM3 12l9 5 9-5M3 16l9 5 9-5',
bolt:'M13 2 4 14h7l-1 8 10-13h-8z',
chat:'M21 14q0 4-4 4h-6l-6 4v-4q-2 0-2-4V7q0-4 4-4h10q4 0 4 4zM7 9h10M7 13h6',
lock:'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM8 10V7a4 4 0 1 1 8 0v3m-4 4v3',
screen:'M3 4h18v13H3zM12 17v4m-4 0h8',
more:'M5 12h.1m6.9 0h.1m6.9 0h.1',plus:'M12 5v14m-7-7h14',
pause:'M8 5v14m8-14v14',diag:'M2 12h5l3-8 4 16 3-8h5',
trash:'M4 6h16m-11 0V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7',
settings:'M10 2h4l.6 2.5 2.1.9L19 4l2.8 3.6-1.6 2.2.2 2.2 2 1.7-1.6 4-2.8-.1-1.5 1.5-.3 2.6h-8l-.4-2.6-1.5-1.5-2.7.1-1.5-4 2-1.7.1-2.2-1.6-2.2L5 4l2.4 1.4 2-.9ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z'
}
const wave='<svg class="wave" aria-hidden="true" viewBox="0 0 340 150" preserveAspectRatio="none"><defs><linearGradient id="dpg15-r"><stop stop-color="#6399ff" stop-opacity="0"/><stop offset=".32" stop-color="#469fff" stop-opacity=".18"/><stop offset=".63" stop-color="#5378ff" stop-opacity=".7"/><stop offset="1" stop-color="#9462fb" stop-opacity=".84"/></linearGradient></defs><g fill="none" stroke="url(#dpg15-r)" stroke-width=".92">'+Array.from({length:51},(_,j)=>{
const f=j/50;return '<path d="M0 '+(95+75*f)+' C115 '+(179-75*f)+' 135 '+(5+120*f)+' 208 '+(68+46*f)+' S300 '+(155-158*f)+' 366 '+(16+17*f)+'"/>'}).join('')+'</g></svg>';

const cloudArt=`<svg class="cloudart" viewBox="0 0 212 175" aria-hidden="true"><defs>
<linearGradient id="dpg15-base" x1="0%" y1="10%" x2="90%" y2="90%"><stop stop-color="#9acaff"/><stop offset=".53" stop-color="#4279fa"/><stop offset="1" stop-color="#776afe"/></linearGradient>
<linearGradient id="dpg15-glass" x2="0.95" y2="0.65"><stop stop-color="#f3fbff"/><stop offset=".48" stop-color="#aecaff"/><stop offset="1" stop-color="#adb0ff"/></linearGradient>
<linearGradient id="dpg15-cl" x1=".1" y1="0" x2=".95" y2=".86"><stop stop-color="white"/><stop offset=".45" stop-color="#f9fdff"/><stop offset="1" stop-color="#c9dcff"/></linearGradient>
<radialGradient id="dpg15-halo"><stop stop-color="#73adff" stop-opacity=".48"/><stop offset="1" stop-color="#909dff" stop-opacity="0"/></radialGradient>
<path id="dpg15-plane" d="M36 6 99-24q7-3 14 0l64 30q9 4 0 9l-64 30q-7 3-14 0L36 15q-9-5 0-9Z"/>
<path id="dpg15-cloud" d="M79 106a19 19 0 0 1-2-38 29 29 0 0 1 56-5 21.5 21.5 0 1 1 4 43Z"/>
</defs>
<ellipse cx="103" cy="113" rx="105" ry="62" fill="url(#dpg15-halo)"/>
<g transform="translate(0 108)"><use href="#dpg15-plane" y="4" fill="url(#dpg15-base)"/><use href="#dpg15-plane" fill="url(#dpg15-base)" stroke="#abc5ff"/></g>
<g transform="translate(0 94)"><use href="#dpg15-plane" y="4" fill="url(#dpg15-base)" opacity=".63"/><use href="#dpg15-plane" fill="url(#dpg15-glass)" opacity=".87" stroke="white" stroke-opacity=".9"/></g>
<use href="#dpg15-plane" y="78" fill="url(#dpg15-glass)" fill-opacity=".65" stroke="white" stroke-width="1.4"/>
<g transform="translate(-1 -11)"><use href="#dpg15-cloud" x="5" y="5" fill="url(#dpg15-base)"/><use href="#dpg15-cloud" fill="url(#dpg15-cl)" stroke="white" stroke-width="1.7"/>
<path d="M108 94V64m-12 12 12-12 12 12" stroke="#608afb" stroke-width="5.5" stroke-linecap="round" fill="none" stroke-linejoin="round"/></g>
<g fill="#7294fd"><path d="M46 31q0 9 9 9-9 0-9 9 0-9-9-9 9 0 9-9M165 19q0 8 8 8-8 0-8 8 0-8-8-8 8 0 8-8"/><circle cx="38" cy="67" r="2.5"/><circle cx="178" cy="72" r="2"/></g></svg>`;

    const glyph=(icon,cls='')=>h('svg',{viewBox:'0 0 24 24',className:'i '+cls,'aria-hidden':true},h('path',{d:paths[icon],strokeWidth:icon==='more'?3.5:undefined}))
    // Static decorative SVG only; no plugin or remote data is inserted here.
    const art=svg=>h('span',{'aria-hidden':true,style:{display:'contents'},dangerouslySetInnerHTML:{__html:svg}})
    function Sheet({title,close,children,toast}){
      const ref=useRef(null), body=useRef(null)
      useEffect(()=>{const d=ref.current;d.showModal();return ()=>d.close()},[])
      useEffect(()=>{body.current.scrollTop=0},[title])
      return h('dialog',{ref,'aria-label':title,onCancel:e=>{e.preventDefault();close()},onClick:e=>{if(e.target===ref.current)close()}},
        h('div',{className:'flex sheetTop spread'},h('h2',null,title),h('button',{className:'icon','aria-label':'关闭侧栏',onClick:close},glyph('close'))),
        toast,h('div',{className:'sheetBody',ref:body},children))
    }
    function GuardOverviewTab({ openPackage }) {
      const state = useGuardState()
      const [filter, setFilter] = useState('all')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [panel, setPanel] = useState(null) // null | 'github' | 'pluginsMd' | 'import' | 'exact' | 'brief'
      const [briefText, setBriefText] = useState('')
      const [ghMode, setGhMode] = useState('browser') // 'browser' | 'token'
      const [ghToken, setGhToken] = useState('')
      const [ghRepo, setGhRepo] = useState('dsh-plugin-config')
      const [deviceFlow, setDeviceFlow] = useState(null)
      const [deviceOpened, setDeviceOpened] = useState(false)
      const [exactSpec, setExactSpec] = useState('')
      const [pulledInfo, setPulledInfo] = useState(null)
      const [importText, setImportText] = useState('')
      const [importFilename, setImportFilename] = useState('')
      const [importPreview, setImportPreview] = useState(null)
      const [showImportHelp, setShowImportHelp] = useState(false)
      const fileInputRef = useRef(null)
      const [restoreJob, setRestoreJob] = useState(null)

      // ===== v0.5 环境快照云同步抽屉状态（默认全收起） =====
      const [snapDrawer, setSnapDrawer] = useState(null) // null | 'push' | 'pull' | 'scope'
      const [pushPreview, setPushPreview] = useState(null)
      const [pushNote, setPushNote] = useState('')
      const [confirmDeletes, setConfirmDeletes] = useState({})
      const [pullHistory, setPullHistory] = useState([])
      const [selectedCommitSha, setSelectedCommitSha] = useState('')
      const [backups,setBackups]=useState(null)
      const [pullPreview, setPullPreview] = useState(null)
      const [conflictChoices, setConflictChoices] = useState({})
      const [versionChoices,setVersionChoices]=useState({})
      const [unpinnedChoices, setUnpinnedChoices] = useState({})
      const [onlyDirectoryId, setOnlyDirectoryId] = useState('')
      const [customPathMap, setCustomPathMap] = useState({})
      const [snapRestoreJob, setSnapRestoreJob] = useState(null)
      const [showAddRule, setShowAddRule] = useState(false)
      const [newRuleName, setNewRuleName] = useState('')
      const [newRulePath, setNewRulePath] = useState('')
      const [newRuleMode, setNewRuleMode] = useState('scripts-config')
      const [newRuleOptional, setNewRuleOptional] = useState(false)
      const [newRuleInclude, setNewRuleInclude] = useState('.py, .js, .json, .yml, .ps1, .bat, .ini')
      const [newRuleExclude, setNewRuleExclude] = useState('.log, .gguf, engine, __pycache__')
      const [dirPreview, setDirPreview] = useState(null)
      const [tab,setTab]=useState(0)
      const [query,setQuery]=useState('')
      const [page,setPage]=useState(1)
      const [detail,setDetail]=useState(null)
      const [review,setReview]=useState(null)
      const [fields,setFields]=useState({url:'',username:'',password:'',label:'',remember:false,auto:true})
      const [cursor,setCursor]=useState(null)
      const [library,setLibrary]=useState(null)
      const [match,setMatch]=useState('')
      const [archivePage,setArchivePage]=useState(0)
      const [editing,setEditing]=useState(null)
      const [linkDirs,setLinkDirs]=useState({})
      const [dark,setDark]=useState(()=>document.documentElement.matches('.dark,[data-theme=dark]')||window.matchMedia?.('(prefers-color-scheme: dark)').matches||false)
      const table=useRef(null)
      useEffect(()=>{
        const d=state?.destination
        if(d?.provider!=='webdav'||!d.auto||d.connected)return
        const id=setInterval(()=>{void refreshState()},d.status==='正在自动连接'?2500:30000)
        return ()=>clearInterval(id)
      },[state?.destination?.auto,state?.destination?.connected,state?.destination?.status])

      // 浏览器 OAuth 设备码授权：在打开浏览器后自动后台轮询，用户在网页点完确认即自动完成绑定
      useEffect(() => {
        if (!deviceFlow || !deviceFlow.deviceCode) return
        let cancelled = false
        let timer = null
        let intervalMs = Math.max(5000, (deviceFlow.interval || 5) * 1000)

        const pollOnce = async () => {
          if (cancelled) return
          try {
            const r = await apiCall('POST', '/github/device/poll', {
              deviceCode: deviceFlow.deviceCode,
              repoName: ghRepo,
            })
            if (cancelled) return
            if (r.status === 'authorized') {
              setDeviceFlow(null)
              setPanel(null)
              await refreshState()
              setNotice(`浏览器授权成功！已绑定私有仓库 ${r.github.repo}${r.repoCreated ? '（已自动创建）' : ''}。`)
              return
            }
            if (r.interval) intervalMs = Math.max(intervalMs, r.interval * 1000)
          } catch (err) {
            if (cancelled) return
            setDeviceFlow(null)
            setNotice(err.message)
            return
          }
          if (!cancelled) timer = setTimeout(pollOnce, intervalMs)
        }

        timer = setTimeout(pollOnce, intervalMs)
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [deviceFlow?.deviceCode, ghRepo])

      useEffect(() => {
        if (!restoreJob || !restoreJob.running) return
        const id = setInterval(async () => {
          try {
            const st = await apiCall('GET', '/github/restore-status')
            setRestoreJob(st)
            if (!st.running) {
              clearInterval(id)
              await refreshState()
              if (st.summary) setNotice(st.summary)
            }
          } catch { /* ignore */ }
        }, 1500)
        return () => clearInterval(id)
      }, [restoreJob?.running])

      useEffect(() => {
        if (!snapRestoreJob || !snapRestoreJob.running) return
        const id = setInterval(async () => {
          try {
            const st = await apiCall('GET', '/snapshot/restore-status')
            setSnapRestoreJob(st)
            if (!st.running) {
              clearInterval(id)
              await refreshState()
              if (st.summary) setNotice(st.summary)
              setPullPreview(null);setSnapDrawer(null);setTab(0)
            }
          } catch { /* ignore */ }
        }, 1200)
        return () => clearInterval(id)
      }, [snapRestoreJob?.running])

      const runRecheck = useCallback(async () => {
        setBusy(true); setNotice('')
        try {
          cachedState = await apiCall('POST', '/recheck', {})
          notifyListeners()
          const st = cachedState || {}
          if (st.appliedThisRun === false) {
            const n = st.pendingFixes || 0
            setNotice(n > 0
              ? `体检完成（只读，未改动任何配置）：发现 ${n} 项可应用的修复，点击「应用修复」写入 compatibility.json / package.json。`
              : '体检完成（只读，未改动任何配置）：当前没有待应用的修复。')
          } else {
            setNotice('体检完成，已按当前 DSH 版本刷新状态。')
          }
        } catch (e) { setNotice(`体检失败：${e.message}`) } finally { setBusy(false) }
      }, [])

      // 明确由用户点击后才写入官方配置（compatibility.json / package.json，写前自动备份 .bak-plugin-guard）
      const runApply = useCallback(async () => {
        setBusy(true); setNotice('')
        try {
          cachedState = await apiCall('POST', '/recheck', { apply: true })
          notifyListeners()
          const st = cachedState || {}
          setNotice(st.pendingRestart
            ? '已应用修复并写入配置（写入前已备份 .bak-plugin-guard），请点击「⚡ 立即重启生效」。'
            : '已应用修复：当前没有需要重启才能生效的变更。')
        } catch (e) { setNotice(`应用修复失败：${e.message}`) } finally { setBusy(false) }
      }, [])

      if (!state) {
        return h('div', { className: 'dpg-wrap' }, '正在读取环境管理器状态…')
      }

      const plugins = state.plugins || []
      const scOk = state.selfCheck?.ok !== false
      const gh = state.github || { connected: false }
      const counts = {
        all: plugins.length,
        active: plugins.filter(p => p.status === 'native' || p.status === 'bridged').length,
        disabled: plugins.filter(p => p.status === 'disabled').length,
        quarantined: plugins.filter(p => p.status === 'paused').length,
        broken: plugins.filter(p => p.status === 'issue').length,
        red: plugins.filter(p => p.status === 'paused' || p.status === 'issue').length,
        bridged: plugins.filter(p => p.status === 'bridged').length,
        native: plugins.filter(p => p.status === 'native').length,
      }
      const rank = s => (s === 'issue' ? 0 : s === 'paused' ? 1 : s === 'bridged' ? 2 : s === 'native' ? 3 : 4)
      const rows = plugins
        .filter(p=>[p.id,...(p.displayNames||[])].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
        .filter(p => (filter==='update'&&p.availableUpdate?.latest) || filter === 'all' || (filter === 'red' ? (p.status === 'paused' || p.status === 'issue') : p.status === filter))
        .slice()
        .sort((a, b) => rank(a.status) - rank(b.status) || a.id.localeCompare(b.id))

      const handlePause = async id => {
        setBusy(true); setNotice('')
        try {
          await apiCall('POST', '/pause', { id })
          await refreshState()
          setNotice(`已暂停 ${id}，点击「立即重启」生效。`)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleResume = async id => {
        setBusy(true); setNotice('')
        try {
          await apiCall('POST', '/resume', { id })
          const next = await refreshState()
          const after = (next?.plugins || []).find(p => p.id === id)
          if (after?.status === 'paused') {
            setNotice(`体检发现 ${id} 暂不兼容，已自动隔离暂停以保护稳定：${after.reason}`)
          } else {
            setNotice(`已重新体检并启用 ${id}，点击「立即重启」生效。`)
          }
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleOpenBrief = async id => {
        try {
          const r = await apiCall('GET', `/brief?id=${encodeURIComponent(id)}`)
          setBriefText(r.brief)
          setPanel('brief')
        } catch (e) { setNotice(e.message) }
      }

      const handleToggleAutoFix = async () => {
        setBusy(true); setNotice('')
        const next = !(state.settings?.autoFix === true)
        try {
          await apiCall('POST', '/settings', { autoFix: next })
          if (next) {
            // 刚开启自动修复：立即按新设置体检一次
            cachedState = await apiCall('POST', '/recheck', {})
            notifyListeners()
            setNotice('已开启「启动时自动应用修复」：启动体检与重新体检会自动写入 compatibility.json / package.json（写前备份 .bak-plugin-guard）。')
          } else {
            await refreshState()
            setNotice('已切换为「只读体检」：启动时只检测、不改写任何 DSH 配置；需要修复时请点击「✅ 应用修复」。')
          }
        } catch (e) { setNotice(`保存设置失败：${e.message}`) } finally { setBusy(false) }
      }

      const handleRestart = async () => {
        setBusy(true)
        try {
          const r = await apiCall('POST', '/restart')
          if (!r.scheduled && r.message) setNotice(r.message)
          else setNotice('正在重启 DeepSeek Harness…')
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleGhConnect = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/github/connect', { token: ghToken, repoName: ghRepo })
          setGhToken('')
          setPanel(null)
          await refreshState()
          setNotice(`已连接 GitHub (${r.github.repo})${r.repoCreated ? '，并自动创建了私有仓库' : ''}！`)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleStartDeviceFlow = async () => {
        setBusy(true); setNotice(''); setDeviceOpened(false)
        try {
          // 先只获取 8 位授权码并展示清楚两步说明，不立刻强行弹走窗口，等用户看明白再一键复制并打开浏览器
          const flow = await apiCall('POST', '/github/device/start', { autoOpen: false })
          setDeviceFlow(flow)
          await copyToClipboard(flow.userCode)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleCopyAndOpenDevice = async () => {
        if (!deviceFlow) return
        const copiedOk = await copyToClipboard(deviceFlow.userCode)
        setDeviceOpened(true)
        await handleOpenGithubUrl(deviceFlow.verificationUri)
        setNotice(
          copiedOk
            ? `已复制授权码 ${deviceFlow.userCode} 并打开浏览器：在 GitHub 网页输入框直接按 Ctrl+V（Mac 按 ⌘+V）粘贴，点 Continue → Authorize 即可，这边会自动完成绑定。`
            : `已打开 GitHub 授权页，请手动输入 8 位授权码：${deviceFlow.userCode}`
        )
      }

      const handlePollDeviceFlow = async () => {
        if (!deviceFlow) return
        setBusy(true)
        try {
          const r = await apiCall('POST', '/github/device/poll', {
            deviceCode: deviceFlow.deviceCode,
            repoName: ghRepo,
          })
          if (r.status === 'authorized') {
            setDeviceFlow(null)
            setPanel(null)
            await refreshState()
            setNotice(`授权成功！已连接私有库 ${r.github.repo}。`)
          } else {
            setNotice('尚未在浏览器点击确认，请先在 GitHub 页面粘贴授权码并同意（插件也会每 5 秒自动检测）。')
          }
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleOpenGithubUrl = async url => {
        try {
          await apiCall('POST', '/open-url', { url })
        } catch {
          window.open(url, '_blank', 'noopener')
        }
      }

      const handleGhPush = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/github/push')
          await refreshState()
          setNotice(`已将 plugins.md 推送到私有仓库 ${r.repo}！`)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleGhPull = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/github/pull')
          setPulledInfo(r)
          setPanel('pluginsMd')
          setNotice(
            r.missing.length > 0
              ? `已从私有仓库 ${r.repo} 拉取清单：共 ${r.totalCount} 个插件，本机缺失 ${r.missing.length} 个，可点击下方按钮一键安装最新版！`
              : `已从私有仓库 ${r.repo} 拉取清单：云端 ${r.totalCount} 个插件在本机均已安装。`
          )
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleStartRestore = async (itemsOverride = null) => {
        const list = Array.isArray(itemsOverride) ? itemsOverride : pulledInfo?.missing
        if (!list?.length) return
        setBusy(true); setNotice('')
        try {
          const job = await apiCall('POST', '/github/restore', { items: list })
          setRestoreJob(job)
          setNotice(`已开始批量恢复安装 ${job.total} 个插件（自动拉取最新版本并体检放行）…`)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleExportManifest = async fmt => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('GET', `/export?format=${encodeURIComponent(fmt)}`)
          const blob = new Blob([r.content], { type: r.mime || 'text/plain; charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = r.filename || (fmt === 'json' ? 'plugins.json' : 'plugins.md')
          document.body.appendChild(a)
          a.click()
          a.remove()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
          setNotice(`已导出 ${a.download}`)
        } catch (e) { setNotice(`导出失败：${e.message}`) } finally { setBusy(false) }
      }

      const runImportPreview = async (content, filename = '') => {
        if (!String(content || '').trim()) {
          setNotice('请先选择本地清单文件或粘贴插件清单内容。')
          return
        }
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/import/preview', { content, filename })
          setImportPreview(r)
          const fmtLabel = r.format === 'json' ? 'JSON' : r.format === 'markdown' ? 'Markdown' : '纯文本'
          const warnPart = r.invalidLines?.length ? `，另有 ${r.invalidLines.length} 行未能识别（已标出）` : ''
          setNotice(`解析完成（${fmtLabel}）：共识别 ${r.totalCount} 个插件，本机已装 ${r.alreadyInstalled.length} 个，缺失 ${r.missing.length} 个${warnPart}。`)
        } catch (e) {
          setImportPreview(null)
          setNotice(`解析失败：${e.message}`)
        } finally {
          setBusy(false)
        }
      }

      const handleImportFileChange = async ev => {
        const file = ev.target?.files?.[0]
        if (!file) return
        try {
          const text = await file.text()
          setImportFilename(file.name)
          setImportText(text)
          await runImportPreview(text, file.name)
        } catch (e) {
          setNotice(`读取文件失败：${e.message}`)
        } finally {
          if (ev.target) ev.target.value = ''
        }
      }

      const handleExactInstall = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/install-exact', { spec: exactSpec })
          setExactSpec('')
          setPanel(null)
          await refreshState()
          setNotice(r.note)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const handleCheckUpdates = async () => {
        setBusy(true); setNotice('正在向 npm 查询全部第三方插件的最新版本…')
        try {
          const r = await apiCall('POST', '/check-updates')
          cachedState = r.state
          notifyListeners()
          if (r.totalUpdates === 0) {
            setNotice(`检查完成（共核对 ${r.checkedCount} 个 npm 插件）：当前全部已是最新版本。`)
          } else {
            setNotice(`发现 ${r.totalUpdates} 个可更新插件（其中 ${r.crossBlockedCount} 个新版声明仍旧、被官方更新器拦住），可直接跨版一键更新（自动续签通行证且支持一键回退）。`)
          }
        } catch (e) { setNotice(`检查更新失败：${e.message}`) } finally { setBusy(false) }
      }

      const handleUpdateOne = async (id, version, rollback = false) => {
        setBusy(true); setNotice(rollback ? `正在将 ${id} 回退到 v${version}…` : `正在跨版更新 ${id} 到 v${version}（自动体检并续签通行证）…`)
        try {
          const r = await apiCall('POST', '/update-plugin', { id, version, rollback })
          cachedState = r.state
          notifyListeners()
          setNotice(
            rollback
              ? `已将 ${id} 回退到 v${r.toVersion}，请点击「立即重启」生效。`
              : `已将 ${id} 更新至 v${r.toVersion}（原 v${r.fromVersion || '?'} 可随时一键回退），并已完成体检续签。请点击「立即重启」生效。`
          )
        } catch (e) { setNotice(`${rollback ? '回退' : '更新'}失败：${e.message}`) } finally { setBusy(false) }
      }

      const handleDismissRollback = async id => {
        setBusy(true); setNotice('')
        try {
          cachedState = await apiCall('POST', '/dismiss-rollback', { id })
          notifyListeners()
          setNotice(`已清理 ${id} 的回退记录。`)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      const updatablePlugins = plugins.filter(p => p.availableUpdate && p.availableUpdate.latest)
      const crossBlockedUpdates = updatablePlugins.filter(p => p.availableUpdate.blockedByOfficial)

      const handleUpdateAllCross = async () => {
        if (updatablePlugins.length === 0) return
        setBusy(true); setNotice('')
        try {
          const items = updatablePlugins.map(p => ({ id: p.id, version: p.availableUpdate.latest }))
          const job = await apiCall('POST', '/update-all-cross', { items })
          setRestoreJob(job)
          setNotice(`已开始批量跨版更新 ${job.total} 个插件（自动记录旧版以备回退）…`)
        } catch (e) { setNotice(e.message) } finally { setBusy(false) }
      }

      // ===== v0.5 环境快照交互处理 =====
      const snapSummary = state.snapshot || {
        config: { includeCore: true, includePluginData: false, extraPaths: [] },
        totalFiles: 0,
        totalBytes: 0,
        customRuleCount: 0,
        customRulesMeta: [],
        pausedCount: 0,
        changedCount: 0,
        hasBaseline: false,
        rescueCommand: null,
      }
      const snapCfg = snapSummary.config || { includeCore: true, includePluginData: false, extraPaths: [] }

      const openSnapDrawer = async (target,sha=selectedCommitSha,archive,localId) => {
        if (snapDrawer === target) {
          setSnapDrawer(null)
          return
        }
        setSnapDrawer(target)
        setNotice('')
        if (target === 'push') {
          setBusy(true)
          try {
            const r = await apiCall('POST', '/snapshot/push-preview', {})
            setPushPreview(r)
            setConfirmDeletes({})
          } catch (e) { setNotice(`生成推送预览失败：${e.message}`) } finally { setBusy(false) }
        } else if (target === 'pull') {
          setBusy(true)
          try {
            const [hist, preview] = await Promise.all([
              (archive||localId)?{commits:[]}:pullHistory.length?{commits:pullHistory}:apiCall('GET', '/snapshot/history').catch(() => ({ commits: [] })),
              apiCall('POST', '/snapshot/pull-preview', { localId,archive,commitSha: sha || null }),
            ])
            setPullHistory(hist.commits || [])
            setOnlyDirectoryId('')
            setLinkDirs({});setPullPreview(preview)
            const initChoices = {}
            for (const fc of [...(preview.fileChoices||[]),...(preview.patchSelections||[])]) {
              if (fc.defaultChoice) initChoices[fc.key] = fc.defaultChoice
            }
            setVersionChoices({});setConflictChoices(initChoices)
            const initUnpinned = {}
            for (const u of preview.unpinnedPlugins || []) initUnpinned[u.name] = 'skip'
            setUnpinnedChoices(initUnpinned)
            const initMap = {}
            for (const m of preview.customMappings || []) {
              if (m.enabledByDefault && m.suggestedPath) initMap[m.id] = m.suggestedPath
            }
            setCustomPathMap(initMap)
          } catch (e) {
            setPullPreview(null)
            setNotice(e.message)
          } finally { setBusy(false) }
        }
      }

      const handleSelectHistoryCommit = async sha => {
        setLinkDirs({});setSelectedCommitSha(sha);setPullPreview(null)
        setBusy(true); setNotice('')
        try {
          const preview = await apiCall('POST', '/snapshot/pull-preview', { commitSha: sha || null })
          setOnlyDirectoryId('')
          setPullPreview(preview)
          const initChoices = {}
          for (const fc of [...(preview.fileChoices||[]),...(preview.patchSelections||[])]) {
            if (fc.defaultChoice) initChoices[fc.key] = fc.defaultChoice
          }
          setVersionChoices({});setConflictChoices(initChoices)
          const initUnpinned = {}
          for (const u of preview.unpinnedPlugins || []) initUnpinned[u.name] = 'skip'
          setUnpinnedChoices(initUnpinned)
          const initMap = {}
          for (const m of preview.customMappings || []) {
            if (m.enabledByDefault && m.suggestedPath) initMap[m.id] = m.suggestedPath
          }
          setCustomPathMap(initMap)
        } catch (e) { setNotice(`切换历史存档失败：${e.message}`) } finally { setBusy(false) }
      }

      const handleRollbackLastRestore = async backupId => {
        setBusy(true); setNotice('')
        try {
          const plan=await apiCall('POST','/snapshot/rollback-last',{backupId,preview:true})
          const lines=[...plan.targets.map(t=>t.action+' · '+t.dest),...plan.installed.map(n=>'移除插件 · '+n),...plan.replaced.map(n=>'换回 · '+n.spec)]
          if(!window.confirm(['先保存现有文件，然后还原以下项目。安装版本需另行核对。',...plan.failures,...lines].join('\n')))return
          const r = await apiCall('POST', '/snapshot/rollback-last', { backupId,stamp:plan.stamp })
          await refreshState()
          setNotice(`已撤销上次恢复（备份 ${r.backupId}，还原 ${r.restoredCount} 项文件），请点击「立即重启生效」。`)
        } catch (e) { setNotice(`撤销恢复失败：${e.message}`) } finally { setBusy(false) }
      }

      const handleSaveSnapConfig = async nextCfg => {
        setBusy(true); setNotice('')
        try {
          await apiCall('POST', '/snapshot/config', nextCfg)
          await refreshState()
        } catch (e) { setNotice(`保存备份范围失败：${e.message}`) } finally { setBusy(false) }
      }

      const handlePreviewNewDir = async (overridePath = null) => {
        const targetPath = String(overridePath !== null ? overridePath : newRulePath).trim()
        if (!targetPath) return setNotice('请先填写或选择本机文件夹路径')
        setBusy(true); setNotice('')
        try {
          const payload = {
            name: newRuleName.trim() || targetPath.split(/[\\/]/).filter(Boolean).pop() || '自定义目录',
            rootPath: targetPath,
            mode: newRuleMode,
            includeExts: newRuleMode === 'custom' ? newRuleInclude.split(/[,，\s]+/).filter(Boolean) : [],
            excludeNames: newRuleMode === 'custom' ? newRuleExclude.split(/[,，\s]+/).filter(Boolean) : [],
          }
          const r = await apiCall('POST', '/snapshot/preview-dir', payload)
          setDirPreview(r)
          if (!r.ok && r.error) setNotice(r.error)
        } catch (e) { setNotice(`扫描目录失败：${e.message}`) } finally { setBusy(false) }
      }

      const handlePickNewRuleDir = async () => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/snapshot/pick-directory', {
            initialPath: newRulePath.trim(),
            title: '选择要加入快照备份的本地文件夹',
          })
          if (r && !r.cancelled && r.path) {
            setNewRulePath(r.path)
            if (!newRuleName.trim()) {
              const base = r.path.split(/[\\/]/).filter(Boolean).pop()
              if (base) setNewRuleName(base)
            }
            // 选完文件夹后自动执行一次扫描预览，所见即所得
            await handlePreviewNewDir(r.path)
          }
        } catch (e) {
          setNotice(`打开文件夹选择框失败：${e.message}`)
        } finally {
          setBusy(false)
        }
      }

      const handlePickRestoreTargetDir = async (ruleId, currentPath) => {
        setBusy(true); setNotice('')
        try {
          const r = await apiCall('POST', '/snapshot/pick-directory', {
            initialPath: currentPath || '',
            title: '选择恢复到本机的目标文件夹',
          })
          if (r && !r.cancelled && r.path) {
            setCustomPathMap(prev => ({ ...prev, [ruleId]: r.path }))
          }
        } catch (e) {
          setNotice(`打开文件夹选择框失败：${e.message}`)
        } finally {
          setBusy(false)
        }
      }

      const handleAddCustomRule = async () => {
        if (!newRulePath.trim()) return setNotice('请先填写本机目录或文件路径')
        const nextRule = {
          name: newRuleName.trim() || newRulePath.trim().split(/[\\/]/).filter(Boolean).pop() || '自定义目录',
          rootPath: newRulePath.trim(),
          mode: newRuleMode,
          optionalOnNewMachine: Boolean(newRuleOptional),
          includeExts: newRuleMode === 'custom' ? newRuleInclude.split(/[,，\s]+/).filter(Boolean) : [],
          excludeNames: newRuleMode === 'custom' ? newRuleExclude.split(/[,，\s]+/).filter(Boolean) : [],
        }
        const nextCfg = {
          ...snapCfg,
          extraPaths: [...(snapCfg.extraPaths || []), nextRule],
        }
        setBusy(true); setNotice('')
        try {
          await apiCall('POST', '/snapshot/config', nextCfg)
          await refreshState()
          setNewRuleName(''); setNewRulePath(''); setNewRuleOptional(false); setDirPreview(null); setShowAddRule(false)
          setNotice(`已添加自定义目录「${nextRule.name}」，推送时会自动纳入快照。`)
        } catch (e) {
          setNotice(`保存目录失败：${e.message}`)
        } finally { setBusy(false) }
      }

      const handleToggleRuleOptional = async (id, optionalOnNewMachine) => {
        const nextCfg = {
          ...snapCfg,
          extraPaths: (snapCfg.extraPaths || []).map(r => (r.id === id ? { ...r, optionalOnNewMachine } : r)),
        }
        await handleSaveSnapConfig(nextCfg)
      }

      const handleRemoveCustomRule = async id => {
        const nextCfg = {
          ...snapCfg,
          extraPaths: (snapCfg.extraPaths || []).filter(r => r.id !== id),
        }
        await handleSaveSnapConfig(nextCfg)
        setNotice('已将该目录移出备份范围（不删除本地文件）。')
      }

      const handleSnapshotPush = async () => {
        setBusy(true); setNotice('')
        try {
          if(pushPreview.revision&&!window.confirm('基于旧版创建新版本，保留所有历史。已核对与云端最新内容的差异？'))return
          const deletes = Object.entries(confirmDeletes).filter(([, v]) => v).map(([k]) => k)
          const recreatePaths=(pushPreview.cloudDeleted||[]).filter(p=>confirmDeletes['restore:'+p])
          const r = await apiCall('POST', '/snapshot/push', { confirmRevision:pushPreview.revision?.sha,message: pushNote, stamp: pushPreview?.stamp, confirmDeletes: deletes.filter(k=>!k.startsWith('restore:')),recreatePaths })
          setPushNote('')
          setPushPreview(null)
          setConfirmDeletes({})
          setSnapDrawer(null)
          await refreshState()
          setNotice(`推送成功！已生成单个原子存档 #${r.shortSha}（上传 ${r.uploadedCount} 个变化文件，复用 ${r.reusedCount} 个${r.deletedCount ? `，云端删除 ${r.deletedCount} 个` : ''}，已核对备份位置）。`)
        } catch (e) { setNotice(`推送失败：${e.message}`) } finally { setBusy(false) }
      }

      const handleSnapshotRestore = async () => {
        for (const [dirId, dirPath] of Object.entries(customPathMap || {})) {
          if (!String(dirPath || '').trim()) {
            const meta = (pullPreview?.customMappings || []).find(m => m.id === dirId)
            setNotice(`请先为已勾选的目录「${meta?.name || dirId}」填写或选择本机目标文件夹路径（或取消勾选跳过）。`)
            return
          }
        }
        setBusy(true); setNotice('')
        try {
          const explicitResolutions = {}
          for (const [k, v] of Object.entries(conflictChoices)) {
            if (choices.some(c=>c.key===k) && ['remote','local','delete','skip'].includes(v)) explicitResolutions[k] = v
          }
          if(!onlyDirectoryId&&conflictChoices['snapshot/profile/cordis.patch.yml']==='skip'&&!choices.some(x=>!x.key.startsWith('snapshot/')&&explicitResolutions[x.key]==='remote'))explicitResolutions['snapshot/profile/cordis.patch.yml']='skip'
          const params = {
            commitSha: selectedCommitSha || pullPreview?.commitSha || null,
            stamp: pullPreview.stamp,localLinks:onlyDirectoryId?{}:linkDirs,
            onlyDirectoryId: onlyDirectoryId || null,
            conflictResolutions: explicitResolutions,
            unpinnedChoices,
            versionChoices:onlyDirectoryId||['skip','local'].includes(explicitResolutions['snapshot/profile/package.json'])?{}:versionChoices,
            customPathMap,
            installMissing: true,
            includePluginData: true,
          }
          for(const c of pullPreview.fileChoices||[]){
            if(!explicitResolutions[c.key])explicitResolutions[c.key]='skip'
          }
          for(const m of pullPreview.customMappings||[]){
            if(!customPathMap[m.id] || (onlyDirectoryId && onlyDirectoryId!==m.id))continue
            if(!Object.keys(explicitResolutions).some(k=>k.startsWith('snapshot/custom/'+m.id+'/')&&explicitResolutions[k]==='remote')){
              setNotice('已经选择「'+m.name+'」的目录，请同时选择需要恢复的文件，或取消目录。')
              return
            }
          }
          const review=await apiCall('POST','/snapshot/review-targets',params)
          const changes=review.targets.filter(t=>t.action!=='add')
          const versionLines=(review.versions||[]).filter(v=>params.versionChoices[v.name]==='strict')
            .map(v=>'严格替换 '+v.name+'：'+v.local+' → '+v.cloud)
          const lines=review.targets.map(t=>(t.action==='delete'?'删除 ':t.action==='add'?'新增 ':'覆盖 ')+t.path)
          const msg=['写入前复核：共 '+review.targets.length+' 项；替换或删除 '+changes.length+' 项。',
            ...(review.links||[]).map(l=>"连接本机插件 "+l.name+" · "+l.localRoot),...versionLines,...(review.warnings||[]),...lines,...review.skippedUnsafe.map(i=>'跳过 '+i.path+'：'+i.reason),'继续恢复？'].join('\n')
          setReview({msg,params:{...params,targetStamp:review.stamp}})
        }catch(e){setNotice('核对未通过：'+e.message)}finally{setBusy(false)}
      }
      const executeReview=async params=>{
        setBusy(true);setNotice('');setReview(null)
        try{
          const job=await apiCall('POST','/snapshot/restore',params)
          setSnapRestoreJob(job)
          setNotice('正在恢复，请等待结果。')
        } catch (e) { setNotice(`启动恢复失败：${e.message}`) } finally { setBusy(false) }
      }

      const fmtKB = bytes => bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes || 0} B`
      const shortDeclared = raw => {
        const s = String(raw || '').trim()
        if (!s) return ''
        if (s.length <= 24) return s
        if (s.startsWith('engines.dsh:')) return '多版本范围限定'
        return `${s.slice(0, 22)}…`
      }
      const compactReason = p => {
        const r = String(p?.reason || '')
        // 把冗长的 engines.dsh 区间串收进 tooltip，表格行保持清爽易扫读
        return r.replace(/（要求\s+[^）]{24,}）/, '（版本声明过旧）')
      }

      const dest=state.destination||gh
      const isDav=dest.provider==='webdav'
      const service=isDav?'WebDAV':'GitHub'
      const pages=Math.max(1,Math.ceil(rows.length/10))
      const current=Math.min(page,pages)
      const selected=plugins.find(p=>p.id===detail)
      const locked=busy||snapRestoreJob?.running||restoreJob?.running
      const btn=(label,action,cls='btn',icon,disabled=locked)=>h('button',{type:'button',className:cls,disabled,onClick:action},icon&&glyph(icon),label)
      const small=(title,icon,action,off=false)=>h('button',{className:'icon',title,'aria-label':title,onClick:action,disabled:off},glyph(icon))
      const disconnect=async (provider,id)=>{
        setBusy(true)
        try{
          const result=await apiCall('POST','/snapshot/storage',provider==='webdav'?{provider,...fields}:{provider,id})
          if(provider==='test'){await refreshState();setNotice(result.check);return}
          setPullHistory([]);setPullPreview(null);setPushPreview(null);setSelectedCommitSha('')
          setTab(0);setPanel(provider==='github'&&!gh.connected?'github':null)
          setNotice(({forget:'已忘记这台电脑上的账号',resume:'已连接保存的网盘',migrate:'已迁移到本机加密保管'})[provider]||(provider==='webdav'?(result.hasBackup?'WebDAV 已连接，建议先查看云端记录。':'WebDAV 已连接，目录里还没有环境备份。'):provider==='github'?'已切换到 GitHub':'已断开 WebDAV，未切换到其他服务。'))
          await refreshState()
        }catch(e){setNotice(e.message)}finally{setFields(x=>({...x,password:''}));setBusy(false)}
      }
      const close=()=>{
        setDetail(null);setPanel(null);setSnapDrawer(null);setReview(null);setFields(x=>({...x,password:''}))
        setGhToken('');setDeviceFlow(null);setDeviceOpened(false)
      }
      const side=panel||snapDrawer||selected
      const openCloud=(what,sha='')=>{
        if(!dest.connected){setPanel('storage');return}
        setSelectedCommitSha(sha);setPullPreview(null);setPushPreview(null)
        openSnapDrawer(what,sha)
      }
      const exportLocal=async id=>{
        setBusy(true)
        try{
          const {archive}=await apiCall('POST','/snapshot/export',{id})
          const bytes=Uint8Array.from(atob(archive),v=>v.charCodeAt(0))
          const a=document.createElement('a')
          a.href=URL.createObjectURL(new Blob([bytes],{type:'application/gzip'}))
          a.download='DSH-'+new Date().toISOString().slice(0,10)+'.dsh.gz'
          a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000)
          setNotice('已请求下载，请核对保存位置。本地包未加密，请妥善保管。')
        }catch(e){setNotice(e.message)}finally{setBusy(false)}
      }
      const importLocal=async e=>{
        const file=e.target.files?.[0];e.target.value=''
        if(!file)return
        if(file.size>16*1024*1024){setNotice('导入包过大');return}
        const reader=new FileReader()
        reader.onload=()=>{setSelectedCommitSha('');setPullPreview(null);openSnapDrawer('pull','',String(reader.result).split(',')[1])}
        reader.onerror=()=>setNotice('不能读取文件')
        reader.readAsDataURL(file)
      }
      const manage=async(op='list',data={})=>{
        setBusy(true)
        try{
          const next=await apiCall('POST','/snapshot/library',{op,...data})
          setLibrary(next)
          if(op==='list')setBackups(next.backups)
          if(op==='save'||op==='clean')setArchivePage(0)
        }catch(e){
          setNotice('读取或操作本机存档失败，请刷新重试：'+e.message)
          if(op==='list'){
            // Keep recovery accessible if the archive index cannot be opened.
            try{setBackups((await apiCall('GET','/snapshot/backup-list')).items)}catch{setBackups(null)}
          }
        }finally{setBusy(false)}
      }
      const filtered=(library?.items||[]).filter(x=>[x.note,x.reason,momentText(x.at)].join(' ').toLowerCase().includes(match.toLowerCase()))
      function momentText(s){return new Date(s).toLocaleString()}
      const view=async i=>{
        setTab(i);setNotice('')
        if(!i)return
        setBusy(true)
        try{
          if(i===1){setPullHistory([]);setCursor(null);if(dest.connected){const h=await apiCall('GET','/snapshot/history');setPullHistory(h.commits||[]);setCursor(h.cursor);if(h.warning)setNotice(h.warning)}}
          if(i===2){setBackups(null);await manage()}
        }catch(e){setNotice(e.message)}finally{setBusy(false)}
      }
      const label={native:'正常',disabled:'已停用',paused:'已暂停',bridged:'已放行',issue:'需要处理'}
      const names=p=>p.displayNames?.find(n=>/[\u3400-\u9fff]/.test(n))||({'dsh-mnemon':'记忆系统','@next-ai-drawio/dsh':'Draw.io 画图','@zhangfengshun/dsh-remote-ssh':'远程 SSH','cc-safety-net':'命令安全保护','@changfenhuang/dsh-genui':'生成式界面','dsh-free-search':'免费搜索'})[p.id]||p.displayNames?.find(n=>n!==p.id)||p.id
      const tile=p=>/mnemon|memo/.test(p.id)?'book':/draw/.test(p.id)?'flow':/search/.test(p.id)?'search':/ssh|ops/.test(p.id)?'terminal':/safety|guard/.test(p.id)?'shield':/browser/.test(p.id)?'browser':'layers'
      const showDetail=p=>{setDetail(p.id);setNotice('')}
      const plugin=p=>h('div',{className:'grid item',key:p.id,'data-status':p.status,onClick:()=>showDetail(p)},
        h('button',{className:'name',title:p.id},
          h('span',{className:'tile t'+(p.id.length%4)},glyph(tile(p))),
          h('span',{className:'grow'},h('b',{className:'cut'},names(p)),names(p)!==p.id&&h('span',{className:'small cut'},p.id))),
        h('div',{className:'version cut',title:p.declared},p.version||'—',p.availableUpdate&&h('b',{className:'blue'},' → '+p.availableUpdate.latest)),
        h('span',{className:'status '+({issue:'bad',paused:'bad',native:'ok',bridged:'warn'}[p.status]||'sub')},h('span',{className:'dot'}),p.needsApproval?'待放行':label[p.status]||p.status),
        h('div',{className:'flex rowactions',onClick:e=>e.stopPropagation()},
          p.status==='issue'?btn('查看原因',()=>showDetail(p),'link'):
            p.availableUpdate&&scOk?btn('更新',()=>handleUpdateOne(p.id,p.availableUpdate.latest,false),'link'):btn('详情',()=>showDetail(p),'link sub'),
          small('管理 '+p.id,'more',()=>showDetail(p))))
      const choose=f=>{setTab(0);setPage(1);setFilter(f)}
      const toast=notice?h('div',{className:'dpg-notice-bar',role:'status'},h('span',null,notice),small('关闭提示','close',()=>setNotice(''))):null
      const stats=pullPreview?.statusChanges
      const choiceNames={
        'snapshot/profile/package.json':'插件启停与顺序',
        'snapshot/profile/compatibility.json':'兼容设置',
        'snapshot/profile/pnpm-workspace.yaml':'插件安装设置',
        'snapshot/safety/rule.json':'命令保护规则',
        'snapshot/plugin-data/storages/workspace.json':'工作区设置',
        'snapshot/plugin-data/mnemon/runtime/USER.md':'记忆系统 · 用户偏好'
      }
      const choices=[...(pullPreview?.patchSelections||pullPreview?.patchConflicts||[]),...(pullPreview?.fileChoices||[])].filter(c=>{
        if(!onlyDirectoryId)return !c.key.startsWith('snapshot/custom/uncensored-models/')||
          Object.hasOwn(customPathMap,'uncensored-models')||c.kind==='remote-deleted'
        const rule=pullPreview.customMappings?.find(m=>m.id===onlyDirectoryId)
        return c.key.startsWith('snapshot/custom/'+onlyDirectoryId+'/')||(rule?.linkedBlocks||[]).some(k=>
          (k.startsWith('provider:llm-pi-ai/')?'id:llm-pi-ai':k)===c.key)
      }).sort((a,b)=>Number(!choiceNames[a.key])-Number(!choiceNames[b.key]))

      const moment=t=>t?new Date(t).toLocaleString():''
      return h('div',{className:'dpg-wrap env15 '+(dark?'night':'day')},
        h('div',{className:'flex env-title'},brandIcon(32),h('strong',null,'环境管理'),
          h('span',{className:'small'},'DSH '+(state.lastDshVersion||'—')),
          h('div',{className:'end flex'},small('本机备份','undo',()=>view(2),locked),small('切换明暗',dark?'sun':'moon',()=>setDark(!dark)),small('备份范围','gear',()=>openSnapDrawer('scope'),locked))),
        snapSummary.error&&h('div',{className:'dpg-card amber'},snapSummary.error),
        h('div',{className:'overview'},
          h('div',{className:'card feature hero'},art(wave),
            h('div',{className:'label'},glyph('shield',scOk?'ok':'bad'),scOk?'管理器自检通过':'管理器自检失败'),
            h('h1',null,!scOk?'写入已锁定':counts.red?counts.red+' 个插件需要关注':state.pendingFixes?state.pendingFixes+' 项修复待确认':'插件运行正常'),
            h('p',null,'已启用 '+counts.active+' 个　·　已停用 '+counts.disabled+' 个　·　'+(state.settings?.autoFix?'自动修复':'只读体检')),
            h('div',{className:'actions wrap'},
              !scOk?btn('查看诊断',()=>handleOpenBrief('__self__'),'btn primary'):state.pendingFixes?btn('应用修复',runApply,'btn primary','check'):
              counts.red?btn('查看问题',()=>{setQuery('');choose('red')},'btn primary','arrow'):btn('插件管理',()=>{setQuery('');choose('all');table.current?.scrollIntoView({block:'start'})},'btn primary','grid'),
              btn('重新体检',runRecheck,'btn','refresh'),state.pendingRestart&&btn('立即重启',handleRestart,'btn tint'))),
          h('div',{className:'card feature cloudcard'},art(cloudArt),
            h('div',{className:'label'},glyph('cloud'),'云端备份',h('span',{className:'pill '+(!dest.connected?'info':'connected')},dest.connected?'已连接':'未连接')),
            small('云端设置','gear',()=>setPanel('storage'),locked),
            h('h2',null,snapSummary.error?'请检查备份范围':snapSummary.changedCount?snapSummary.changedCount+' 项改动待备份':snapSummary.hasBaseline?'本机暂无改动':'设置你的备份'),
            h('p',null,dest.connected?service+(dest.lastPushedAt?' · '+moment(dest.lastPushedAt):' · '+fmtKB(snapSummary.totalBytes)):isDav?(dest.status||'WebDAV 未连接'):'GitHub 私有仓库或 WebDAV'),
            h('div',{className:'actions wrap'},btn('备份到云端',()=>openCloud('push'),'btn tint','upload',locked||isDav&&dest.readOnly),btn('从云端恢复',()=>openCloud('pull'),'btn','download')))),
        !side&&toast,
        !side&&snapRestoreJob?.running&&h('div',{role:'status'},snapRestoreJob.stepLabel),
                // 1b. 恢复后重启自检告警：检测到插件加载异常时提供一键撤销
        state.pendingRestoreVerification?.failedPlugins?.length > 0 ? h('div', { className: 'dpg-strip red-accent' },
          h('div', { className: 'dpg-strip-head' },
            h('div', { style: { minWidth: 0, flex: 1 } },
              h('div', { className: 'dpg-strip-title' }, '上次恢复后有插件无法加载'),
              h('div', { className: 'dpg-strip-sub' },
                `异常插件：${state.pendingRestoreVerification.failedPlugins.map(f => f.id).join('、')} · 可立即一键退回恢复前状态`
              )
            ),
            h('div', { className: 'dpg-actions' },
              h('button', {
                className: 'dpg-btn danger sm',
                disabled: busy,
                onClick: () => handleRollbackLastRestore(state.pendingRestoreVerification.backupId),
              }, '↩ 一键撤销上次恢复')
            )
          )
        ) : null,
        // 跨版更新提示条与实时进度条
        updatablePlugins.length > 0 ? h('div', { className: 'dpg-card amber' },
          h('div', { className: 'dpg-row' },
            h('div', null,
              h('strong', null, `发现 ${updatablePlugins.length} 个插件有新版本${crossBlockedUpdates.length > 0 ? `（其中 ${crossBlockedUpdates.length} 个因版本声明过旧被官方更新器拦截）` : ''}`),
              h('div', { style: { fontSize: '12px', opacity: 0.85, marginTop: '2px' } },
                updatablePlugins.map(p => `${p.id} ${p.version} → ${p.availableUpdate.latest}`).join(' · ')
              )
            ),
            h('div', { className: 'dpg-actions' },
              h('button', {
                className: 'dpg-btn primary sm',
                disabled: busy || restoreJob?.running || !scOk,
                onClick: handleUpdateAllCross,
              }, restoreJob?.running ? `更新中 (${restoreJob.done}/${restoreJob.total})…` : `一键跨版更新全部 (${updatablePlugins.length})`)
            )
          )
        ) : null,

        restoreJob && panel !== 'pluginsMd' && panel !== 'import' ? h('div', { className: `dpg-card ${restoreJob.running ? 'amber' : 'green'}` },
          h('div', { className: 'dpg-row' },
            h('strong', null, restoreJob.running
              ? `任务进行中 (${restoreJob.done}/${restoreJob.total})：${restoreJob.current || ''}`
              : (restoreJob.summary || '任务已完成')
            ),
            !restoreJob.running && restoreJob.succeeded?.length > 0
              ? h('button', { className: 'dpg-btn primary sm', onClick: handleRestart }, '立即重启生效')
              : null
          ),
          restoreJob.failed?.length > 0
            ? h('div', { style: { fontSize: '12px', color: '#dc2626', marginTop: '6px' } },
                `失败（${restoreJob.failed.length} 个）：${restoreJob.failed.map(f => `${f.name}(${f.error})`).join('；')}`
              )
            : null
        ) : null,

        h('div',{className:'card listArea',ref:table},
          h('div',{className:'tabs wrap'},...['插件管理','云端记录','本机备份'].map((name,i)=>h('button',{className:'tab '+(tab===i?'active':''),key:i,onClick:()=>view(i),disabled:locked},glyph(['grid','cloud','undo'][i]),name,!i&&h('span',{className:'counter'},counts.all))),
          h('div',{className:'flex end wrap'},tab===0&&btn('检查更新',handleCheckUpdates,'btn','refresh'),btn(tab?'刷新':'更多工具',tab?()=>view(tab):()=>setPanel('tools'),'btn',tab?'refresh':'more'))),
          tab===0?h(React.Fragment,null,
            h('div',{className:'toolbar wrap'},
              h('div',{className:'filters'},...Object.entries({all:'全部',red:'待处理',update:'可更新',disabled:'已停用',bridged:'已放行',native:'正常'}).map(([k,v])=>h('button',{key:k,className:'filter '+(filter===k?'active':''),onClick:()=>choose(k)},v,h('b',null,k==='update'?updatablePlugins.length:counts[k])))),
              h('label',{className:'finder'},glyph('search'),h('input',{type:'search',placeholder:'搜索插件名称或包名',value:query,onChange:e=>{setQuery(e.target.value);setPage(1)}}))),
            h('div',{className:'grid head'},...['插件名称','版本','状态 ↑','操作'].map(t=>h('span',{key:t},t))),
            rows.length?rows.slice((current-1)*10,current*10).map(plugin):h('p',{className:'empty'},'没有符合条件的插件'),
            h('div',{className:'pager wrap'},h('span',{className:'sub'},'共 '+rows.length+' 个插件 · 每页 10 个'),
              h('div',{className:'flex wrap'},...Array.from({length:pages},(_,i)=>h('button',{key:i,className:'icon '+(i+1===current?'active':''),'aria-current':i+1===current?'page':undefined,onClick:()=>{setPage(i+1);table.current?.scrollIntoView({block:'nearest'})}},i+1)))))
          :tab===1?h('div',{className:'records'},
            !dest.connected?btn('连接云端',()=>setPanel('storage'),'btn tint','cloud'):
            !pullHistory.length?h('p',null,busy?'正在读取…':'暂无记录'):pullHistory.map((v,i)=>h('div',{key:v.sha,className:'rec wrap'},glyph('cloud'),h('div',{className:'grow'},h('strong',null,v.message||'环境备份'),h('p',null,moment(v.date)+' · '+v.shortSha)),btn('查看差异',()=>openCloud('pull',v.sha),'btn tint'))),
            cursor&&btn('加载更早的备份',async()=>{try{
              const more=await apiCall('POST','/snapshot/history',{cursor})
              setPullHistory(prev=>[...prev,...more.commits]);setCursor(more.cursor);if(more.warning)setNotice(more.warning)
            }catch(e){setNotice(e.message)}}))
          :h('div',{className:'records'},
            h('div',{className:'rec wrap'},h('div',{className:'grow'},h('strong',null,'离线搬家'),h('p',null,'压缩包不加密，只导入可信文件。安装缺少的插件可能仍需联网。')),
              btn('导出备份包',()=>exportLocal(),'btn tint','download'),
              h('label',{className:'btn'},'导入并检查',h('input',{hidden:true,type:'file',accept:'.gz',onChange:importLocal,disabled:locked}))),
            library&&h('div',{className:'dpg-card stack'},
              h('div',{className:'rec wrap'},h('strong',{className:'grow'},'本机存档 · '+library.items.length+' 份'),
                btn('立即留一份',()=>manage('save'),'btn tint'),
                h('select',{className:'dpg-input',style:{width:'auto'},disabled:locked,value:library.minutes,onChange:e=>manage('schedule',{minutes:+e.target.value,clean:library.clean})},
                  ...[[0,'不定时备份'],[15,'每 15 分钟'],[60,'每小时'],[1440,'每天']].map(([v,s])=>h('option',{key:v,value:v},s)))),
              h('p',{className:'sub'},'DSH 运行期间有变化时留档，上份不可读时补建，不上传。'+(library.checked?'上次检查 '+moment(library.checked):'')),
              library.error&&h('p',{className:'bad'},library.error),
              h('details',null,h('summary',null,'保留与清理 · '+library.ids.length+' 份可清理'),
                h('p',null,'保留最近 10 份、最近 6 个有备份的月份各 1 份和全部锁定项。仅限下方本机存档。'),
                h('p',{className:'sub',style:{overflowWrap:'anywhere'}},library.root),
                ...library.items.filter(x=>library.ids.includes(x.id)).map(x=>h('p',{key:x.id},moment(x.at)+' · '+(x.note||x.reason))),
                h('label',null,h('input',{type:'checkbox',checked:library.clean,disabled:locked,onChange:e=>{
                  if(!e.target.checked||window.confirm('从下次写入存档起按上述规则清理？不影响云端。'))manage('schedule',{minutes:library.minutes,clean:e.target.checked})
                }}),' 存档后自动清理'),
                !!library.ids.length&&btn('清理以上存档',()=>{if(window.confirm('确认删除列出的本机存档？'))manage('clean',{confirm:library.confirm})})),
              library.items.length>0&&h('input',{className:'dpg-input',placeholder:'查找日期或备注',value:match,onChange:e=>{setMatch(e.target.value);setArchivePage(0)}}),
              ...filtered.slice(archivePage*10,archivePage*10+10).map(x=>h('div',{className:'rec wrap',key:x.id},
                h('div',{className:'grow'},h('strong',null,(x.unavailable?'不可读 · ':'')+(x.note||x.reason)),h('p',null,moment(x.at)+' · '+fmtKB(x.bytes))),
                btn(x.locked?'解锁':'锁定',()=>manage('tag',{id:x.id,locked:!x.locked}),'link'),
                editing?.id===x.id?h('div',{className:'flex wrap'},h('input',{value:editing.note,maxLength:100,className:'dpg-input',onChange:e=>setEditing({...editing,note:e.target.value})}),btn('保存',()=>{manage('tag',editing);setEditing(null)},'link'),btn('取消',()=>setEditing(null),'link')):btn('备注',()=>setEditing({id:x.id,note:x.note}), 'link'),
                btn('导出',()=>exportLocal(x.id),'link'),
                btn('查看差异',()=>{setSelectedCommitSha('');setPullPreview(null);openSnapDrawer('pull','',null,x.id)},'btn tint'))),
              filtered.length>10&&h('div',{className:'pager wrap'},...Array.from({length:Math.ceil(filtered.length/10)},(_,i)=>btn(String(i+1),()=>setArchivePage(i),i===archivePage?'btn tint':'btn')))),
            h('strong',null,'恢复前留底'),
            snapSummary.rescueCommand&&btn('复制离线查看命令',async()=>{await copyToClipboard(snapSummary.rescueCommand);setNotice('退出 DSH 后运行，仅列出留底，不会改动文件。')},'btn','undo'),
                    backups?h('div',{className:'dpg-card'},backups.length?'先比较文件，再确认还原。操作前额外保留当前文件。':'暂无本机留底',
          ...backups.map(b=>h('div',{key:b.id,className:'rec wrap'},h('div',{className:'grow',title:b.id},
              h('strong',null,(b.rolled?'已撤销':b.failures?.length?'撤销未完成':!b.done?'已中断':b.safety?'安全副本':b.verified?'已验证':'待核对')+(b.locked?' · 锁定':'')),
              h('p',null,b.id.slice(8,18)+' '+b.id.slice(19,27).replaceAll('-',':')+' UTC · '+fmtKB(b.bytes)+' · '+b.id.slice(-8))),

            !b.rolled&&snapSummary.rescueCommand&&btn('复制自救命令',async()=>{
              await copyToClipboard(snapSummary.rescueCommand+' '+b.id)
              setNotice('已指定 '+b.id+'，退出 DSH 后运行，将先保护当前文件再还原。')
            },'link'),
            !b.rolled?h('button',{className:'dpg-btn sm',disabled:busy,onClick:async()=>{
              {await handleRollbackLastRestore(b.id);await manage()}
            }},b.failures?.length?'重试撤销':b.done?'还原此份':'核对中断现场'):null,
            b.done&&!b.locked&&!b.failures?.length?h('button',{className:'dpg-btn sm',disabled:busy,onClick:async()=>{
              if(!window.confirm('永久删除本机留底 '+b.id+'？'))return
              try {setBackups((await apiCall('POST','/snapshot/delete-backup',{backupId:b.id,confirmId:b.id})).items)}
              catch(e){setNotice(e.message)}
            }},'删除此份'):null))):h('p',{role:'status'},busy?'正在读取留底…':'留底列表暂不可用，请刷新重试。'),

          )),
        side&&h(Sheet,{close,title:review?'核对写入内容':selected?'插件详情':({scope:'备份范围',storage:'云端设置',pull:'对比差异',push:'确认备份',tools:'更多工具',github:'连接 GitHub',import:'导入清单',pluginsMd:'插件清单',brief:'诊断',exact:'指定版本'})[side],toast},
          panel==='tools'&&h('div',{className:'stack'},
            btn('导入本地清单',()=>setPanel('import'),'btn','download'),btn('查看 / 导出清单',()=>{setPulledInfo(null);setPanel('pluginsMd')},'btn','book'),
            btn('安装指定版本',()=>setPanel('exact'),'btn','plus'),btn('备份范围',()=>{setPanel(null);openSnapDrawer('scope')},'btn','gear'),
            btn('云端设置',()=>setPanel('storage'),'btn','cloud'),btn(state.settings?.autoFix?'关闭自动修复':'开启自动修复',handleToggleAutoFix,'btn','shield',locked||!scOk),
            btn('查看项目主页',()=>handleOpenGithubUrl(REPO_URL),'link')),
          panel==='storage'&&h('div',{className:'stack'},
            h('strong',null,'当前选择 · '+service+(dest.connected?'（已连接）':'（未连接）')),
            btn(gh.connected?'使用已连接的 GitHub':'连接 GitHub',()=>disconnect('github'),'btn','cloud'),
            gh.connected&&btn('退出 GitHub',async()=>{await apiCall('POST','/github/disconnect');await refreshState()},'link'),
            dest.legacyGithub&&dest.canSave&&btn('将旧 GitHub 授权迁入 Windows 加密保管',()=>disconnect('migrate')),
            dest.githubError&&h('p',null,dest.githubError),
            h('strong',null,'WebDAV · '+(isDav?dest.status||'未连接':'未选用')),
            isDav&&dest.check&&h('div',{className:'decision'},dest.check),
            ...(dest.accounts||[]).map(a=>h('div',{className:'rec wrap',key:a.id},h('strong',{className:'grow'},a.label+(dest.activeId===a.id?' · 当前':'')),btn('连接',()=>disconnect('resume',a.id),'btn tint'),btn('忘记',()=>{if(window.confirm('仅移除此设备保存的连接？'))disconnect('forget',a.id)},'link'))),
            h('p',null,'连接时只读检查，换机需重新登录。'+(dest.auto?'已开启启动后自动连接，不上传或覆盖。':'记住密码和自动连接可在下方设置。')),
            h('details',{open:!dest.accounts?.length},h('summary',null,'添加连接或重新填写密码'),h('div',{className:'stack'},h('label',null,'连接名称（可选）',h('input',{className:'dpg-input',value:fields.label,onChange:e=>setFields({...fields,label:e.target.value})})),
            ...[['url','HTTPS 目录地址'],['username','用户名'],['password','应用密码']].map(([k,v])=>h('label',{key:k},v,h('input',{className:'dpg-input',autoComplete:'off',type:k==='password'?'password':'text',value:fields[k],onChange:e=>setFields({...fields,[k]:e.target.value})}))),
            dest.canSave?h('label',null,h('input',{type:'checkbox',checked:fields.remember,onChange:e=>setFields({...fields,remember:e.target.checked})}),' 在此设备记住登录信息 · Windows 加密'):h('p',null,'当前系统仅本次有效'),
            fields.remember&&h('label',null,h('input',{type:'checkbox',checked:fields.auto,onChange:e=>setFields({...fields,auto:e.target.checked})}),' 启动后自动连接'),
            btn('连接 WebDAV',()=>disconnect('webdav'),'btn primary','cloud',locked||!fields.url))),
            isDav&&dest.connected&&btn('验证读写和防覆盖',()=>{if(window.confirm('将在当前目录新建并清理一个临时测试文件，不改备份。继续？'))disconnect('test')}),
            isDav&&dest.connected&&btn('断开 WebDAV',()=>disconnect('disconnect'),'link')),
          selected&&h('div',{className:'stack'},h('h3',null,names(selected)),h('p',null,selected.id+' · '+selected.version+' · '+(selected.needsApproval?'待放行':label[selected.status])),
            h('div',{className:'rec'},selected.reason||compactReason(selected)),selected.lastRuntimeError&&h('p',{className:'bad'},selected.lastRuntimeError),
            selected.declared&&h('p',null,'兼容范围：'+shortDeclared(selected.declared)),
            typeof openPackage==='function'&&btn('打开插件页面',()=>{close();openPackage(selected.id)}),
            scOk&&selected.availableUpdate&&btn('更新至 '+selected.availableUpdate.latest,()=>handleUpdateOne(selected.id,selected.availableUpdate.latest,false),'btn primary'),
            scOk&&selected.previousVersion&&btn('换回 '+selected.previousVersion,()=>handleUpdateOne(selected.id,selected.previousVersion,true)),
            scOk&&selected.previousVersion&&btn('清理回退记录',()=>handleDismissRollback(selected.id),'link'),
            scOk&&(['paused','disabled'].includes(selected.status)?btn(selected.status==='disabled'?'启用':'恢复',()=>handleResume(selected.id)):btn('暂停',()=>handlePause(selected.id))),
            btn('查看诊断',()=>{setDetail(null);handleOpenBrief(selected.id)},'btn','diag')),
          review?h('div',{className:'stack'},h('div',{className:'rec'},review.msg),
            h('div',{className:'actions'},btn('上一步',()=>setReview(null)),btn('确认恢复',()=>executeReview(review.params),'btn primary'))):
          h(React.Fragment,null,
          snapDrawer === 'scope' ? h('div', { className: 'dpg-drawer' },
            h('div', { className: 'dpg-row' },
              h('div', null,
                h('strong', null, '设置要备份的内容'),
                h('div', { style: { fontSize: '11.5px', opacity: 0.75, marginTop: '2px' } }, '默认排除登录凭据与模型权重，自选目录请先检查是否含有个人信息。')
              ),
              h('button', { className: 'dpg-btn sm', onClick: () => setSnapDrawer(null) }, '收起 ✕')
            ),
            h('div', { className: 'dpg-list' },
              h('label', { className: 'dpg-list-row', style: { cursor: 'pointer' } },
                h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '8px' } },
                  h('input', {
                    type: 'checkbox',
                    checked: snapCfg.includeCore !== false,
                    disabled: busy,
                    onChange: e => handleSaveSnapConfig({ ...snapCfg, includeCore: e.target.checked }),
                    style: { marginTop: '3px' },
                  }),
                  h('div', null,
                    h('div', { style: { fontWeight: 600 } }, '插件与配置（含命令保护规则，不含本机 TUN 网段）'),
                    h('div', { style: { fontSize: '11.5px', opacity: 0.75 } }, `插件清单、${snapSummary.pausedCount || 0} 个停用状态与加载顺序、cordis.patch.yml、跨版放行与个人技能库 (~/.agents/skills)`)
                  )
                ),
                h('span', { className: 'dpg-badge blue' }, '核心')
              ),
              snapCfg.includePluginData&&h('label',{className:'decision'},h('input',{type:'checkbox',checked:!!snapCfg.includeRuntime,disabled:busy,onChange:e=>handleSaveSnapConfig({...snapCfg,includeRuntime:e.target.checked})}),' 同时备份记忆原文与摘要（含个人内容，仅在私有位置使用）。恢复时选 memories.json，重启后由记忆插件重建摘要。'),
              h('label', { className: 'dpg-list-row', style: { cursor: 'pointer' } },
                h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '8px' } },
                  h('input', {
                    type: 'checkbox',
                    checked: snapCfg.includePluginData === true,
                    disabled: busy,
                    onChange: e => handleSaveSnapConfig({ ...snapCfg, includePluginData: e.target.checked }),
                    style: { marginTop: '3px' },
                  }),
                  h('div', null,
                    h('div', { style: { fontWeight: 600 } }, '插件记忆、USER.md 偏好与工作区记录（可选）'),
                    h('div', { style: { fontSize: '11.5px', opacity: 0.75 } }, '包含 Purge 调优参数、工作区列表（workspace.json）与 Mnemon 长期记忆文档')
                  )
                ),
                h('span', { className: 'dpg-badge green' }, '可选')
              )
            ),
            h('div', { className: 'dpg-row', style: { marginTop: '2px' } },
              h('div', null,
                h('strong', null, '自定义本地目录（免写代码，跨电脑自动换路径）'),
                h('div', { style: { fontSize: '11.5px', opacity: 0.75 } }, '把放在 DSH 目录之外的脚本或本地小插件（如本地模型代理与联网开关）一并同步')
              ),
              h('button', { className: 'dpg-btn sm', onClick: () => { setShowAddRule(v => !v); setDirPreview(null) } }, showAddRule ? '取消添加' : '＋ 添加目录')
            ),
            (snapCfg.extraPaths || []).length > 0
              ? h('div', { className: 'dpg-list' },
                  (snapCfg.extraPaths || []).map(rule => {
                    const meta = (snapSummary.customRulesMeta || []).find(m => m.id === rule.id)
                    const modeLabel = rule.mode === 'all-small' ? '全部小文件' : rule.mode === 'custom' ? '自定义后缀' : '仅脚本与配置'
                    return h('div', { key: rule.id, className: 'dpg-list-row' },
                      h('div', { style: { minWidth: 0, flex: 1 } },
                        h('div', { style: { fontWeight: 600 } },
                          rule.name,
                          h('span', { className: 'dpg-badge blue', style: { marginLeft: '6px', fontSize: '10.5px' } }, modeLabel),
                          meta ? h('span', { style: { marginLeft: '8px', fontSize: '11.5px', fontWeight: 400, opacity: 0.75 } },
                            meta.exists ? `${meta.fileCount} 个文件 (${fmtKB(meta.totalBytes)})` : '⚠ 路径不存在'
                          ) : null
                        ),
                        h('div', { style: { fontSize: '11.5px', opacity: 0.7, fontFamily: 'ui-monospace,Consolas,monospace', wordBreak: 'break-all' } }, rule.rootPath),
                        h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', marginTop: '4px', fontSize: '11.5px' } },
                          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer', opacity: 0.85 } },
                            h('input', {
                              type: 'checkbox',
                              checked: Boolean(rule.optionalOnNewMachine),
                              disabled: busy,
                              onChange: e => handleToggleRuleOptional(rule.id, e.target.checked),
                            }),
                            '新电脑上可能没有此目录（换机默认暂缓）'
                          ),
                          (meta?.linkedBlocks || rule.linkedBlocks || []).length > 0
                            ? h('span', { style: { opacity: 0.75 } }, `关联设置：${(meta?.linkedBlocks || rule.linkedBlocks).map(k => k.replace(/^(?:id:|insert:|provider:llm-pi-ai\/)/, '')).join('、')}`)
                            : null
                        )
                      ),
                      h('button', { className: 'dpg-btn danger sm', disabled: busy, onClick: () => handleRemoveCustomRule(rule.id) }, '移除')
                    )
                  })
                )
              : h('div', { style: { fontSize: '12px', opacity: 0.7 } }, '暂未添加自定义目录。点击右上角「＋ 添加目录」即可添加。'),
            showAddRule ? h('div', { className: 'dpg-card', style: { marginBottom: 0, display: 'flex', flexDirection: 'column', gap: '10px' } },
              h('div', { className: 'dpg-grid-2' },
                h('div', null,
                  h('div', { style: { fontSize: '11.5px', opacity: 0.8, marginBottom: '4px' } }, '名称（方便自己识别）'),
                  h('input', { className: 'dpg-input', placeholder: '例如：本地模型配置与联网开关', value: newRuleName, onChange: e => setNewRuleName(e.target.value) })
                ),
                h('div', null,
                  h('div', { style: { fontSize: '11.5px', opacity: 0.8, marginBottom: '4px' } }, '本机文件夹或文件路径'),
                  h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                    h('input', {
                      className: 'dpg-input',
                      style: { flex: 1, minWidth: 0 },
                      placeholder: '点击右侧选择文件夹，或输入路径如 D:\\Uncensored_Models',
                      value: newRulePath,
                      onChange: e => { setNewRulePath(e.target.value); setDirPreview(null) },
                    }),
                    h('button', {
                      type: 'button',
                      className: 'dpg-btn sm',
                      disabled: busy,
                      onClick: handlePickNewRuleDir,
                    }, '选择文件夹')
                  )
                )
              ),
              h('div', { className: 'dpg-grid-3' },
                [
                  { id: 'scripts-config', title: '仅脚本与配置（推荐）', desc: '只收脚本/配置文本，自动跳过大模型与日志' },
                  { id: 'all-small', title: '全部小文件', desc: '小于 1 MB 的非敏感文本文件全收' },
                  { id: 'custom', title: '自定义后缀', desc: '手动填写包含与排除项' },
                ].map(opt =>
                  h('label', { key: opt.id, className: `dpg-radio-card ${newRuleMode === opt.id ? 'selected' : ''}` },
                    h('input', { type: 'radio', name: 'dpg-rule-mode', checked: newRuleMode === opt.id, onChange: () => { setNewRuleMode(opt.id); setDirPreview(null) }, style: { marginTop: '2px' } }),
                    h('div', null,
                      h('div', { style: { fontWeight: 600 } }, opt.title),
                      h('div', { style: { fontSize: '11px', opacity: 0.75, marginTop: '2px' } }, opt.desc)
                    )
                  )
                )
              ),
              newRuleMode === 'custom' ? h('div', { className: 'dpg-grid-2' },
                h('div', null,
                  h('div', { style: { fontSize: '11.5px', opacity: 0.8, marginBottom: '4px' } }, '仅包含后缀（逗号隔开）'),
                  h('input', { className: 'dpg-input', value: newRuleInclude, onChange: e => setNewRuleInclude(e.target.value) })
                ),
                h('div', null,
                  h('div', { style: { fontSize: '11.5px', opacity: 0.8, marginBottom: '4px' } }, '额外排除目录/后缀'),
                  h('input', { className: 'dpg-input', value: newRuleExclude, onChange: e => setNewRuleExclude(e.target.value) })
                )
              ) : null,
              dirPreview ? h('div', { style: { fontSize: '12px', padding: '8px 10px', borderRadius: '7px', background: 'rgba(59,130,246,.08)' } },
                dirPreview.ok
                  ? `🔍 扫描预览：将备份 ${dirPreview.fileCount} 个文件（${fmtKB(dirPreview.totalBytes)}），自动跳过 ${dirPreview.skippedCount} 个大文件/日志。` +
                    (dirPreview.sampleFiles?.length ? ` 示例：${dirPreview.sampleFiles.slice(0, 4).map(f => f.rel).join('、')}` : '')
                  : `⚠ ${dirPreview.error}`
              ) : null,
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: newRuleOptional, onChange: e => setNewRuleOptional(e.target.checked) }),
                '新电脑上可能没有此目录（换机时默认暂缓，以后可按目录单独补回）'
              ),
              h('div', { className: 'dpg-row' },
                h('button', { className: 'dpg-btn sm', disabled: busy || !newRulePath.trim(), onClick: () => handlePreviewNewDir() }, '预览扫描结果'),
                h('div', { className: 'dpg-actions' },
                  h('button', { className: 'dpg-btn sm', onClick: () => { setShowAddRule(false); setDirPreview(null) } }, '取消'),
                  h('button', { className: 'dpg-btn primary sm', disabled: busy || !newRulePath.trim(), onClick: handleAddCustomRule }, '保存目录')
                )
              )
            ) : null
          ) : null,

          // ===== 抽屉 B：推送前安检与预览（默认收起） =====
          snapDrawer === 'push' ? h('div', { className: 'dpg-drawer' },
            h('div', { className: 'dpg-row' },
              h('div', null,
                h('strong', null, '推送前确认（1 次原子存档）'),
                h('div', { style: { fontSize: '11.5px', opacity: 0.75, marginTop: '2px' } }, '使用当前备份位置，仅同步选中范围。未勾选的删除项不会移除。')
              ),
              h('button', { className: 'dpg-btn sm', onClick: () => setSnapDrawer(null) }, '收起 ✕')
            ),
            !pushPreview
              ? h('div', { style: { fontSize: '12px', opacity: 0.75 } }, '正在扫描待同步文件并执行常见凭据检查…')
              : [
                  pushPreview.revision&&h('div',{className:'dpg-card amber'},'来自历史版本 · 将创建新版本，与云端最新不同的文件：',...pushPreview.revision.differences.map(k=>h('p',{key:k},k))),
                  !!pushPreview.skipped?.length&&h('details',null,h('summary',null,'已跳过 '+pushPreview.skipped.length+' 项 · 查看原因'),...pushPreview.skipped.map((s,i)=>h('p',{key:i},s.path+' · '+s.reason))),
                  pushPreview.oldGuard?h('div',{className:'dpg-card amber'},'将备份当前旧命令规则，未覆盖 ops_bash。备份不会自动修复规则。'):null,
                  pushPreview.blockedBySecrets
                    ? h('div', { key: 'sec-bad', className: 'dpg-card red', style: { marginBottom: 0 } },
                        h('strong', null, `🚨 已拦截推送：检测到 ${pushPreview.secretFindings.length} 处疑似明文密钥`),
                        h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px', fontSize: '11.5px', lineHeight: 1.6 } },
                          pushPreview.secretFindings.slice(0, 10).map((f, idx) =>
                            h('li', { key: idx }, `${f.path}${f.line ? ` 第 ${f.line} 行` : ''} — ${f.kind}（片段 ${f.excerpt}）`)
                          )
                        )
                      )
                    : h('div', { key: 'sec-ok', className: 'dpg-card green', style: { marginBottom: 0, padding: '9px 12px', fontSize: '12px' } },
                        `🛡 已完成常见凭据检查：已扫描 ${pushPreview.totalFiles} 个文件（共 ${fmtKB(pushPreview.totalBytes)}），未检出明文密钥，本机路径已转为跨机通用格式。`
                      ),
                  h('div', { key: 'diff-box', className: 'dpg-list' },
                    h('div', { className: 'dpg-list-row', style: { fontWeight: 600, fontSize: '12px' } },
                      h('span', null, `本次变更：${pushPreview.changedFiles.length} 个文件（另有 ${pushPreview.unchangedCount} 个未变文件将直接复用云端缓存）`),
                      h('span', { style: { opacity: 0.7, fontWeight: 400 } }, `停用插件记录：${pushPreview.pausedPlugins?.length || 0} 个`)
                    ),
                    ...pushPreview.changedFiles.slice(0, 15).map((f, idx) =>
                      h('div', { key: idx, className: 'dpg-list-row' },
                        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
                          h('span', { className: `dpg-badge ${f.kind === 'added' ? 'green' : 'amber'}` }, f.kind === 'added' ? '新增' : '修改'),
                          h('span', { style: { fontFamily: 'ui-monospace,Consolas,monospace', fontSize: '12px', wordBreak: 'break-all' } }, f.path)
                        ),
                        h('span', { style: { fontSize: '11.5px', opacity: 0.7 } }, fmtKB(f.size))
                      )
                    )
                  ),
                  ...(pushPreview.cloudDeleted||[]).map(p=>h('label',{key:'recreate:'+p},
                    h('input',{type:'checkbox',checked:!!confirmDeletes['restore:'+p],onChange:e=>setConfirmDeletes(prev=>({...prev,['restore:'+p]:e.target.checked}))}),
                    '云端已删除，默认只保留本机。勾选后重新上传：'+p)),
                  (pushPreview.deletedFiles || []).length > 0
                    ? h('div', { key: 'del-box', className: 'dpg-card amber', style: { marginBottom: 0, display: 'flex', flexDirection: 'column', gap: '6px' } },
                        h('strong', { style: { fontSize: '12px' } }, `本机已删除 ${pushPreview.deletedFiles.length} 个文件（默认不从云端删除；勾选后才从云端最新备份移除）：`),
                        ...pushPreview.deletedFiles.map(df =>
                          h('label', { key: df.path, style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', cursor: 'pointer' } },
                            h('input', {
                              type: 'checkbox',
                              checked: Boolean(confirmDeletes[df.path]),
                              onChange: e => setConfirmDeletes(prev => ({ ...prev, [df.path]: e.target.checked })),
                            }),
                            h('span', { className: 'dpg-badge red' }, '删除'),
                            h('span', { style: { fontFamily: 'ui-monospace,Consolas,monospace', wordBreak: 'break-all' } }, df.path)
                          )
                        )
                      )
                    : null,
                  h('div', { key: 'push-go', style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                    h('input', {
                      className: 'dpg-input',
                      style: { flex: 1, minWidth: '220px' },
                      placeholder: '可选：给这次存档写句备注（如：清理冗余插件并开启工具箱模式）',
                      value: pushNote,
                      onChange: e => setPushNote(e.target.value),
                    }),
                    h('button', {
                      className: 'dpg-btn primary',
                      disabled: busy || pushPreview.blockedBySecrets || pushPreview.overSizeLimit,
                      onClick: handleSnapshotPush,
                    }, busy ? '正在原子推送…' : '确认推送')
                  ),
                ]
          ) : null,

          // ===== 抽屉 C：换机恢复 & 历史回滚（默认收起） =====
          snapDrawer === 'pull' ? h('div', { className: 'dpg-drawer' },
            h('div', { className: 'dpg-row' },
              h('div', null,
                h('strong', null,pullPreview?.offline?'本地包已校验 · 下方“云端”指此包':'从云端恢复工作台'),
                h('div', { style: { fontSize: '11.5px', opacity: 0.75, marginTop: '2px' } }, '写前自动在本机留底备份；cordis.patch.yml 按插件块合并，未选冲突保留本机')
              ),
              h('div', { className: 'dpg-actions' },
                pullHistory.length > 0
                  ? h('select', {
                      className: 'dpg-input',
                      style: { width: 'auto', padding: '4px 8px', fontSize: '12px' },
                      value: selectedCommitSha||pullPreview?.commitSha||'',
                      disabled: busy,
                      onChange: e => handleSelectHistoryCommit(e.target.value),
                    },
                      pullHistory.map((c, idx) =>
                        h('option', { key: c.sha, value: c.sha },
                          `${idx === 0 ? '最新' : '历史'} #${c.shortSha} · ${c.date ? new Date(c.date).toLocaleString() : ''}${c.message ? ` · ${c.message.slice(0, 26)}` : ''}`
                        )
                      )
                    )
                  : null,
                h('button', { className: 'dpg-btn sm', onClick: () => setSnapDrawer(null) }, '收起 ✕')
              )
            ),
            !pullPreview
              ? h('div', { style: { fontSize: '12px', opacity: 0.78 } },
                  busy ? '正在读取云端备份…' : '尚未拉取到新版环境快照（若仓库中只有旧版 plugins.md，可用下方「📄 清单查看 / 导出」或先在旧电脑推送一次新版快照）。'
                )
              : [
                  h('div', { key: 'p-sum', style: { fontSize: '12px', opacity: 0.88 } },
                    `存档 #${pullPreview.shortSha}（DSH ${pullPreview.remoteMeta?.dshVersion || '?'}）：` +
                    `待补装插件 ${pullPreview.missingPlugins?.length || 0} 个 · ` +
                    `停用插件 ${pullPreview.pausedPlugins?.length || 0} 个 · ` +
                    `预计合并配置块 ${pullPreview.patchAutoMergedCount || 0} 处 · ` +
                    `配置冲突 ${pullPreview.patchConflicts?.length || 0} 处 · 文件选择 ${pullPreview.fileChoices?.length||0} 项`
                  ),
                  h('div',{className:'dpg-card amber',key:'tun-info'},pullPreview.machineNotice),
pullPreview.deferredPatchBlocks?.length?h('div',{className:'dpg-card amber',key:'deferred-rows'},'以下设置依赖本机尚未选择的目录，本次不会恢复（云端备份保留，以后可单独补回）：'+pullPreview.deferredPatchBlocks.join('、')):null,
                  ...(!onlyDirectoryId?pullPreview.versionIssues||[]:[]).map(v=>h('div',{className:'dpg-card amber',key:'version:'+v.name},
                    v.name+'：'+v.reason+'；本机 '+v.local+' / 存档 '+v.cloud+'。',
                    ...['local','strict'].map(choice=>h('label',{key:choice},
                      h('input',{type:'radio',name:'version-'+v.name,disabled:choice==='strict'&&!v.canReplace,
                        checked:versionChoices[v.name]===choice,onChange:()=>{
                          setVersionChoices(prev=>({...prev,[v.name]:choice}))
                          if(choice==='strict')setConflictChoices(prev=>({...prev,['snapshot/profile/package.json']:'remote'}))
                        }}),choice==='local'?'保留本机版本':v.canReplace?'严格使用备份版本（可能降级）':'此来源请先手动核对')))),
                  !onlyDirectoryId&&(pullPreview.versionIssues||[]).length?h('button',{className:'dpg-btn sm',onClick:()=>{
                    setVersionChoices({});setConflictChoices(prev=>({...prev,['snapshot/profile/package.json']:'skip'}))
                  }},'跳过插件清单，只恢复其他项目'):null,
                  ...(pullPreview.linkPlugins||[]).map(v=>h('div',{key:'link:'+v.name},v.name+' · 本地插件（留空暂缓，填写可信插件目录后先试装）',
                    h('input',{className:'dpg-input',placeholder:'含 package.json 的本机目录',value:linkDirs[v.name]||'',onChange:e=>setLinkDirs({...linkDirs,[v.name]:e.target.value})}))),
                  pullPreview.oldGuard?h('div',{className:'dpg-card amber'},'存档中仍是旧命令规则，建议保留本机并核对 ops_bash。'):null,
                  (pullPreview.optionalDirectories || []).length > 0 ? h('div', { key: 'only-dir', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px' } },
                    h('strong', null, '恢复范围：'),
                    h('select', {
                      className: 'dpg-input',
                      style: { width: 'auto', padding: '4px 8px', fontSize: '12px' },
                      value: onlyDirectoryId,
                      onChange: e => {
                        const nextDirId = e.target.value
                        setOnlyDirectoryId(nextDirId)
                        if (nextDirId) {
                          const targetMeta = (pullPreview.customMappings || []).find(m => m.id === nextDirId)
                          setCustomPathMap(prev => (Object.prototype.hasOwnProperty.call(prev, nextDirId)
                            ? prev
                            : { ...prev, [nextDirId]: targetMeta?.suggestedPath || '' }))
                          // 切换范围不得替用户选边
                        }
                      },
                    },
                      h('option', { value: '' }, '完整恢复（全部已选模块）'),
                      ...(pullPreview.optionalDirectories || []).map(d =>
                        h('option', { key: d.id, value: d.id }, `仅按目录补回：${d.name}（只恢复该目录及关联设置）`)
                      )
                    )
                  ) : null,
                  (pullPreview.unpinnedPlugins || []).length > 0 ? h('div', { key: 'unpinned-box', className: 'dpg-card amber', style: { marginBottom: 0, display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h('strong', { style: { fontSize: '12px' } }, `以下 ${pullPreview.unpinnedPlugins.length} 个链接插件在旧备份中未锁定精确版本（默认跳过）：`),
                    ...pullPreview.unpinnedPlugins.map(u =>
                      h('div', { key: u.name, style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12px' } },
                        h('span', { style: { fontWeight: 600 } }, `${u.name} (${u.declaredVersion})`),
                        h('div', { style: { display: 'flex', gap: '12px' } },
                          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
                            h('input', { type: 'radio', name: `unpin-${u.name}`, checked: (unpinnedChoices[u.name] || 'skip') === 'skip', onChange: () => setUnpinnedChoices(prev => ({ ...prev, [u.name]: 'skip' })) }),
                            '跳过此插件'
                          ),
                          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
                            h('input', { type: 'radio', name: `unpin-${u.name}`, checked: unpinnedChoices[u.name] === 'latest', onChange: () => setUnpinnedChoices(prev => ({ ...prev, [u.name]: 'latest' })) }),
                            '安装最新版'
                          )
                        )
                      )
                    )
                  ) : null,
                  stats&&!onlyDirectoryId&&h('div',{className:'decision',key:'order'},
                    h('strong',null,'插件启停与加载顺序'),
                    h('p',null,'本机停用 '+stats.localDisabled+' 个 · 备份停用 '+stats.remoteDisabled+' 个'+(stats.reordered?' · 顺序不同':'')),
                    stats.enable.length>0&&h('p',null,'云端启用：'+stats.enable.join('、')),
                    stats.disable.length>0&&h('p',null,'云端停用：'+stats.disable.join('、')),
                    stats.reordered&&h('details',null,h('summary',null,'比较顺序'),h('p',null,'本机：'+stats.localOrder.join(' → ')),h('p',null,'云端：'+stats.remoteOrder.join(' → ')))),
                  pullPreview.sourcePlatform!==pullPreview.targetPlatform&&h('div',{className:'decision',key:'platform'},'系统不同：'+pullPreview.sourcePlatform+' → '+pullPreview.targetPlatform+'。请重新选择本机目录，确认模型和工具已经安装。'),
                  !onlyDirectoryId&&pullPreview.hasDeferredModels&&h('div',{key:'m-choice',className:'decision'},
                    h('strong',null,'本地模型'),
                    h('p',null,'未安装时可暂缓，已有入口保持不变。以后可在恢复范围中单独补回。'),
                    h('label',null,h('input',{type:'radio',name:'modelPlan',checked:!Object.hasOwn(customPathMap,'uncensored-models'),
                      onChange:()=>setCustomPathMap(prev=>{const next={...prev};delete next['uncensored-models'];return next})}),' 以后再安装'),
                    h('label',null,h('input',{type:'radio',name:'modelPlan',checked:Object.hasOwn(customPathMap,'uncensored-models'),
                      onChange:()=>setCustomPathMap(prev=>({...prev,'uncensored-models':pullPreview.customMappings.find(r=>r.id==='uncensored-models')?.suggestedPath||''}))}),' 选择目录与文件')),
                  h('div',{key:'sync-tip',className:'sub'},'暂不处理：两边都不改。保留本机：下次可用本机版本备份。使用云端：先留底，再覆盖所选内容。'),
                  !onlyDirectoryId&&choices.length>0&&h('button',{key:'files-only',className:'dpg-btn sm',onClick:()=>{
                    setLinkDirs({});setCustomPathMap({});setVersionChoices({});setConflictChoices(Object.fromEntries([...choices.map(x=>[x.key,'skip']),['snapshot/profile/cordis.patch.yml','skip']]))
                  }},'全部暂缓，改为逐项选择'),
                  choices.length > 0
                    ? h('div', { key: 'p-cf', className: 'dpg-card amber', style: { marginBottom: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
                        h('div', { className: 'dpg-row' },
                          h('strong', { style: { fontSize: '12px' } }, '选择要恢复的内容'),
                          h('div', { className: 'dpg-actions' },
                            h('button', {
                              type: 'button',
                              className: 'dpg-btn sm',
                              onClick: () => {
                                const visible = choices
                                setConflictChoices(prev => {
                                  const next = { ...prev }
                                  for (const item of visible) {
                                    if (item.kind !== 'remote-deleted') next[item.key] = 'remote'
                                  }
                                  return next
                                })
                              },
                            }, '全选云端（不删除）'),
                            h('button', {
                              type: 'button',
                              className: 'dpg-btn sm',
                              onClick: () => {
                                const visible = choices
                                setConflictChoices(prev => {
                                  const next = { ...prev }
                                  for (const item of visible) next[item.key] = 'local'
                                  return next
                                })
                              },
                            }, '全部保留本机')
                          )
                        ),
                        ...choices.map(cf =>
                          h('div', { key:cf.key,title:cf.key,className:'decision' },
                            cf.compare&&h('p',{className:'sub'},'上次 '+cf.compare.base+' ｜ 本机 '+cf.compare.local+' ｜ 备份 '+cf.compare.incoming),
                            h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, `${choiceNames[cf.key]||cf.label.replace('snapshot/plugin-data/mnemon/documents/','记忆文档 · ').replace('snapshot/custom/uncensored-models/','模型目录 · ')}${cf.kind === 'remote-deleted' ? '（云端已删除）' : ''}`),
                            h('div', { style: { display: 'flex', gap: '14px', flexWrap: 'wrap' } },
                              h('label',null,h('input',{type:'radio',name:'cf-'+cf.key,checked:!conflictChoices[cf.key]||conflictChoices[cf.key]==='skip',
                                onChange:()=>setConflictChoices(prev=>({...prev,[cf.key]:'skip'}))}),'暂不处理'),
                              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } },
                                h('input', {
                                  type: 'radio',
                                  name: `cf-${cf.key}`,
                                  checked: conflictChoices[cf.key] === 'local',
                                  onChange: () => setConflictChoices(prev => ({ ...prev, [cf.key]: 'local' })),
                                }),
                                '保留本机'
                              ),
                              cf.kind === 'remote-deleted'
                                ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } },
                                    h('input', {
                                      type: 'radio',
                                      name: `cf-${cf.key}`,
                                      checked: conflictChoices[cf.key] === 'delete',
                                      onChange: () => setConflictChoices(prev => ({ ...prev, [cf.key]: 'delete' })),
                                    }),
                                    '同步删除（先留底再删）'
                                  )
                                : h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } },
                                    h('input', {
                                      type: 'radio',
                                      name: `cf-${cf.key}`,
                                      checked: conflictChoices[cf.key] === 'remote',
                                      onChange: () => setConflictChoices(prev => ({ ...prev, [cf.key]: 'remote' })),
                                    }),
                                    '使用云端'
                                  )
                            )
                          )
                        )
                      )
                    : null,
                  (pullPreview.customMappings || []).length > 0
                    ? h('div', { key: 'p-map', className: 'dpg-list' },
                        ...(pullPreview.customMappings || []).filter(m => !onlyDirectoryId || m.id === onlyDirectoryId).map(m =>
                          h('div', { key: m.id, className: 'dpg-list-row' },
                            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 600, fontSize: '12px' } },
                              h('input', {
                                type: 'checkbox',
                                checked: Object.prototype.hasOwnProperty.call(customPathMap, m.id),
                                onChange: e => {
                                  const checked = e.target.checked
                                  setCustomPathMap(prev => {
                                    const next = { ...prev }
                                    if (checked) next[m.id] = m.suggestedPath || ''
                                    else delete next[m.id]
                                    return next
                                  })
                                },
                              }),
                              `${m.name} (${m.fileCount} 文件)`
                            ),
                            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flex: 1, maxWidth: '420px', minWidth: '220px' } },
                              h('input', {
                                className: 'dpg-input',
                                style: { flex: 1, minWidth: 0, fontFamily: 'ui-monospace,Consolas,monospace', fontSize: '11.5px' },
                                placeholder: '留空则跳过该目录',
                                value: customPathMap[m.id] || '',
                                onChange: e => setCustomPathMap(prev => ({ ...prev, [m.id]: e.target.value })),
                              }),
                              h('button', {
                                type: 'button',
                                className: 'dpg-btn sm',
                                disabled: busy,
                                onClick: () => handlePickRestoreTargetDir(m.id, customPathMap[m.id] || m.suggestedPath || ''),
                              }, '浏览')
                            )
                          )
                        )
                      )
                    : null,
                  snapRestoreJob
                    ? h('div', { key: 'p-prog', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                        h('div', { style: { fontSize: '12px', fontWeight: 600 } }, snapRestoreJob.running ? snapRestoreJob.stepLabel : (snapRestoreJob.summary || '恢复结束')),
                        h('div', { className: 'dpg-steps' },
                          ['① 本机留底', '② 补装缺失插件', '③ 还原启停与设置', '④ 兼容体检放行'].map((lbl, idx) =>
                            h('div', { key: idx, className: `dpg-step ${snapRestoreJob.step > idx + 1 || (!snapRestoreJob.running && !snapRestoreJob.error && snapRestoreJob.step >= idx + 1) ? 'done' : ''}` }, lbl)
                          )
                        )
                      )
                    : null,
                  h('div', { key: 'p-act', className: 'dpg-row' },
                    h('button', {
                      className: 'dpg-btn sm',
                      onClick: async () => {
                        const cmd = snapRestoreJob?.backupId&&snapRestoreJob.rescueCommand || pullPreview.rescueCommand || snapSummary.rescueCommand || 'node ~/.dsh/plugin-guard/rescue.mjs'
                        await copyToClipboard(cmd)
                        setNotice((snapRestoreJob?.backupId?'已指定本次留底，退出 DSH 后执行：':'只列出留底，不修改文件：')+cmd)
                      },
                    }, snapRestoreJob?.backupId?'复制本次自救命令':'复制离线查看命令'),
                    h('div', { className: 'dpg-actions' },
                      h('button', {
                        className: 'dpg-btn primary',
                        disabled: busy || snapRestoreJob?.running || !scOk,
                        onClick: handleSnapshotRestore,
                      }, snapRestoreJob?.running ? '正在执行恢复…' : '核对结果 →')
                    )
                  ),
                ]
          ) : null,
                  // 折叠操作面板：GitHub 双方式授权 / plugins.md / 即时安装指定新版 / AI 简报
        panel === 'github' ? h('div', { className: 'dpg-card' },
          h('div', { className: 'dpg-row', style: { marginBottom: '10px' } },
            h('strong', null, '授权登录你的 GitHub 账号（选择任意一种方式）'),
            h('div', { className: 'dpg-actions' },
              h('button', {
                className: `dpg-kpi ${ghMode === 'browser' ? 'active' : ''}`,
                onClick: () => setGhMode('browser'),
              }, '🌐 跳转浏览器登录授权'),
              h('button', {
                className: `dpg-kpi ${ghMode === 'token' ? 'active' : ''}`,
                onClick: () => setGhMode('token'),
              }, '🔑 粘贴授权令牌 (Token)')
            )
          ),
          h('div', { style: { marginBottom: '10px' } },
            h('div', { style: { fontSize: '11.5px', opacity: 0.75, marginBottom: '4px' } }, '目标私有仓库名（仅自己可见，不存在会自动创建）：'),
            h('input', {
              className: 'dpg-input',
              style: { maxWidth: '300px' },
              placeholder: '默认 dsh-plugin-config',
              value: ghRepo,
              onChange: e => setGhRepo(e.target.value),
            })
          ),
          ghMode === 'browser'
            ? h('div', null,
                !deviceFlow
                  ? h('div', null,
                      h('div', { style: { fontSize: '12px', opacity: 0.85, marginBottom: '10px' } },
                        '通过 GitHub 官方网页完成安全授权（无需安装 Git，Windows / macOS / Linux 通用）。点击后会先显示你的 8 位一次性授权码与操作指引。'
                      ),
                      h('div', { className: 'dpg-actions' },
                        h('button', {
                          className: 'dpg-btn primary',
                          disabled: busy,
                          onClick: handleStartDeviceFlow,
                        }, busy ? '正在向 GitHub 获取授权码…' : '🌐 获取授权码并登录 GitHub'),
                        h('button', { className: 'dpg-btn sm', onClick: () => setPanel(null) }, '取消')
                      )
                    )
                  : h('div', { className: 'dpg-card amber', style: { marginBottom: 0 } },
                      h('div', { style: { fontSize: '12.5px', fontWeight: 700, marginBottom: '8px' } }, '只需两步即可完成 GitHub 授权：'),
                      h('div', {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '12px',
                          flexWrap: 'wrap',
                          padding: '10px 14px',
                          borderRadius: '8px',
                          background: 'rgba(128,128,128,.12)',
                          marginBottom: '10px',
                        },
                      },
                        h('div', null,
                          h('div', { style: { fontSize: '11.5px', opacity: 0.78, marginBottom: '3px' } }, '第 1 步 · 本次 8 位一次性授权码（已自动复制）：'),
                          h('div', {
                            style: {
                              fontSize: '22px',
                              fontWeight: 800,
                              letterSpacing: '3px',
                              fontFamily: 'ui-monospace,Consolas,monospace',
                            },
                          }, deviceFlow.userCode)
                        ),
                        h('button', {
                          className: 'dpg-btn primary',
                          style: { padding: '8px 14px', fontSize: '12.5px' },
                          onClick: handleCopyAndOpenDevice,
                        }, deviceOpened ? '📋 再次复制并打开 GitHub 页面 ↗' : '📋 复制授权码并打开 GitHub 授权页 ↗')
                      ),
                      h('div', { style: { fontSize: '12px', lineHeight: 1.65, opacity: 0.9, marginBottom: '10px' } },
                        h('strong', null, '第 2 步 · 去浏览器粘贴确认：'),
                        '在打开的 GitHub 页面输入框里直接按 ',
                        h('strong', null, 'Ctrl + V'),
                        '（Mac 按 ',
                        h('strong', null, '⌘ + V'),
                        '）粘贴上面这串码 → 点 ',
                        h('strong', null, 'Continue'),
                        ' → 点绿色 ',
                        h('strong', null, 'Authorize DSH Plugin Guard'),
                        ' 即可。授权后这里会自动刷新完成绑定，不需要再手动操作。'
                      ),
                      h('div', { className: 'dpg-row' },
                        h('span', { style: { fontSize: '12px', opacity: 0.85 } },
                          deviceOpened
                            ? `✓ 已复制 ${deviceFlow.userCode} 并打开浏览器 · ⏳ 后台正自动等待确认…`
                            : '⏳ 准备就绪 · 点击上方蓝色按钮前往浏览器授权'
                        ),
                        h('div', { className: 'dpg-actions' },
                          h('button', {
                            className: 'dpg-btn sm',
                            onClick: async () => { await copyToClipboard(deviceFlow.userCode); setNotice(`已重新复制授权码：${deviceFlow.userCode}`) },
                          }, '仅复制码'),
                          h('button', { className: 'dpg-btn sm', disabled: busy, onClick: handlePollDeviceFlow }, '我已授权，立即检查'),
                          h('button', { className: 'dpg-btn sm', onClick: () => { setDeviceFlow(null); setDeviceOpened(false); setPanel(null) } }, '取消')
                        )
                      )
                    )
              )
            : h('div', null,
                h('div', { style: { fontSize: '12px', opacity: 0.85, marginBottom: '8px' } },
                  '粘贴 GitHub Personal Access Token（首次连接需创建私有库，请用带 repo scope 的 classic token；若已手动建好私有库 dsh-plugin-config，也可用仅授权该库 Contents 读写的 fine-grained token。Token 只保存在本机 ~/.dsh/plugin-guard/github-auth.json，仅用于 api.github.com）：'
                ),
                h('div', { style: { display: 'flex', gap: '8px', marginBottom: '10px' } },
                  h('input', {
                    className: 'dpg-input',
                    type: 'password',
                    placeholder: '粘贴 GitHub Token (ghp_... 或 github_pat_...)',
                    value: ghToken,
                    onChange: e => setGhToken(e.target.value),
                  }),
                  h('button', {
                    className: 'dpg-btn sm',
                    onClick: () => handleOpenGithubUrl('https://github.com/settings/tokens/new?scopes=repo&description=dsh-environment-manager'),
                  }, '去 GitHub 网页生成 Token ↗')
                ),
                h('div', { className: 'dpg-actions' },
                  h('button', { className: 'dpg-btn primary sm', disabled: busy || !ghToken.trim(), onClick: handleGhConnect }, '确认 Token 授权并绑定私有库'),
                  h('button', { className: 'dpg-btn sm', onClick: () => setPanel(null) }, '取消')
                )
              )
        ) : null,

        panel === 'exact' ? h('div', { className: 'dpg-card' },
          h('strong', null, '⚡ 即时安装指定新版（pnpm minimumReleaseAgeExclude）'),
          h('div', { style: { fontSize: '12px', opacity: 0.85, margin: '6px 0 10px' } },
            '如果刚发布不久的新版被 pnpm 的 minimumReleaseAge 策略解析成旧版，这里可以把「包名@精确版本」写入本机 pnpm-workspace.yaml 的 minimumReleaseAgeExclude 并安装该精确版本（写前备份 .bak-plugin-guard）。输入例如 my-dsh-plugin@1.2.0：'
          ),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('input', {
              className: 'dpg-input',
              placeholder: '例如 my-dsh-plugin@1.2.0',
              value: exactSpec,
              onChange: e => setExactSpec(e.target.value),
            }),
            h('button', { className: 'dpg-btn primary sm', disabled: busy || !exactSpec.trim(), onClick: handleExactInstall }, '放行并安装'),
            h('button', { className: 'dpg-btn sm', onClick: () => setPanel(null) }, '取消')
          )
        ) : null,

        panel === 'pluginsMd' ? h('div', { className: 'dpg-card' },
          h('div', { className: 'dpg-row', style: { marginBottom: '8px' } },
            h('strong', null, pulledInfo ? `云端清单 (${pulledInfo.repo})` : '本机插件清单（查看与导出）'),
            h('div', { className: 'dpg-actions' },
              pulledInfo && pulledInfo.missing?.length > 0
                ? h('button', {
                    className: 'dpg-btn primary sm',
                    disabled: busy || restoreJob?.running || !scOk,
                    onClick: () => handleStartRestore(pulledInfo.missing),
                  }, restoreJob?.running
                    ? `⏳ 安装中 (${restoreJob.done}/${restoreJob.total})…`
                    : `🚀 一键安装全部缺失插件 (${pulledInfo.missing.length} 个最新版)`)
                : null,
              !pulledInfo
                ? [
                    h('button', { key: 'exp-md', className: 'dpg-btn sm', disabled: busy, onClick: () => handleExportManifest('md') }, '⬇ 导出 plugins.md'),
                    h('button', { key: 'exp-json', className: 'dpg-btn sm', disabled: busy, onClick: () => handleExportManifest('json') }, '⬇ 导出 plugins.json'),
                  ]
                : null,
              h('button', {
                className: 'dpg-btn sm',
                onClick: async () => { await copyToClipboard(pulledInfo ? pulledInfo.content : state.pluginsMd); setNotice('已复制 plugins.md 内容') },
              }, '📋 复制清单'),
              h('button', { className: 'dpg-btn sm', onClick: () => { setPulledInfo(null); setPanel(null) } }, '收起')
            )
          ),
          pulledInfo && pulledInfo.missing?.length > 0
            ? h('div', { style: { marginBottom: '8px', fontSize: '12px' } },
                `本机尚未安装的插件（${pulledInfo.missing.length} 个）：${pulledInfo.missing.map(m => m.name).join('、')}`
              )
            : null,
          pulledInfo && pulledInfo.invalidLines?.length > 0
            ? h('div', { className: 'dpg-card amber', style: { marginBottom: '10px', padding: '10px 12px' } },
                h('strong', { style: { fontSize: '12px' } }, `⚠ 云端清单中有 ${pulledInfo.invalidLines.length} 行未能识别（将跳过）：`),
                h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px', fontSize: '11.5px', lineHeight: 1.6 } },
                  pulledInfo.invalidLines.slice(0, 20).map((row, idx) =>
                    h('li', { key: idx }, `第 ${row.line} 行：${row.text} — ${row.reason}`)
                  )
                )
              )
            : null,
          restoreJob
            ? h('div', { className: `dpg-card ${restoreJob.running ? 'amber' : 'green'}`, style: { marginBottom: '10px' } },
                h('div', { className: 'dpg-row' },
                  h('strong', null, restoreJob.running
                    ? `正在一键恢复插件 (${restoreJob.done}/${restoreJob.total})：${restoreJob.current || ''}`
                    : (restoreJob.summary || '恢复任务已结束')
                  ),
                  !restoreJob.running && restoreJob.succeeded?.length > 0
                    ? h('button', { className: 'dpg-btn primary sm', onClick: handleRestart }, '⚡ 立即重启生效')
                    : null
                ),
                restoreJob.failed?.length > 0
                  ? h('div', { style: { fontSize: '12px', color: '#dc2626', marginTop: '6px' } },
                      `安装失败（${restoreJob.failed.length} 个）：${restoreJob.failed.map(f => `${f.name}(${f.error})`).join('；')}`
                    )
                  : null
              )
            : null,
          h('div', { className: 'dpg-pre' }, pulledInfo ? pulledInfo.content : (state.pluginsMd || '(暂无内容)'))
        ) : null,

        panel === 'import' ? h('div', { className: 'dpg-card' },
          h('div', { className: 'dpg-row', style: { marginBottom: '8px' } },
            h('strong', null, '📂 导入本地插件清单（支持 .md / .json / .txt）'),
            h('div', { className: 'dpg-actions' },
              h('input', {
                ref: fileInputRef,
                type: 'file',
                accept: '.md,.markdown,.json,.txt,text/markdown,application/json,text/plain',
                style: { display: 'none' },
                onChange: handleImportFileChange,
              }),
              h('button', {
                className: 'dpg-btn primary sm',
                disabled: busy,
                onClick: () => fileInputRef.current?.click(),
              }, '📁 选择本地文件'),
              h('button', {
                className: 'dpg-btn sm',
                disabled: busy || !importText.trim(),
                onClick: () => runImportPreview(importText, importFilename),
              }, '🔍 解析预览'),
              h('button', {
                className: 'dpg-btn sm',
                onClick: () => setShowImportHelp(v => !v),
              }, showImportHelp ? '收起格式说明' : '📖 格式说明'),
              h('button', {
                className: 'dpg-btn sm',
                disabled: busy,
                onClick: () => { setImportText(''); setImportFilename(''); setImportPreview(null) },
              }, '清空'),
              h('button', { className: 'dpg-btn sm', onClick: () => setPanel(null) }, '收起')
            )
          ),
          showImportHelp ? h('div', { className: 'dpg-card', style: { marginBottom: '10px', padding: '10px 12px', fontSize: '12px', lineHeight: 1.65 } },
            h('strong', null, '支持的清单格式（.md / .json / .txt）'),
            h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } },
              h('li', null, 'Markdown / 纯文本：每行一个插件，行首前缀（-、*、+、1.、- [x]）与反引号均可选。未写版本号的 npm 包默认装最新版。'),
              h('li', null, '外部来源两段写法：支持用 —、——、|、->、=>、 -- （带空格）或空格分隔，例如 dsh-purge-changer — github:owner/repo 或 pkg | https://.../pkg.tgz。'),
              h('li', null, 'JSON：支持插件导出的 { "plugins": [...] }，也支持字符串数组 ["dshmarket", ...] 或对象数组 [{ "name": "...", "spec": "..." }]。'),
              h('li', null, '自动跳过空行、标题、引用、注释及重复项；无法识别的行会在下方预览区按行号标出，不会盲目安装。')
            )
          ) : null,
          h('div', { style: { fontSize: '12px', opacity: 0.85, marginBottom: '8px' } },
            '可从本机选择 plugins.md / plugins.json / 纯文本文件，或直接在下方粘贴内容。点击「解析预览」后会先列出可安装的插件与无法识别的行，确认后才执行安装。',
            importFilename ? ` 当前文件：${importFilename}` : ''
          ),
          h('textarea', {
            className: 'dpg-input',
            rows: 6,
            style: { fontFamily: 'ui-monospace,Consolas,monospace', fontSize: '12px', marginBottom: '10px', resize: 'vertical' },
            placeholder: '示例（Markdown / 纯文本每行一个，或粘贴完整 JSON）：\n- dshmarket\n- @biliye/dsh-voice-call\n- dsh-purge-changer — github:LZ-jun/dsh-purge-changer',
            value: importText,
            onChange: e => { setImportText(e.target.value); if (importPreview) setImportPreview(null) },
          }),
          importPreview ? h('div', null,
            h('div', { className: `dpg-card ${importPreview.missing.length > 0 ? 'green' : ''}`, style: { marginBottom: '10px', padding: '10px 12px' } },
              h('div', { className: 'dpg-row' },
                h('div', { style: { fontSize: '12px' } },
                  h('strong', null,
                    `解析结果（${importPreview.format === 'json' ? 'JSON' : importPreview.format === 'markdown' ? 'Markdown' : '纯文本'}）：`
                  ),
                  `有效插件 ${importPreview.totalCount} 个 · 本机已装 ${importPreview.alreadyInstalled.length} 个 · 待安装 ${importPreview.missing.length} 个`
                ),
                importPreview.missing.length > 0
                  ? h('button', {
                      className: 'dpg-btn primary sm',
                      disabled: busy || restoreJob?.running || !scOk,
                      onClick: () => handleStartRestore(importPreview.missing),
                    }, restoreJob?.running
                      ? `⏳ 安装中 (${restoreJob.done}/${restoreJob.total})…`
                      : `🚀 确认安装全部缺失插件 (${importPreview.missing.length} 个最新版)`)
                  : null
              ),
              importPreview.missing.length > 0
                ? h('div', { style: { fontSize: '12px', marginTop: '6px', lineHeight: 1.6 } },
                    `待安装列表：${importPreview.missing.map(m => (m.spec && m.spec !== m.name ? `${m.name} (${m.spec})` : m.name)).join('、')}`
                  )
                : importPreview.totalCount > 0
                ? h('div', { style: { fontSize: '12px', marginTop: '6px', opacity: 0.85 } }, '清单中识别到的插件在本机均已安装，无需重复安装。')
                : null
            ),
            importPreview.invalidLines?.length > 0
              ? h('div', { className: 'dpg-card amber', style: { marginBottom: '10px', padding: '10px 12px' } },
                  h('strong', { style: { fontSize: '12px' } }, `⚠ 以下 ${importPreview.invalidLines.length} 行未能识别（将跳过，不会执行安装）：`),
                  h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px', fontSize: '11.5px', lineHeight: 1.6 } },
                    importPreview.invalidLines.slice(0, 30).map((row, idx) =>
                      h('li', { key: idx }, `第 ${row.line} 行：${row.text} — ${row.reason}`)
                    )
                  ),
                  importPreview.invalidLines.length > 30
                    ? h('div', { style: { fontSize: '11.5px', opacity: 0.8, marginTop: '4px' } }, `仅展示前 30 条，共 ${importPreview.invalidLines.length} 条。`)
                    : null
                )
              : null
          ) : null,
          restoreJob
            ? h('div', { className: `dpg-card ${restoreJob.running ? 'amber' : 'green'}`, style: { marginBottom: 0 } },
                h('div', { className: 'dpg-row' },
                  h('strong', null, restoreJob.running
                    ? `正在批量安装插件 (${restoreJob.done}/${restoreJob.total})：${restoreJob.current || ''}`
                    : (restoreJob.summary || '安装任务已结束')
                  ),
                  !restoreJob.running && restoreJob.succeeded?.length > 0
                    ? h('button', { className: 'dpg-btn primary sm', onClick: handleRestart }, '⚡ 立即重启生效')
                    : null
                ),
                restoreJob.failed?.length > 0
                  ? h('div', { style: { fontSize: '12px', color: '#dc2626', marginTop: '6px' } },
                      `安装失败（${restoreJob.failed.length} 个）：${restoreJob.failed.map(f => `${f.name}(${f.error})`).join('；')}`
                    )
                  : null
              )
            : null
        ) : null,

        panel === 'brief' ? h('div', { className: 'dpg-card' },
          h('div', { className: 'dpg-row', style: { marginBottom: '8px' } },
            h('strong', null, '📋 给 AI 的修复诊断简报'),
            h('div', { className: 'dpg-actions' },
              h('button', {
                className: 'dpg-btn primary sm',
                onClick: async () => { await copyToClipboard(briefText); setNotice('已复制诊断简报到剪贴板') },
              }, '一键复制'),
              h('button', { className: 'dpg-btn sm', onClick: () => setPanel(null) }, '关闭')
            )
          ),
          h('div', { className: 'dpg-pre' }, briefText)
        ) : null,

          )
        )
      )
    }

    // ===== 客户端运行期黑匣子错误监听 =====
    function installClientBlackbox() {
      if (typeof window === 'undefined' || window.__dshPluginGuardBlackbox__) return
      window.__dshPluginGuardBlackbox__ = true
      const reportFromStack = (stackOrMsg) => {
        const str = String(stackOrMsg || '')
        const m = str.match(/node_modules[/\\](@[^/\\]+[/\\][^/\\]+|[^/\\]+)/)
        if (!m) return
        const pkg = m[1].replace('\\', '/')
        if (pkg === '@autner/dsh-compat-keeper' || pkg === 'dsh-compat-keeper' || pkg === '@autner/dsh-environment-manager' || pkg === 'dsh-environment-manager' || pkg === '@autner/dsh-plugin-guard' || pkg === 'dsh-plugin-guard' || pkg.startsWith('@deepseek-ai/')) return
        void apiCall('POST', '/report-error', { id: pkg, message: str.slice(0, 240) })
          .then(() => refreshState())
          .catch(() => {})
      }
      window.addEventListener('error', ev => {
        reportFromStack(ev?.error?.stack || ev?.filename || ev?.message)
      })
      window.addEventListener('unhandledrejection', ev => {
        const r = ev?.reason
        reportFromStack(r?.stack || r?.message || r)
      })
    }

    return {
      inject: [],
      apply(ctx) {
        ensureStyles()
        installClientBlackbox()
        installListDotObserver()
        void refreshState()
        // 宿主启动 10 秒后会执行运行态复检（检测等待依赖/启动异常），客户端 11.5 秒自动拉取一次最新结果
        const settleTimer = setTimeout(() => { void refreshState() }, 11500)
        if (typeof ctx?.effect === 'function') {
          ctx.effect(() => () => clearTimeout(settleTimer), 'dsh-environment-manager settle refresh')
        }

        const mountSlots = slots => {
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          try {
            slots.inject('plugins.tab', () => slots.register({
              name: 'plugins.tab',
              id: TAB_ID,
              order: 90,
              label: '环境管理',
            }, GuardOverviewTab))
          } catch { /* ignore if slot unavailable */ }

          try {
            slots.inject('plugins.detail.badge', () => slots.register({
              name: 'plugins.detail.badge',
              id: `${TAB_ID}.badge`,
            }, DetailBadge))
          } catch { /* ignore */ }

          try {
            slots.inject('plugins.detail.section', () => slots.register({
              name: 'plugins.detail.section',
              id: `${TAB_ID}.section`,
            }, DetailSection))
          } catch { /* ignore */ }

          try {
            slots.inject('shell.overlay', () => slots.register({
              name: 'shell.overlay',
              id: `${TAB_ID}.banner`,
            }, TopGuardBanner))
          } catch { /* ignore */ }
        }

        const safeGet = (c, k) => {
          if (!c) return undefined
          try { if (typeof c.get === 'function') return c.get(k) } catch { /* ignore */ }
          try { return c[k] } catch { return undefined }
        }
        const existingSlots = safeGet(ctx, 'slots')
        if (existingSlots) {
          mountSlots(existingSlots)
        } else if (typeof ctx?.inject === 'function') {
          ctx.inject(['slots'], scope => {
            mountSlots(safeGet(scope, 'slots'))
          })
        }
      },
    }
  },
})
