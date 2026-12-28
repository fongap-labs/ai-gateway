export const BRAND_COLOR = '#005A9C';
// Embedded from resources/brand; the existing dashboard contract test checks byte equality.
export const BRAND_LOGO_DATA_URL =
  'data:image/png;base64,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';
export const BRAND_FAVICON_DATA_URL =
  'data:image/png;base64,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';

export const THEME_CSS = `
:root{
  color-scheme:light;
  --paper:#F4F6FB;--surface:#FFFFFF;--surface-soft:#F4F6FB;--code:var(--brand-soft);
  --card-border:rgba(19,25,38,.08);--ink:#131926;--ink-2:#45516A;--ink-3:#58647B;
  --brand:${BRAND_COLOR};--brand-hover:#004779;--brand-soft:#E6F1FA;
  --data-1:var(--brand);--data-2:#66A0C4;--data-3:#FBBF24;--data-4:#BFD6E6;
  --composition-input:#99BDD7;--composition-output:#D99A0D;
  --heat-0:#EBEEF5;--heat-1:var(--data-4);--heat-2:var(--data-2);--heat-3:var(--brand);--heat-4:#003D6B;
  --ok:#18785B;--ok-soft:#E4F4EB;--amber:#997014;--amber-soft:#FFF3D0;--red:#B23D49;--red-soft:#FCE7E9;
  --future:#A3AEC6;--shadow:0 1px 3px rgba(19,25,38,.04);--radius:16px;--content:72rem;
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --paper:#0F1420;--surface:#161C2C;--surface-soft:#202738;--code:#0A0E17;
  --card-border:rgba(223,230,245,.12);--ink:#E7ECF8;--ink-2:#C3CDE0;--ink-3:#A8B4CD;
  --brand:#70B4F2;--brand-hover:#A3D0FA;--brand-soft:#183A53;
  --data-1:${BRAND_COLOR};
  --heat-0:#202738;--heat-1:var(--brand-soft);--heat-2:var(--data-1);--heat-3:var(--data-2);--heat-4:var(--composition-input);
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
