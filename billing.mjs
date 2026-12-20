// Official list prices checked 2026-12-11. Rates are per million tokens.
// All adapters pass inclusive inputTokens (plain input + cache read + cache write).
const tariffs = {
  stepfun: {
    cn: { url: 'https://platform.stepfun.com/docs/zh/guides/pricing/details.md', models: {
      'step-5': [7, .70, 20],
    }},
  },
  minimax: {
    cn: { url: 'https://platform.minimax.cn/docs/pricing/overview', models: {
      'minimax-m4': [5, .30, 20], 'minimax-m3.1-flash': [1, .10, 4],
    }},
    global: { url: 'https://platform.minimax.io/docs/pricing/overview', models: {
      'minimax-m4': [.80, .05, 3.10], 'minimax-m3.1-flash': [.15, .015, .60],
    }},
  },
  'kimi-api': {
    cn: { url: 'https://platform.kimi.com/docs/pricing/chat', models: {
      'kimi-k3.1-pro': [13, 1.30, 68], 'kimi-k3.1-pro-highspeed': [26, 1.30, 136],
    }},
    global: { url: 'https://platform.kimi.ai/docs/pricing/chat', models: {
      'kimi-k3.1-pro': [2, .20, 10], 'kimi-k3.1-pro-highspeed': [4, .20, 20],
    }},
  },
};
const deepseekUrl = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';
const deepseekUsdUrl = 'https://api-docs.deepseek.com/quick_start/pricing/';
const flashIds = new Set(['deepseek-flash','deepseek-v4-flash','deepseek-v4-flash-vision-exp','deepseek-v4.1-flash-1017']);
const proIds = new Set(['deepseek-v4-pro','deepseek-v4-pro-0813']);
const tokenFields = ['inputTokens','outputTokens','cachedInputTokens','cacheWriteTokens'];
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const finishedPoorly = status => status === 'failed' || status === 'cancelled';

// State Council holiday notices for 2026 and 2027. On an adjoining weekday off
// in lieu, the tariff's term "statutory holiday" is ambiguous; leave it unpriced.
const holidays = {
  2026: { breaks:[[101,103],[215,223],[404,406],[501,505],[619,621],[925,927],[1001,1007]],
    statutory:[101,216,217,218,219,405,501,502,619,925,1001,1002,1003] },
  2027: { breaks:[[101,103],[205,213],[403,405],[501,505],[609,609],[915,915],[1001,1007]],
    statutory:[101,205,206,207,208,405,501,502,609,915,1001,1002,1003] },
};

function route(provider, model, declaredRegion) {
  if (declaredRegion != null && !['cn','global'].includes(declaredRegion)) return null;
  // The StepFun Open Platform returns the unqualified model id. A proxy may
  // offer the same underlying model under its own qualified id and tariff.
  if (provider === 'stepfun' && model.includes('/')) return null;
  const [first, second, extra] = model.toLowerCase().split('/');
  if (extra !== undefined) return null;
  let region = declaredRegion;
  if (second) {
    if (provider === 'kimi-api') {
      const byId = {'moonshot-cn':'cn','moonshot-ai':'global'}[first];
      if (!byId || (region && region !== byId)) return null;
      region = byId;
    } else if (provider === 'minimax' && first !== 'minimax_api') return null;
    else if (provider === 'deepseek' && first !== 'deepseek-official') return null;
  }
  return { id: second || first, region };
}

// Check every tariff boundary the stage could have crossed. A stage total cannot
// be split proportionally between windows. Beyond known holidays, decline peak estimates.
function deepseekPeriod(stage, snapshot) {
  if (['peak','offpeak'].includes(snapshot.pricingPeriod)) return snapshot.pricingPeriod;
  const start = Date.parse(stage.startedAt), end = Date.parse(stage.finishedAt || snapshot.observedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 86400000) return null;
  let period;
  for (let minute = Math.floor(start / 60000); minute <= Math.floor(end / 60000); minute++) {
    const time = new Date(minute * 60000 + 8 * 3600000);
    const day = time.getUTCDay(), hour = time.getUTCHours();
    const workingHours = day > 0 && day < 6 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
    const calendar = holidays[time.getUTCFullYear()];
    const date = 100 * (time.getUTCMonth() + 1) + time.getUTCDate();
    const holiday = calendar?.statutory.includes(date);
    if (workingHours && (!calendar || (!holiday && calendar.breaks.some(([from,to]) => from <= date && date <= to)))) return null;
    const current = workingHours && !holiday ? 'peak' : 'offpeak';
    if (period && period !== current) return null;
    period = current;
  }
  return period;
}

