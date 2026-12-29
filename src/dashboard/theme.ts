import { createDashboardPalette, DASHBOARD_NEUTRALS } from './palette.ts';

export const BRAND_COLOR = '#005A9C';
export const DASHBOARD_PALETTE = createDashboardPalette(BRAND_COLOR);
// Embedded from resources/brand; the existing dashboard contract test checks byte equality.
export const BRAND_LOGO_DATA_URL =
  'data:image/png;base64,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';
export const BRAND_FAVICON_DATA_URL =
  'data:image/png;base64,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';

export const THEME_CSS = `
:root{
  color-scheme:light;
  --paper:${DASHBOARD_NEUTRALS.light.paper};--surface:${DASHBOARD_NEUTRALS.light.surface};--surface-soft:${DASHBOARD_NEUTRALS.light.surfaceSoft};--code:var(--brand-soft);
  --card-border:${DASHBOARD_NEUTRALS.light.cardBorder};--ink:${DASHBOARD_NEUTRALS.light.ink};--ink-2:${DASHBOARD_NEUTRALS.light.ink2};--ink-3:${DASHBOARD_NEUTRALS.light.ink3};--control-border:${DASHBOARD_PALETTE.light.controlBorder};
  --brand:${DASHBOARD_PALETTE.light.brand};--brand-hover:${DASHBOARD_PALETTE.light.brandHover};--brand-soft:${DASHBOARD_PALETTE.light.brandSoft};
  --data-1:${DASHBOARD_PALETTE.light.data1};--data-2:${DASHBOARD_PALETTE.light.data2};--data-3:${DASHBOARD_PALETTE.light.data3};--data-4:${DASHBOARD_PALETTE.light.data4};
  --composition-input:${DASHBOARD_PALETTE.light.compositionInput};--composition-output:${DASHBOARD_PALETTE.light.compositionOutput};
  --heat-0:${DASHBOARD_NEUTRALS.light.heat0};--heat-1:${DASHBOARD_PALETTE.light.heat1};--heat-2:${DASHBOARD_PALETTE.light.heat2};--heat-3:${DASHBOARD_PALETTE.light.heat3};--heat-4:${DASHBOARD_PALETTE.light.heat4};
  --ok:${DASHBOARD_PALETTE.light.ok};--ok-soft:${DASHBOARD_PALETTE.light.okSoft};--amber:${DASHBOARD_PALETTE.light.amber};--amber-soft:${DASHBOARD_PALETTE.light.amberSoft};--red:${DASHBOARD_PALETTE.light.red};--red-soft:${DASHBOARD_PALETTE.light.redSoft};
  --future:${DASHBOARD_NEUTRALS.light.future};--shadow:${DASHBOARD_NEUTRALS.light.shadow};--radius:16px;--content:72rem;
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --paper:${DASHBOARD_NEUTRALS.dark.paper};--surface:${DASHBOARD_NEUTRALS.dark.surface};--surface-soft:${DASHBOARD_NEUTRALS.dark.surfaceSoft};--code:${DASHBOARD_NEUTRALS.dark.code};
  --card-border:${DASHBOARD_NEUTRALS.dark.cardBorder};--ink:${DASHBOARD_NEUTRALS.dark.ink};--ink-2:${DASHBOARD_NEUTRALS.dark.ink2};--ink-3:${DASHBOARD_NEUTRALS.dark.ink3};--control-border:${DASHBOARD_PALETTE.dark.controlBorder};
  --brand:${DASHBOARD_PALETTE.dark.brand};--brand-hover:${DASHBOARD_PALETTE.dark.brandHover};--brand-soft:${DASHBOARD_PALETTE.dark.brandSoft};
  --data-1:${DASHBOARD_PALETTE.dark.data1};--data-2:${DASHBOARD_PALETTE.dark.data2};--data-3:${DASHBOARD_PALETTE.dark.data3};--data-4:${DASHBOARD_PALETTE.dark.data4};
  --composition-input:${DASHBOARD_PALETTE.dark.compositionInput};--composition-output:${DASHBOARD_PALETTE.dark.compositionOutput};
  --heat-0:${DASHBOARD_NEUTRALS.dark.heat0};--heat-1:${DASHBOARD_PALETTE.dark.heat1};--heat-2:${DASHBOARD_PALETTE.dark.heat2};--heat-3:${DASHBOARD_PALETTE.dark.heat3};--heat-4:${DASHBOARD_PALETTE.dark.heat4};
  --ok:${DASHBOARD_PALETTE.dark.ok};--ok-soft:${DASHBOARD_PALETTE.dark.okSoft};--amber:${DASHBOARD_PALETTE.dark.amber};--amber-soft:${DASHBOARD_PALETTE.dark.amberSoft};--red:${DASHBOARD_PALETTE.dark.red};--red-soft:${DASHBOARD_PALETTE.dark.redSoft};
  --future:${DASHBOARD_NEUTRALS.dark.future};--shadow:${DASHBOARD_NEUTRALS.dark.shadow};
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
.github,.theme-toggle,.filter-tabs button,.idle-toggle,.copy,.model-select select{border:1px solid var(--control-border);background:var(--surface);border-radius:8px;padding:7px 10px;white-space:nowrap;font-size:12px}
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
.cell[data-future="1"]{background:var(--future);border:0}
.heat-swatch[data-future="1"]{background:var(--future)}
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
.tab:focus-visible{outline-offset:-2px}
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
