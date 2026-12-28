export const BRAND_COLOR = '#005A9C';
// Embedded from resources/brand; the existing dashboard contract test checks byte equality.
export const BRAND_LOGO_DATA_URL =
  'data:image/png;base64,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';
export const BRAND_FAVICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAABmJLR0QA/wD/AP+gvaeTAAAFGklEQVRoge2ae1BUVRzHP/fuC2QFYYfwsSiNRpiAYqSO2oMyBQtHZkIF7DGFTlpa42DTTJlOOhmZhZa9BsdJY7XGxqattFGUSS1ZzXwAhgiU8RAWBWFjcXnc/tgRvSwOy+7KQuPnv/3e3znn+z17H2fPXYHuSN42FHVbGpLwBJIUjiCEAMpua28fNqACiQJEycAV63fsXX6ta5Eg+7T4cxUW5SqQVgB+fWTUWUoQWEJOeu7N4o0AqZ8EgvpbIK6vnfWCDmAFhvRN1wUFYJ95m8pI/zYP9gmPJyqxnrPGfAARgH8Vb9L/zd+E8D5p2dMABJK3DUXVfoH+d873xB+EV8SKKDtSGXjmAWI4PyJRRJCe9LYT1xEWiMC93rbhBpNFINjbLtxALwIqb7twA5XobQfucieAtxnwATy6RNYH+bFrWRwRw4cQ4KtCqbDPT6O1FautDVOpmdQteVhaWj02pke/gY1pk5kWHoJOq+k0D+DvqyIkwJfEiSNZlTTBk0N6LsCMyOHMm3J3j3UrEiIZpw/01LCeCaAQBTJTJjnoplIzx8vMMk2pENmY5ljrKh4JsPjRCCaG6WRas62NBR8dIuXjPFpa22XHZkXrmT0h1BNDux8gSKthbfL9DvraPacoNzdRWtNIpvGMw/H3Uh6QXSeu4nYPq5Ji0Gk1Mu3vOgtZews6P2caT1NW2ySrGacP5MXHItwd3r0AEcOHsHTGWAf9tZ0m2WljtbXz6o5jDnVvPzWRoC7he4tbAdbPj0WtlHeRW1jFN8fKHWqNJy/y06l/ZFqgn4a3kmLcseB6gKnhIcyNHSXTbG0dLPvyt1u2Wb79GNe6XNBLHx9L+LAAV224FkAUhG5vhVn7CjhX2XDLdqU1jWTtK5RpKoXI64nRrtiwe3Gl0cLpo5ky5i6ZVt3QzLo9p3ps++73p6m5apVpzz50D9Ejg1yx0vsAvmoF65JjHfSVBhNNTqxxGpptZBhMchOCwPr5jn06Q68DLJkxllCdfBPjcPElDL+WOt1HztELHC6+JNNmTwglYby+t3YQSM2WnC3WaTWUfJBMoN+NW9+OIxfIyDFR22hl/MggUqaOJlIfSFiwFp3WB4DLlhb+Mlv4vbyOvacryC+tJXiwLxtSJ/HMg2M6+yo3NxGRsRtbW8ftCfDp89M6Hz4NzTae++wXjCcvsnD6aF6Jj+xcTkgSFFXWo1EpGOyjwmprJ1Tnh0K0b8WWXGpky/4ituw/R8J4PduXPMyQQWoAFmUfIftQsecDDFIrufLFQjQqBVX1zcRn7sPc1ILhpTji7hsGwM9nKtiad56DhVVctsh3wgMGqZkZNYIXHglnVrT9VDlRVse8zQfx0yg5+MZsgv19uHjZwqjlXzsdQEHUnDXOFLa2dxDs78NVaytJHx6gvNZC1tNTCNVpOV5mJsNgYvXukxRVNmC1tTu0v9baTlFlA18dLeVEeR1+GiX+vmpiwnRszSsmt7CasGAtBwqqOFBQ5XSAXp1C/ZEB/5v4TgBv878I4Lk9jr6nTQQqvO3CDapFIN/bLlxHKBFB2uVtG64j/SASXmkEel7I9z8sSJJBZM2aDgReZqBdzBIb2Lmoxn4bzUk/ClKGly31hlyqK96B62/qAc4a84ma0wDMpOt/KPoXuWBLxriyGbo+yAzpmxCYCZR4w1kPWJBYTVVFPIal9dfF7mc6YbOGIN+5SEIKEAWE0vcvA9uQpBoE4U/gRyTJwM5FNV2L/gM2NpXO6a0rKQAAAABJRU5ErkJggg==';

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
