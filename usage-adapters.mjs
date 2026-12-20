import { StringDecoder } from 'node:string_decoder';
import { channel } from 'node:diagnostics_channel';
import { writeSync } from 'node:fs';

// Installed only in the instrumented official mcode Node process. Send an enum on a
// private pipe, never a URL, header, response, request body or credential.
export function attachMiniMaxRegionProbe() {
  const seen = new Set();
  function record(origin, target) {
    try {
      const url = new URL(target,origin);
      if (url.protocol !== 'https:' || !/\/(?:v1\/)?messages\/?$/.test(url.pathname)) return;
      const region = url.hostname === 'api.minimaxi.com' ? 'cn' : url.hostname === 'api.minimax.io' ? 'global' : 'other';
      if (!seen.has(region)) { seen.add(region); writeSync(3, region + '\n'); }
    } catch { /* Diagnostics do not participate in the request. */ }
  }
  channel('undici:request:create').subscribe(({request}) => record(request.origin, request.path));
  channel('http.client.request.start').subscribe(({request}) => record(request.protocol + '//' + request.host, request.path));
}

const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const modelName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,159}$/.test(value) ? value : undefined;
const clean = obj => Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
const numericKeys = ['inputTokens','outputTokens','cachedInputTokens','cacheWriteTokens'];

// Each request may report cumulative updates. Replace by request ID before summing.
export function sumUsage(records) {
  const rows = [...records];
  return clean(Object.fromEntries(numericKeys.map(key => {
    if (!rows.length || rows.some(row => row[key] === undefined)) return [key, undefined];
    return [key, counter(rows.reduce((total,row) => total + row[key],0))];
  })));
}

function claudeTokens(u) {
  const input = counter(u?.input_tokens), read = counter(u?.cache_read_input_tokens), write = counter(u?.cache_creation_input_tokens);
  return clean({ inputTokens: input !== undefined && read !== undefined && write !== undefined ? counter(input+read+write) : undefined,
    outputTokens: counter(u?.output_tokens), cachedInputTokens: read, cacheWriteTokens: write });
}

function splitTokens(u) {
  if (!u) return {};
  const input = counter(u.inputTokens), output = counter(u.outputTokens);
  const cached = counter(u.cacheReadTokens), write = counter(u.cacheWriteTokens);
  // Both of these official normalizers report cache-miss input; cache read and creation are separate.
  return clean({ inputTokens: input === undefined ? undefined : counter(input + (cached ?? 0) + (write ?? 0)),
    outputTokens: output, cachedInputTokens: cached, cacheWriteTokens: write });
}

