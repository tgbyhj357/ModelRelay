'use strict';

const byId = id => document.getElementById(id);
const token = document.querySelector('meta[name="desk-token"]').content;
let windowsDesktop=false;

let attachments=[],readingFiles=false,boardPreference=null;
const geminiProviders = ['gemini-neon', 'gemini-carbon'];
const visionProviders = ['kimi-api', 'minimax', ...geminiProviders];
const modelProviders = ['minimax', 'codex', 'claude'];
const pdfPathPattern = /(?:\b[a-z]:[\\/]|\\\\|(?:^|[\s"'])\/(?!\/))[^\r\n"<>]*?\.pdf\b/im;
const tokenFields = [['inputTokens','输入'],['outputTokens','输出'],['cachedInputTokens','缓存读取'],['cacheWriteTokens','缓存写入']];
const roles = { local: '本机执行', reader: '初读', worker: '子任务', planner: '规划', lead: '主办', reviewer: '复审顾问', reviewer2: '第二顾问', revision: '修订' };
const assignedRoles = ['reader', 'lead', 'reviewer', 'reviewer2'];
Object.assign(roles,{challenger:'同题对照',blindReview:'匿名验收'});
let learning,rankStamp;
const statuses = {
  pending: '待执行', queued: '排队中', running: '运行中', completed: '已完成',
  failed: '失败', cancelled: '已取消', skipped: '已跳过',
};
const stagesOpen = new Set();
let providers = [], jobs = [], selectedId = null, synced = false;
let sending = false, cancelling = false, refreshGeneration = 0, toastTimer;
let dictation = null, undoVoice = null;
let providersStamp, historyStamp, detailStamp;
let billingView = false, billingStamp;
let currencyDirty = false, currencySaving = false;
let planVersion = 0, previewBusy = false, planReady = false, planningJobId = '';
let localOffer = null, useLocal = false, autoPreviewTimer;
let methodPreview=null,manualQuality=null;

function make(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function showMessage(id, message) {
  byId(id).textContent = message || '';
  byId(id).hidden = !message;
}

function toast(message) {
  showMessage('toast', message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => showMessage('toast', ''), 3300);
}

async function api(path, body) {
  const options = { cache: 'no-store', headers: { 'X-Desk-Token': token } };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  let parsed;
  try { parsed = await response.json(); } catch { throw new Error('工作台返回了无法读取的响应（HTTP ' + response.status + '）。'); }
  if (!response.ok || parsed.error) throw new Error(String(parsed.error || '请求失败（HTTP ' + response.status + '）。'));
  return parsed;
}

function providerName(id) {
  if (id === 'local') return '本机工具';
  return providers.find(provider => provider.id === id)?.name || id || '未指定';
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

function statusBadge(status) {
  const key = Object.hasOwn(statuses, status) ? status : '';
  return make('span', 'badge ' + key, statuses[key] || String(status || '未知'));
}

function workerOptions(select, current) {
  const placeholder = new Option('请选择负责人', '');
  placeholder.disabled = true;
  select.replaceChildren(placeholder, ...providers.map(provider => {
    const option = new Option(provider.name + (provider.available ? '' : '（不可用）'), provider.id);
    option.disabled = !provider.available;
    return option;
  }));
  select.value = current || '';
}

function stepLabel(text, input) {
  const label = make('label', '', text);
  label.append(input);
  return label;
}

function updateStepCount() {
  const rows = [...byId('plan-steps').children];
  rows.forEach((row, i) => {
    row.querySelector('strong').textContent = '子任务 ' + (i + 1);
    const dependency = row.querySelector('.step-wait');
    dependency.parentElement.hidden = i === 0;
    if (i === 0) dependency.checked = false;
  });
  byId('add-step').disabled = rows.length >= 3;
  byId('step-count').textContent = rows.length ? rows.length + ' / 3 个子任务' : '当前由主办直接完成。';
}

function addStep(step = {}) {
  if (byId('plan-steps').children.length >= 3) return;
  const row = make('div', 'plan-step');
  const top = make('div', 'step-top');
  const remove = make('button', 'text-btn', '删除');
  remove.type = 'button';
  remove.addEventListener('click', () => { row.remove(); updateStepCount(); updateSubmit(); });
  top.append(make('strong'), remove);
  const title = make('input', 'step-title');
  title.value = step.title || '';
  title.maxLength = 100;
  title.required = true;
  const provider = make('select', 'step-provider');
  provider.required = true;
  workerOptions(provider, step.provider || byId('lead').value);
  const instruction = make('textarea', 'step-instruction');
  instruction.rows = 2;
  instruction.maxLength = 2000;
  instruction.required = true;
  instruction.value = step.instruction || '';
  const fields = make('div', 'step-fields');
  fields.append(stepLabel('名称', title), stepLabel('负责人', provider));
  const wait = make('input', 'step-wait');
  wait.type = 'checkbox'; wait.checked = step.needsPrevious === true;
  const waitLabel = make('label', 'wait-label');
  waitLabel.append(wait, document.createTextNode('等待前面步骤'));
  row.append(top, fields, stepLabel('要完成的工作', instruction), waitLabel);
  byId('plan-steps').append(row);
  updateStepCount(); updateSubmit();
}

function resetPlan(message = '') {
  methodPreview=null;
  byId('quality').checked=false;
  clearTimeout(autoPreviewTimer);
  planVersion++;
  previewBusy = false;
  planReady = false;
  planningJobId = '';
  localOffer = null;
  useLocal = false;
  byId('plan-editor').hidden = true;
  byId('cancel-plan').hidden = true;
  byId('plan-steps').replaceChildren();
  showMessage('plan-reason', '');
  showMessage('plan-message', message);
  updateSubmit();
}

function applyPlan(plan) {
  byId('trial').checked=false;
  const steps = plan?.steps ?? (plan?.localAction ? [] : undefined);
  if (!Array.isArray(steps) || steps.length > 3) throw new Error('未取得可编辑的分工方案。');
  const action = plan.localAction || plan.localSuggestion;
  localOffer = typeof action === 'string' && action
    ? {action,title:(plan.localAction ? plan.localTitle : plan.localSuggestionTitle) || '本机处理',
      defaultLocal:Boolean(plan.localAction),reason:plan.reason} : null;
  useLocal = Boolean(plan.localAction && localOffer);
  if (!useLocal) byId('lead').value = plan.lead || '';
  byId('reviewer').value = plan.reviewer || '';
  methodPreview=plan;
  byId('quality').checked=plan.reviewer==='codex'&&plan.allowGuidance!==false&&(manualQuality??plan.quality??false);
  byId('reviewer2').value = '';
  byId('plan-steps').replaceChildren();
  for (const step of steps) addStep(step);
  updateStepCount();
  planReady = true; previewBusy = false; planningJobId = '';
  byId('plan-editor').hidden = false; byId('cancel-plan').hidden = true;
  showMessage('plan-reason', plan.reason);
  showMessage('plan-message', '');
  byId('trial').checked=!!plan.autoSample;
  updateSubmit();
}

async function previewPlan(method) {
  if(readingFiles||specialMode()||fileProblem())return;
  const prompt = byId('prompt').value.trim();
  if (!prompt) { byId('prompt').focus(); return; }
  resetPlan();
  const sequence = planVersion;
  previewBusy = true; updateSubmit();
  showMessage('plan-message', method === 'model' ? '正在创建 DeepSeek 规划任务…' : '正在生成本地预览…');
  try {
    const data = await api('/api/plan', {prompt, material: joinedMaterial(),models:{minimax:byId('model-minimax').value.trim()}, ...(method === 'model' ? {method} : {})});
    if (sequence !== planVersion) return;
    if (method === 'model') {
      if (!data.jobId) throw new Error('未收到规划任务编号。');
      planningJobId = data.jobId;
      byId('cancel-plan').hidden = false;
      showMessage('plan-message', 'DeepSeek 正在规划。你可以取消，或在任务记录中查看进度。');
      await loadState();
    } else applyPlan(data.plan || data);
  } catch (error) {
    if (sequence === planVersion) resetPlan(error.message);
  }
}

function scheduleFreePreview() {
  clearTimeout(autoPreviewTimer);
  if (readingFiles||specialMode()||!byId('smart-plan').checked || !byId('prompt').value.trim()||fileProblem()) return;
  autoPreviewTimer = setTimeout(() => {
    if (synced && !previewBusy && !planReady && !sending && !byId('compose').hidden) previewPlan('local');
  }, 650);
}

function checkPlanningJob() {
  if (!planningJobId) return;
  const job = jobs.find(item => item.id === planningJobId);
  if (job?.status === 'completed') {
    try { applyPlan({...job.plan,...job.guidance}); } catch (error) { resetPlan(error.message); }
  } else if (job && ['cancelled','failed'].includes(job.status)) {
    resetPlan(job.error || '本次规划' + statuses[job.status] + '。');
  }
}

function renderProviders() {
  const stamp = JSON.stringify(providers);
  if (providersStamp === stamp) return;
  const firstRender = providersStamp === undefined;
  providersStamp = stamp;
  const available = providers.filter(provider => provider.available);
  const defaults = defaultRoles();
  renderToolProviders();
  for (const id of modelProviders) {
    const suggested = providers.find(provider => provider.id === id)?.suggestedModel;
    byId('suggest-' + id).replaceChildren(...(suggested ? [new Option(suggested, suggested)] : []));
    if (id === 'codex' && firstRender && suggested && !byId('model-codex').value) {
      byId('model-codex').value = suggested;
    }
  }
  for (const role of assignedRoles) {
    const select = byId(role);
    const previous = select.value;
    const placeholder = new Option(role === 'lead' ? '请选择主办客户端' : '不启用', '');
    placeholder.disabled = role === 'lead';
    const options = providers.map(provider => {
      const option = new Option(provider.name + (provider.available ? '' : '（不可用）'), provider.id);
      option.disabled = !provider.available;
      return option;
    });
    select.replaceChildren(placeholder, ...options);
    select.value = firstRender || (!planReady && role === 'lead' && !previous) ? defaults[role] : previous;
  }
  for (const select of byId('plan-steps').querySelectorAll('select')) workerOptions(select, select.value);
  const openIds = new Set([...byId('client-list').querySelectorAll('details[open]')].map(client => client.dataset.id));
  const list = providers.map(provider => {
    const li = make('li', 'client');
    const details = make('details');
    details.dataset.id = provider.id;
    details.open = openIds.has(provider.id);
    const summary = make('summary');
    const dot = make('i', 'indicator' + (provider.available ? ' ready' : ''));
    dot.setAttribute('aria-hidden', 'true');
    summary.append(dot, make('span', 'client-name', provider.name), make('span', 'availability', provider.available ? '已检测' : '不可用'));
    details.append(summary);
    for (const value of [provider.detail, provider.hint].filter(Boolean)) {
      details.append(make('p', 'client-note', value));
    }
    if(provider.id==='stepfun' && windowsDesktop){
      const setup=make('button','text-btn','配置国内按量 Key');
      setup.type='button';
      setup.addEventListener('click',async()=>{
        setup.disabled=true;
        try{await api('/api/step-key-window',{});toast('请在本机密钥窗口填写，保存后会重新检测。');}
        catch(error){toast(error.message);}
        finally{setup.disabled=false;}
      });
      details.append(setup);
    }
    li.append(details);
    return li;
  });
  byId('client-list').replaceChildren(...list);
  byId('available-count').textContent = available.length + ' / ' + providers.length;
  updateSubmit();
}

function preferredLead() {
  const available = providers.filter(provider => provider.available);
  return ['minimax','kimi-api','deepseek','stepfun'].find(id => available.some(p => p.id === id)) || available[0]?.id || '';
}

function defaultRoles() {
  const lead = preferredLead();
  const hasAdviser = ['minimax','kimi-api'].includes(lead) && providers.some(p => p.id === 'codex' && p.available);
  return {lead, reader:'', reviewer:hasAdviser ? 'codex' : '', reviewer2:''};
}

function updateSubmit() {
  byId('voice').disabled = !windowsDesktop || !!(sending || (!dictation && (!synced || previewBusy)) ||
    (dictation && dictation.state !== 'listening'));
  const availableIds = new Set(providers.filter(provider => provider.available).map(provider => provider.id));
  const quality=byId('quality');
  quality.disabled=!availableIds.has('codex')||byId('lead').value==='codex'||methodPreview?.allowGuidance===false;
  if(quality.disabled)quality.checked=false;
  if(byId('reviewer').value!=='codex')quality.checked=false;
  const method=methodPreview?.brief;
  byId('method-scope').hidden=!quality.checked;
  byId('method-preview').textContent=quality.checked?
    [method?.method||'按本次任务制定步骤与可验证的验收清单。',...(method?.tests||[]).map(t=>'本机核对 · '+t.title)].join(' '):
    quality.disabled?'当前分工或任务要求不适用独立 GPT 验收。':'按所选分工直接执行，顾问只审节选。';
  const firstReviewer = byId('reviewer').value;
  const secondReviewer = byId('reviewer2');
  if (!firstReviewer || secondReviewer.value === firstReviewer) secondReviewer.value = '';
  secondReviewer.disabled = !firstReviewer;
  for (const option of secondReviewer.options) {
    if (option.value) option.disabled = option.value === firstReviewer || !availableIds.has(option.value);
  }
  const chosen = assignedRoles.map(role => byId(role).value).filter(Boolean);
  const smart = byId('smart-plan').checked;
  const canPreview = smart && synced && byId('prompt').value.trim() && !sending && !previewBusy;
  const pdfPaths = pdfPathPattern.test(joinedMaterial()) || pdfPathPattern.test(byId('prompt').value);
  byId('preview-plan').disabled = !canPreview;
  byId('model-plan').disabled = !!dictation || !canPreview || pdfPaths || !availableIds.has('deepseek');
  const invalidStep = [...byId('plan-steps').querySelectorAll('select')].some(select => !availableIds.has(select.value));
  const local = smart && planReady && useLocal;
  const modelControls = !smart || (planReady && !local);
  byId('model-routing').hidden = byId('model-routing').disabled = !modelControls;
  byId('model-steps').hidden = byId('model-steps').disabled = !modelControls;
  byId('choose-local').hidden = !localOffer || local;
  byId('choose-local').textContent = localOffer ? '先做' + localOffer.title : '';
  byId('choose-model').hidden = !local;
  byId('choose-model').disabled = availableIds.size === 0;
  const missingLocalInput = local && ['board-pdf-check','board-text-check','dedupe-lines'].includes(localOffer.action) && !joinedMaterial().trim();
  byId('pdf-input-hint').hidden = localOffer?.action !== 'board-pdf-check' && !pdfPaths;
  byId('submit').disabled = !!dictation || sending || !synced || (smart && !planReady) ||
    missingLocalInput ||
    (!local && (pdfPaths || !availableIds.has(byId('lead').value) || chosen.some(id => !availableIds.has(id)) || (smart && invalidStep)));
  byId('submit-label').textContent = local ? '执行本机步骤' : '提交模型任务';
  const workers = smart && planReady ? byId('plan-steps').children.length : 0;
  const reviewers = Number(Boolean(firstReviewer)) + Number(Boolean(secondReviewer.value));
  const materialLength=joinedMaterial().length;
  const suggestion=smart&&modelControls&&methodPreview?.recommendation;
  const matches=suggestion&&suggestion.lead===byId('lead').value;
  showMessage('learn-note',matches?suggestion.reason:suggestion?'已手动更换主办，本次以你的选择为准。':'');
  const trial=matches&&quality.checked&&!workers&&!secondReviewer.value&&!byId('native-lead').checked&&
    !byId('model-minimax').value.trim()&&methodPreview.trial;
  byId('trial-option').hidden=!trial;
  if(!trial)byId('trial').checked=false;
  else byId('trial-title').textContent='本次加测 '+providerName(trial)+(methodPreview.autoSample?' · 低频抽测，可取消':' · 可选');
  const sampling=Number(byId('trial').checked);
  const fullCopies=1 + workers + Number(!smart && Boolean(byId('reader').value))+sampling;
  byId('material-scope').hidden = !materialLength;
  byId('material-scope').textContent = '参考全文 '+materialLength.toLocaleString('zh-CN')+' 字符，'
    +fullCopies+' 个执行阶段合计接收 '+(materialLength*fullCopies).toLocaleString('zh-CN')+' 字符'
    +(reviewers ? '。顾问仅看节选、证据与问题，返修会再发一次全文。' : '。');
  byId('review-scope').hidden = reviewers < 2;
  const count = fullCopies + reviewers + Number(byId('quality').checked)+sampling;
  if(byId('quality').checked && modelControls)byId('material-scope').textContent=byId('material-scope').textContent.split('。')[0]+'。GPT 接收任务与成稿全文及证据节选。';
  byId('execution-summary').textContent = local ? localOffer.title + ' · 0 次模型调用' + (missingLocalInput ? ' · 请先填写参考材料。' : '')
    : !modelControls ? '输入任务后，本机会免费预览分工。'
    : pdfPaths ? '将本机 PDF 路径换成要分析的正文后，可提交模型任务。'
    : !availableIds.size ? '本机尚未检测到可用模型客户端。可打开低成本分工预览本机工具。'
    : !availableIds.has(byId('lead').value) || chosen.some(id => !availableIds.has(id)) ? '请配置指定的客户端，或调整分工后提交。'
    : '将运行 ' + count + ' 个模型阶段' + (byId('quality').checked ? '，按需返修和复审各 1 次。' : reviewers ? '，按需返修 1 次。' : '。');
  const lead = byId('lead').value;
  const mode = byId('native-lead');
  mode.disabled = !['minimax', 'claude'].includes(lead);
  mode.closest('label').hidden = ['kimi-account','kimi-api','stepfun', ...geminiProviders].includes(lead);
  const hints = {
    minimax: mode.checked ? 'MiniMax Code 使用原厂多步工具，依照其本机权限运行。初读与顾问使用受限模式。' : '主办仅处理文本，初读与顾问权限受限。',
    claude: mode.checked ? 'Claude Code 主办可读取本次任务目录。初读与顾问使用受限模式。' : '主办仅处理文本，初读与顾问权限受限。',
    codex: 'Codex CLI 主办使用只读模式。初读与顾问使用受限模式。',
    deepseek: 'DeepSeek Harness 主办使用只读模式。初读与顾问使用受限模式。',
    stepfun: '阶跃正式模型 step-5 使用 max 推理档，仅接收本次提交的文本。',
    'gemini-neon': 'Gemini Neon · 账号订阅 · xhigh 推理。仅处理提交的文本。',
    'gemini-carbon': 'Gemini Carbon · 账号订阅 · high 推理。仅处理提交的文本。',
    'kimi-account': 'Kimi 账号主办仅处理本次传入的文本，使用账号资料目录中的模型。',
    'kimi-api': 'Kimi API 主办仅处理本次传入的文本，使用 API 资料目录中的模型。',
  };
  byId('mode-hint').textContent = hints[lead] || '选择主办客户端后可查看执行方式。';
  syncAttachments();
}

function taskTitle(job) {
  const prompt = (job.prompt || '任务详情').trim();
  if (job.kind === 'tools') return (toolModes[job.toolMode]?.title||'本机工具')+' · '+prompt;
  if (job.kind === 'local') return '本机 · ' + (job.stages?.find(s => s.provider === 'local')?.title || prompt);
  return job.kind === 'planning' ? '规划 · ' + prompt : prompt;
}

function renderHistory() {
  const sorted = [...jobs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const stamp = JSON.stringify([selectedId, sorted.map(job => [job.id, job.prompt, job.status, job.createdAt])]);
  if (stamp === historyStamp) return;
  historyStamp = stamp;
  byId('job-count').textContent = String(jobs.length);
  const history = byId('history');
  if (!sorted.length) {
    history.replaceChildren(make('p', 'empty', '还没有任务。'));
    return;
  }
  history.replaceChildren(...sorted.map(job => {
    const button = make('button', 'history-button');
    button.type = 'button';
    if (job.id === selectedId) button.setAttribute('aria-current', 'page');
    const title = taskTitle(job);
    button.title = title.slice(0, 200);
    button.append(make('span', 'history-label', title.slice(0, 100)), make('span', 'history-info', [statuses[job.status] || job.status, formatTime(job.createdAt)].filter(Boolean).join(' · ')));
    button.addEventListener('click', () => selectJob(job.id));
    return button;
  }));
}

function money(amount, currency) {
  if (!Number.isFinite(amount) || !['CNY','USD'].includes(currency)) return '';
  return currency + ' ' + amount.toLocaleString('zh-CN', {maximumSignificantDigits: 8});
}

function rangeText(min, max) {
  return money(min,'CNY') + ' ～ ' + money(max,'CNY');
}

function renderJobCost(stages) {
  const amounts = {reported:{}, estimate:{}};
  let lower = 0, upper = 0, ranged = false;
  let subscription = 0, pending = 0, unknown = 0, partial = 0, local = 0;
  for (const stage of stages) {
    if (stage.reusedFrom) continue;
    if (['pending','queued','skipped'].includes(stage.status) && !stage.startedAt) continue;
    if (stage.provider === 'local') { local++; continue; }
    const meter = stage.meter;
    if (meter?.partial) partial++;
    if (meter?.state === 'subscription' || (!meter && stage.provider === 'kimi-account' && stage.status === 'completed')) {
      subscription++;
    } else if (meter?.state === 'priced' && Object.hasOwn(amounts, meter.amountKind)
      && ['CNY','USD'].includes(meter.currency) && Number.isFinite(meter.amount) && meter.amount >= 0) {
      const byCurrency = amounts[meter.amountKind];
      byCurrency[meter.currency] = (byCurrency[meter.currency] ?? 0) + meter.amount;
    } else if (meter?.estimateRange && !meter.partial && stage.status === 'completed') {
      lower += meter.estimateRange.minCny;
      upper += meter.estimateRange.maxCny;
      ranged = true;
    } else if (stage.status === 'running' && (!meter || meter.state === 'pending')) {
      pending++;
    } else {
      unknown++;
    }
  }
  const values = [];
  if (ranged) {
    const fixed = amounts.estimate.CNY ?? 0;
    values.push(make('span','', '目录价估算 ' + rangeText(lower + fixed, upper + fixed) + '（缓存命中数未知）'));
    delete amounts.estimate.CNY;
  }
  for (const [kind,label] of [['reported','客户端报告'],['estimate','目录价估算']]) {
    const sums = ['CNY','USD'].filter(currency => Object.hasOwn(amounts[kind], currency))
      .map(currency => money(amounts[kind][currency], currency));
    if (!sums.length) continue;
    const line = make('span');
    line.append(make('b','',label), document.createTextNode(' ' + sums.join(' / ')));
    values.push(line);
  }
  const notes = [[subscription,'个阶段使用会员额度'],[pending,'个阶段等待回传'],[unknown,'个阶段金额未知'],[partial,'个阶段仅有部分记录']]
    .filter(([count]) => count > 0).map(([count,unit]) => count + ' ' + unit);
  if (local) notes.push(stages.every(s=>s.provider==='local')?'本机执行 · 0 次模型调用':local+' 个本机步骤');
  if (stages.some(s=>s.reusedFrom)) notes.push('复用阶段不重复计费');
  byId('job-cost').hidden = !values.length && !notes.length;
  byId('job-cost-values').hidden = !values.length;
  byId('job-cost-values').replaceChildren(...values);
  showMessage('job-cost-notes', notes.join(' · '));
}

function renderBilling(billing) {
  const quota = providers.find(p => geminiProviders.includes(p.id) && p.quota)?.quota;
  const stamp = JSON.stringify([billing, providers.map(p => p.name), quota]);
  if (stamp === billingStamp) return;
  billingStamp = stamp;
  const remaining = [['5 小时', quota?.fiveHour], ['周额度', quota?.weekly]]
    .filter(([,n]) => Number.isInteger(n) && n >= 0 && n <= 100)
    .map(([label,n]) => label + '剩余 ' + n + '%');
  showMessage('gemini-quota', remaining.length
    ? 'Gemini Neon 与 Carbon 共享订阅额度 · ' + remaining.join(' · ') + '。点击客户端列表的「重新检测」更新。'
    : '');
  byId('billing-period').textContent = billing?.periodLabel || '';
  showMessage('billing-local', billing?.localCompleted > 0 ? '本机脚本单独完成 ' + billing.localCompleted + ' 项任务，模型 API 费用为 0。' : '');
  byId('billing-scope').textContent = typeof billing?.scope === 'string' ? billing.scope : '统计范围为本工作台记录的任务。';
  const list = byId('billing-groups');
  const expanded = new Set([...list.querySelectorAll('details[open]')].map(entry => entry.dataset.key));
  const entries = (billing?.groups || []).map(group => {
    const row = make('details', 'cost-group');
    row.dataset.key = JSON.stringify([group.provider, group.model]); row.open = expanded.has(row.dataset.key);
    const costs = [['reportedCny','CNY','CLI 回报'],['reportedUsd','USD','CLI 回报'],['estimatedCny','CNY','估算'],['estimatedUsd','USD','估算']]
      .filter(([key]) => Number.isFinite(group[key]) && (group[key] > 0 || group.known > 0 || group.partialStages > 0))
      .map(([key,currency,kind]) => kind + ' ' + money(group[key],currency));
    const summary = make('summary');
    const identity = make('span','cost-identity');
    identity.append(make('strong','',providerName(group.provider)),make('span','cost-model',group.model || '模型未回传'));
    summary.append(identity);
    let display = costs.join('　');
    if (group.rangeStages) {
      const range = rangeText(group.rangeMinCny, group.rangeMaxCny);
      display += (display ? '　另有 ' : '') + group.rangeStages + ' 个阶段估算 ' + range;
    }
    if (!display) {
      if (group.subscriptions > 0 && !group.unknown && !group.known) display = '订阅额度';
      else if (group.known > 0) display = '有计价记录';
      else display = '金额待确认';
    }
    summary.append(make('span',costs.length || group.rangeStages ? 'cost-amount' : 'cost-amount unpriced', display));
    const unknown = group.unknown - (group.rangeStages || 0);
    const facts = [[group.stages,'个阶段'],[group.known,'个阶段已计价'],[group.rangeStages,'个阶段按区间估算'],[group.subscriptions,'次订阅用量'],[unknown,'个阶段金额未知或不完整'],[group.partialStages,'个阶段仅有部分记录']]
      .filter(([n]) => Number.isFinite(n) && n > 0).map(([n,unit]) => n + ' ' + unit);
    row.append(summary,make('p','', facts.join(' · ') || '尚无阶段统计。'));
    if (group.rangeStages) row.append(make('p','', '缓存命中数未回传。区间两端分别按输入全部命中、全部未命中的目录价计算。'));
    const recorded = tokenFields.filter(([key]) => Number.isSafeInteger(group[key]) && group[key] >= 0
      && Number.isSafeInteger(group.tokenStages?.[key]) && group.tokenStages[key] > 0);
    if (recorded.length) {
      const usage = make('dl', 'token-coverage');
      usage.setAttribute('aria-label','已记录 Token 合计');
      for (const [key,label] of recorded) {
        const entry = make('div');
        const count = group[key].toLocaleString('zh-CN');
        entry.append(make('dt','',label + ' Token'),make('dd','',count + '（' + group.tokenStages[key] + '/' + group.stages + ' 个阶段）'));
        usage.append(entry);
      }
      row.append(usage);
    }
    return row;
  });
  list.replaceChildren(...(entries.length ? entries : [make('p','empty', billing ? '本期暂无用量记录。' : '服务端尚未提供费用汇总。')]));
}

function renderCurrency(settings) {
  const supported = ['', 'CNY', 'USD'].includes(settings?.deepseekCurrency);
  byId('billing-settings').hidden = !supported && !currencyDirty;
  if (supported && !currencyDirty) byId('deepseek-currency').value = settings.deepseekCurrency;
}

async function saveCurrency() {
  if (currencySaving) return;
  const select = byId('deepseek-currency');
  currencyDirty = true; currencySaving = true; select.disabled = true;
  byId('currency-retry').hidden = true;
  showMessage('currency-state', '正在保存…');
  try {
    await api('/api/billing-settings', {deepseekCurrency: select.value});
    await loadState();
    currencyDirty = false;
    showMessage('currency-state', '已保存，之后采集的 DeepSeek 调用将使用此设置。');
  } catch (error) {
    showMessage('currency-state', '保存失败。' + error.message);
    byId('currency-retry').hidden = false;
  } finally { currencySaving = false; select.disabled = false; }
}

function stageDetails(summary, key) {
  const details = make('details');
  details.open = stagesOpen.has(key);
  details.append(make('summary','',summary));
  details.addEventListener('toggle', () => {
    if (!details.isConnected) return;
    if (details.open) stagesOpen.add(key); else stagesOpen.delete(key);
  });
  return details;
}

function renderMeter(stage, key) {
  if (stage.provider === 'local') return null;
  const meter = stage.meter || {};
  const tokens = tokenFields
    .filter(([field]) => Number.isFinite(meter[field]))
    .map(([field,label]) => label + ' ' + meter[field].toLocaleString('zh-CN'));
  const amount = money(meter.amount,meter.currency);
  const outputEstimate = meter.outputEstimate;
  const outputAmount = !['priced','subscription'].includes(meter.state) && outputEstimate?.amount >= 0
    ? money(outputEstimate.amount,outputEstimate.currency) : '';
  let summary;
  if (amount && meter.state === 'priced') summary = (meter.amountKind === 'reported' ? 'CLI 回报 ' : '估算 ') + amount;
  else if (meter.state === 'subscription') summary = '订阅额度';
  else if (meter.estimateRange && !meter.partial && stage.status === 'completed') summary = '估算 ' + rangeText(meter.estimateRange.minCny,meter.estimateRange.maxCny);
  else if (outputAmount) summary = '仅输出部分估算 ' + outputAmount + ' · 总费用待确认';
  else if (meter.state === 'usage' || tokens.length) summary = '已回传用量，金额未知';
  else if (stage.status === 'running') summary = '等待客户端回传用量';
  else if (stage.status === 'skipped' || stage.status === 'pending') return null;
  else summary = '用量与金额未回传';
  if (meter.partial) summary += ' · 部分记录';
  let pricing;
  try { const url = new URL(outputAmount ? outputEstimate.pricingUrl : meter.pricingUrl); if (url.protocol === 'https:') pricing = url.href; } catch { }
  if (!tokens.length && !pricing) return make('p', 'meter', summary);
  const details = stageDetails(summary, key);
  details.className = 'meter';
  if (tokens.length) details.append(make('p','', 'Token · ' + tokens.join('　')));
  if (pricing) {
    const link = make('a','','查看价格依据'); link.href = pricing; link.target = '_blank'; link.rel = 'noopener noreferrer';
    const line = make('p'); line.append(link); details.append(line);
  }
  return details;
}

function renderStage(stage, index) {
  const panel = make('section', 'stage');
  const head = make('div', 'stage-head');
  const effort = stage.reasoningEffort ? '请求推理档 ' + stage.reasoningEffort : '';
  const clientLabel = [providerName(stage.provider), stage.meter?.model || stage.model, effort].filter(Boolean).join(' · ');
  const role = roles[stage.role] || stage.role;
  head.append(make('strong', '', stage.title ? role + ' · ' + stage.title : role), make('span', 'stage-provider', clientLabel), statusBadge(stage.status));
  panel.append(head);
  const key = selectedId + '/' + index;
  const meter = stage.reusedFrom ? make('p','meter','已复用上次结果，本次未调用。') : renderMeter(stage, key + '/meter');
  if (meter) panel.append(meter);
  if (stage.output) {
    const details = stageDetails('查看阶段输出', key);
    details.append(make('pre', '', stage.output));
    panel.append(details);
  }
  if (stage.error) panel.append(make('p', 'stage-error', stage.error));
  return panel;
}

function renderContinuation(job) {
  const panel = byId('resume-panel');
  const link = byId('continuation');
  if (panel.dataset.job !== (job?.id || '')) {
    panel.dataset.job = job?.id || '';
    panel.open = false;
    byId('resume-material').value = '';
    showMessage('resume-error','');
  }
  link.replaceChildren();
  for (const [id,label] of [[job?.continuedFrom,'查看上次任务'],[job?.resumedBy,'查看续跑任务']]) {
    if (!id || !jobs.some(item=>item.id===id)) continue;
    const a=make('a','',label);
    a.href='#job='+encodeURIComponent(id);
    link.append(a,document.createTextNode('　'));
  }
  link.hidden=!link.childElementCount;
  const retryReview=job?.delivery?.status==='待确认'&&!job.reviewOnly&&job.delivery.rounds.at(-1)?.items?.some(i=>i.verdict==='UNCERTAIN')&&!job.stages.some(s=>s.role==='revision');
  panel.hidden = !job || job.kind==='tools' || !['failed','cancelled'].includes(job.status) || typeof job.materialTag!=='string' || !!job.resumedBy || (job.delivery?.status==='待确认'&&!retryReview)||(job.protocol===2&&job.stages.some(s=>s.role==='revision'&&s.status==='completed'));
  if (panel.hidden) return;
  byId('resume-source').hidden=!job.materialTag;
  if(retryReview){byId('resume-scope').textContent='保留原稿、规划与执行记录，使用相同材料，仅请 GPT 针对待确认项复审一次。不会重新调用主办。';return}
  const reuse=job.stages.filter(s=>s.status==='completed');
  const next=job.stages.filter(s=>s.status!=='completed');
  const describe=s=>(roles[s.role] || s.role)+' · '+providerName(s.provider);
  byId('resume-scope').textContent=(reuse.length ? '复用 '+reuse.length+' 个已完成阶段。' : '')+
    '继续执行 '+next.map(describe).join('、')+'。沿用原分工和工具权限，按原规则处理返修。新调用可能计费。';
}

async function renderToolPreview(job){
  const area=byId('tool-preview');
  area.replaceChildren();
  if(job?.toolMode!=='blender'||!job.toolFiles?.some(f=>f.name==='preview.png'))return;
  const image=make('img');
  image.alt='本轮 Blender 建模预览';
  area.append(image);
  try{
    const response=await fetch('/api/tools/'+encodeURIComponent(job.id)+'/preview',{
      headers:{'X-Desk-Token':token},cache:'no-store',redirect:'error'
    });
    if(!response.ok||response.headers.get('content-type')?.split(';')[0]!=='image/png')throw Error();
    const blob=await response.blob();
    if(!area.contains(image))return;
    const url=URL.createObjectURL(blob);
    image.onload=image.onerror=()=>URL.revokeObjectURL(url);
    image.src=url;
  }catch{
    if(area.contains(image))area.replaceChildren(make('p','hint','预览图暂时不可用，可打开任务文件夹查看。'));
  }
}

function renderToolReport(job){
  const tools=job.kind==='tools';
  byId('tool-report').hidden=!tools;
  renderToolPreview(tools?job:null);
  if(!tools)return;
  byId('tool-heading').textContent='本机工具 · '+(toolModes[job.toolMode]?.title||'执行记录');
  const files=job.toolFiles||[];
  const check=byId('tool-check');
  check.dataset.state=job.toolCheck?.ok?'ok':job.toolCheck?'issue':'';
  check.textContent=job.toolCheck?
    [job.toolCheck.ok?'本机检查通过':'本机检查未通过',job.toolCheck.summary].filter(Boolean).join(' · '):
    ['queued','running'].includes(job.status)?'等待本机检查':'未完成本机检查';
  const requirement=job.checks?.contains?'必含文字「'+job.checks.contains+'」':
    Number.isInteger(job.checks?.count)?(job.toolMode==='python'?'期望输出行数 ':'期望物体数 ')+job.checks.count:'';
  showMessage('tool-requirement',requirement);
  byId('tool-folder').hidden=files.length===0;
  byId('tool-files').replaceChildren(...files.map(file=>{
    const row=make('li','',file.name);
    if(Number.isFinite(file.bytes))row.append(make('span','',file.bytes.toLocaleString('zh-CN')+' 字节'));
    return row;
  }));
  const captions={write:'写入文件',replace:'替换文字',python:'Python 核算',blender:'Blender 渲染',finish:'执行者自检',invalid:'工具请求'};
  byId('tool-log').replaceChildren(...(job.toolLog||[]).map(entry=>{
    const row=make('li');
    const label=make('strong','',['第 '+entry.round+' 轮',captions[entry.tool]||entry.tool,entry.ok?'完成':'未通过'].join(' · '));
    label.dataset.state=entry.ok?'ok':'issue';
    row.append(label);
    if(entry.summary)row.append(make('p','',entry.summary));
    return row;
  }));
}

function renderRelayReview(job){
  const tools=job.kind==='tools',done=job.status==='completed';
  const review=job.codexReview;
  const checked=!tools||job.toolCheck?.ok===true;
  byId('relay-review').hidden=!tools&&!job.relayDigest;
  const copy=tools&&!job.relayDigest&&done;
  byId('tool-copy').hidden=!copy;
  byId('tool-command').hidden=true;
  const verdict={pass:'已通过',revise:'需要修改',uncertain:'待确认'}[review?.verdict];
  const state=!done?'尚未复核':!checked?'本机检查未通过':verdict||'待复核';
  byId('relay-verdict').textContent='Codex 复核 · '+state;
  byId('relay-notes').textContent=(!checked&&review?.verdict==='pass'?'':review?.notes)||
    (job.relayDigest?'由发起任务的 Codex 对话核查结果。':copy?'复制验收指令并粘贴到已连接工作台的 Codex 对话中。它将可查看本次输入与产物。原始输入在服务重启后不再提供。':'完成后可将验收指令交给 Codex。');
}
byId('tool-folder').addEventListener('click',async()=>{
  const id=selectedId;
  if(!id)return;
  try{await api('/api/tools/'+encodeURIComponent(id)+'/open',{})}
  catch(error){toast(error.message)}
});
byId('tool-copy').addEventListener('click',async()=>{
  const id=selectedId;
  if(!id)return;
  const text='请用 modelrelay 的 inspect 工具验收任务 '+id+'，读取标注需要验收的原文和产物，独立检查并回写复核意见。';
  try{await navigator.clipboard.writeText(text);toast('已复制，请粘贴到 Codex 对话。')}
  catch{
    if(id!==selectedId)return;
    showMessage('tool-command',text);
    const range=document.createRange(),selection=getSelection();
    range.selectNodeContents(byId('tool-command'));selection.removeAllRanges();selection.addRange(range);
    toast('已选中验收指令，请手动复制。');
  }
});

function renderDetail() {
  const job = jobs.find(item => item.id === selectedId);
  const missingJob = selectedId && synced && !job;
  showMessage('route-message', missingJob ? '当前任务记录中找不到这项任务。可从左侧选择其他记录，或新建任务。' : '');
  byId('compose').hidden = billingView || Boolean(selectedId && !missingJob);
  byId('detail').hidden = billingView || !job;
  byId('billing').hidden = !billingView;
  if (billingView) byId('open-billing').setAttribute('aria-current','page'); else byId('open-billing').removeAttribute('aria-current');
  if (!job) { detailStamp = undefined; renderContinuation(null); return; }
  const stamp = JSON.stringify([job, providers.map(provider => provider.name)]);
  if (stamp === detailStamp) return;
  detailStamp = stamp;
  const title = taskTitle(job).split(/\r?\n/)[0];
  byId('job-title').textContent = title.length > 58 ? title.slice(0, 58) + '…' : title;
  byId('status').replaceChildren(statusBadge(job.status));
  byId('time').textContent = formatTime(job.createdAt);
  const lead = job.stages?.find(stage => stage.role === 'lead')?.provider;
  let mode = job.kind === 'local' ? '本机执行' : '';
  if (lead === 'deepseek' || lead === 'codex') mode = '主办只读模式';
  if (lead === 'kimi-account' || lead === 'kimi-api' || geminiProviders.includes(lead)) mode = '主办纯文本模式';
  if (typeof job.nativeLead === 'boolean' && ['minimax', 'claude'].includes(lead)) {
    mode = job.nativeLead ? (lead === 'minimax' ? '主办使用原厂多步工具' : '主办可读取任务目录') : '主办纯文本模式';
  }
  if(job.kind==='skill')mode=job.skill==='vision'?(job.taskType==='boards'?'展板联审':job.imageLabels?.length>1?'多图问答':'图片问答')+' · '+(job.imageLabels?.length||1)+' 张 · '+providerName(job.lead):'Live2D · GPT 规划和成品验收 · Kimi 曲线分层';
  renderPortrait(job);
  renderMethod(job);
  renderFeedback(job);
  renderToolReport(job);
  renderRelayReview(job);
  if(job.kind==='tools')mode='本机工具 · '+providerName(lead||job.lead);
  if(job.relayDigest)mode=['Codex 委派',mode].filter(Boolean).join(' · ');
  showMessage('job-mode', mode);
  byId('cancel').hidden = !['running', 'queued'].includes(job.status);
  byId('cancel').disabled = cancelling;
  showMessage('job-error', job.error);
  renderContinuation(job);
  byId('original-prompt').textContent = job.prompt;
  byId('result').textContent = job.result || '';
  byId('result-title').textContent = job.kind === 'local' ? '本机步骤结果' : job.status !== 'completed' ? '主办草稿 · 流程未完成' : '最终结果';
  if((job.relayDigest||job.kind==='tools')&&job.status==='completed')byId('result-title').textContent=
    job.kind==='tools'&&!job.toolCheck?.ok?'草稿 · 本机检查未通过':'工作台交付稿';
  byId('result-panel').hidden = !job.result;
  const stages = job.stages || [];
  renderJobCost(stages);
  byId('stage-list').replaceChildren(...(stages.length ? stages.map(renderStage) : [make('p', 'stage empty', '等待阶段安排。')]));
}

function focusMain() {
  byId('main').focus({ preventScroll: true });
  byId('main').scrollIntoView({ block: 'start' });
}

function showLocation() {
  cancelVoice();
  const hash = location.hash;
  if(hash==='#ranking')byId('ranking').open=true;
  selectedId = hash.startsWith('#job=') ? hash.slice(5) || null : null;
  billingView = hash === '#billing';
  if (previewBusy && (selectedId || billingView)) resetPlan('已离开规划预览。可重新预览当前任务。');
  renderHistory();
  renderDetail();
}

function selectJob(id, showBilling = false) {
  if (sidebar) {
    byId('recent-tasks').open = false;
    byId('clients').open = false;
  }
  const hash = id ? '#job=' + encodeURIComponent(id) : showBilling ? '#billing' : '';
  if (hash !== location.hash) history.pushState(null, '', location.pathname + location.search + hash);
  showLocation();
  focusMain();
}

async function loadState() {
  const sequence = ++refreshGeneration;
  try {
    const data = await api('/api/state');
    if (sequence !== refreshGeneration) return;
    windowsDesktop=data.windows===true;
    byId('voice').hidden=!windowsDesktop;
    if (!Array.isArray(data.providers) || !Array.isArray(data.jobs)) throw new Error('状态数据格式异常。');
    providers = data.providers;
    toolStatus = data.toolStatus || null;
    byId('welcome').hidden=!data.offline && providers.some(p=>p.available);
    byId('welcome-text').textContent=data.offline?'离线模式 · 本机执行，未连接模型。':'还没有可用客户端。可先试用本机工具，安装客户端后再重新检测。';
    jobs = data.jobs;
    synced = true;
    renderProviders();
    learning=data.learning;
    renderRankings();
    checkPlanningJob();
    renderHistory();
    renderDetail();
    renderBilling(data.billing);
    renderCurrency(data.billingSettings);
    updateSubmit();
    showMessage('connection-error', '');
    showMessage('storage-error', data.storageError);
  } catch (error) {
    if (sequence !== refreshGeneration) return;
    synced = false;
    updateSubmit();
    showMessage('connection-error', '暂时无法刷新工作台。' + error.message);
  }
}

async function poll() {
  await loadState();
  const active = jobs.some(job => ['queued', 'running'].includes(job.status));
  setTimeout(poll, document.hidden ? 8000 : active || !synced ? 2000 : 5500);
}

byId('new-task').addEventListener('click', () => { selectJob(null); byId('prompt').focus({ preventScroll: true }); });
byId('open-billing').addEventListener('click', () => selectJob(null,true));
byId('deepseek-currency').addEventListener('change', saveCurrency);
byId('currency-retry').addEventListener('click', saveCurrency);
function syncRoutingMode() {
  const enabled = byId('smart-plan').checked;
  byId('planner').hidden = !enabled;
  byId('reader-field').hidden = enabled;
  byId('reader').disabled = enabled;
  if (enabled) byId('reader').value = '';
  resetPlan();
  scheduleFreePreview();
}
byId('smart-plan').addEventListener('change', syncRoutingMode);
byId('choose-local').addEventListener('click', () => {
  if (!localOffer) return;
  useLocal = true;
  showMessage('plan-reason', localOffer.defaultLocal ? localOffer.reason : '本次交付范围为' + localOffer.title + '。');
  updateSubmit();
});
byId('choose-model').addEventListener('click', () => {
  useLocal = false;
  showMessage('plan-reason', localOffer?.defaultLocal ? '' : localOffer?.reason);
  if (!byId('lead').value) byId('lead').value = preferredLead();
  updateSubmit();
});
byId('preview-plan').addEventListener('click', () => previewPlan('local'));
byId('model-plan').addEventListener('click', () => previewPlan('model'));
byId('cancel-plan').addEventListener('click', async () => {
  const id = planningJobId;
  if (!id) return;
  const sequence = planVersion;
  byId('cancel-plan').disabled = true;
  try {
    await api('/api/jobs/' + encodeURIComponent(id) + '/cancel', {});
    if (sequence === planVersion) resetPlan('已取消本次规划，可重新预览。');
    await loadState();
  } catch (error) { if (sequence === planVersion) showMessage('plan-message', error.message); }
  finally { byId('cancel-plan').disabled = false; }
});
byId('add-step').addEventListener('click', () => { addStep(); byId('plan-steps').lastElementChild?.querySelector('input').focus(); });
byId('plan-steps').addEventListener('change', updateSubmit);
for (const id of ['prompt','material']) byId(id).addEventListener('input', () => {
  if (byId('smart-plan').checked && (previewBusy || planReady)) resetPlan();
  else updateSubmit();
  scheduleFreePreview();
});
function routingChanged() {
  if (previewBusy) resetPlan('分工设置已更改，可按当前草稿重新预览。');
  else updateSubmit();
}
for (const role of assignedRoles) byId(role).addEventListener('change', routingChanged);
byId('native-lead').addEventListener('change', routingChanged);
byId('trial').addEventListener('change',updateSubmit);
for (const id of modelProviders) byId('model-' + id).addEventListener('input', routingChanged);
byId('material').addEventListener('input', () => { byId('material-count').textContent = joinedMaterial().length.toLocaleString('zh-CN') + ' 字符'; });
// The same draft drives preview, disclosure and submission. No provider sees a dropped file until submit.
function joinedMaterial(){
  return [byId('material').value,...attachments.filter(a=>a.text).map(a=>'【'+a.name+'】\n'+a.text)].filter(Boolean).join('\n\n');
}
function pdfOnly(){
  return attachments.length>0&&attachments.every(a=>a.report)&&!byId('material').value.trim();
}
function boardLabel(name){
  const number=name.match(/(?:board|展板|图板)[\s_-]*([0-9]{1,3})(?![0-9])/i)?.[1];
  return number?'Board '+number:'';
}
// Parse complete model names first so excluding Carbon does not exclude both Gemini models.
function imageAssignments(prompt) {
  const excluded=new Set(), requested=new Set();
  const names=/(?<![a-z0-9])(?:gemini(?:[\s-]*4)?(?:[\s-]*(?:neon|carbon))?|neon|carbon|kit?mi|minimax(?:\s*m4)?|m4|deepseek|(?:chat)?gpt|claude|step\s*5|codex)(?![a-z0-9])/gi;
  const refusal=/(?:不要|不用|不需要|不必|无需|禁止|别|不|排除|跳过|禁用)(?:\s*(?:再|请|让|邀请|交给|发给|调用|使用|安排|用|由|给|选|选择|发到|发送给))*\s*$/;
  let previousEnd=-1,previousRefused=false;
  for(const match of prompt.matchAll(names)){
    const name=match[0].toLowerCase().replace(/[\s-]/g,'');
    if(/^(?:carbon|neon)$/.test(name)&&/^[ -]+[a-z]/i.test(prompt.slice(match.index+match[0].length)))continue;
    const id=name.endsWith('carbon')?'gemini-carbon':name.startsWith('gemini')||name==='neon'?'gemini-neon':
      /^kit?mi$/.test(name)?'kimi-api':/^(?:minimax|m4)/.test(name)?'minimax':/^(?:chatgpt|gpt|codex)$/.test(name)?'codex':name;
    const before=prompt.slice(0,match.index).replace(/(?:google|谷歌)\s*$/i,''),after=prompt.slice(match.index+match[0].length);
    const list=previousEnd>=0 && /^\s*(?:、|和|或|以及|与|跟|\/)\s*$/.test(prompt.slice(previousEnd,match.index));
    previousRefused=refusal.test(before)||list&&previousRefused||/^\s*(?:不要用|不用|禁用|除外)\s*(?:$|[，,。；;])/i.test(after);
    previousEnd=match.index+match[0].length;
    if(previousRefused){
      excluded.add(id);
      if(/^gemini4?$/.test(name))excluded.add('gemini-carbon');
    }else if(list&&requested.size||/(?:让|用|交给|交由|给|由|请|指定|选择|选|换成|改成|切到|使用|调用|\buse)\s*[:：]?\s*$/i.test(before)||
             /^\s*(?:来|负责|帮忙|帮我|请|做|进行|作为|主办|处理|分析|看图|看看|回答|对比|审阅|联审|检查|评价|描述|比较|拆分|分层|审查|总结|点评|识别|审图)/.test(after)||
             !before.trim() && (geminiProviders.includes(id) && /^(?:\s*$|\s*[,，:：、。])/.test(after))){
      requested.add(id);
    }else previousEnd=-1;
  }
  return {excluded,requested};
}
const toolModes={
  files:{title:'文本文件',hint:'生成或改写一份 TXT、Markdown 或 JSON 文件。参考材料可留空，最多 24,000 字符。'},
  python:{title:'Python 数据核算',dep:'python',hint:'粘贴带表头的 CSV 或 TSV，或添加一份表格文本附件。最多 10,000 数据行、64 列、10 万字符。'},
  blender:{title:'Blender 建模',dep:'blender',hint:'可组合最多 40 个方块、圆柱和球体，生成场景和预览图。参考材料可留空，最多 24,000 字符。'},
  github:{title:'GitHub 只读与补丁',dep:'git',hint:'参考文本中仅填一个公开文件链接，例如 https://github.com/owner/repo/blob/main/path.txt。分支名不能含斜杠。只读最多 24,000 字符的公开文本，本机生成补丁，不登录、不推送。'}
};
const toolProviders=['minimax','kimi-api','deepseek','stepfun',...geminiProviders];
let toolStatus=null;

function renderToolProviders(){
  const select=byId('tool-lead'),previous=select.value;
  select.replaceChildren(new Option('自动选择',''));
  for(const id of toolProviders){
    const provider=providers.find(p=>p.id===id);
    if(!provider&&id!==previous)continue;
    const option=new Option(providerName(id)+(provider?.available?'':'（不可用）'),id);
    option.disabled=!provider?.available;
    select.add(option);
  }
  select.value=previous;
}

// Keep CSV/TSV headers intact. A single upload goes to the tool without a file-name prefix.
function toolMaterial(mode){
  if(mode==='python'&&attachments.length===1)return attachments[0].text||'';
  return mode==='github'?byId('material').value.trim():joinedMaterial();
}
function toolRoute(prompt){
  const mode=byId('tool-mode').value,lead=byId('tool-lead').value;
  const {dep,title}=toolModes[mode];
  const material=toolMaterial(mode),raw=byId('material').value.trim();
  const {excluded}=imageAssignments(prompt.replace(/阶跃(?:星辰)?(?:\s*5)?/g,'Step5'));
  if(excluded.has('step5'))excluded.add('stepfun');
  const ready=id=>toolProviders.includes(id)&&!excluded.has(id)&&providers.some(p=>p.id===id&&p.available);
  const checks={};
  let error='';
  if(!toolStatus)error='请连接支持本机工具的工作台。';
  else if(dep&&!toolStatus[dep])error=title+' 需要先安装或启用 '+({python:'Python',blender:'Blender',git:'Git'})[dep]+'。';
  else if(!toolProviders.some(ready))error='没有可用且符合任务要求的工具主办。';
  else if(lead&&!ready(lead))error='指定的主办不可用或已被排除，请调整选择。';
  else if(/(?:仅|只)(?:允许)?(?:限于?|限在|在|用)?本[地机]|(?:禁止|严禁|不要|不许|不可|不得|不能|不准|切勿|不允许|不)(?:外发|联网|上传|调用模型|发给模型)|local[ -]only|offline only|do not upload|do not send/i.test(prompt))
    error='本机工具仍需发送任务给模型。仅在本机处理时，请关闭此选项并预览本机步骤。';
  else if(attachments.some(a=>a.png))error='本机工具只接收文本。请移除图片，或关闭本机工具使用图片处理。';
  else if(pdfPathPattern.test(material)||pdfPathPattern.test(prompt))error='本机 PDF 路径不会发给模型，请改用正文。';
  else if(mode==='github'&&(attachments.length||!/^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/blob\/[^/\s?#]+\/[^\s?#]+$/.test(material)))
    error='请只在参考文本中粘贴一个公开 GitHub 文件链接。';
  else if(mode==='python'&&(!material.trim()||attachments.length>1||attachments.length&&(!/\.(?:csv|tsv|txt)$/i.test(attachments[0].name)||raw)))
    error='请粘贴表格文本或添加一份 CSV、TSV、TXT 附件，两种方式选一种。';
  else if(['files','blender'].includes(mode)&&material.length>24000)error='参考材料合计不能超过 24,000 字符。';
  if(mode==='python'||mode==='blender'){
    const value=byId('tool-count').value;
    if(value!=='')checks.count=Number(value);
  }else if(byId('tool-contains').value.trim())checks.contains=byId('tool-contains').value.trim();
  return {type:'tools',toolMode:mode,lead,material,checks,error};
}
function syncToolOptions(active,busy){
  const mode=byId('tool-mode').value,number=mode==='python'||mode==='blender';
  byId('tool-switch').hidden=!toolStatus&&!active;
  byId('use-tools').disabled=busy||previewBusy;
  byId('tool-options').hidden=!active;
  byId('tool-options').disabled=!active||busy;
  byId('smart-plan').closest('label').hidden=active;
  byId('planner').hidden=active||!byId('smart-plan').checked;
  if(!active)return;
  byId('model-routing').hidden=byId('model-routing').disabled=true;
  for(const option of byId('tool-mode').options){
    const {dep,title}=toolModes[option.value],missing=dep&&!toolStatus?.[dep];
    option.disabled=!!missing;
    const label=title+(missing?'（未检测到）':'');
    if(option.textContent!==label)option.textContent=label;
  }
  byId('tool-text-field').hidden=byId('tool-contains').disabled=number;
  byId('tool-count-field').hidden=byId('tool-count').disabled=!number;
  byId('tool-count-label').textContent=mode==='python'?'期望输出行数':'期望物体数';
  byId('tool-count').min=mode==='python'?'0':'1';
  byId('tool-count').max=mode==='python'?'10000':'40';
  byId('tool-hint').textContent=toolModes[mode].hint;
  byId('tool-material').textContent=mode==='github'?'填写公开文件链接':mode==='python'?'粘贴表格文本':'填写参考文本';
}
byId('use-tools').addEventListener('change',refreshDraft);
byId('tool-mode').addEventListener('change',()=>{
  byId('tool-count').value=byId('tool-contains').value='';
  refreshDraft();
});
byId('tool-lead').addEventListener('change',updateSubmit);
byId('tool-material').addEventListener('click',()=>showReference(true));

function specialMode(){
  const photos=attachments.filter(a=>a.png),photo=photos[0],prompt=byId('prompt').value.trim();
  if(byId('use-tools').checked)return toolRoute(prompt);
  if(photo){
    const mode=byId('picture-mode').value;
    const multi=photos.length>1;
    const boards=multi&&(boardPreference??(!/(?:不|无需|别)(?:要|用)?(?:审查|评审|看|检查|分析)?(?:排版|版式|联审)/.test(prompt)&&
      (/排版|版式|展板|图板|海报|布局|联审|board\s*\d|layout/i.test(prompt)||photos.every(a=>boardLabel(a.name)))));
    const {excluded,requested}=imageAssignments(prompt);
    const wantsRig=/(?:拆分|拆成|分层|拆图|切片|拆层|切图|做成.{0,8}可动|制作.{0,10}live\s*2d|做(?:成|一个)?.{0,6}live\s*2d|导出.{0,5}psd|^live\s*2d$)/i.test(prompt)
      &&!/(?:不用|无需|不要|不做|别|禁止)(?!\s*(?:用|让|给|使用|交给|调用)?\s*(?:kimi|kitmi|gpt|codex|minimax|m4|gemini|neon|carbon)).{0,10}(?:分层|拆|切|可动|live\s*2d)|(?:是否|适合|能否|可不可以|能不能|吗[？?。]?$|如何|怎么|教程|是什么|建议|评价|解释|只(?:看|分析|描述)|分析.{0,6}分层|分层.{0,6}(?:方案|思路|可行性))/i.test(prompt);
    const rig=mode==='live2d'||(mode==='auto'&&wantsRig&&(!multi||/live\s*2d/i.test(prompt)));
    const denied=/(?:仅本机|仅本地|不要上传|不发给任何|禁止联网|不调用模型)/.test(prompt);
    const [pinned]=requested;
    const learned=boards?learning?.boards:learning?.vision;
    const auto=[learned,...visionProviders].find(id=>visionProviders.includes(id)&&!excluded.has(id)&&providers.some(p=>p.id===id&&p.available));
    const lead=visionProviders.includes(mode)?mode:pinned||auto;
    let error='';
    if(denied)error='图片处理需要发送给模型，与任务中的本机限制冲突。';
    else if(pdfPathPattern.test(joinedMaterial())||pdfPathPattern.test(prompt))error='本机 PDF 路径不会发给模型，请直接添加 PDF 文件。';
    else if(rig){
      if(multi||joinedMaterial())error='分层只接收一张原画和任务说明，请移除其他材料或切换到图片问答。';
      else if(!photo.rigReady)error='分层需要有人物和透明背景的原画，宽高均至少 300 像素。也可改为图片问答。';
      else if(excluded.has('kimi-api')||excluded.has('codex')||/不要复核|不用顾问|只用一个模型/.test(prompt)||[...requested].some(id=>!['kimi-api','codex'].includes(id)))error='分层需要 Kimi 和 GPT，当前要求不兼容。';
      else if(!['kimi-api','codex'].every(id=>providers.some(p=>p.id===id&&p.available)))error='分层需要连接 Kimi 开放平台和 GPT。';
    }else if(requested.size>1)error='图片问答一次只能交给一个模型，请指定一位主办。';
    else if(pinned&&!visionProviders.includes(pinned))error='当前图片问答支持 Kimi、MiniMax、Gemini Neon 和 Gemini Carbon。';
    else if(pinned&&lead!==pinned)error='下拉选择与任务点名的模型不一致，请统一后提交。';
    else if(excluded.has(lead))error='所选看图模型被任务明确排除，请调整选择。';
    else if(!lead||!providers.some(p=>p.id===lead&&p.available))error='请选择任务允许、且已连接的看图模型。';
    else if(joinedMaterial().length>16000)error='带图任务的参考材料最多 16,000 字符，请缩短材料。';
    return {type:rig?'live2d':'vision',photo,photos,boards,lead,error};
  }
  const mode=byId('pdf-mode').value;
  if(pdfOnly()&&(mode==='local'||mode==='auto'&&/页数|几页|多少页|图幅|页面尺寸|纸张尺寸|纸张大小|页面大小|是否为?\s*A[0-9]|印前参数/i.test(prompt)
    &&!/总结|分析|整理|概括|提取|摘要|内容|翻译|撰写|改写|排版|正文|交给|让\s*(?:kimi|minimax|deepseek|gemini|neon|carbon)/i.test(prompt)))return {type:'pdf'};
  return null;
}
function fileProblem(special=specialMode()){
  if(special?.type==='pdf')return '';
  if(attachments.some(a=>a.report&&!a.text))return '有 PDF 未提取到正文。可单独做本机页数与图幅检查，或移除后添加截图。';
  if((special?.type==='tools'?special.material:joinedMaterial()).length>100000)return '参考材料合计超过 10 万字符，请移除部分附件或缩短正文。';
  return special?.error||'';
}
function syncAttachments(){
  const route=specialMode(),photo=route?.photo,problem=fileProblem(route);
  const busy=sending||readingFiles||!!planningJobId;
  byId('file-button').disabled=busy;
  const tools=route?.type==='tools';
  syncToolOptions(tools,busy);
  byId('prompt').required=!route||tools;
  byId('prompt').readOnly=sending;
  byId('material').readOnly=sending;
  byId('picture-mode').disabled=busy;
  byId('pdf-mode').disabled=busy;
  byId('media-options').hidden=!photo;
  const n=route?.photos?.length||0;
  byId('multi-review').hidden=n<2;
  byId('board-review').checked=!!route?.boards;
  byId('board-review').disabled=busy;
  byId('board-hint').textContent=route?.boards?'先比较整组的阅读顺序、网格和层级，再按图号指出位置、改法与优先级。':'按上方顺序对照所有图片。可用 ↑ ↓ 调整图号。';
  byId('picture-mode').querySelector('[value="live2d"]').disabled=n>1;
  if(n>1)byId('auto-picture').textContent='多图问答 · 自动选模';
  else byId('auto-picture').textContent='图片问答 · 自动选模';
  byId('pdf-options').hidden=tools||!pdfOnly();
  byId('reference-toggle').hidden=!byId('material').value&&byId('reference-editor').hidden;
  byId('reference-toggle').textContent=byId('material').value?'参考文本 · '+byId('material').value.length+' 字':'参考文本';
  byId('material-count').textContent=(tools?route.material:joinedMaterial()).length.toLocaleString('zh-CN')+' 字符';
  document.querySelector('#task-form .routing').hidden=!!route&&!tools;
  byId('attachments').querySelectorAll('button').forEach(b=>b.disabled=busy);
  const docs=attachments.filter(a=>!a.png);
  const notes=docs.flatMap(a=>a.warning?[a.name+' · '+a.warning]:[]);
  if(docs.length&&tools&&route.toolMode==='python')notes.push('只使用表格文本，不发送文件名。');
  else if(docs.length&&route?.type!=='pdf'&&route?.toolMode!=='github')notes.push('已在本机读取 '+docs.length+' 份材料。模型任务使用文件名和提取的正文，不发送文档原件、插图或版式。');
  showMessage('file-notice',readingFiles?'正在本机读取附件…':notes.join(' '));
  if(tools){
    byId('submit').disabled=!!dictation||busy||!synced||previewBusy||!byId('prompt').value.trim();
    byId('submit-label').textContent='运行工具任务';
    byId('execution-summary').textContent=(route.lead?providerName(route.lead):'自动选模')+' · '+toolModes[route.toolMode].title+' · 按需返修';
  }else if(route){
    byId('model-routing').disabled=true;
    byId('submit').disabled=!!dictation||sending||!synced||previewBusy;
    const rig=route.type==='live2d';
    const label=route.boards?'展板联审':n>1?'多图问答':'图片问答';
    byId('submit-label').textContent=!photo?'本机检查':rig?'开始分层':route.boards?'提交展板联审':'提交图片问题';
    byId('image-route').textContent=rig?'Live2D 九层模板 · 适合正面短发、双耳坠半身像。GPT 看图规划与验收，Kimi 定位，本机生成 PSD 和动作预演，未绑定 Cubism。':
      label+' · 仅向 '+(route.lead?providerName(route.lead):'所选模型')+' 一次发送 '+n+' 张图、问题'+(joinedMaterial()?'和参考全文':'')+'。'+(n>1?'多图用量会累加。':'');
    byId('execution-summary').textContent=!photo?'本机核对页数和前 12 页图幅 · 0 次模型调用':rig?'Kimi + GPT · 最多 5 次模型调用':label+' · '+n+' 张图 · 1 次模型调用';
  }
  if(problem||readingFiles){
    byId('submit').disabled=byId('model-plan').disabled=byId('preview-plan').disabled=true;
    byId('execution-summary').textContent=readingFiles?'等待读取附件…':problem;
  }
}
async function submitSpecial(route,prompt){
  if(route.type==='tools'){
    const {toolMode,lead,material,checks,error}=route;
    if(error)throw Error(error);
    return api('/api/tools/jobs',{prompt,material,toolMode,...(lead?{lead}:{}),...(Object.keys(checks).length?{checks}:{})});
  }
  if(route.type==='pdf')return api('/api/jobs',{prompt:prompt||'核对附件 PDF 页数和图幅',localAction:'attachment-pdf',reports:attachments.map(({report,proof})=>({report,proof}))});
  if(route.type==='live2d')return api('/api/skills/live2d',{prompt,png:route.photo.png});
  const payload=route.photos.length>1?{images:route.photos.map(a=>a.png),imageLabels:route.photos.map(a=>boardLabel(a.name)),boardReview:route.boards}:{png:route.photo.png};
  return api('/api/skills/vision',{...payload,prompt,lead:route.lead,material:joinedMaterial()});
}
function showReference(open){
  byId('reference-editor').hidden=!open;
  byId('reference-toggle').setAttribute('aria-expanded',String(open));
  syncAttachments();
  if(open)byId('material').focus();
}
function refreshDraft(){
  resetPlan();showMessage('form-error','');scheduleFreePreview();
}
function drawAttachments(){
  const list=byId('attachments');
  const photos=attachments.filter(a=>a.png);
  if(photos.length<2)boardPreference=null;
  list.hidden=!attachments.length;
  list.replaceChildren(...attachments.map(a=>{
    const row=make('div','file-row'),details=make('details','file-details'),summary=make('summary');
    const icon=make(a.png?'img':'span','file-icon',a.png?'':a.name.split('.').at(-1).toUpperCase());
    if(a.png){icon.alt='';icon.src='data:image/png;base64,'+a.png}
    const caption=make('span','file-desc');
    const index=photos.indexOf(a);
    const numbered=a.png&&photos.length>1;
    caption.append(make('strong','',(numbered?'图 '+(index+1)+' · ':'')+a.name),make('small','',a.png?a.size+(a.scaled?' · 已缩小':numbered?'':' · 点击预览'):(a.report?a.report.split('\n')[0].slice(a.name.length).trim()+' · ':'')+a.text.length.toLocaleString('zh-CN')+' 字符 · 查看'));
    summary.title=a.name+' · 点击预览';
    summary.append(icon,caption);
    details.append(summary);
    if(a.png){const preview=icon.cloneNode();preview.className='file-preview';preview.alt=a.name;details.append(preview)}
    else details.append(make('pre','file-preview',[a.report,a.text].filter(Boolean).join('\n\n')));
    const remove=make('button','remove-file','×');
    remove.type='button';remove.setAttribute('aria-label','移除 '+a.name);
    remove.onclick=()=>{
      attachments=attachments.filter(item=>item!==a);
      if(a.png&&photos.length===1)byId('picture-mode').value='auto';
      byId('pdf-mode').value='auto';showMessage('file-error','');drawAttachments();refreshDraft();
    };
    row.append(details);
    if(numbered){
      for(const delta of [-1,1]){
        if(!photos[index+delta])continue;
        const move=make('button','move-file',delta<0?'↑':'↓');
        move.type='button';move.title=(delta<0?'上移':'下移')+'图 '+(index+1);
        move.setAttribute('aria-label',move.title);
        move.onclick=()=>{
          const x=attachments.indexOf(a),y=attachments.indexOf(photos[index+delta]);
          [attachments[x],attachments[y]]=[attachments[y],attachments[x]];
          drawAttachments();refreshDraft();
        };
        row.append(move);
      }
    }
    row.append(remove);return row;
  }));
}
async function readPhoto(file){
  if(file.size>48*1024*1024)throw Error('每张原图最多 48 MiB，请先导出较小的副本。');
  const bitmap=await createImageBitmap(file).catch(()=>{throw Error('图片无法解码，请检查格式。')});
  try{
    const {width,height}=bitmap;
    let scale=Math.min(1,4096/Math.max(width,height),Math.sqrt(12582912/(width*height)));
    const canvas=make('canvas'),ctx=canvas.getContext('2d');
    let w,h,png;
    for(let i=0;i<6;i++){
      w=Math.max(1,Math.floor(width*scale));h=Math.max(1,Math.floor(height*scale));
      canvas.width=w;canvas.height=h;
      ctx.imageSmoothingQuality='high';ctx.drawImage(bitmap,0,0,w,h);
      png=canvas.toDataURL('image/png').split(',')[1];
      if(!png)throw Error('无法转换图片。');
      if(png.length<=8388608)break;
      scale*=Math.min(.9,Math.sqrt(7864320/png.length));
    }
    if(png.length>8388608)throw Error('图片转换后仍超过 6 MiB，请降低原图尺寸。');
    const pixels=ctx.getImageData(0,0,w,h).data;
    let clear=0,solid=0;
    for(let i=3;i<pixels.length;i+=4){if(pixels[i]<10)clear++;if(pixels[i]>190)solid++}
    return {name:file.name,png,size:w+' × '+h,scaled:scale<1,rigReady:w>=300&&h>=300&&Math.min(clear,solid)>=w*h*.02};
  }finally{bitmap.close()}
}
async function loadFile(file,allowImage){
  const name=file.name,ext=name.split('.').at(-1).toLowerCase();
  if(!file.size)throw Error('文件为空。');
  if(allowImage&&/^(png|jpe?g|webp)$/.test(ext))return readPhoto(file);
  if(['pdf','docx'].includes(ext)){
    if(file.size>20*1024*1024)throw Error('每份文档最大 20 MiB。');
    const resp=await fetch('/api/import/'+ext,{method:'POST',headers:{'X-Desk-Token':token,'X-File-Name':encodeURIComponent(name),'Content-Type':'application/octet-stream'},body:file});
    const result=await resp.json();
    if(!resp.ok)throw Error(result.error||'本机读取失败。');
    return {name,...result};
  }
  if(!/^(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|log)$/.test(ext))throw Error('请选择支持的文件。旧版 Word 请先另存为 DOCX。');
  if(file.size>100*1024)throw Error('单个文本文件最多 100 KiB。');
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())}
  catch{throw Error('请另存为 UTF-8 文本。')}
  if(!text.trim()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))throw Error('文件没有可用的纯文本。');
  return {name,text:text.replace(/\r\n?/g,'\n')};
}
async function addFiles(files){
  if(!files.length||readingFiles||sending||planningJobId)return;
  readingFiles=true;resetPlan();showMessage('file-error','');
  try{
    if(files.length+attachments.length>8)throw Error('每次最多 8 个附件。');
    const all=[...attachments];
    for(const file of files){
      try{all.push(await loadFile(file,true))}
      catch(e){throw Error(file.name+' · '+e.message)}
    }
    const photos=all.filter(a=>a.png);
    if(photos.reduce((sum,a)=>sum+a.png.length,0)>33554432)throw Error('转换后图片总计超过 24 MiB，请缩小后再添加。');
    if(photos.length>1&&byId('picture-mode').value==='live2d')byId('picture-mode').value='auto';
    attachments=all;byId('pdf-mode').value='auto';drawAttachments();
  }catch(e){showMessage('file-error',(files.length>1?'本批文件未加入。':'')+e.message)}
  finally{readingFiles=false;refreshDraft()}
}
const composer=byId('composer'),menu=byId('add-menu'),addButton=byId('file-button');
function openMenu(open){
  menu.hidden=!open;addButton.setAttribute('aria-expanded',String(open));
  if(open){
    menu.classList.toggle('above',addButton.getBoundingClientRect().bottom+menu.offsetHeight+12>innerHeight&&addButton.getBoundingClientRect().top>menu.offsetHeight+12);
    menu.querySelector('button').focus();
  }
}
addButton.onclick=()=>openMenu(menu.hidden);
menu.onclick=e=>{
  const button=e.target.closest('button');
  if(!button)return;
  openMenu(false);
  if(button.dataset.accept){byId('file-input').accept=button.dataset.accept;byId('file-input').click()}
  else showReference(true);
};
document.addEventListener('click',e=>{if(!e.target.closest('.add-wrap'))openMenu(false)});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!menu.hidden){openMenu(false);addButton.focus()}});
byId('sample').onclick=()=>{
  if(attachments.length || byId('prompt').value || byId('material').value || dictation || sending || planningJobId){
    toast('已有内容，请先清空当前输入。');return;
  }
  byId('smart-plan').checked=true;
  byId('smart-plan').dispatchEvent(new Event('change'));
  byId('prompt').value='按行去重';
  byId('material').value='蓝色\n绿色\n蓝色';
  showReference(true);
  for(const id of ['material','prompt'])byId(id).dispatchEvent(new Event('input'));
};
byId('reference-toggle').onclick=()=>showReference(byId('reference-editor').hidden);
byId('close-reference').onclick=()=>showReference(false);
byId('file-input').onchange=e=>{const files=Array.from(e.target.files);e.target.value='';void addFiles(files)};
byId('picture-mode').onchange=byId('pdf-mode').onchange=refreshDraft;
byId('board-review').onchange=e=>{boardPreference=e.target.checked;refreshDraft()};
byId('prompt').addEventListener('paste',e=>{
  const files=Array.from(e.clipboardData?.files||[]);
  if(files.length){e.preventDefault();void addFiles(files)}
});
for(const event of ['dragover','drop'])document.addEventListener(event,e=>{
  if(!e.dataTransfer?.types.includes('Files'))return;
  e.preventDefault();
  if(byId('compose').hidden||!byId('task-form').contains(e.target))return;
  composer.classList.toggle('dragging',event==='dragover');
  if(event==='drop')void addFiles(Array.from(e.dataTransfer.files));
});
document.addEventListener('dragleave',e=>{if(!composer.contains(e.relatedTarget))composer.classList.remove('dragging')});
byId('resume-import').onclick=()=>byId('resume-file').click();
byId('resume-file').onchange=async e=>{
  const id=selectedId,files=Array.from(e.target.files);e.target.value='';
  const field=byId('resume-material');
  try{
    const parts=[];
    for(const f of files){
      const a=await loadFile(f,false);
      if(!a.text)throw Error(a.warning||'没有可用正文。');
      parts.push('【'+a.name+'】\n'+a.text);
    }
    if(id!==selectedId)return;
    const next=[field.value,...parts].filter(Boolean).join('\n\n');
    if(next.length>field.maxLength)throw Error('参考材料合计最多 10 万字符。');
    field.value=next;field.dispatchEvent(new Event('input'));
    showMessage('resume-error','');
  }catch(e){if(id===selectedId)showMessage('resume-error',e.message)}
};

byId('resume').addEventListener('click',async()=>{
  const id=selectedId;
  if (!id || byId('resume').disabled) return;
  byId('resume').disabled=true;
  showMessage('resume-error','');
  try {
    const result=await api('/api/jobs/'+encodeURIComponent(id)+'/resume',{material:byId('resume-material').value});
    await loadState();
    if (selectedId===id) selectJob(result.id);
  } catch(error) {
    if (selectedId===id) showMessage('resume-error',error.message);
  } finally { byId('resume').disabled=false; }
});

byId('task-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (sending || byId('submit').disabled) return;
  const prompt = byId('prompt').value.trim();
  if (!prompt&&(!specialMode()||byId('use-tools').checked)) { showMessage('form-error', '请填写任务说明。'); byId('prompt').focus(); return; }
  sending = true;
  showMessage('form-error', '');
  updateSubmit();
  try {
    const models = {};
    for (const id of modelProviders) {
      const model = byId('model-' + id).value.trim();
      if (model) models[id] = model;
    }
    const smart = byId('smart-plan').checked;
    const steps = [...byId('plan-steps').children].map((row, i) => ({
      title: row.querySelector('.step-title').value.trim(), instruction: row.querySelector('.step-instruction').value.trim(),
      provider: row.querySelector('.step-provider').value, needsPrevious: i > 0 && row.querySelector('.step-wait').checked,
    }));
    const local = smart && useLocal && localOffer;
    if (!specialMode() && !local && smart && steps.some(step => !step.title || !step.instruction)) throw new Error('请填写每个子任务的名称和工作内容。');
    const request = {prompt, material:joinedMaterial()};
    const special=specialMode();
    const data = special?await submitSpecial(special,prompt):await api('/api/jobs',local ? {...request,localAction:local.action} : {
      ...request, quality:byId('quality').checked, lead: byId('lead').value,
      reader: smart ? '' : byId('reader').value, reviewer: byId('reviewer').value, reviewer2: byId('reviewer2').value,
      nativeLead: byId('native-lead').checked, models, ...(smart ? {plan:{steps}} : {}),
      ...(smart&&byId('trial').checked?{trial:methodPreview.trial,autoSample:!!methodPreview.autoSample}:{}),
    });
    byId('prompt').value = '';
    byId('use-tools').checked=false;
    byId('tool-mode').value='files';
    byId('tool-lead').value=byId('tool-count').value=byId('tool-contains').value='';
    byId('quality').checked=false;
    manualQuality=null;
    undoVoice = null;
    voiceMessage('');
    attachments=[];drawAttachments();
    byId('material').value='';
    showReference(false);
    byId('picture-mode').value='auto';byId('pdf-mode').value='auto';
    showMessage('file-error','');
    byId('material').dispatchEvent(new Event('input'));
    byId('smart-plan').checked = true;
    const defaults = defaultRoles();
    for (const role of assignedRoles) byId(role).value = defaults[role];
    byId('native-lead').checked = false;
    syncRoutingMode();
    await loadState();
    toast('任务已提交。');
    const submittedId = data.id || data.jobId;
    if (submittedId) selectJob(submittedId);
  } catch (error) { showMessage('form-error', error.message); }
  finally { sending = false; updateSubmit(); }
});

byId('refresh').addEventListener('click', async () => {
  const button = byId('refresh');
  button.disabled = true;
  button.textContent = '检测中…';
  try { await api('/api/refresh', {}); await loadState(); if (synced) toast('客户端状态已刷新。'); }
  catch (error) { showMessage('connection-error', '重新检测失败。' + error.message); }
  finally { button.disabled = false; button.textContent = '重新检测'; }
});

byId('cancel').addEventListener('click', async () => {
  if (cancelling || !selectedId) return;
  const id = selectedId;
  cancelling = true;
  byId('cancel').disabled = true;
  try { await api('/api/jobs/' + encodeURIComponent(id) + '/cancel', {}); await loadState(); toast('已提交取消请求。'); }
  catch (error) { toast('取消失败。' + error.message); }
  finally { cancelling = false; byId('cancel').disabled = false; }
});

byId('copy-result').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(byId('result').textContent); toast('已复制最终结果。'); }
  catch { const range = document.createRange(); range.selectNodeContents(byId('result')); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); toast('已选中最终结果，请按 Ctrl+C 复制。'); }
});