function priceStage(stage, snapshot, meter) {
  const {inputTokens: input, outputTokens: output, cachedInputTokens: read, cacheWriteTokens: write} = meter;
  if (output === null) return null;
  if (typeof snapshot.model !== 'string' || !snapshot.model.trim() || meter.billingMode !== 'api') return null;
  if (snapshot.serviceTier && !['default','standard'].includes(snapshot.serviceTier)) return null;
  const selected = route(stage.provider, snapshot.model, snapshot.region);
  if (!selected) return null;
  const {id, region} = selected;
  let rates, url, currency;
  let outputOnly = null;
  let extra = 0;
  if (stage.provider === 'deepseek') {
    // Both wallet currencies share an API host; the host alone cannot identify either wallet.
    currency = snapshot.billingCurrency || ({cn:'CNY',global:'USD'})[region];
    if (!['CNY','USD'].includes(currency)) return null;
    const period = deepseekPeriod(stage, snapshot);
    if (!period || (!flashIds.has(id) && !proIds.has(id))) return null;
    const flash = flashIds.has(id);
    const offpeak = currency === 'CNY' ? (flash ? [1,.02,4] : [4.5,.15,13.5])
      : (flash ? [.15,.003,.6] : [.66,.022,1.98]);
    rates = period === 'peak' ? offpeak.map(value => value * 2) : offpeak;
    url = currency === 'CNY' ? deepseekUrl : deepseekUsdUrl;
  } else {
    const table = tariffs[stage.provider]?.[region];
    rates = table?.models[id];
    if (!Array.isArray(rates)) return null;
    url = table.url;
    currency = region === 'cn' ? 'CNY' : 'USD';
    if (snapshot.billingCurrency && snapshot.billingCurrency !== currency) return null;
    if (output > 0) outputOnly = {outputEstimate:{amount:output * rates[2] / 1e6, currency, pricingUrl:url}};
  }
  if (input === null || read === null || read > input || (write !== null && read + write > input)) return outputOnly;
  if (stage.provider === 'kimi-api') {
    // 5m writes cost the same as ordinary input. 1h writes cost twice that rate.
    // The exact count of long-lived writes is all the additional information needed.
    let longWrites = count(snapshot.cacheWrite1hTokens);
    if (longWrites === null && (snapshot.cacheWriteTtl === '5m' || write === 0 || read === input)) longWrites = 0;
    if (longWrites === null && snapshot.cacheWriteTtl === '1h') longWrites = write;
    if (longWrites === null || longWrites > (write ?? input - read)) return outputOnly;
    extra = longWrites * rates[0];
  }
  const [freshRate, hitRate, outputRate] = rates;
  return { amount: ((input - read) * freshRate + read * hitRate + output * outputRate + extra) / 1e6,
    currency, amountKind:'estimate', pricingUrl:url };
}

function withCacheRange(stage, meter) {
  if (stage.provider !== 'kimi-api' || stage.status !== 'completed' || meter.state !== 'usage' ||
      meter.partial || meter.estimateRange || meter.outputEstimate?.currency !== 'CNY' ||
      meter.cachedInputTokens != null || (meter.cacheWriteTokens !== 0 &&
        !(meter.source==='Kimi API · 视觉' && count(meter.cacheWriteTokens)!==null && meter.cacheWriteTokens<=meter.inputTokens)) || !meter.model ||
      count(meter.inputTokens) === null || count(meter.outputTokens) === null) return meter;
  const selected = route(stage.provider,meter.model,'cn');
  const rates = selected && tariffs[stage.provider].cn.models[selected.id];
  const output = meter.outputEstimate.amount;
  if (!Array.isArray(rates) || !finite(output) || Math.abs(output - meter.outputTokens * rates[2] / 1e6) >= 1e-9) return meter;
  return {...meter,estimateRange:{
    minCny:output + (meter.cacheWriteTokens*rates[0]+(meter.inputTokens-meter.cacheWriteTokens)*rates[1]) / 1e6,
    maxCny:output + meter.inputTokens * rates[0] / 1e6,
  }};
}

export function updateMeter(stage, snapshot) {
  const previous = stage.meter;
  const received = Boolean(snapshot && typeof snapshot === 'object' && Object.keys(snapshot).length > 0);
  if (!received && previous) {
    if (previous.state === 'pending' && !['pending','running'].includes(stage.status)) {
      return { ...previous, state:previous.billingMode === 'subscription' ? 'subscription' : 'unknown',
        partial:finishedPoorly(stage.status) };
    }
    return withCacheRange(stage,{ ...previous, partial:Boolean(previous.partial || finishedPoorly(stage.status)) });
  }
  const data = received ? snapshot : {};
  const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null;
  const billingMode = stage.provider === 'kimi-account' ? 'subscription' :
    stage.provider === 'kimi-api' ? 'api' : data.billingMode || 'unknown';
  const meter = {state:'unknown', amount:null, currency:null, amountKind:null, pricingUrl:null,
    model, billingMode, partial:finishedPoorly(stage.status) || (data.partial ?? (received && stage.status === 'running')),
    source:typeof data.source === 'string' ? data.source : null};
  for (const field of tokenFields) meter[field] = count(data[field]);
  if (!received && (stage.status === 'pending' || stage.status === 'running')) meter.state = 'pending';
  else if (billingMode === 'subscription') meter.state = 'subscription';
  else {
    // A client-reported equivalent cost is not a wallet debit. Keep it separate from list-price estimates.
    if (finite(data.reportedCostCny) || finite(data.reportedCostUsd)) {
      meter.amount = finite(data.reportedCostCny) ? data.reportedCostCny : data.reportedCostUsd;
      meter.currency = finite(data.reportedCostCny) ? 'CNY' : 'USD';
      meter.amountKind = 'reported';
      meter.state = 'priced';
    } else {
      const price = priceStage(stage, data, meter);
      if (price?.amount !== undefined) Object.assign(meter, price, {state:'priced'});
      else if (tokenFields.some(field => meter[field] !== null)) {
        meter.state = 'usage';
        if (price?.outputEstimate) meter.outputEstimate = price.outputEstimate;
      }
    }
  }
  return withCacheRange(stage,meter);
}

