export const BRAND_COLOR = '#2458CC';
// Embedded from resources/brand; the existing dashboard contract test checks byte equality.
export const BRAND_LOGO_DATA_URL =
  'data:image/png;base64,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';
export const BRAND_FAVICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAHiElEQVR42u2aa4xdVRXHf2vv87gzd6admT4Yp4XRMqMUaEQFBCTSEhseVcujaimxgKAmIpImhIeRtB8ESgJ+UCAmFFFpiSZGi1AJqUk1IWDaipoCbTo0tHaA8mhnhvs+j738cO5cOljTmc6EmUncyUluzjl3Z/3X+q//WuucIxxj9Xxj56niN61Wl1wuLv2k4loB4aNdKpiCGrtXjPcnjSu/fu23Z+/78E3/ZVTvtbvWgf5AjN+uLkZdAuqYlCUGMR5ifNTFAyA/7du0aN0xAXRf9482PzK/t2HrkrQ2CJqmqAiCYTKX4hBVxFobtpHWCtviwF114FefGQQ+MC6ouc02yC9JqocjNFUQO+nGZy42IBZNNakejmyQXxLU3ObhywagZ+VLa02u46KkNhAJEoAIU26JCBIktYHI5Dou6ln50loAWbjqle5Yqy+DaUYTmZrGj+CUIp6CK/uSO9NEWrvJeM0taKJT3/gsEmiixmtuibR2k8HpMnWxotPB+IbAirpYcbrME9FedYkgTB8AglGXIKK9BmiZNJ0fVxQcQIthmq9pD8CbcI+YTLGPHXXF6RQGYARKFUcUHzunwsDQnDM4NwUBGBFK1ZRzF7bw6Z4WZLgkatZxOafs2FPkn30l8k0WN0GhmBAA1gqDhYQVi2fzszUL/qcex4ly4/o+/rxzkBl5j3QCQIw7iUUgih1z233W3nAyAkSxkiRKFGvjdy1WfE9Y961TaM7ZCTF+QgBYIxTKKbdc3cWcNp84yQy1Vgj87LBWCDwhSZQFXTmuv2wug8UEz8rkAjAGipWUs3ryrL5kDqlTrJWM3wK79pXZta+MCDhVjBGcwveu/BinnBRSjdy4u69xARCEOFXuuHY+YWBQ/WBCEuDuxw7wow0HhgeTDIhTOmZ4fP+qLoqVFGtkcgBYIwwVEy49t50vnd1GmirWSCMKT79whO27C2zfXeCPzx/B2uyaMYJzsGrpbM7qyVOspBgzCQBSpzSFhjtWzT+6U8eIUCynrN/YT+gbcoFh/aZ+CuUUIwKa0Sn0DbetnE+c6Lj6yBMC4NnM+9csncPCjzeRpMP8VoyBRzYfYu/BCrkgA9DXX+GRP7yFMZnx1ghpqlzy+TYu/uxM3i8lJ0wlcyKyWYsdnR0Bt1zdlfFeMlpYK+x7o8qjTx+ircUjTZUkVdpaPB595m1e66/Wk/yD/W5fNR/Py8B/JACsEQqllO8s76Szw894LVmWCnDvEwcplFOsFfSoQlcsp9y38WCdLFnEklQ5qzfPisWzGTpBWR0TACNQrjpO627mhstOwrmM88OJu3XHIFteHGh4v5Ev9Shs+dsAW3cMNhJaRFCFNV/vomOGT5TomLNhbACMUIlSbv1aF/km0wi7EaFSc9y7sZ/ANyDZvbZ+GCMgEHjCfRv7qdQcRgSRTAxOnhty47KTeL+YYMcYBTMW4wvllPNOn8GVX+zIvF6ngTHw+LNvs3t/mXzOUKk6iuWUwWLCYDGhUE6pVB35nOXV/WV++ew7GANJoph6/nz7q50smJejUhtbcTOjL1qZgtx2zTysEdRBkiqBL7z5XsT9m94gqSdtd2fIBYtaWXZ+B1++oIMLF7XS3Rk2rt+/qZ+3DkcEfkal1Ckz85ZbV3RRqo6tuEnPyp06msQdKCYsO7+dX9zZS5JknBeBrTsHWfvYv2lv9VixeBbnLmxlQVeOpnCkbyo1x+tvVtm+p8jvtr3HQDFh3Q2nsPScNpzLnKMKy3+4m3+9VqJllC33qAAMF6nN9y3k9O4mIJO92x5+nR17itx57Xy+8oWOEfcPFBKGiikKtOUt7TNGdu7PvHCE9Rv7OWdhKw/e/Am03itte2mI1ffsHfXMcFwA1giDxYTLzmvn8bt6gUyJrrtnLx0zPB5acyq+l4V8z4EKTz1/mBdfKdD/TkSpmgKQzxnmzQm54MxWll84i9O6mxrzwc0/2Ue55nj8rt7GPpff/iq79pVoDs1xR9DjAsj6fWXenIBNd3+KlmbD9ff2ESfKcw+eQTVShooJP3/qLZ547l2GSgmhb7KWus7l1ClxotRix8y8x+pL5/Ld5Z3MzFtygeHiW19m3uyAh9YsYP+hGt/88V5KlXot0QmgkAjUImVmi8WzwqEjEXPafFqabF1CUw6+G9HaZPHrVVW1Pk7WFUAkk9s4UYqVlPlzQ3KBQZ1SqKS8NxQzb3ZIqZpSrjoC//jGjykHRLKCpAqBb4jrijJc4ELf4Jyio1AzY4Ra7Br08Kzg2+xcVjdgtJ3FqGdiVRpFZrh9CH0Z0Z2O7n1Fdu8w34f3PvrcWNqiMQ31H95YxzHWHuu/J7Lf/x8tTgUARWQa4shsLhpV6RPjKcr0ecauODGeqkqfwcgWMb4gqtPH+6pifMHIFhNIuMEl5SLiyfh05SNzvyKeuKRcDCTcYHY/ecYBVB6wYZtRiKc+e4ht2GZQeWD3k2ccaFST3pV//4sJZ9bfFeNPvTeWqgqxF7YHrjb0177ffG7xCBmNQnNFGpW2eblZAWIFNJ0Sia040BSx4uVmBWlU2haF5oqjW5MRa9p+7HH0mk6f2/wH0by1BaW/QyQAAAAASUVORK5CYII=';

export const THEME_CSS = `
:root{
  color-scheme:light;
  --paper:#F4F6FB;--surface:#FFFFFF;--surface-soft:#F4F6FB;--code:#EAF0FD;
  --card-border:rgba(19,25,38,.08);--ink:#131926;--ink-2:#45516A;--ink-3:#58647B;
  --brand:${BRAND_COLOR};--brand-hover:#1B44A3;--brand-soft:#EAF0FD;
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
  --brand:#6C9BFF;--brand-hover:#9AB8FF;--brand-soft:#1E2E5C;
  --data-1:${BRAND_COLOR};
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