function voiceMessage(message) {
  byId('voice-feedback').hidden = !message;
  byId('voice-status').textContent = message;
  byId('voice-cancel').hidden = !dictation;
  byId('voice-undo').hidden = !undoVoice;
}

function voiceState(state, message) {
  if (dictation) dictation.state = state;
  byId('voice-label').textContent = {starting:'正在启动', listening:'结束录音', decoding:'正在转写'}[state] || '语音输入';
  byId('voice').classList.toggle('recording', state === 'listening');
  voiceMessage(message);
  updateSubmit();
}

function cancelVoice(message = '已取消，草稿未更改。') {
  if (!dictation) return;
  clearInterval(dictation.timer);
  dictation.controller.abort();
  dictation = null;
  voiceState('idle', message);
}

function insertVoice(text) {
  const field = byId('prompt');
  const value = field.value;
  const addition = (value && !/\s$/.test(value) ? '\n' : '') + text;
  if (value.length + addition.length > field.maxLength) {
    voiceMessage('超出字数上限，请手动复制需要的部分：' + text);
    return;
  }
  field.value = value + addition;
  field.dispatchEvent(new Event('input'));
  undoVoice = {value, after:field.value};
  voiceMessage('已追加到草稿，请核对后提交。');
  field.focus({preventScroll:true});
  field.setSelectionRange(field.value.length, field.value.length);
  field.scrollTop = field.scrollHeight;
}

