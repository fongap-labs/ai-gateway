import { escapeHtml } from './format.ts';

function snippetPane(id: string, active: boolean, code: string): string {
  return `<div class="pane${active ? ' active' : ''}" id="pane-${id}" role="tabpanel" aria-labelledby="tab-${id}"${active ? '' : ' hidden'}>
    <div class="code-card"><pre><code id="code-${id}">${escapeHtml(code)}</code></pre>
      <button class="copy" type="button" data-copy="#code-${id}">复制代码</button></div>
  </div>`;
}

export function quickStartSection({ apiBase, models = [] }: { apiBase: string; models?: string[] }): string {
  const origin = new URL(apiBase).origin;
  const model = JSON.stringify(models[0] ?? '<MODEL>').replace(/'/g, "'\\''");
  const openai = `curl '${apiBase}/chat/completions' \\\n  -H 'Authorization: Bearer <YOUR_GATEWAY_KEY>' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"model":${model},"messages":[{"role":"user","content":"Hello"}]}'`;
  const anthropic = `curl '${origin}/v1/messages' \\\n  -H 'x-api-key: <YOUR_GATEWAY_KEY>' \\\n  -H 'anthropic-version: 2023-06-01' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"model":${model},"max_tokens":128,"messages":[{"role":"user","content":"Hello"}]}'`;
  const health = `curl '${origin}/health/ready'`;
  const tabs = [
    { id: 'openai', label: 'OpenAI 协议' },
    { id: 'anthropic', label: 'Anthropic 协议' },
    { id: 'health', label: '健康探针' },
  ]
    .map(
      (t, i) =>
        `<button class="tab${i === 0 ? ' active' : ''}" id="tab-${t.id}" type="button" role="tab" aria-controls="pane-${t.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" data-tab="${t.id}">${t.label}</button>`,
    )
    .join('');
  return `<section id="quickstart"><div class="wrap">
    <div class="section-head"><h2 class="section-title">快速接入</h2><label class="model-select">示例模型 <select id="example-model"${models.length ? '' : ' disabled'}>${models.length ? models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('') : '<option>暂无可用示例</option>'}</select></label></div>
    <div class="quick-card"><div class="tabs" role="tablist" aria-label="接入协议">${tabs}</div>
    ${snippetPane('openai', true, openai)}${snippetPane('anthropic', false, anthropic)}${snippetPane('health', false, health)}
    <a class="ready-link" href="/health/ready">/health/ready ↗</a></div>
  </div></section>`;
}