export function createUsageCollector(id, onUsage) {
  const calls = new Map(), models = new Set();
  let latest, missing = false, done = false, context = {};
  function publish(value) {
    const snapshot = clean({ ...value, ...context });
    if (!numericKeys.some(key => snapshot[key] !== undefined) && snapshot.reportedCostUsd === undefined) return;
    if (JSON.stringify(snapshot) === JSON.stringify(latest)) return;
    latest = snapshot;
    if (typeof onUsage === 'function') {
      try { Promise.resolve(onUsage({ ...snapshot })).catch(() => {}); } catch { /* Meter observers cannot interrupt a provider call. */ }
    }
  }
  function accept(event) {
    if (!event || typeof event !== 'object' || done) return;
    if (id === 'codex' && event.type === 'turn.completed' && event.usage) {
      const u = event.usage;
      publish({ source: 'Codex CLI', model: modelName(event.model),
        inputTokens: counter(u.input_tokens), outputTokens: counter(u.output_tokens),
        cachedInputTokens: counter(u.cached_input_tokens), cacheWriteTokens: counter(u.cache_write_input_tokens), partial: false });
      done = true; // One new, ephemeral turn per invocation; the CLI sums all its provider responses.
    } else if (id === 'claude') {
      if (event.type === 'assistant' && event.message?.id && event.message.usage) {
        const key = event.message.id;
        if (typeof key !== 'string' || key.length > 200) return;
        const model = modelName(event.message.model);
        if (model) models.add(model);
        calls.set(key,claudeTokens(event.message.usage));
        publish({ source: 'Claude Code', model: models.size === 1 ? [...models][0] : undefined, ...sumUsage(calls.values()), partial: true });
      } else if (event.type === 'result') {
        const total = claudeTokens(event.usage);
        const actual = Object.keys(event.modelUsage || {}).map(modelName).filter(Boolean);
        const cost = typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0 ? event.total_cost_usd : undefined;
        publish({ source: 'Claude Code', model: actual.length === 1 ? actual[0] : models.size === 1 ? [...models][0] : undefined,
          ...(Object.keys(total).length ? total : sumUsage(calls.values())), reportedCostUsd: cost, partial: total.inputTokens === undefined || total.outputTokens === undefined });
        done = true;
      }
    } else if (id === 'minimax') {
      const result = event.type === 'exec.completed' ? event.result : event.type === 'exec.result' || event.type === 'turn.completed' ? event : undefined;
      if (!result?.usage || result.usageSource === 'unavailable') return;
      const model = result.model || {};
      const mode = model.providerId === 'minimax_api' ? 'api' : model.providerId === 'minimax' ? 'subscription' : undefined;
      const data = splitTokens(result.usage);
      // The official completed-response aggregate rebuilds totalTokens from miss + read +
      // creation + output. A zero residual in this complete aggregate rules out extra cache tokens.
      if (result.usageTotalIncludesCacheRead === true && !result.usageIncomplete && result.usageSource === 'completed_responses' &&
          data.inputTokens !== undefined && data.outputTokens !== undefined && result.usage.totalTokens === data.inputTokens + data.outputTokens) {
        data.cachedInputTokens ??= 0; data.cacheWriteTokens ??= 0;
      }
      publish({ source: 'MiniMax Code', model: modelName(model.modelId), billingMode: mode,
        ...data, partial: result.usageIncomplete === true || Boolean(result.advisor) || data.inputTokens === undefined ||
          data.outputTokens === undefined || data.cachedInputTokens === undefined || data.cacheWriteTokens === undefined });
      if (event.type !== 'turn.completed') done = true;
    } else if (id === 'deepseek') {
      if (event.type === 'status' && event.phase === 'step_end') {
        if (!event.usage) { missing = true; return; }
        if (!Number.isSafeInteger(event.turn) || !Number.isSafeInteger(event.step)) return;
        const normalized = splitTokens(event.usage);
        if (normalized.inputTokens === undefined || normalized.outputTokens === undefined) missing = true;
        // DSH omits zero cache buckets; its turn end does not carry an independent total.
        calls.set(event.turn + '/' + event.step,{ ...normalized, cachedInputTokens: normalized.cachedInputTokens ?? 0, cacheWriteTokens: normalized.cacheWriteTokens ?? 0 });
        publish({ source: 'DeepSeek Harness', ...sumUsage(calls.values()), partial: true });
      } else if (event.type === 'final' && calls.size) {
        publish({ source: 'DeepSeek Harness', ...sumUsage(calls.values()), partial: missing });
        done = true;
      }
    }
  }
  function setContext(fields) {
    context = { ...context, ...fields };
    if (latest) publish(latest);
  }
  return { accept, setContext, current: () => latest && { ...latest } };
}

// Bounds apply to a single NDJSON record. Never retain or export text/thought/tool records.
export function jsonLines(accept, limit = 3 * 1024 * 1024) {
  const decoder = new StringDecoder('utf8');
  let tail = '', skipping = false;
  function consume(text, end = false) {
    const lines = text.split('\n');
    for (let i=0; i<lines.length; i++) {
      const piece = lines[i], complete = i < lines.length-1 || end;
      if (!skipping && tail.length + piece.length <= limit) tail += piece;
      else { tail = ''; skipping = true; }
      if (!complete) break;
      if (!skipping && tail.trim()) {
        let record;
        try { record = JSON.parse(tail); } catch { /* Diagnostic or an unsupported record. */ }
        if (record) accept(record);
      }
      tail = ''; skipping = false;
    }
  }
  return { write: chunk => consume(decoder.write(chunk)), end: () => consume(decoder.end(),true) };
}