byId('prompt').addEventListener('input', () => {
  undoVoice = null;
  if (!dictation) voiceMessage('');
});
byId('voice-undo').addEventListener('click', () => {
  const field = byId('prompt');
  if (undoVoice && undoVoice.after === field.value) {
    field.value = undoVoice.value;
    field.dispatchEvent(new Event('input'));
    field.focus();
  }
});

async function startVoice(held = false) {
  const session = {id:crypto.randomUUID(), controller:new AbortController(), held};
  dictation = session;
  undoVoice = null;
  voiceState('starting', held ? '请按住 F2，正在启动麦克风…' : '正在连接本机麦克风…');
  try {
    const response = await fetch('/api/voice/start', {
      method:'POST', headers:{'X-Desk-Token':token, 'Content-Type':'application/json'},
      body:JSON.stringify({id:session.id}), signal:session.controller.signal,
    });
    if (!response.ok) throw Error((await response.json()).error || '语音输入不可用。');
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      if (dictation !== session) return;
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.error) throw Error(event.error);
        if (event.state === 'listening') {
          const since = Date.now();
          const suffix = session.held ? ' · 松开 F2 转写' : ' · 仅本机';
          voiceState('listening','正在录音 · 0 / 120 秒' + suffix);
          session.timer = setInterval(() => {
            voiceMessage('正在录音 · ' + Math.floor((Date.now()-since)/1000) + ' / 120 秒' + suffix);
          }, 1000);
        } else if (event.state === 'decoding') {
          clearInterval(session.timer);
          voiceState('decoding','录音已结束，正在本机转写…');
        } else if (event.text) {
          clearInterval(session.timer);
          dictation = null;
          voiceState('idle','');
          insertVoice(event.text);
          return;
        }
      }
    }
    throw Error('语音连接已断开，请重试。');
  } catch (error) {
    if (dictation === session) cancelVoice(error.message);
  }
}