const amountFields = ['estimatedCny','estimatedUsd','reportedCny','reportedUsd','rangeMinCny','rangeMaxCny'];
const countFields = ['stages','known','unknown','subscriptions','partialStages','rangeStages'];

export function summarizeBilling(jobs, archivedGroups = [], archivedLocalCompleted = 0) {
  const groups = new Map();
  let localCompleted = archivedLocalCompleted;
  function groupFor(provider,model) {
    const key = JSON.stringify([provider,model]);
    if (!groups.has(key)) groups.set(key,{provider,model,stages:0,estimatedCny:null,estimatedUsd:null,
      reportedCny:null,reportedUsd:null,known:0,unknown:0,subscriptions:0,partialStages:0,rangeStages:0,rangeMinCny:null,rangeMaxCny:null,
      inputTokens:null,outputTokens:null,cachedInputTokens:null,cacheWriteTokens:null,
      tokenStages:{inputTokens:0,outputTokens:0,cachedInputTokens:0,cacheWriteTokens:0}});
    return groups.get(key);
  }
  for (const archived of archivedGroups ?? []) {
    if (!archived?.provider || !archived.model) continue;
    const group = groupFor(archived.provider, archived.model);
    for (const field of countFields) group[field] += count(archived[field]) ?? 0;
    for (const field of amountFields) {
      if (finite(archived[field])) group[field] = (group[field] ?? 0) + archived[field];
    }
    for (const field of tokenFields) {
      if (count(archived[field]) === null) continue;
      group[field] = (group[field] ?? 0) + archived[field];
      group.tokenStages[field] += count(archived.tokenStages?.[field]) ?? 0;
    }
  }
  for (const job of jobs ?? []) {
    if (job.kind === 'local' && job.status === 'completed') localCompleted++;
    for (const stage of job.stages ?? []) {
      if (stage.provider === 'local' || stage.reusedFrom) continue;
      if (['pending','skipped'].includes(stage.status) && !stage.startedAt) continue;
      const meter = stage.meter || updateMeter(stage);
      const provider = stage.provider || '未知客户端';
      const model = meter.model || (stage.model ? `请求 ${stage.model}（实际模型未报告）` : '客户端默认（未报告）');
      const group = groupFor(provider,model);
      group.stages++;
      if (meter.partial) group.partialStages++;
      for (const field of tokenFields) {
        if (count(meter[field]) === null) continue;
        group[field] = (group[field] ?? 0) + meter[field];
        group.tokenStages[field]++;
      }
      if (meter.state === 'subscription') { group.subscriptions++; continue; }
      const range = withCacheRange(stage,meter).estimateRange;
      if (range && stage.status === 'completed' && !meter.partial && meter.state === 'usage') {
        group.rangeMinCny = (group.rangeMinCny ?? 0) + range.minCny;
        group.rangeMaxCny = (group.rangeMaxCny ?? 0) + range.maxCny;
        group.rangeStages++;
        // Archived v2 groups include ranges in unknown. Keep that format across rotations.
      }
      if (meter.state === 'priced' && finite(meter.amount) && ['USD','CNY'].includes(meter.currency) &&
          ['estimate','reported'].includes(meter.amountKind)) {
        const field = (meter.amountKind === 'reported' ? 'reported' : 'estimated') + (meter.currency === 'USD' ? 'Usd' : 'Cny');
        group[field] = (group[field] ?? 0) + meter.amount;
        if (!meter.partial) { group.known++; continue; }
      }
      group.unknown++;
    }
  }
  return {periodLabel:'本机工作台累计（含已归档的费用汇总）',groups:[...groups.values()],localCompleted,
    scope:'按已启动阶段汇总，启用计费记录前缺失的历史不补账。部分阶段只累计已收到的金额。客户端报告和目录价估算分列，会员额度另计。'};
}
