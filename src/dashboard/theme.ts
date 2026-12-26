export const BRAND_COLOR = '#19283E';
export const BRAND_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" class="brand-logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="12" fill="${BRAND_COLOR}"/><path d="M7 37L24 5L41 37Q33 40 24 31Q15 40 7 37Z" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export const THEME_CSS = `
:root{
  color-scheme:light;
  --paper:#F4F6FB;--surface:#FFFFFF;--surface-soft:#F4F6FB;--code:#EAF0FD;
  --card-border:rgba(19,25,38,.08);--ink:#131926;--ink-2:#45516A;--ink-3:#58647B;
  --brand:${BRAND_COLOR};--brand-hover:${BRAND_COLOR};--brand-soft:#E9EDF2;
  --data-1:var(--brand);--data-2:#7BA2F2;--data-3:#FBBF24;--data-4:#C7D6FA;
  --composition-input:#9AB8FF;--composition-output:#D99A0D;
  --heat-0:#EBEEF5;--heat-1:var(--data-4);--heat-2:var(--data-2);--heat-3:var(--brand);--heat-4:#163680;
  --ok:#18785B;--ok-soft:#E4F4EB;--amber:#997014;--amber-soft:#FFF3D0;--red:#B23D49;--red-soft:#FCE7E9;
  --future:#A3AEC6;--shadow:0 1px 3px rgba(19,25,38,.04);--radius:16px;--content:72rem;
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --paper:#0F1420;--surface:#161C2C;--surface-soft:#202738;--code:#0A0E17;
  --card-border:rgba(223,230,245,.12);--ink:#E7ECF8;--ink-2:#C3CDE0;--ink-3:#A8B4CD;
  --brand:#A9B7C9;--brand-hover:#C1CBD8;--brand-soft:#253244;
  --data-1:#A9B7C9;
  --heat-0:#202738;--heat-1:#1D3263;--heat-2:var(--data-1);--heat-3:#5785F0;--heat-4:#9AB8FF;
  --ok:#70DBAC;--ok-soft:#193A32;--amber:#FBBF24;--amber-soft:#443B24;--red:#FF9DAB;--red-soft:#472834;
  --future:#61708C;--shadow:none;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{scroll-behavior:smooth}
body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
h1,h2,h3,p,ul{margin:0}
a{color:var(--brand);text-decoration:none}
a:hover{text-decoration:underline}
button,select{font:inherit;color:inherit}
button{cursor:pointer}
button:focus-visible,a:focus-visible,select:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.wrap{width:100%;max-width:var(--content);padding:0 24px;margin:auto;min-width:0}
header{padding:18px 0}
.header-row,.brand,.header-actions{display:flex;align-items:center;gap:12px}
.header-row{justify-content:space-between}
.brand{color:var(--ink);min-width:0}
.brand:hover{text-decoration:none}
.brand-logo{display:block;width:36px;height:36px;flex-shrink:0}
.brand-copy{display:flex;flex-direction:column;justify-content:center;line-height:1.2;min-width:0}
.brand-name{font-size:19px;font-weight:700}
.brand-slogan{font-size:11px;color:var(--ink-3)}
.github,.theme-toggle,.filter-tabs button,.idle-toggle,.copy,.model-select select{border:1px solid var(--card-border);background:var(--surface);border-radius:8px;padding:7px 10px;white-space:nowrap;font-size:12px}
.github{display:flex;align-items:center;gap:6px;color:var(--ink-2)}
.github:hover,.theme-toggle:hover,.idle-toggle:hover,.copy:hover,.filter-tabs button:hover{background:var(--brand-soft);color:var(--brand)}
.github:hover{text-decoration:none}
.status-panel,.stat,.composition-card,.usage-panel,.quick-card,.fallback-card{border:1px solid var(--card-border);background:var(--surface);border-radius:var(--radius);box-shadow:var(--shadow);min-width:0}
.badge{display:inline-flex;align-items:center;background:var(--brand-soft);color:var(--brand);border-radius:6px;padding:3px 7px;font-size:11px;white-space:nowrap;font-weight:550}
.badge.warning{color:var(--amber);background:var(--amber-soft)}
section{padding-top:22px}
.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}
.section-title{font-size:18px;font-weight:700}
.status-panel,.composition-card,.quick-card{padding:20px}
.panel-title{font-size:15px;font-weight:650}
.panel-note,.panel-meta{color:var(--ink-3);font-size:12px}
.status-controls{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:14px 0}
.filter-tabs{display:flex;gap:6px}
.filter-tabs button[aria-pressed="true"]{background:var(--brand-soft);color:var(--brand);border-color:var(--brand);font-weight:600}
.model-table{border-collapse:collapse;width:100%;table-layout:auto;text-align:left;font-size:13px}
.model-table thead{background:var(--surface-soft);color:var(--ink-3)}
.model-table th,.model-table td{padding:10px 8px;border-bottom:1px solid var(--card-border)}
.model-table th{font-weight:600}
.model-table tbody tr:last-child>*{border-bottom:0}
.model-table th:nth-child(n+4),.model-table td:nth-child(n+4){text-align:right;white-space:nowrap}
.mr-name{overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.mr-status-cell{white-space:normal}
.mr-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ok);flex:none;margin-right:6px}
.mr-dot.warn{background:var(--amber)}
.mr-dot.muted{background:var(--ink-3)}
.mr-dot.down{background:var(--red)}
.mr-status-cell .badge{margin-left:6px}
.stat-row{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin-bottom:16px}
.stat{padding:16px 20px}
.stat-label{font-size:12px;color:var(--ink-3)}
.stat-value{font-size:clamp(23px,3vw,32px);font-weight:700;letter-spacing:-.025em;overflow-wrap:anywhere}
.composition-card{margin-bottom:16px}
.composition-data{display:grid;gap:14px;margin-top:12px}
.composition-track{display:flex;height:12px;border-radius:20px;overflow:hidden;background:var(--surface-soft)}
.composition-track i{height:100%;display:block}
.composition-cache,.metric-dot.cache{background:var(--data-1)}
.composition-input,.metric-dot.input{background:var(--composition-input)}
.composition-output,.metric-dot.output{background:var(--composition-output)}
.composition-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.composition-metric{min-width:0}
.composition-label,.composition-metric small{font-size:11px;color:var(--ink-3)}
.composition-metric strong{display:block;font-size:19px}
.metric-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.usage-detail-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px;align-items:stretch}
.usage-panel{display:flex;flex-direction:column;justify-content:space-between;padding:20px;min-width:0}
.activity-panel{grid-column:span 8}
.model-panel{grid-column:span 4}
.panel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.inline-heading{align-items:center}.inline-heading .panel-title{flex:none}.inline-heading .panel-note{text-align:right;min-width:0}
.activity-summary{white-space:normal;text-align:right}
.calendar-main{display:flex;align-items:center;flex:1;min-width:0;padding:8px 0}
.heatmap-wrap{display:grid;grid-template-columns:22px repeat(var(--week-count,52),minmax(0,1fr));grid-template-rows:auto repeat(7,auto);gap:var(--cell-gap);width:100%;min-width:0;--cell-gap:2px}
.months{display:grid;grid-template-columns:repeat(var(--week-count,52),minmax(0,1fr));gap:var(--cell-gap);width:100%;min-width:0}
.months{grid-column:2/-1;grid-row:1;font-size:10px;color:var(--ink-3);line-height:1.2;min-height:13px}
.months span{grid-row:1;white-space:nowrap}
.heatmap,.weekdays{display:contents}
.weekdays span{grid-column:1;grid-row:2;align-self:center;height:0;font-size:9px;color:var(--ink-3);line-height:0;text-align:center;padding-right:4px;transform:translateY(-.5px)}
.weekdays span:nth-child(2){grid-row:4}
.weekdays span:nth-child(3){grid-row:6}
.weekdays span:nth-child(4){grid-row:8}
.cell,.heat-swatch{display:block;width:100%;aspect-ratio:1;border-radius:2px;background:var(--heat-0)}
.cell[data-level="1"],.heat-swatch[data-level="1"]{background:var(--heat-1)}
.cell[data-level="2"],.heat-swatch[data-level="2"]{background:var(--heat-2)}
.cell[data-level="3"],.heat-swatch[data-level="3"]{background:var(--heat-3)}
.cell[data-level="4"],.heat-swatch[data-level="4"]{background:var(--heat-4)}
.cell[data-future="1"]{background:transparent;border:1px dashed var(--future)}
.cell[data-inrange="0"]{opacity:.28}
.calendar-footer{display:flex;justify-content:space-between;align-items:center;gap:8px;border-top:1px solid var(--card-border);padding-top:9px;color:var(--ink-3);font-size:11px;min-height:35px}
.legend{display:flex;gap:3px;align-items:center;white-space:nowrap;flex:none}
.legend .heat-swatch{width:10px;height:10px}
.model-ranking{list-style:none;margin:auto 0;padding:12px 0;display:grid;gap:12px}
.model-rank-row{display:grid;grid-template-columns:18px minmax(0,1fr) auto auto;gap:4px 8px;align-items:center;font-size:12px}
.model-rank-name{overflow-wrap:anywhere;font-weight:600}
.model-rank-bar{grid-column:2/-1;grid-row:2;height:6px;background:var(--surface-soft);border-radius:8px;overflow:hidden}
.model-rank-bar i{display:block;height:100%;width:var(--w);background:var(--c);border-radius:8px}
.model-rank-index,.model-rank-share{color:var(--ink-3)}
.model-usage-empty{color:var(--ink-3);text-align:center;padding:18px 0}
.model-select{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--ink-3)}
.model-select select{max-width:160px;color:var(--ink)}
.table-scroll,.tabs,.code-card,.code-card pre{overflow-x:auto;overflow-y:hidden}
.tabs{display:flex;gap:12px;margin-bottom:12px;border-bottom:1px solid var(--card-border)}
.tab{position:relative;flex:none;padding:0 4px 9px;color:var(--ink-3);background:transparent;border:0;border-bottom:2px solid transparent}
.tab.active{color:var(--brand);font-weight:650}.tab.active::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2px;background:var(--brand)}
.code-card{display:flex;align-items:flex-start;gap:12px;min-width:0;background:var(--code);padding:16px;border-radius:10px}
.code-card pre{margin:0;flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.8}
.copy{flex:none;color:var(--brand)}
.toast,.tooltip{position:fixed;background:var(--surface);border:1px solid var(--card-border);border-radius:10px;padding:8px 12px;color:var(--ink);box-shadow:var(--shadow);opacity:0;pointer-events:none;z-index:1000;font-size:12px;max-width:90vw;white-space:pre-wrap}
.toast{bottom:20px;left:50%;transform:translateX(-50%)}
.toast.show,.tooltip.show{opacity:1}
footer{padding:30px 0;color:var(--ink-3);font-size:12px}
.footer-row{display:flex;justify-content:center;text-align:center;gap:10px;flex-wrap:wrap}
.fallback-card{padding:36px;text-align:center}
@media(max-width:1100px){.activity-panel,.model-panel{grid-column:span 12}}
@media(max-width:640px){
  .wrap{padding:0 16px}.header-actions{gap:4px}.github span{display:none}.brand-slogan{font-size:10px}.brand-name{font-size:17px}
  .status-panel,.composition-card,.quick-card,.usage-panel{padding:16px}
  .status-controls{flex-wrap:wrap}
  .model-table,.model-table tbody{display:block}.model-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  .model-table tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 10px;padding:9px 0;border-bottom:1px solid var(--card-border)}
  .model-table th,.model-table td{border:0;padding:0!important;text-align:left!important;white-space:normal!important;min-width:0}
  .mr-name{grid-column:span 2}.mr-category{grid-column:3;text-align:right!important;color:var(--ink-3);font-size:11px}
  .mr-status-cell{grid-column:1/-1}.mr-p50-val::before,.mr-p95-val::before,.mr-samples::before{display:block;color:var(--ink-3);font-size:10px}
  .mr-p50-val::before{content:"P50 (TTFT)"}.mr-p95-val::before{content:"P95 (TTFT)"}.mr-samples::before{content:"样本数"}
  .stat-row,.composition-metrics{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.stat{padding:14px}
  .heatmap-wrap{--cell-gap:1px;grid-template-columns:14px repeat(var(--week-count,52),minmax(0,1fr))}.months{font-size:8px}.weekdays span{font-size:7px;padding-right:2px;transform:none}
  .calendar-footer{flex-wrap:wrap;min-height:0}.legend .heat-swatch{width:9px;height:9px}
  .code-card{flex-direction:column}.code-card pre{width:100%}.copy{align-self:flex-end}
}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
@media(forced-colors:active){.cell{border:1px solid CanvasText}}
`;