async function stopVoice() {
  const session = dictation;
  if (!session || session.state !== 'listening') return;
  clearInterval(session.timer);
  voiceState('decoding','正在结束录音…');
  try { await api('/api/voice/stop', {id:session.id}); }
  catch { if (dictation === session) cancelVoice('录音连接中断，请重试。'); }
}

byId('voice').addEventListener('click', () => dictation ? stopVoice() : startVoice());
// Keep the shortcut inside the workbench, leaving the editor and OS alone.
document.addEventListener('keydown', event => {
  if (!windowsDesktop || event.key !== 'F2' || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey ||
      event.isComposing || event.defaultPrevented || document.hidden || byId('compose').hidden) return;
  if (event.target !== byId('prompt') && event.target.closest('input, textarea, select, [contenteditable]')) return;
  event.preventDefault();
  if (event.repeat || dictation || byId('voice').disabled) return;
  byId('voice').scrollIntoView({block:'nearest'});
  void startVoice(true);
});
document.addEventListener('keyup', event => {
  if (event.key !== 'F2' || !dictation?.held) return;
  event.preventDefault();
  if (dictation.state === 'starting') cancelVoice('松开过早。请按住 F2，看到“正在录音”后再说话。');
  else void stopVoice();
});
window.addEventListener('blur', () => {
  if (dictation?.held && dictation.state !== 'decoding') cancelVoice('已离开工作台，录音已取消。');
});
byId('voice-cancel').addEventListener('click', () => cancelVoice());
window.addEventListener('pagehide', () => cancelVoice());
document.addEventListener('visibilitychange', () => { if (document.hidden) cancelVoice(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape') cancelVoice(); });

const sidebar = /^#sidebar-(dark|light)$/.test(location.hash);
if (sidebar) {
  document.documentElement.classList.add('sidebar', location.hash.slice(9));
  const rail = document.querySelector('.rail');
  const recent = make('details', 'recent');
  recent.id = 'recent-tasks';
  const summary = make('summary', '', '记录 ');
  summary.append(byId('job-count'));
  recent.append(summary, byId('history'));
  rail.querySelector('.history-head').replaceWith(recent);
  byId('new-task').textContent = '新建';
  byId('new-task').setAttribute('aria-label','新建任务');
  byId('open-billing').textContent = '费用';
  byId('clients').querySelector('summary span').textContent = '模型';
  for (const [current, other] of [[recent, byId('clients')], [byId('clients'), recent]]) {
    current.addEventListener('toggle', () => { if (current.open) other.open = false; });
  }
}
if (sidebar || matchMedia('(max-width: 800px)').matches) byId('clients').open = false;
document.querySelector('.skip').addEventListener('click', event => { event.preventDefault(); focusMain(); });
window.addEventListener('hashchange', () => { showLocation(); focusMain(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadState(); });
showLocation();
poll();

byId('quality').addEventListener('change',()=>{
  manualQuality=byId('quality').checked;
  if(manualQuality)byId('reviewer').value='codex';
  updateSubmit();
});
function renderPortrait(job){
  const area=byId('portrait-result');
  area.replaceChildren();area.hidden=job.kind!=='skill'||!job.artifact;
  if(area.hidden)return;
  const title=make('h2','',job.accepted?'已通过验收':job.status==='running'?'等待验收':'待修订草稿');
  const img=make('img');img.alt='静止、正反歪头、身体层、拆分、部件特写';
  const actions=make('div','portrait-actions');
  let base='',url='';
  const load=async version=>{
    if(job.artifact==='revision')title.textContent=version==='initial'?'初版 · 已退回修订':job.accepted?'修订版 · 已通过验收':job.status==='running'?'修订版 · 等待验收':'修订版 · 待确认';
    base='/api/artifacts/'+job.id+'/'+version+'/';
    const current=base;
    try{
      const r=await fetch(current+'review',{headers:{'X-Desk-Token':token}});
      if(!r.ok)throw Error();
      const blob=await r.blob();
      if(base!==current||!area.contains(img))return;
      if(url)URL.revokeObjectURL(url);
      url=URL.createObjectURL(blob);img.onload=()=>URL.revokeObjectURL(url);img.src=url;
    }catch{img.alt='验收图不可用，请检查任务目录。'}
  };
  if(job.artifact==='revision'){
    const select=make('select');select.ariaLabel='选择版本';
    select.add(new Option('修订版','revision'));select.add(new Option('初版','initial'));
    select.onchange=()=>load(select.value);actions.append(select);
  }
  for(const [id,title] of [['play','看动作'],['folder','打开文件夹']]){
    const b=make('button','secondary',title);b.type='button';
    b.onclick=async()=>{try{await api(base+id,{})}catch(err){toast(err.message)}};
    actions.append(b);
  }
  area.append(title,img,actions);
  load(job.artifact);
}


function renderMethod(job){
  const area=byId('method-report'),flow=job.delivery;
  area.hidden=!flow;area.replaceChildren();
  if(!flow)return;
  const heading=make('div','card-title');
  heading.append(make('h2','','方法与验收'),make('span','hint',job.status==='failed'?'未放行':job.status==='cancelled'?'已停止':flow.status));
  area.append(heading);
  if(!flow.plan){area.append(make('p','hint',flow.missing||flow.brief.method));return}
  area.append(make('strong','',flow.plan.deliverable));
  const order=make('ol');
  for(const s of flow.plan.steps)order.append(make('li','',s));
  area.append(order);
  if(flow.independent){
    const summary=make('details');
    summary.append(make('summary','','原表复算 · 未筛选'));
    for(const item of flow.independent.totals)summary.append(make('p','hint',item.column+'　'+item.rows+' 行合计 '+item.total));
    area.append(summary);
  }
  const last=flow.rounds.at(-1);
  if(!last?.items){
    area.append(make('strong','','验收清单'));
    for(const c of flow.plan.checks)area.append(make('p','hint','· '+c));
  }
  flow.rounds.forEach((r,i)=>{
    const section=make('details','audit-round');
    section.open=true;
    const loc=r.inspected;
    section.append(make('summary','',(i?'修订稿':'初稿')+' · '+loc.characters+' 字符 · '+r.evidenceOffsets.length+' 处原文定位'));
    for(const item of [...loc.items,...(r.items||[])]){
      const ok=item.verdict?item.verdict==='PASS':item.pass;
      section.append(make('p',ok?'audit-ok':'audit-fix',(ok?'✓  ':'待处理　')+item.test));
      if(item.quote)section.append(make('blockquote','',item.quote));
      if(item.reason)section.append(make('p','hint',item.reason));
    }
    for(const issue of r.issues)if(issue.fix)section.append(make('p','audit-fix','修改建议 · '+issue.fix));
    area.append(section);
  });
}


byId('rank-type').addEventListener('change',()=>{rankStamp=null;renderRankings()});
byId('auto-sample').addEventListener('change',async e=>{
  const input=e.target;input.disabled=true;
  try{
    await api('/api/learning/settings',{autoSample:input.checked});
    if(!input.checked&&methodPreview?.autoSample){byId('trial').checked=false;methodPreview.autoSample=false}
    await loadState();toast('抽测设置已保存，下次预览生效。');
  }catch(error){input.checked=!!learning?.autoSample;toast(error.message)}
  finally{input.disabled=false}
});
function renderRankings(){
  if(!learning)return;
  const stamp=JSON.stringify(learning);
  if(stamp===rankStamp)return;
  rankStamp=stamp;
  byId('auto-sample').checked=learning.autoSample;
  byId('ranking').hidden=false;
  const picture=byId('auto-picture');
  picture.disabled=!learning.vision;
  const menu=byId('rank-type'),groups=learning.groups;
  const count=g=>g.rows.reduce((s,r)=>s+r.rated,0);
  const selected=menu.value||groups.filter(g=>g.rows.length>1).sort((a,b)=>count(b)-count(a))[0].type;
  byId('rank-total').textContent=groups.reduce((s,g)=>s+count(g),0)+' 次评定';
  menu.replaceChildren(...groups.map(g=>new Option(g.title+' · '+count(g)+' 次评定',g.type)));
  menu.value=selected;
  const group=groups.find(g=>g.type===selected);
  const ready=group.rows.filter(r=>r.score!==null);
  const missing=['cost','ms'].filter(k=>ready.some(r=>r[k]===null)).map(k=>k==='cost'?'费用':'用时');
  byId('rank-tip').textContent=selected==='live2d'?'当前分层工具仅支持 Kimi，成绩单独保留。':
    ready.length<2?'至少两个可用型号各有 3 次评定才比较。现在沿用默认分工。':
    '新任务按本次要求筛选可用主办。'+(missing.length?'本组缺少'+missing.join('、')+'，暂不计入排名。':'');
  const pct=n=>n===null?'—':Math.round(n)+'%';
  byId('rank-list').replaceChildren(...group.rows.map(r=>{
    const row=make('div','rank-row');
    const head=make('div','rank-head');
    head.append(make('strong','',r.model),make('span','',r.status+(r.score===null?'':' · '+r.score+' 分')));
    row.append(head,make('div','hint','评定 '+r.rated+' / '+r.n+' 次 · 用户 '+r.human+' · 对照 '+r.trials),
      make('div','hint','质量 '+(r.quality===null?'—':Math.round(r.quality))+' · 一次通过 '+pct(r.first)+' · 稳定 '+pct(r.stability)),
      make('div','hint','平均费用 '+(r.cost===null?'—':'¥'+r.cost.toFixed(4))+' · 用时 '+(r.ms===null?'—':(r.ms/1000).toFixed(1)+' 秒')));
    return row;
  }));
}
function renderFeedback(job){
  const box=byId('feedback');
  const canVote=learning?.rateable.includes(job.id);
  box.hidden=!canVote&&!job.recommendation&&!job.comparison;
  box.replaceChildren();
  if(box.hidden)return;
  if(job.recommendation)box.append(make('p','hint',job.recommendation.reason));
  if(job.comparison){
    const verdict=r=>r?.invalidDraft||r?.unmatched||r?.inspected?.items?.some(i=>!i.pass)||r?.items?.some(i=>i.verdict==='REVISE')?'有缺陷':
      !r?.items?.length||r.items.some(i=>i.verdict==='UNCERTAIN')?'未确认':'通过';
    box.append(make('p','hint','首稿对照 · 主办 '+verdict(job.delivery?.rounds?.[0])+' · '+providerName(job.trial)+' '+verdict(job.comparison)+'。详见执行过程。'));
    if(job.comparison.error)box.append(make('p','hint',job.comparison.error));
  }
  if(!canVote)return;
  const type=learning.groups.find(g=>g.type===(job.taskType||job.skill));
  box.append(make('h2','', '这次主办的结果怎么样？'),make('p','hint','评价会更新'+(type?.title||'同类任务')+'排名。同一任务只计一次，随时可改。'));
  const actions=make('div','feedback-actions');
  for(const [id,title] of [['adopt','直接采用'],['edit','需修改'],['reject','未采用'],['','撤销评价']]){
    if(!id&&!job.feedback)continue;
    const b=make('button','secondary',title);
    b.type='button';
    if(id)b.setAttribute('aria-pressed',String(job.feedback===id));
    b.onclick=async()=>{
      for(const button of actions.children)button.disabled=true;
      try{
        await api('/api/jobs/'+job.id+'/feedback',{feedback:id});
        await loadState();toast(id?'评价已更新，下次预览生效。':'已恢复自动评价。');
      }catch(e){toast(e.message)}
      finally{for(const button of actions.children)button.disabled=false}
    };
    actions.append(b);
  }
  box.append(actions);
}
