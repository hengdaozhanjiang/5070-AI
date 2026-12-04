/* ==========================================================================
   橙芯绘话 - front end
   Talks to the local llama.cpp servers through the hub proxy (/v1/*), keeps
   conversations in the hub's data folder, and polls /api/state for model health.
   ========================================================================== */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ------------------------------------------------------------------ state */
const STORAGE_KEY = 'strata-chat-v1';
const THEME_KEY = 'strata-chat-theme';

// Conversations deleted in this window. The hub unions its chat list by id, so
// deletions need an explicit tombstone or a merge would resurrect them.
const deletedIds = new Set();

const state = {
  models: [],           // from /api/state
  sd: null,             // Stable Diffusion status from /api/state
  tts: null,            // IndexTTS status from /api/state
  chat: null,           // active conversation object
  chats: [],            // all conversations, newest first
  streaming: null,      // { controller, msg }
  settings: loadSettings(),
  theme: localStorage.getItem(THEME_KEY) || 'dark',
  attached: [],         // [{ name, dataUrl, mime }]
  comfy: null,          // Qwen-Image / ComfyUI status from /api/state
  drawBackend: 'sd',    // which service the drawing panel currently drives
  drawFamily: 'sd15',   // sd15 / sdxl, drives the size hints in the panel
  qwenPresets: [],      // size -> recommended steps/cfg, from the hub
  manualSteps: false,   // user typed a step count - do not auto-change it
  manualCfg: false,     // user typed a cfg - do not auto-change it
};

function loadSettings() {
  const base = {
    temperature: 0.7,
    maxTokens: 3072,
    topP: 0.95,
    system: '',
    reasoning: false,
    stream: true,
    // auto-continue: when a reply stops at the output limit, ask the model to
    // carry on instead of making the user type "继续" by hand
    autoContinue: true,
    continueRounds: 3,
    // routing: only one model fits in VRAM, so a switch costs a reload. Ask
    // before switching instead of silently spending 20-60 s on it.
    autoRoute: true,
    routeAsk: true,
    // drawing panel draft: kept so a half-written prompt survives closing the
    // panel or restarting the app
    drawPrompt: '',
    drawNegative: 'lowres, bad anatomy, text, watermark, blurry',
    drawSize: '832x832',
    drawWidth: 832,
    drawHeight: 832,
    drawSteps: 26,
    drawCfg: 7,
    drawSeed: -1,
    ttsVoice: '',           // reference voice for speech synthesis
    ttsEngine: 'browser',   // "browser" (Web Speech, instant) or "local" (IndexTTS)
    browserVoice: '',       // chosen system voice name
    browserRate: 1,         // 0.5 - 2
    ttsText: '',            // draft text in the TTS panel
    ttsSavedAt: 0,          // when the preset was last saved by hand
  };
  try {
    return { ...base, ...(JSON.parse(localStorage.getItem('strata-chat-settings')) || {}) };
  } catch { return base; }
}

function saveSettings() {
  localStorage.setItem('strata-chat-settings', JSON.stringify(state.settings));
}

/* --------------------------------------------------------------- utilities */
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

// SD and TTS are not chat models, but their messages render like one.
const SD_PSEUDO = { id: 'sd', label: 'Stable Diffusion', short: 'SD', color: '#ffa83d', up: false, port: null, ctx: null };
const TTS_PSEUDO = { id: 'tts', label: '语音合成', short: 'TTS', color: '#8fd47a', up: false, port: null, ctx: null };
const QWEN_PSEUDO = { id: 'qwen', label: 'Qwen 图像', short: 'QI', color: '#c084fc', up: false, port: null, ctx: null };

/* True when the app itself drew pictures in this conversation.
   A picture the user uploaded is not a drawing thread, so only assistant
   messages produced by Stable Diffusion count. */
function isDrawThread(chat) {
  if (!chat) return false;
  return (chat.messages || []).some(m => m.role === 'assistant' && m.model === 'sd');
}

/* True when this conversation holds speech the app synthesised. */
function isSpeakThread(chat) {
  if (!chat) return false;
  return (chat.messages || []).some(m => m.role === 'assistant' && m.model === 'tts');
}

/* True when this conversation holds pictures Qwen-Image drew. */
function isQwenThread(chat) {
  if (!chat) return false;
  return (chat.messages || []).some(m => m.role === 'assistant' && m.model === 'qwen');
}

function modelOf(id) {
  if (id === 'sd') return SD_PSEUDO;
  if (id === 'tts') return TTS_PSEUDO;
  if (id === 'qwen') return QWEN_PSEUDO;
  const found = state.models.find(m => m.id === id);
  if (found) return found;
  // before the first /api/state answer we still know how the model is named
  return { id, label: id, short: id.toUpperCase(), color: '#ffa83d', up: false, port: null, ctx: null };
}

function fmtNum(n) {
  if (n == null || !isFinite(n)) return '—';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(Math.round(n));
}

function fmtCtx(n) {
  if (!n) return '—';
  return n >= 1024 ? Math.round(n / 1024) + 'K' : String(n);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(4px)';
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

/* --------------------------------------------------------------- markdown */
marked.setOptions({ gfm: true, breaks: true, headerIds: false, mangle: false });

function renderMarkdown(text) {
  const raw = marked.parse(text || '');
  const clean = DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  return clean;
}

/* decorate a rendered markdown container: code cards, links, images */
function decorate(container) {
  $$('pre > code', container).forEach(code => {
    const pre = code.parentElement;
    if (pre.closest('.code-card')) return;
    const lang = (code.className.match(/language-([\w+#-]+)/) || [, ''])[1] || 'code';
    const card = document.createElement('div');
    card.className = 'code-card';
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.innerHTML = `<span>${escapeHtml(lang)}</span><span class="grow"></span>`;
    const copy = document.createElement('button');
    copy.textContent = '复制';
    copy.onclick = async () => {
      copy.textContent = (await copyText(code.textContent)) ? '已复制' : '失败';
      setTimeout(() => { copy.textContent = '复制'; }, 1400);
    };
    bar.appendChild(copy);
    pre.replaceWith(card);
    card.append(bar, pre);
  });

  $$('a', container).forEach(a => {
    a.target = '_blank';
    a.rel = 'noreferrer noopener';
  });

  $$('img', container).forEach(img => {
    img.loading = 'lazy';
    img.onclick = () => openViewer(img.src);
  });
}

/* ------------------------------------------------------------------ views */
function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
}

/* Download a model's missing weights, with live progress in its card. */
async function startDownload(id, host) {
  const m = modelOf(id);
  toast(`开始下载 ${m.label} 的模型文件…`);
  const r = await fetch('/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: id }),
  }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  if (!r.ok) {
    toast(r.message || '下载启动失败', 'err');
    return;
  }
  toast(r.message || '下载已开始', 'ok');
  // the field is rebuilt on the next poll, so hand it to trackJob explicitly
  const stop = trackJob('download', host, '下载中', job => {
    if (job.state === 'done') {
      toast('模型下载完成', 'ok');
      pollState(true);
    } else if (job.state === 'error') {
      toast('下载失败：' + (job.error || '未知原因'), 'err');
    }
  });
  // stop watching if the card disappears
  setTimeout(() => { if (!document.body.contains(host)) stop(); }, 1000);
}

/* Version badge in the sidebar footer. The number comes from the hub, so it
   always matches the code actually running - not whatever the UI was cached at. */
function renderVersion(hub) {
  const el = $('#app-version');
  if (!el) return;
  const name = hub.name || '5070-AI';
  const ver = hub.version || '—';
  el.textContent = `v${ver}`;
  el.title = `${name} v${ver}\n点击查看详情`;
  el.onclick = () => showVersionInfo(hub);
}

function showVersionInfo(hub) {
  const name = hub.name || '5070-AI';
  const ver = hub.version || '—';
  const port = hub.port || '—';

  // Show what the running instance actually has, not just a version string.
  // The useful question when something looks wrong is "is this the build I
  // expect, and which services does it see?" - so answer that.
  const sd = state.sd || {};
  const comfy = state.comfy || {};
  const tts = state.tts || {};
  const up = [];
  if (sd.up) up.push(`SD${sd.model ? ' · ' + String(sd.model).split(' [')[0].replace(/\.(safetensors|ckpt)$/i, '') : ''}`);
  if (comfy.up) up.push(`Qwen${comfy.ready ? '' : '（缺模型）'}`);
  if (tts.up) up.push(`TTS · ${(tts.voices || []).length} 音色`);
  (state.models || []).filter(m => m.up).forEach(m => up.push(m.label));

  const rows = [
    ['版本', `v${ver}`],
    ['hub 端口', String(port)],
    ['正在运行', up.length ? up.join('、') : '没有服务在运行'],
    ['配置问题', (state.configProblems || []).length
      ? `${state.configProblems.length} 项（见侧栏顶部红条）` : '无'],
  ];

  const html = `
    <table class="kbd-table" style="width:100%">
      ${rows.map(([k, v]) => `<tr><td style="white-space:nowrap">${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('')}
    </table>
    <p style="margin:10px 0 0;font-size:12px;color:var(--text-dim);line-height:1.7">
      更新代码后如果界面看着不对，先按 <b>Ctrl+F5</b> 强制刷新一次。
    </p>`;

  if ($('#info-modal')) {
    $('#info-title').textContent = `${name} 版本信息`;
    $('#info-body').innerHTML = html;
    $('#info-modal').classList.add('open');
  } else {
    toast(`${name} v${ver}`);
  }
}
function renderConfigWarnings() {
  const box = $('#config-warn');
  if (!box) return;
  const list = state.configProblems || [];
  if (!list.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = `
    <div class="cw-head">
      <b>配置有 ${list.length} 处问题</b>
      <span class="hint">修好后再点启动</span>
    </div>
    <ul>${list.map(t => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`;
}

function renderModelList() {
  const box = $('#model-list');
  box.innerHTML = '';
  if (!state.models.length) {
    box.innerHTML = '<div class="hint" style="padding:6px 6px 10px">无法连接到 hub…</div>';
    return;
  }
  const active = state.chat ? state.chat.model : null;

  state.models.forEach(m => {
    const el = document.createElement('div');
    el.className = 'model';
    el.style.setProperty('--mcolor', m.color);
    el.setAttribute('aria-pressed', String(m.id === active));

    const dot = m.up ? 'up' : (m.loading ? 'loading' : 'down');
    const lacks = (m.missing || []).length > 0;
    const statusText = m.up ? `运行中 · :${m.port}`
      : (m.loading ? '加载中…' : (lacks ? `缺 ${m.missing.length} 个模型文件` : '未启动'));
    el.innerHTML = `
      <div class="glyph">${escapeHtml(m.short)}</div>
      <div class="info">
        <div class="name"><span class="dot ${dot}"></span>${escapeHtml(m.label)}</div>
        <div class="desc">${escapeHtml(m.blurb)}</div>
        <div class="meter ${m.loading ? 'on' : ''}"><i></i></div>
        <div class="desc" style="opacity:.75;margin-top:4px">${escapeHtml(statusText)}</div>
        <div class="dl-progress"></div>
      </div>
      <div class="actions">
        ${lacks && m.downloadable
          ? '<button data-act="download" title="下载缺失的模型文件">下载</button>'
          : (m.up
              ? `<button data-act="stop" class="danger" title="停止，释放显存">停止</button>
                 <button data-act="log" title="查看日志">日志</button>`
              : `<button data-act="start" title="启动该模型">启动</button>
                 <button data-act="log" title="查看日志">日志</button>`)}
        <button data-act="info" title="模型信息">详情</button>
      </div>`;

    el.addEventListener('click', ev => {
      const act = ev.target.closest('[data-act]');
      if (act) {
        ev.stopPropagation();
        const kind = act.dataset.act;
        if (kind === 'start') startModel(m.id);
        else if (kind === 'stop') stopModel(m.id);
        else if (kind === 'log') openLog(m.id);
        else if (kind === 'info') openInfo(m.id);
        else if (kind === 'download') startDownload(m.id, $('.dl-progress', el));
        return;
      }
      selectModel(m.id);
    });
    box.appendChild(el);
  });
}

/* SD drawing card in the sidebar */
function renderSdCard() {
  const box = $('#sd-card');
  if (!box) return;
  const sd = state.sd || {};
  // With SD uninstalled the card would be a dead "启动" button; hide it and its
  // section heading instead.
  const disabled = sd.enabled === false;
  const section = box.previousElementSibling;
  if (section && section.classList.contains('section-title')
      && /绘图/.test(section.textContent)) {
    section.hidden = disabled;
  }
  box.hidden = disabled;
  if (disabled) { box.innerHTML = ''; return; }
  box.innerHTML = '';
  const dot = sd.up ? 'up' : (sd.loading ? 'loading' : 'down');
  const status = sd.up
    ? (sd.model ? `就绪 · ${String(sd.model).replace(/\.(safetensors|ckpt)$/i, '')}` : '就绪 · :' + (sd.port || 7860))
    : (sd.loading ? '启动中…（首次可能 1-3 分钟）' : '未启动');
  const el = document.createElement('div');
  el.className = 'sd';
  el.innerHTML = `
    <div class="glyph">SD</div>
    <div class="info">
      <div class="name"><span class="dot ${dot}"></span>Stable Diffusion</div>
      <div class="desc">${escapeHtml(status)}</div>
    </div>
    <div class="actions">
      ${sd.up
        ? `<button data-act="stop" class="danger">停止</button>
           <button data-act="log">日志</button>`
        : `<button data-act="start">启动</button>
           <button data-act="log">日志</button>`}
      <button data-act="draw">画一张</button>
    </div>`;
  el.addEventListener('click', ev => {
    const act = ev.target.closest('[data-act]');
    if (!act) { openDraw(); return; }
    const kind = act.dataset.act;
    if (kind === 'start') startSd();
    else if (kind === 'stop') stopSd();
    else if (kind === 'log') openSdLog();
    else if (kind === 'draw') openDraw();
  });
  box.appendChild(el);
}

/* Qwen-Image card in the sidebar. Same shape as the SD and TTS cards. */
function renderComfyCard() {
  const box = $('#comfy-card');
  if (!box) return;
  const c = state.comfy || {};
  box.innerHTML = '';
  const dot = c.up ? 'up' : (c.loading ? 'loading' : 'down');
  let status;
  if (c.up) {
    const missing = (c.models || []).filter(m => !m.ok).length;
    status = c.ready
      ? `就绪 · Qwen-Image Turbo${c.vram_total ? ` · 显存 ${c.vram_free}/${c.vram_total}G` : ''}`
      : `缺 ${missing} 个模型文件`;
  } else {
    status = c.loading ? '启动中…（首次 10-20 秒）' : '未启动';
  }
  const el = document.createElement('div');
  el.className = 'sd';
  el.innerHTML = `
    <div class="glyph" style="background:linear-gradient(150deg,#c084fc,#6b21a8)">QI</div>
    <div class="info">
      <div class="name"><span class="dot ${dot}"></span>Qwen 图像</div>
      <div class="desc">${escapeHtml(status)}</div>
    </div>
    <div class="actions">
      ${c.up
        ? `<button data-act="stop" class="danger">停止</button>`
        : `<button data-act="start">启动</button>`}
      <button data-act="log">日志</button>
      <button data-act="draw"${c.ready ? '' : ' disabled'}>画一张</button>
    </div>`;
  el.addEventListener('click', ev => {
    const act = ev.target.closest('[data-act]');
    if (!act) return;
    const kind = act.dataset.act;
    if (kind === 'start') startComfy();
    else if (kind === 'stop') stopComfy();
    else if (kind === 'log') openComfyLog();
    else if (kind === 'draw') openQwen();
  });
  box.appendChild(el);
}

/* TTS status card in the sidebar */
function renderTtsCard() {
  const box = $('#tts-card');
  if (!box) return;
  const tts = state.tts || {};
  box.innerHTML = '';
  const dot = tts.up ? 'up' : (tts.loading ? 'loading' : 'down');
  const status = tts.up
    ? `就绪 · ${(tts.voices || []).length} 个音色`
    : (tts.loading ? '启动中…（首次 1-3 分钟）' : '未启动');
  const el = document.createElement('div');
  el.className = 'sd';
  el.innerHTML = `
    <div class="glyph" style="background:linear-gradient(150deg,#8fd47a,#2f7a24)">TTS</div>
    <div class="info">
      <div class="name"><span class="dot ${dot}"></span>IndexTTS 语音</div>
      <div class="desc">${escapeHtml(status)}</div>
    </div>
    <div class="actions">
      ${tts.up
        ? '<button data-act="stop" class="danger">停止</button>'
        : '<button data-act="start">启动</button>'}
      <button data-act="log">日志</button>
      <button data-act="speak">朗读</button>
    </div>`;
  el.addEventListener('click', ev => {
    const act = ev.target.closest('[data-act]');
    if (!act) { openTts(); return; }
    const kind = act.dataset.act;
    if (kind === 'start') startTts();
    else if (kind === 'stop') stopTts();
    else if (kind === 'log') openTtsLog();
    else if (kind === 'speak') openTts();
  });
  box.appendChild(el);
}

/* ---------------------------------------------------------------- progress
   Both long jobs (SD rendering, TTS synthesis) report a real percentage. This
   renders a slim bar plus a label into whatever element is passed in. */
/* 输入框上方的全局出图进度。

   画一张面板里的进度条挂在 #draw-progress 上，面板一关就看不见了，
   但生成还在跑。这个监听独立于面板，把同一个 job 画到输入框上方，
   面板关掉也照样能看到进度和已用时间。 */
function watchGlobalProgress(kind) {
  const host = $('#gen-progress');
  if (!host) return () => {};
  let stopped = false;
  const t0 = Date.now();
  const stop = () => {
    stopped = true;
    host.hidden = true;
    host.innerHTML = '';
  };
  const tick = async () => {
    if (stopped) return;
    let job = {};
    try {
      const data = await fetch('/api/progress', { cache: 'no-store' }).then(r => r.json());
      job = data[kind] || {};
    } catch {
      setTimeout(tick, 1000);
      return;
    }
    if (job.state === 'running') {
      // 面板开着时它自己那条进度条就够用，这里不重复显示；
      // 一旦把面板关掉，就接手显示在输入框上方。
      const modal = $('#draw-modal');
      const modalOpen = modal && modal.classList.contains('open');
      if (modalOpen) {
        host.hidden = true;
      } else {
        host.hidden = false;
        progressBar(host, job, '生成中');
      }
      setTimeout(tick, 500);
      return;
    }
    // 任务还没开始：给 8 秒宽限；已经结束就收起
    if (Date.now() - t0 < 8000) {
      setTimeout(tick, 400);
      return;
    }
    stop();
  };
  tick();
  return stop;
}

function progressBar(el, job, fallbackText) {
  if (!el) return;
  const st = (job && job.state) || 'idle';
  if (st !== 'running') {
    if (el._timers) { clearInterval(el._timers); el._timers = null; }
    return;
  }
  const pct = Math.max(0, Math.min(100, Math.round((job.progress || 0) * 100)));
  const secs = job.started ? Math.round(Date.now() / 1000 - job.started) : 0;
  el.innerHTML = `
    <div class="pbar"><i style="width:${pct}%"></i></div>
    <div class="pbar-foot">
      <span>${escapeHtml(job.label || fallbackText || '处理中')}</span>
      <span>${pct}%${secs > 2 ? ` · ${secs}s` : ''}</span>
    </div>`;
}

/* Poll /api/progress while a job runs, updating one target element.
   The first poll usually lands before the hub has started the job, so an idle
   state is tolerated for a grace period instead of ending the watch at once. */
function trackJob(kind, el, fallbackText, onDone) {
  let stopped = false;
  const t0 = Date.now();
  const tick = async () => {
    if (stopped) return;
    try {
      const r = await fetch('/api/progress', { cache: 'no-store' });
      const data = await r.json();
      const job = data[kind] || {};
      if (job.state === 'running') {
        progressBar(el, job, fallbackText);
        setTimeout(tick, 500);
        return;
      }
      // not running yet (or already over): keep waiting briefly for it to start
      if (Date.now() - t0 < 8000) {
        setTimeout(tick, 400);
        return;
      }
      stopped = true;
      if (el) el.innerHTML = '';
      if (onDone) onDone(job);
    } catch {
      setTimeout(tick, 1000);
    }
  };
  tick();
  return () => {
    stopped = true;
    if (el) el.innerHTML = '';
  };
}

/* Summary line inside the collapsed group header: which service is up, so the
   sidebar stays informative without expanding. */
function renderServicesSummary() {
  const el = $('#services-summary');
  if (!el) return;
  const bits = [];
  const up = (state.models || []).filter(m => m.up);
  up.forEach(m => bits.push(`<span class="on">${escapeHtml(m.short)}</span>`));
  if (state.sd && state.sd.up) bits.push('<span class="on">SD</span>');
  else if (state.sd && state.sd.loading) bits.push('SD 启动中');
  if (state.tts && state.tts.up) bits.push('<span class="on">TTS</span>');
  else if (state.tts && state.tts.loading) bits.push('TTS 启动中');
  if (state.comfy && state.comfy.up) bits.push('<span class="on">QI</span>');
  else if (state.comfy && state.comfy.loading) bits.push('QI 启动中');
  if (!bits.length) {
    el.textContent = '未启动';
    return;
  }
  // a single service can run at a time; name it plainly when only one is up
  el.innerHTML = bits.join(' · ');
}

/* Expand/collapse the model+services group, remembering the choice. */
function setServicesOpen(open) {
  const head = $('#toggle-services');
  const body = $('#services-body');
  if (!head || !body) return;
  head.setAttribute('aria-expanded', String(open));
  body.hidden = !open;
  state.servicesOpen = open;
  try { localStorage.setItem('strata-services-open', open ? '1' : '0'); } catch { /* ignore */ }
}

function renderConvList() {
  const box = $('#conv-list');
  box.innerHTML = '';
  if (!state.chats.length) {
    box.innerHTML = '<div class="hint" style="padding:4px 8px 10px">还没有会话</div>';
    return;
  }
  state.chats.forEach(c => {
    // Label by what the conversation actually contains (generated pictures or
    // speech), so the sidebar never claims "9B" for a drawing or speech thread.
    const m = isSpeakThread(c) ? TTS_PSEUDO
      : (isQwenThread(c) ? QWEN_PSEUDO
        : (isDrawThread(c) ? SD_PSEUDO : modelOf(c.model)));
    const row = document.createElement('div');
    row.className = 'conv';
    row.setAttribute('aria-current', String(state.chat && c.id === state.chat.id));
    row.innerHTML = `<span class="tag" style="--mcolor:${m.color}">${escapeHtml(m.short)}</span>
                     <span class="title">${escapeHtml(c.title || '新对话')}</span>
                     <button class="del" title="删除">×</button>`;
    row.onclick = ev => {
      if (ev.target.closest('.del')) {
        ev.stopPropagation();
        deleteChat(c.id);
        return;
      }
      openChat(c.id);
    };
    box.appendChild(row);
  });
}

function renderChips() {
  const m = state.chat ? modelOf(state.chat.model) : null;
  const sdOn = sdReady();
  const qwenOn = comfyReady();
  const ttsOn = ttsReady();
  // A conversation keeps its kind even after the service stops, so the header
  // and hint explain why the button will not draw right now.
  const picChat = isDrawThread(state.chat);
  const qwenChat = isQwenThread(state.chat);
  const speakThread = isSpeakThread(state.chat);
  const drawThread = sdOn || qwenOn || picChat || qwenChat;

  const countImages = model => (state.chat ? state.chat.messages : [])
    .filter(x => x.role === 'assistant' && x.model === model)
    .reduce((n, x) => n + (x.images || []).length, 0);

  if (ttsOn) {
    $('#chip-model').textContent = '语音合成';
    $('#chip-ctx').textContent = `${(state.tts.voices || []).length} 个音色`;
  } else if (qwenOn) {
    $('#chip-model').textContent = 'Qwen 绘图';
    $('#chip-ctx').textContent = 'Qwen-Image Turbo';
  } else if (speakThread) {
    $('#chip-model').textContent = '语音 · 已停';
    const spokenCount = (state.chat ? state.chat.messages : [])
      .filter(x => x.role === 'assistant' && x.model === 'tts').length;
    $('#chip-ctx').textContent = `${spokenCount} 段语音`;
  } else if (qwenChat) {
    $('#chip-model').textContent = 'Qwen 绘图 · 已停';
    $('#chip-ctx').textContent = `${countImages('qwen')} 张生成图`;
  } else {
    $('#chip-model').textContent = m ? (m.port ? `${m.short} · :${m.port}` : m.short) : '—';
    $('#chip-ctx').textContent = m ? `ctx ${fmtCtx(m.n_ctx || m.ctx)}` : 'ctx —';
  }

  const used = state.chat ? state.chat.messages.reduce((a, x) => a + (x.tokens || 0), 0) : 0;
  $('#chip-use').textContent = ttsOn
    ? '本地合成'
    : (drawThread ? ((sdOn || qwenOn) ? '本地绘图' : '绘图记录') : `${fmtNum(used)} tok`);

  document.documentElement.style.setProperty('--mcolor',
    ttsOn ? '#8fd47a'
      : (qwenOn || qwenChat ? '#c084fc'
        : (drawThread ? '#ffa83d' : (m ? m.color : '#ffa83d'))));

  if (ttsOn || sdOn || qwenOn) {
    $('#hint').textContent = '';
  } else if (speakThread) {
    $('#hint').textContent = '这是语音对话 · 想再合成请先启动语音服务';
  } else if (qwenChat) {
    $('#hint').textContent = '这是 Qwen 绘图对话 · 想再画请先启动 Qwen 图像';
  } else if (picChat) {
    $('#hint').textContent = '这是绘图对话 · 想再画请先启动 Qwen 图像';
  } else {
    $('#hint').textContent = m
      ? (m.up ? `${m.label} 就绪 · 支持图片` : `${m.label} 未启动，先点左侧“启动”`)
      : '9B 快答 · 35B 深思';
  }

  const input = $('#input');
  if (input) {
    if (ttsOn) input.placeholder = '输入要朗读的文字，回车合成';
    else if (qwenOn) input.placeholder = '描述你想要的画面，回车出图（中文直接可用）';
    else if (sdOn) input.placeholder = '描述画面，回车出图';
    else if (qwenChat) input.placeholder = 'Qwen 已停止，启动后可继续画；也可直接给模型发消息';
    else if (picChat) input.placeholder = '绘图服务已停止，启动 Qwen 图像后可继续画；也可直接给模型发消息';
    else input.placeholder = '给本地模型发消息…  （Enter 发送，Shift+Enter 换行，可粘贴或拖入图片）';
  }

  $('#chat-title').textContent = state.chat ? (state.chat.title || '新对话') : '新对话';
  const btn = $('#send');
  // the send button follows the conversation colour, so a Qwen thread reads
  // purple and an SD thread orange
  btn.style.setProperty('--mcolor',
    ttsOn ? '#8fd47a' : (qwenOn || qwenChat ? '#c084fc' : (m ? m.color : '#ffa83d')));
  renderContinueChip();
}

const SUGGESTIONS = [
  { t: '跟我聊聊今天', d: '随便起个头，看看模型的性格和语感' },
  { t: '把这段话改得更自然', d: '贴一段文字，让 9B 重新组织措辞' },
  { t: '解释一遍这个报错', d: '贴日志或代码，35B 慢慢分析' },
  { t: '这张图里有什么？', d: '拖一张图进来，两个模型都能看图' },
];

/* Starter panel shown in a fresh conversation while SD is running. */
const DRAW_IDEAS = [
  { t: '雨夜街头', d: '霓虹灯倒影，电影感', prompt: '雨夜的东京街头，霓虹灯倒影，电影感' },
  { t: '写实人像', d: '柔和光线，皮肤质感', prompt: '写实人像，柔和自然光，皮肤质感细腻，浅景深' },
  { t: '风景大片', d: '雪山日出，体积光', prompt: '雪山日出，粉紫色天空，体积光，广角' },
  { t: '二次元', d: '动漫风格，角色立绘', prompt: '动漫风格少女立绘，赛博朋克风格，霓虹灯背景' },
];

function buildDrawHero() {
  const sd = state.sd || {};
  const model = String(sd.model || '').split(' [')[0].replace(/\.(safetensors|ckpt)$/i, '');
  const hero = document.createElement('div');
  hero.className = 'hero draw-hero';
  hero.innerHTML = `
    <div class="draw-badge">SD</div>
    <h2>画点什么</h2>
    <p>直接写画面描述，回车出图${model ? ` · 当前模型 <b>${escapeHtml(model)}</b>` : ''}</p>
    <div class="suggest draw-ideas">
      ${DRAW_IDEAS.map((s, i) => `<button data-i="${i}"><b>${escapeHtml(s.t)}</b>${escapeHtml(s.d)}</button>`).join('')}
    </div>
    <div class="draw-hero-foot">
      <button id="hero-open-draw" class="mini-btn">打开绘图面板（改模型 / 尺寸 / 步数）</button>
    </div>`;
  $$('.draw-ideas button', hero).forEach(b => {
    b.onclick = () => {
      const idea = DRAW_IDEAS[+b.dataset.i];
      $('#input').value = idea.prompt;
      autoGrow();
      $('#input').focus();
    };
  });
  const openBtn = $('#hero-open-draw', hero);
  if (openBtn) openBtn.onclick = () => openDraw();
  return hero;
}

/* Starter panel shown in a fresh conversation while Qwen-Image runs. */
const QWEN_IDEAS = [
  { t: '中文直接出图', d: '不用先翻成英文', prompt: '一只橘猫趴在窗台上晒太阳，背景是模糊的城市' },
  { t: '带文字的海报', d: 'Qwen 的文字渲染比较准', prompt: '一张极简风格的咖啡海报，标题写“早安”，暖黄色调' },
  { t: '产品概念图', d: '干净背景，适合做展示', prompt: '一款白色无线耳机悬浮在浅灰色背景上，柔和棚拍光' },
  { t: '国风插画', d: '水墨质感', prompt: '远山云雾，一叶小舟，水墨画风格，留白构图' },
];

function buildQwenHero() {
  const c = state.comfy || {};
  const gpu = c.vram_total ? ` · 显存 ${c.vram_free}/${c.vram_total}G` : '';
  const hero = document.createElement('div');
  hero.className = 'hero draw-hero qwen-hero';
  hero.innerHTML = `
    <div class="draw-badge" style="background:linear-gradient(150deg,#c084fc,#6b21a8);color:#fff">QI</div>
    <h2>描述你想要的画面</h2>
    <p>直接写中文，回车出图${gpu}${' · '}Qwen-Image 2.1 Turbo</p>
    <div class="suggest draw-ideas">
      ${QWEN_IDEAS.map((s, i) => `<button data-i="${i}"><b>${escapeHtml(s.t)}</b>${escapeHtml(s.d)}</button>`).join('')}
    </div>
    <div class="draw-hero-foot">
      <button id="hero-open-qwen" class="mini-btn">打开绘图面板（改尺寸 / 步数）</button>
    </div>`;
  $$('.draw-ideas button', hero).forEach(b => {
    b.onclick = () => {
      const idea = QWEN_IDEAS[+b.dataset.i];
      $('#input').value = idea.prompt;
      autoGrow();
      $('#input').focus();
    };
  });
  const openBtn = $('#hero-open-qwen', hero);
  if (openBtn) openBtn.onclick = () => openQwen();
  return hero;
}

/* Starter panel shown in a fresh conversation while speech synthesis runs. */
const SPEAK_IDEAS = [
  { t: '读一段新闻', d: '干净叙述，适合播报', prompt: '今天的天气预报：全国大部分地区晴到多云，气温回升，适合外出。' },
  { t: '讲个睡前故事', d: '语速放慢，温柔一点', prompt: '从前有一只小狐狸，它最喜欢在月光下数星星。一天晚上，它发现有一颗星星不见了……' },
  { t: '念一段旁白', d: '纪录片腔调', prompt: '在这片古老的森林里，每一棵树都记得一百年前的那场雨。' },
  { t: '测试我的音色', d: '用参考音频说话', prompt: '你好，这是用我自己的声音合成的语音，听起来怎么样？' },
];

function buildSpeakHero() {
  const tts = state.tts || {};
  const voices = tts.voices || [];
  const cur = state.settings.ttsVoice || tts.defaultVoice || (voices[0] && voices[0].name) || '';
  const hero = document.createElement('div');
  hero.className = 'hero draw-hero speak-hero';
  hero.innerHTML = `
    <div class="draw-badge" style="background:linear-gradient(150deg,#b9f0a0,#3f9a2e);color:#0d1f08">TTS</div>
    <h2>说点什么</h2>
    <p>输入文字，回车合成语音${cur ? ` · 当前音色 <b>${escapeHtml(cur.replace(/\.(wav|mp3)$/i, ''))}</b>` : ''}</p>
    <div class="suggest draw-ideas">
      ${SPEAK_IDEAS.map((s, i) => `<button data-i="${i}"><b>${escapeHtml(s.t)}</b>${escapeHtml(s.d)}</button>`).join('')}
    </div>
    <div class="draw-hero-foot">
      <button id="hero-open-tts" class="mini-btn">打开语音面板（换音色 / 保存预设）</button>
    </div>`;
  $$('.draw-ideas button', hero).forEach(b => {
    b.onclick = () => {
      const idea = SPEAK_IDEAS[+b.dataset.i];
      $('#input').value = idea.prompt;
      autoGrow();
      $('#input').focus();
    };
  });
  const openBtn = $('#hero-open-tts', hero);
  if (openBtn) openBtn.onclick = () => openTts();
  return hero;
}

function renderThread() {
  const inner = $('#thread-inner');
  inner.innerHTML = '';
  const chat = state.chat;

  if (!chat || !chat.messages.length) {
    // With a drawing backend running the chat box IS the prompt box, so a
    // brand-new conversation opens as a drawing panel, not a chat welcome.
    // Qwen is checked first: it and SD never run together, but the order makes
    // the intent obvious.
    if (comfyReady()) {
      inner.appendChild(buildQwenHero());
      return;
    }
    if (sdReady()) {
      inner.appendChild(buildDrawHero());
      return;
    }
    // Same idea for speech synthesis: typing means "read this out loud".
    if (ttsReady()) {
      inner.appendChild(buildSpeakHero());
      return;
    }
    const m = chat ? modelOf(chat.model) : null;
    const hero = document.createElement('div');
    hero.className = 'hero';
    hero.innerHTML = `
      <img src="logo.png?v=2" alt="">
      <h2>${m ? escapeHtml(m.label) : '本地模型'}</h2>
      <p>${m ? escapeHtml(m.up ? '已就绪，直接开聊。' : '还没启动，点左侧卡片上的“启动”按钮。') : ''}</p>
      <div class="suggest">
        ${SUGGESTIONS.map((s, i) => `<button data-i="${i}"><b>${escapeHtml(s.t)}</b>${escapeHtml(s.d)}</button>`).join('')}
      </div>`;
    inner.appendChild(hero);
    $$('.suggest button', hero).forEach(b => {
      b.onclick = () => {
        $('#input').value = SUGGESTIONS[+b.dataset.i].t;
        autoGrow();
        $('#input').focus();
      };
    });
    return;
  }

  chat.messages.forEach((msg, idx) => inner.appendChild(buildMessage(msg, idx)));
  scrollToBottom(true);
}

function buildMessage(msg, idx) {
  const m = modelOf(msg.model || (state.chat && state.chat.model));
  const el = document.createElement('div');
  el.className = 'msg ' + msg.role;
  el.dataset.idx = String(idx);
  el.style.setProperty('--mcolor', m.color);

  const avatar = msg.role === 'user' ? '我' : m.short;
  const who = msg.role === 'user' ? '你' : m.label;
  const time = msg.ts ? new Date(msg.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';

  const images = (msg.images || []).length
    ? `<div class="thumbs">${msg.images.map(im =>
        `<img src="${im.dataUrl}" alt="${escapeHtml(im.name || '')}" data-full="${im.dataUrl}">`).join('')}</div>`
    : '';

  el.innerHTML = `
    <div class="avatar">${escapeHtml(avatar)}</div>
    <div class="body">
      <div class="who"><b>${escapeHtml(who)}</b><span class="time">${time}</span></div>
      ${msg.role === 'assistant' && msg.reasoning
        ? `<details class="reasoning"><summary class="hint" style="cursor:pointer;margin-bottom:6px">思考过程</summary>
             <div class="bubble md reasoning-body"></div></details>` : ''}
      <div class="bubble ${msg.role === 'user' ? '' : 'md'}">
        ${images}
        <div class="text"></div>
      </div>
      <div class="msg-foot"></div>
    </div>`;

  const textBox = $('.text', el);
  if (msg.model === 'tts' && msg.audio) {
    // a spoken reply: show the player plus the text it read out
    textBox.innerHTML = `
      <audio controls preload="none" src="${escapeHtml(msg.audio)}" style="width:100%;max-width:420px"></audio>
      <div style="font-size:12px;color:var(--text-faint);margin-top:6px">
        朗读：${escapeHtml(msg.spoken || '')}
      </div>`;
  } else if (msg.role === 'user') {
    textBox.textContent = msg.content || '';
  } else {
    textBox.innerHTML = renderMarkdown(msg.content || '');
    decorate(textBox);
    if (msg.reasoning) {
      const rb = $('.reasoning-body', el);
      rb.innerHTML = renderMarkdown(msg.reasoning);
    }
  }

  $$('.thumbs img', el).forEach(img => {
    img.onclick = () => openViewer(img.dataset.full);
  });

  const foot = $('.msg-foot', el);
  if (msg.model === 'tts' && msg.audio) {
    // spoken reply: a copy button for the text it read, nothing else
    const spoken = msg.spoken || '';
    if (spoken) {
      const copy = document.createElement('button');
      copy.textContent = '复制文字';
      copy.onclick = async () => {
        copy.textContent = (await copyText(spoken)) ? '已复制' : '失败';
        setTimeout(() => { copy.textContent = '复制文字'; }, 1400);
      };
      foot.appendChild(copy);
    }
  } else if (msg.role === 'assistant') {
    const bits = [];
    if (msg.tokens) bits.push(`${fmtNum(msg.tokens)} tok`);
    if (msg.tps) bits.push(`${msg.tps.toFixed(1)} tok/s`);
    if (msg.ms) bits.push(`${(msg.ms / 1000).toFixed(1)}s`);
    if (msg.rounds > 1) bits.push(`共 ${msg.rounds} 段`);
    if (msg.truncated) bits.push('达到上限');
    if (msg.model) bits.push(modelOf(msg.model).short);
    foot.innerHTML = `<span>${bits.join(' · ')}</span>`;
    // generated pictures get a save button, both in fresh and reloaded chats
    const pics = (msg.images || []).map(im => im.dataUrl).filter(Boolean);
    if (pics.length) {
      const save = document.createElement('button');
      save.textContent = '保存图片';
      save.onclick = async () => {
        save.disabled = true;
        save.textContent = '保存中…';
        let saved = 0;
        for (let i = 0; i < pics.length; i++) {
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          const r = await fetch('/api/sd/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: `strata-${stamp}${pics.length > 1 ? '-' + (i + 1) : ''}.png`,
              dataUrl: pics[i],
            }),
          }).then(x => x.json()).catch(() => ({ ok: false }));
          if (r.ok) saved++;
        }
        save.textContent = saved ? `已保存 ${saved} 张` : '保存失败';
        if (saved) toast(`已保存 ${saved} 张到 outputs 目录`, 'ok');
        setTimeout(() => { save.disabled = false; save.textContent = '保存图片'; }, 2200);
      };
      foot.appendChild(save);
    }
    if (msg.content) {
      const copy = document.createElement('button');
      copy.textContent = '复制';
      copy.onclick = async () => {
        copy.textContent = (await copyText(msg.content)) ? '已复制' : '失败';
        setTimeout(() => { copy.textContent = '复制'; }, 1400);
      };
      foot.appendChild(copy);
      // speak this reply with the local TTS
      const say = document.createElement('button');
      say.textContent = '朗读';
      say.onclick = () => speakText(msg.content, say);
      foot.appendChild(say);
      const regen = document.createElement('button');
      regen.textContent = '重新生成';
      regen.onclick = () => regenerate(idx);
      foot.appendChild(regen);
    }
  } else if (msg.content) {
    // user messages get a copy button too, so both sides are copyable
    const copy = document.createElement('button');
    copy.textContent = '复制';
    copy.onclick = async () => {
      copy.textContent = (await copyText(msg.content)) ? '已复制' : '失败';
      setTimeout(() => { copy.textContent = '复制'; }, 1400);
    };
    foot.appendChild(copy);
  }
  return el;
}

function scrollToBottom(force = false) {
  const t = $('#thread');
  const near = t.scrollHeight - t.scrollTop - t.clientHeight < 140;
  if (force || near) t.scrollTop = t.scrollHeight;
}

/* -------------------------------------------------------------- chat logic */
const PREFERRED_MODEL = '9b';   // everyday default: fast to load, fast to answer

/* The model a brand-new conversation should use: 9B when it exists, else the
   first one the hub reports. */
function defaultModelId() {
  if (state.models.some(m => m.id === PREFERRED_MODEL)) return PREFERRED_MODEL;
  return (state.models[0] && state.models[0].id) || PREFERRED_MODEL;
}

function newChat(modelId) {
  // No chat model can be loaded while TTS or ComfyUI holds the GPU, so a new
  // conversation belongs to whichever service is running. Tagging it correctly
  // keeps the sidebar honest and avoids a pointless model swap later.
  // SD 后端已移除，所以不再有 'sd' 模型标签；绘图统一走 qwen/comfy。
  const auto = ttsReady() ? 'tts'
    : (comfyReady() ? 'qwen' : defaultModelId());
  const model = modelId || auto;
  const chat = {
    id: uid(),
    title: '新对话',
    model,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  };
  state.chats.unshift(chat);
  state.chat = chat;
  state.drawBackend = '';   // 新对话不属于绘图模式，清除残留的后端标记
  persist();
  // A fresh conversation in a drawing mode must not inherit whatever cfg the
  // last SD-style session left in the controls; reset to the drawing backend's
  // own defaults.
  if (model === 'qwen') {
    const d = qwenDefaults();
    applyFamilyDefaults({ family: 'sdxl',
      defaults: { width: d.width, height: d.height, steps: d.steps, cfg: d.cfg } });
    // a new conversation starts from the preset, not from a hand-tuned value
    state.manualSteps = false;
    state.manualCfg = false;
    applyQwenDefaults(undefined, false);
  }
  renderAll();
  $('#input').focus();
  return chat;
}

function openChat(id) {
  const c = state.chats.find(x => x.id === id);
  if (!c) return;
  if (state.streaming) stopStream();
  state.chat = c;
  state.drawBackend = '';   // 切换会话不属于绘图模式，清除残留后端标记
  renderAll();
}

function deleteChat(id) {
  const i = state.chats.findIndex(c => c.id === id);
  if (i < 0) return;
  state.chats.splice(i, 1);
  deletedIds.add(id);
  if (state.chat && state.chat.id === id) {
    state.chat = state.chats[0] || null;
  }
  persist();
  renderAll();
}

/* ------------------------------------------------------------------------
   Drawing from the chat box
   "画一张/画个/帮我画/生成图片/画图" at the start of a message means: give the
   rest of the sentence to Stable Diffusion instead of the language model.
   ------------------------------------------------------------------------ */
const DRAW_VERB = /^(?:请|帮我|麻烦)?\s*(?:画|绘制|生成)(?:一)?(?:张|幅|个|下)?\s*(?:图|图片|画|照片)?[\s:：,，-]*/;

function parseDrawRequest(text) {
  const body = (text || '').trim();
  if (!body) return null;
  if (!/^(?:请|帮我|麻烦)?\s*(?:画|绘制|生成图)/.test(body)) return null;
  const m = body.match(DRAW_VERB);
  const prompt = m && m[0].length < body.length ? body.slice(m[0].length).trim() : '';
  // a bare "画一张" with nothing after it is not enough to work with
  if (prompt.length < 2) return null;
  return { prompt };
}

/* Render one SD picture as an assistant message inside the conversation. */
/* Build the chat message element for an SD result once it is available.
   `regen` is an optional callback for the "再来一张" button. */
function appendSdResult(chat, prompt, result, elapsedMs, regen, backend = 'sd') {
  // Qwen messages carry model "qwen" so the conversation is tagged with the
  // right label, and the bubble reuses the same layout as an SD drawing.
  const isQwen = backend === 'qwen';
  const who = isQwen ? 'Qwen 图像' : '绘图';
  const short = isQwen ? 'QI' : '图';
  const colour = isQwen ? '#c084fc' : '#ffa83d';
  const msg = {
    role: 'assistant', content: '', model: isQwen ? 'qwen' : 'sd',
    ts: Date.now(), images: [], ms: Math.round(elapsedMs),
  };
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.style.setProperty('--mcolor', colour);
  el.innerHTML = `
    <div class="avatar">${short}</div>
    <div class="body">
      <div class="who"><b>${who}</b><span class="time">刚刚</span></div>
      <div class="bubble md"><div class="text"></div></div>
      <div class="msg-foot"></div>
    </div>`;

  const images = result.images || [];
  msg.images = images.map(src => ({ dataUrl: src, name: isQwen ? 'qwen.png' : 'sd.png' }));
  const secs = (elapsedMs / 1000).toFixed(1);
  const textBox = $('.text', el);
  const usedPrompt = result.translated_prompt || result.prompt || prompt;
  textBox.innerHTML = `
    <div class="thumbs">${images.map(src =>
      `<img src="${src}" alt="" data-full="${src}">`).join('')}</div>
    <div style="font-size:12px;color:var(--text-faint);margin-top:2px">
      ${escapeHtml(prompt)}${result.seed != null ? ` · seed ${result.seed}` : ''}
      ${usedPrompt && usedPrompt !== prompt
        ? `\n<span style="opacity:.7">→ ${escapeHtml(usedPrompt.replace(/, detailed skin texture.*$/, ''))}</span>`
        : ''}
    </div>`;
  $$('.thumbs img', el).forEach(img => { img.onclick = () => openViewer(img.dataset.full); });

  const foot = $('.msg-foot', el);
  foot.innerHTML = `<span>${secs}s · ${images.length} 张</span>`;
  if (images.length) {
    const save = document.createElement('button');
    save.textContent = '保存图片';
    save.onclick = async () => {
      save.disabled = true;
      save.textContent = '保存中…';
      let saved = 0;
      for (let i = 0; i < images.length; i++) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const r = await fetch('/api/sd/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `strata-${stamp}${images.length > 1 ? '-' + (i + 1) : ''}.png`,
            dataUrl: images[i],
          }),
        }).then(x => x.json()).catch(() => ({ ok: false }));
        if (r.ok) saved++;
      }
      save.textContent = saved ? `已保存 ${saved} 张` : '保存失败';
      if (saved) toast(`已保存 ${saved} 张到 outputs 目录`, 'ok');
      setTimeout(() => { save.disabled = false; save.textContent = '保存图片'; }, 2200);
    };
    foot.appendChild(save);
  }
  const copy = document.createElement('button');
  copy.textContent = '复制提示词';
  copy.onclick = async () => {
    copy.textContent = (await copyText(prompt)) ? '已复制' : '失败';
    setTimeout(() => { copy.textContent = '复制提示词'; }, 1400);
  };
  foot.appendChild(copy);
  if (regen) {
    const again = document.createElement('button');
    again.textContent = '再来一张';
    again.onclick = regen;
    foot.appendChild(again);
  }

  const hero = $('.hero', $('#thread-inner'));
  if (hero) hero.remove();
  $('#thread-inner').appendChild(el);

  chat.messages.push(msg);
  chat.updatedAt = Date.now();
  persist();
  renderConvList();
  renderChips();
  scrollToBottom(true);
  return el;
}

/* Show a "could not draw" message in the chat, with a start button. */
function appendSdError(el, message) {
  const textBox = $('.text', el);
  if (textBox) {
    textBox.innerHTML = '';
    const bubble = textBox.closest('.bubble');
    if (bubble) bubble.style.display = 'none';
  }
  const host = el && el.querySelector('.body');
  if (!host) return;
  const line = document.createElement('div');
  line.className = 'statusline error';
  line.innerHTML = `<span>${escapeHtml(message)}</span>`;
  const b = document.createElement('button');
  b.textContent = '启动 Qwen 图像';
  b.onclick = () => startComfy();
  line.appendChild(b);
  host.appendChild(line);
}

async function drawInChat(chat, ask, originalText) {
  chat.messages.push({ role: 'user', content: originalText, images: [], ts: Date.now() });
  if (chat.title === '新对话') chat.title = originalText.slice(0, 40).replace(/\s+/g, ' ');

  // temporary "drawing…" bubble; appendSdResult will replace it
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.style.setProperty('--mcolor', '#ffa83d');
  el.innerHTML = `
    <div class="avatar">图</div>
    <div class="body">
      <div class="who"><b>Qwen 图像</b><span class="time">刚刚</span></div>
      <div class="bubble md"><div class="text"><span class="thinking"><i></i><i></i><i></i> 正在画…</span></div></div>
      <div class="msg-foot"></div>
    </div>`;
  const hero = $('.hero', $('#thread-inner'));
  if (hero) hero.remove();
  $('#thread-inner').appendChild(el);
  scrollToBottom(true);

  renderConvList();
  persist();

  const started = performance.now();
  // a cancel button, so a slow render does not force you to wait it out
  const foot = $('.msg-foot', el);
  const cancel = document.createElement('button');
  cancel.textContent = '取消';
  cancel.onclick = async () => {
    cancel.disabled = true;
    cancel.textContent = '正在停止…';
    await fetch('/api/sd/interrupt', { method: 'POST' }).catch(() => {});
  };
  foot.appendChild(cancel);

  // live progress bar, fed by the job the active backend publishes
  const prog = document.createElement('div');
  prog.className = 'tts-prog';
  $('.bubble', el).appendChild(prog);
  const stopTrack = trackJob(comfyReady() ? 'comfy' : 'sd', prog, '正在画');

  const r = await generateImage({
    prompt: ask.prompt,
    negative: '',
    size: currentSize(),
    seed: -1,
  });
  stopTrack();

  if (!r) {
    appendSdError(el, '画不出来。SD 可能没启动，点下面按钮启动。');
    persist();
    return;
  }

  // replace the placeholder bubble with the real result
  el.remove();
  appendSdResult(chat, ask.prompt, r, performance.now() - started,
    () => drawInChat(chat, ask, originalText));
}

/* Draw with Qwen-Image inside the conversation. Mirrors drawInChat but talks
   to ComfyUI: no translator, no interrupt endpoint, different defaults. */
async function qwenInChat(chat, text) {
  chat.messages.push({ role: 'user', content: text, images: [], ts: Date.now() });
  if (chat.title === '新对话') chat.title = text.slice(0, 40).replace(/\s+/g, ' ');

  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.style.setProperty('--mcolor', '#c084fc');
  el.innerHTML = `
    <div class="avatar">QI</div>
    <div class="body">
      <div class="who"><b>Qwen 图像</b><span class="time">刚刚</span></div>
      <div class="bubble md"><div class="text"><span class="thinking"><i></i><i></i><i></i> 正在画…</span></div></div>
      <div class="msg-foot"></div>
    </div>`;
  const hero = $('.hero', $('#thread-inner'));
  if (hero) hero.remove();
  $('#thread-inner').appendChild(el);
  scrollToBottom(true);

  renderConvList();
  persist();

  const started = performance.now();
  const prog = document.createElement('div');
  prog.className = 'tts-prog';
  $('.bubble', el).appendChild(prog);

  // The hub publishes a "comfy" job in /api/progress, so the bar reads real
  // state instead of faking one. ComfyUI itself reports no percentage for this
  // workflow, so the hub derives it from elapsed time.
  const stopTrack = trackJob('comfy', prog, '正在画');

  // Use whatever the panel is set to, exactly like the SD path does.
  //
  // The decision must come from the SAVED settings, not from a flag on the DOM:
  // dataset.touched vanished on reload, so after restarting the app every Qwen
  // picture fell back to 1024x1024 and the custom size looked forgotten.
  // drawSize === 'custom' is persisted, so it survives.
  // Read whatever the panel is set to - preset or custom alike.
  //
  // This used to be `customised ? currentSize() : '2048x1152'`, which meant a
  // preset picked in the panel (720p, portrait, ...) was ignored in the chat
  // path and every picture came out 2K. currentSize() already falls back to a
  // sane default when the panel has never been touched.
  const size = currentSize();
  const r = await generateImage({
    prompt: text,
    negative: '',
    size,
    seed: -1,
  });
  stopTrack();

  if (!r) {
    appendSdError(el, '画不出来。Qwen 图像可能没启动，点下面按钮启动。');
    persist();
    return;
  }

  el.remove();
  appendSdResult(chat, text, r, performance.now() - started,
    () => qwenInChat(chat, text), 'qwen');
}

function selectModel(id) {
  if (!state.chat) { newChat(id); return; }
  if (state.chat.model === id) return;
  if (state.chat.messages.length) {
    const c = newChat(id);           // switching mid-chat starts a fresh thread
    toast(`已为新对话切换到 ${modelOf(id).label}`, 'ok');
    void c;
    return;
  }
  state.chat.model = id;
  persist();
  renderAll();
}

function buildApiMessages(chat) {
  const msgs = [];
  if (state.settings.system.trim()) {
    msgs.push({ role: 'system', content: state.settings.system.trim() });
  }
  chat.messages.forEach(m => {
    if (m.role === 'user' && (m.images || []).length) {
      const parts = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      m.images.forEach(im => parts.push({ type: 'image_url', image_url: { url: im.dataUrl } }));
      msgs.push({ role: 'user', content: parts });
    } else if (m.content) {
      msgs.push({ role: m.role, content: m.content });
    }
  });
  return msgs;
}

async function send(textOverride) {
  const input = $('#input');
  const text = (textOverride != null ? textOverride : input.value).trim();
  const images = state.attached.slice();
  if (!text && !images.length) return;
  if (state.streaming) return;

  if (!state.chat) newChat();
  const chat = state.chat;

  // When SD is running, no chat model can be loaded alongside it (one GPU),
  // so the chat box is simply the prompt box: anything typed becomes a drawing
  // request. No "画一张" prefix needed. The local translator turns the Chinese
  // description into an English prompt on the way to SD.
  // Without SD, require the explicit drawing verb so ordinary chat is untouched.
  // With speech synthesis running there is no chat model loaded, so plain text
  // means "speak this". It goes straight to TTS and lands in the thread.
  if (!images.length && ttsReady()) {
    if (state.speaking) return;
    state.speaking = true;
    input.value = '';
    autoGrow();
    try {
      await speakInChat(chat, text);
    } finally {
      state.speaking = false;
    }
    return;
  }

  // Qwen-Image running means the chat box is its prompt box: whatever you type
  // becomes a picture. It is checked before SD because the two never coexist.
  if (!images.length && comfyReady()) {
    if (state.drawing) return;
    state.drawing = true;
    input.value = '';
    autoGrow();
    try {
      await qwenInChat(chat, text);
    } finally {
      state.drawing = false;
    }
    return;
  }

  // SD 后端已移除（改用 Qwen-Image via ComfyUI）。这里的 drawAsk 路由
  // 以前会把带"画""绘制"的中文发给 sd_generate，现在应该把同一个请求
  // 交给 qwenInChat；SD 后端只剩下 sdReady() 这条路径，实际走不到了。
  const drawAsk = parseDrawRequest(text);
  const sdMode = false;   // sdReady() && !images.length; —— 后端已废弃 SD
  if (!images.length && drawAsk) {
    if (state.drawing) return;
    state.drawing = true;
    input.value = '';
    autoGrow();
    try {
      // 优先给 Qwen；ComfyUI 没起再回退到聊天模型
      if (comfyReady()) await qwenInChat(chat, drawAsk.prompt);
      else await streamRound(chat, { content: text }, null);
    } finally {
      state.drawing = false;
    }
    return;
  }

  // Which model should answer this? A switch costs a 20-60 s reload because
  // only one fits in VRAM, so routing only ever *upgrades* 9B -> 35B. It never
  // drags you back down from 35B: that model answers everything fine, and you
  // picked it on purpose.
  const pick = state.settings.autoRoute
    ? routeMessage(text, images, state.models)
    : { model: null, reason: '' };
  const upgrading = pick.model === '35b' && chat.model !== '35b';
  if (upgrading) {
    const target = modelOf(pick.model);
    const current = modelOf(chat.model);
    if (!state.settings.routeAsk) {
      await switchForRoute(pick, current, target, chat);
    } else {
      const go = await confirmRoute(pick, current, target);
      if (go) await switchForRoute(pick, current, target, chat);
    }
    if (chat.model !== '35b' && !modelOf(chat.model).up) return;
  }

  // A conversation started while SD was running carries model "sd"; once SD is
  // gone it must fall back to a real chat model instead of reporting "not
  // started" for a model that does not exist.
  if (!modelOf(chat.model).port) chat.model = defaultModelId();

  const model = modelOf(chat.model);

  if (!model.up) {
    // Do not auto-start here: loading this model means stopping the other one,
    // which only the user can decide. Offer the switch instead.
    const other = state.models.find(m => m.id !== model.id && (m.up || m.loading));
    if (other) {
      toast(`${other.label} 正在运行，先切换模型再发消息`, 'err');
      const go = await confirmReplace(other.label, model.label);
      if (go) await startModel(model.id, true);
    } else {
      toast(`${model.label} 还没启动，点左侧卡片上的“启动”`, 'err');
    }
    return;
  }

  chat.messages.push({
    role: 'user',
    content: text,
    images: images.map(im => ({ name: im.name, dataUrl: im.dataUrl })),
    ts: Date.now(),
  });
  if (chat.title === '新对话') {
    chat.title = (text || '图片').slice(0, 40).replace(/\s+/g, ' ');
  }
  input.value = '';
  state.attached = [];
  autoGrow();
  renderAttach();
  chat.updatedAt = Date.now();
  persist();
  renderConvList();
  renderThread();
  scrollToBottom(true);

  await runReply(chat);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------------
   Message routing
   9B is the default and answers everything it reasonably can. Only a strong
   signal upgrades to 35B, because the upgrade costs a 20-60 s model reload.
   The bias is deliberately one-sided: stay on 9B unless 35B is clearly needed.
   ------------------------------------------------------------------------ */
const ROUTE_LONG_CHARS = 2000;   // really long input, not just a paragraph
const ROUTE_IMAGE_CHARS = 400;   // 9B reads images fine for simple asks

function routeMessage(text, images, models) {
  const body = (text || '').trim();
  const chars = body.length;
  const hasImages = !!(images && images.length);
  const available = new Set((models || []).map(m => m.id));

  const wantDeep = [];

  // Images: 9B can see them, so an image alone is not a reason to reload.
  // Only a big image task (long question alongside it) justifies 35B.
  if (hasImages && chars >= ROUTE_IMAGE_CHARS) {
    wantDeep.push(`图片加 ${chars} 字说明，35B 看得更细`);
  }
  if (chars >= ROUTE_LONG_CHARS) wantDeep.push(`长文本 ${chars} 字，35B 更稳`);
  if (/```|(^|\n)\s*(def|class|function|import|#include|public\s+static)\b/.test(body)) {
    wantDeep.push('包含代码，35B 更靠谱');
  }
  // A heavy reasoning ask, measured by both signal words and real length.
  const heavyWords = /分析|推理|证明|推导|比较|权衡|架构|重构|优化方案|详细说明|总结全文/;
  if (heavyWords.test(body) && chars >= 600) {
    wantDeep.push('需要深入分析的长问题');
  }

  // No deep signal: 9B takes it. It is the default, so this is the common path.
  let target = '9b';
  let reason = '';
  if (wantDeep.length) { target = '35b'; reason = wantDeep[0]; }

  if (target && !available.has(target)) target = null;
  return { model: target, reason, chars, hasImages };
}

/* Swap models to follow a routing decision. Frees the old one first: both do
   not fit in VRAM at the same time. */
async function switchForRoute(pick, current, target, chat) {
  toast(`${pick.reason}：切换到 ${target.label}…`);
  await startModel(target.id, true);
  const ok = await waitUntilUp(target.id, 120);
  if (!ok) {
    toast(`${target.label} 没有起来，先看日志`, 'err');
    return;
  }
  // keep the conversation on one thread; only the backend model changes
  chat.model = target.id;
  chat.updatedAt = Date.now();
  persist();
  renderAll();
}

/* Poll /api/state until the model answers, or give up. */
async function waitUntilUp(id, seconds) {
  const tries = Math.max(1, Math.round(seconds / 2));
  for (let i = 0; i < tries; i++) {
    await sleep(2000);
    await pollState(true);
    const m = state.models.find(x => x.id === id);
    if (m && m.up) return true;
    if (m && !m.up && !m.loading && i > 3) return false;   // died while loading
  }
  return false;
}

function confirmRoute(pick, current, target) {
  return new Promise(resolve => {
    $('#route-reason').textContent = pick.reason;
    $('#route-from').textContent = current.label;
    $('#route-to').textContent = target.label;
    const modal = $('#route-modal');
    const done = value => {
      modal.classList.remove('open');
      resolve(value);
    };
    $('#route-ok').onclick = () => done(true);
    $('#route-cancel').onclick = () => done(false);
    $('#route-cancel2').onclick = () => done(false);
    modal._resolve = done;
    modal.classList.add('open');
  });
}

/**
 * Drives one assistant answer, including automatic continuation.
 *
 * llama.cpp stops at max_tokens and reports finish_reason "length"; when that
 * happens we append the partial answer as an assistant turn plus a "继续" user
 * turn and keep generating, so a long answer is not cut in half. Every round
 * writes into the same bubble and the same message object.
 */
async function runReply(chat) {
  const model = modelOf(chat.model);
  const inner = $('#thread-inner');

  const msg = {
    role: 'assistant', content: '', reasoning: '', model: model.id,
    ts: Date.now(), rounds: 0,
  };
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.style.setProperty('--mcolor', model.color);
  el.innerHTML = `
    <div class="avatar">${escapeHtml(model.short)}</div>
    <div class="body">
      <div class="who"><b>${escapeHtml(model.label)}</b><span class="time">刚刚</span></div>
      <div class="bubble md"><div class="text"><span class="thinking"><i></i><i></i><i></i></span></div></div>
      <div class="msg-foot"></div>
    </div>`;
  const hero = $('.hero', inner);
  if (hero) hero.remove();
  inner.appendChild(el);
  scrollToBottom(true);

  const maxRounds = state.settings.autoContinue ? Math.max(0, state.settings.continueRounds) : 0;
  let truncated = false;
  let aborted = false;
  let stalled = false;

  for (let round = 0; ; round++) {
    const before = msg.content.length;
    const res = await streamRound(chat, msg, el, {
      continuation: round > 0,
      round,
    });
    if (res.aborted) { aborted = true; break; }
    if (!res.ok) break;

    msg.rounds = round + 1;
    truncated = res.truncated;

    if (!truncated) break;
    if (round >= maxRounds) break;
    // a continuation round that adds nothing means the model is stuck; stop
    // instead of burning rounds (and context) on empty replies
    if (round > 0 && msg.content.length === before) {
      stalled = true;
      break;
    }

    showContinueBadge(el, round + 1, true);
    scrollToBottom();
    await sleep(160);
  }

  const box = $('.thinking', el);
  if (box) box.remove();
  showContinueBadge(el, msg.rounds, false);

  if (msg.content) {
    chat.messages.push(msg);
    chat.updatedAt = Date.now();
    msg.truncated = truncated && !aborted && !stalled;
    // keep the live element addressable by index so 继续写 / 重新生成 can find it
    el.dataset.idx = String(chat.messages.length - 1);
    renderFoot($('.msg-foot', el), msg);
    persist();
    renderChips();
  } else if (!msg.reasoning) {
    el.remove();
  }

  state.streaming = null;
  updateSendButton();
  renderChips();
  scrollToBottom();
}

/* the little "自动续写中 · 第 N 段" marker inside the bubble */
function showContinueBadge(el, round, active) {
  const body = el.querySelector('.body');
  let badge = body.querySelector('.continue-badge');
  if (!round || (round < 2 && !active)) {
    if (badge && !active) badge.remove();
    if (!active) return;
  }
  if (!badge) {
    badge = document.createElement('div');
    badge.className = 'continue-badge';
    body.insertBefore(badge, body.querySelector('.msg-foot'));
  }
  if (active) {
    badge.innerHTML = `<span class="dot-spin"></span>自动续写中…（第 ${round + 1} 段）`;
  } else {
    badge.innerHTML = `已自动续写 ${round - 1} 次，共 ${round} 段`;
    clearTimeout(badge._timer);
    badge._timer = setTimeout(() => badge.remove(), 6000);
  }
}

/**
 * One request/response round. Appends into `msg`/`el` so a continuation looks
 * like the same answer. Returns { ok, truncated, aborted }.
 */
async function streamRound(chat, msg, el, opts) {
  const model = modelOf(chat.model);
  const textBox = $('.text', el);
  const foot = $('.msg-foot', el);
  const controller = new AbortController();
  state.streaming = { controller, chat, msg, el };
  updateSendButton();

  if (opts.round === 0) {
    textBox.innerHTML = '<span class="thinking"><i></i><i></i><i></i></span>';
  }

  const messages = buildApiMessages({ ...chat, messages: chat.messages.slice() });
  if (opts.continuation && msg.content) {
    // llama.cpp can continue an unfinished assistant turn natively: it feeds
    // the partial text as the final message and asks the model to keep going
    // without repeating it. Much cleaner than a fake "继续" user turn.
    messages.push({ role: 'assistant', content: msg.content });
  }

  const body = {
    model: model.id,
    messages,
    stream: state.settings.stream,
    temperature: state.settings.temperature,
    top_p: state.settings.topP,
    max_tokens: state.settings.maxTokens,
    cache_prompt: true,
  };
  if (opts.continuation && msg.content) {
    // keep the partial answer as the prompt tail instead of starting a new turn
    body.continue_final_message = true;
    body.add_generation_prompt = false;
  }
  if (!state.settings.reasoning) body.reasoning_effort = 'none';

  const started = performance.now();
  let pending = msg.content;          // continues where the last round stopped
  let raf = 0;
  let truncated = false;

  const paint = () => {
    raf = 0;
    textBox.innerHTML = renderMarkdown(pending || '');
    decorate(textBox);
  };
  const schedulePaint = () => {
    if (!raf) raf = requestAnimationFrame(paint);
  };

  const showError = (message, canStart) => {
    const line = document.createElement('div');
    line.className = 'statusline error';
    line.innerHTML = `<span>${escapeHtml(message)}</span>`;
    if (canStart) {
      const b = document.createElement('button');
      b.textContent = '启动 ' + model.short;
      b.onclick = () => startModel(model.id);
      line.appendChild(b);
    }
    el.querySelector('.body').appendChild(line);
    if (!msg.content) {
      textBox.innerHTML = '';
      textBox.closest('.bubble').style.display = 'none';
    }
  };

  try {
    const resp = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const j = await resp.json();
        detail = (j.error && (j.error.message || j.error)) || detail;
      } catch { /* keep the status code */ }
      showError(detail, resp.status === 503);
      return { ok: false };
    }

    if (!state.settings.stream) {
      const data = await resp.json();
      const choice = (data.choices || [])[0] || {};
      let text = (choice.message && choice.message.content) || '';
      const think = (choice.message && choice.message.reasoning_content) || '';
      text = stripEcho(text, msg.content || '');
      pending += text;
      msg.reasoning += think;
      msg.content = pending;
      paint();
      accumulateTimings(msg, data, started);
      truncated = choice.finish_reason === 'length';
      return { ok: true, truncated };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let usage = null;
    let roundTokens = 0;
    let roundTimings = null;
    let roundText = '';
    const base = msg.content || '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!raw || raw.startsWith(':')) continue;
        const line = raw.startsWith('data:') ? raw.slice(5).trim() : raw;
        if (line === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(line); } catch { continue; }

        if (chunk.error) {
          showError(chunk.error.message || String(chunk.error), false);
          return { ok: false };
        }
        if (chunk.usage) usage = chunk.usage;
        if (chunk.timings) { msg.timings = chunk.timings; roundTimings = chunk.timings; }

        const choice = (chunk.choices || [])[0];
        if (!choice) continue;
        if (choice.finish_reason === 'length') truncated = true;
        const delta = choice.delta || {};
        if (delta.reasoning_content) {
          msg.reasoning += delta.reasoning_content;
        }
        if (typeof delta.content === 'string' && delta.content) {
          roundTokens++;
          roundText += delta.content;
          pending = base + stripEcho(roundText, base);
          schedulePaint();
        }
      }
      scrollToBottom();
    }

    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    msg.content = base + stripEcho(roundText, base);
    pending = msg.content;
    paint();
    accumulateTimings(msg, { usage, timings: roundTimings }, started, roundTokens);

    if (msg.reasoning) renderReasoning(el, msg);

    // Some servers end the stream without finish_reason even when the budget
    // ran out; treat a round that used the whole budget as truncated too.
    if (!truncated && usage && usage.completion_tokens >= body.max_tokens) {
      truncated = true;
    }
    return { ok: true, truncated };
  } catch (err) {
    if (err.name === 'AbortError') {
      msg.content = pending;
      if (pending) paint();
      return { ok: false, aborted: true };
    }
    showError('请求失败：' + (err.message || err), false);
    return { ok: false };
  }
}

function renderReasoning(el, msg) {
  const body = el.querySelector('.body');
  let det = body.querySelector('.reasoning');
  const html = renderMarkdown(msg.reasoning);
  if (!det) {
    det = document.createElement('details');
    det.className = 'reasoning';
    det.innerHTML = `<summary class="hint" style="cursor:pointer;margin-bottom:6px">思考过程</summary>
                     <div class="bubble md reasoning-body"></div>`;
    body.insertBefore(det, body.querySelector('.bubble'));
  }
  $('.reasoning-body', det).innerHTML = html;
}

/**
 * Strip the repeated tail some models produce when asked to continue.
 *
 * With continue_final_message llama.cpp feeds the partial answer as the prompt
 * tail; the model may then re-emit its last sentence (or the whole thing) before
 * moving on. Only an exact prefix of the echo is removed, so genuine content is
 * never lost.
 */
function stripEcho(text, base) {
  if (!base) return text;
  if (text.startsWith(base)) return text.slice(base.length);
  // find the longest suffix of `base` that `text` starts with (>= 12 chars)
  const max = Math.min(base.length, text.length);
  for (let n = max; n >= 12; n--) {
    if (base.endsWith(text.slice(0, n))) return text.slice(n);
  }
  return text;
}

/* Totals across all rounds of one answer (auto-continue makes several). */
function accumulateTimings(msg, payload, started, roundTokens = 0) {
  const ms = performance.now() - started;
  msg.rounds = msg.rounds || 1;
  const usage = payload.usage || null;
  const t = payload.timings || null;

  let roundCount = 0;
  if (usage && usage.completion_tokens) {
    roundCount = usage.completion_tokens;
  } else if (t && t.predicted_n) {
    roundCount = t.predicted_n;
  } else {
    roundCount = roundTokens;
  }

  // The usage/timings of a continuation round describe that round only,
  // so add them up instead of overwriting the values of round 0.
  msg.tokens = (msg.tokens || 0) + roundCount;
  msg.ms = (msg.ms || 0) + Math.round(ms);
  if (t && t.predicted_per_second) {
    msg.tps = t.predicted_per_second;   // last round's speed is what you see
  } else if (roundCount && ms > 0) {
    msg.tps = roundCount / (ms / 1000);
  }
  if (t && t.prompt_n) msg.promptTokens = (msg.promptTokens || 0) + t.prompt_n;
}

function renderFoot(foot, msg) {
  const bits = [];
  if (msg.tokens) bits.push(`${fmtNum(msg.tokens)} tok`);
  if (msg.tps) bits.push(`${msg.tps.toFixed(1)} tok/s`);
  if (msg.ms) bits.push(`${(msg.ms / 1000).toFixed(1)}s`);
  if (msg.rounds > 1) bits.push(`共 ${msg.rounds} 段`);
  if (msg.truncated) bits.push('达到上限');
  foot.innerHTML = `<span>${bits.join(' · ')}</span>`;
  if (msg.content) {
    const copy = document.createElement('button');
    copy.textContent = '复制';
    copy.onclick = async () => {
      copy.textContent = (await copyText(msg.content)) ? '已复制' : '失败';
      setTimeout(() => { copy.textContent = '复制'; }, 1400);
    };
    foot.appendChild(copy);
  }
  // A stopped-at-the-limit answer gets an explicit "continue" action for the
  // cases auto-continue does not cover (switched off, or rounds exhausted).
  if (msg.truncated) {
    const more = document.createElement('button');
    more.textContent = '继续写';
    more.className = 'more';
    more.onclick = () => continueAnswer(msg);
    foot.appendChild(more);
  }
  const regen = document.createElement('button');
  regen.textContent = '重新生成';
  const idx = state.chat ? state.chat.messages.indexOf(msg) : -1;
  regen.onclick = () => regenerate(idx);
  foot.appendChild(regen);
}

/* Manually extend a finished answer, reusing the same bubble. */
async function continueAnswer(msg) {
  const chat = state.chat;
  if (!chat || state.streaming || !msg.content) return;
  const idx = chat.messages.indexOf(msg);
  if (idx < 0) return;
  const el = $(`.msg.assistant[data-idx="${idx}"]`);
  if (!el) return;

  msg.truncated = false;
  const res = await streamRound(chat, msg, el, { continuation: true, round: msg.rounds || 1 });
  msg.rounds = (msg.rounds || 1) + 1;
  msg.truncated = !!res.truncated;
  el.dataset.idx = String(idx);
  renderFoot($('.msg-foot', el), msg);
  persist();
  renderChips();
  state.streaming = null;
  updateSendButton();
}

function regenerate(idx) {
  const chat = state.chat;
  if (!chat || state.streaming) return;
  if (idx < 0) idx = chat.messages.length - 1;
  // drop everything from the assistant message onward, then re-send the prompt
  if (chat.messages[idx] && chat.messages[idx].role === 'assistant') {
    chat.messages.splice(idx, 1);
  }
  const lastUser = [...chat.messages].reverse().find(m => m.role === 'user');
  if (!lastUser) return;
  const keep = chat.messages.indexOf(lastUser);
  const prompt = lastUser.content;
  const images = (lastUser.images || []).slice();
  chat.messages = chat.messages.slice(0, keep);
  state.attached = images;
  renderThread();
  persist();
  send(prompt);
}

function stopStream() {
  if (state.streaming) {
    state.streaming.controller.abort();
  }
}

function updateSendButton() {
  const btn = $('#send');
  if (state.streaming) {
    btn.outerHTML = `<button class="stop" id="send">■ 停止</button>`;
    $('#send').onclick = stopStream;
  } else {
    const el = $('#send');
    if (!el.classList.contains('send')) {
      el.outerHTML = `<button class="send" id="send">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 12h15"/><path d="m13 6 6 6-6 6"/></svg>发送</button>`;
      $('#send').onclick = () => send();
    }
  }
  renderChips();
}

/* ------------------------------------------------------------- attachments */
const MAX_IMAGE_EDGE = 1280;

function fileToAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('不是有效图片'));
      img.onload = () => {
        const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);
        resolve({
          name: file.name || 'image',
          dataUrl: canvas.toDataURL('image/jpeg', 0.86),
          w, h,
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function addFiles(files) {
  const list = [...files].filter(f => /^image\/(png|jpe?g|webp)$/i.test(f.type));
  if (!list.length) return;
  for (const f of list) {
    try {
      const att = await fileToAttachment(f);
      if (att.dataUrl.length > 6_000_000) {
        toast('图片太大，跳过 ' + f.name, 'err');
        continue;
      }
      state.attached.push(att);
    } catch (e) {
      toast('无法读取 ' + f.name, 'err');
    }
  }
  renderAttach();
}

function renderAttach() {
  const row = $('#attach-row');
  row.innerHTML = '';
  state.attached.forEach((att, i) => {
    const el = document.createElement('div');
    el.className = 'thumb';
    el.innerHTML = `<img src="${att.dataUrl}" alt="" title="点击预览">
      <button title="移除">×</button>`;
    // clicking the picture previews it; only the × removes it
    $('img', el).onclick = () => openViewer(att.dataUrl);
    $('button', el).onclick = ev => {
      ev.stopPropagation();
      state.attached.splice(i, 1);
      renderAttach();
    };
    row.appendChild(el);
  });
}

/* ---------------------------------------------------------------- serving */
function renderAll() {
  applyTheme();
  renderModelList();
  renderSdCard();
  renderTtsCard();
  renderComfyCard();
  renderServicesSummary();
  renderQuickGen();
  renderConvList();
  renderChips();
  renderThread();
}

async function pollState(force = false) {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('state ' + r.status);
    const data = await r.json();
    const sdWas = sdReady();
    const ttsWas = ttsReady();
    const qwenWas = comfyReady();
    state.models = data.models || [];
    state.sd = data.sd || null;
    state.tts = data.tts || null;
    state.comfy = data.comfy || null;
    if (data.qwenPresets) state.qwenPresets = data.qwenPresets;
    // 尺寸下拉跟着 hub 的预设走，并保留用户已经选中的那一项
    if (data.qwenPresets) rebuildSizeOptionsFromHub();
    const sdNow = sdReady();
    const ttsNow = ttsReady();
    const qwenNow = comfyReady();
    const hub = data.hub || {};
    $('#hub-dot').classList.toggle('off', !state.models.length);
    $('#hub-text').textContent = `hub :${hub.port || '—'}`;
    renderVersion(hub);
    state.configProblems = hub.problems || [];
    renderConfigWarnings();
    if (!state.chat) {
      // default to 9B rather than whatever happens to be loaded
      const pick = state.models.find(m => m.id === PREFERRED_MODEL)
        || state.models.find(m => m.up)
        || state.models[0];
      if (pick) newChat(pick.id);
    }
    renderModelList();
    renderSdCard();
    renderTtsCard();
    renderComfyCard();
    renderServicesSummary();
    renderQuickGen();
    renderChips();
    // an empty conversation shows a different starter panel depending on which
    // service is up, so redraw whenever either flag flips
    // Starting or stopping a service changes what an empty conversation shows,
    // so watch all three - forgetting Qwen here left the starter panel stale
    // after it started.
    if ((sdWas !== sdNow || ttsWas !== ttsNow || qwenWas !== qwenNow)
        && state.chat && !state.chat.messages.length) {
      renderThread();
    }
  } catch {
    $('#hub-dot').classList.add('off');
    $('#hub-text').textContent = 'hub 断开';
  }
}

async function startComfy() {
  toast('正在启动 Qwen 图像（会先卸载其他模型）…');
  const r = await fetch('/api/comfy/start', { method: 'POST' })
    .then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || (r.ok ? '已启动' : '启动失败'));
  await pollState(true);
}

async function stopComfy() {
  const r = await fetch('/api/comfy/stop', { method: 'POST' })
    .then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || '已停止');
  await pollState(true);
}

async function openComfyLog() {
  const r = await fetch('/api/comfy/log');
  const t = r.ok ? (await r.json()).text : '读不到日志';
  showInfo('Qwen 图像日志', `<pre class="log-pre">${escapeHtml(t || '（空）')}</pre>`);
}

async function startModel(id, replace = false) {
  toast('正在启动 ' + modelOf(id).label + '…');
  const r = await fetch('/api/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: id, replace }),
  }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));

  // another model is loaded and will not fit next to this one: ask first
  if (r && r.needsReplace) {
    const go = await confirmReplace(r.running, modelOf(id).label);
    if (go) await startModel(id, true);   // await so two launches never overlap
    return;
  }

  toast(r.message || (r.ok ? '已发送启动指令' : '启动失败'), r.ok ? 'ok' : 'err');
  pollState(true);
  // watch it come up
  let tries = 0;
  const timer = setInterval(async () => {
    tries++;
    await pollState();
    const m = state.models.find(x => x.id === id);
    if ((m && m.up) || tries > 90) {
      clearInterval(timer);
      if (m && m.up) toast(modelOf(id).label + ' 已就绪', 'ok');
      else if (tries > 90) toast('超时：请查看日志', 'err');
    }
  }, 2000);
}

/* yes/no prompt shown before swapping models (only one fits in VRAM) */
function confirmReplace(running, wanted) {
  return new Promise(resolve => {
    $('#switch-running').textContent = running;
    $('#switch-wanted').textContent = wanted;
    const modal = $('#switch-modal');
    const done = value => {
      modal.classList.remove('open');
      resolve(value);
    };
    $('#switch-ok').onclick = () => done(true);
    $('#switch-cancel').onclick = () => done(false);
    $('#switch-cancel2').onclick = () => done(false);
    modal._resolve = done;
    modal.classList.add('open');
  });
}

async function stopModel(id) {
  const r = await fetch('/api/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: id }),
  }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || '已停止', r.ok ? 'ok' : 'err');
  setTimeout(() => pollState(true), 400);
}

/* ------------------------------------------------------------------ SD 绘图
   Stable Diffusion runs behind the hub at /api/sd/*. It needs the whole GPU,
   so starting it unloads whichever Qwen model was resident. */
async function startSd() {
  const other = state.models.find(m => m.up || m.loading);
  toast('正在启动 SD 绘图…' + (other ? `（会先卸载 ${other.label}，显卡同时只能跑一个）` : ''));
  const r = await fetch('/api/sd/start', { method: 'POST' })
    .then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || (r.ok ? 'SD 开始启动' : '启动失败'), r.ok ? 'ok' : 'err');
  pollState(true);
  let tries = 0;
  const timer = setInterval(async () => {
    tries++;
    await pollState();
    const sd = state.sd || {};
    if (sd.up || tries > 150) {
      clearInterval(timer);
      if (sd.up) toast('SD 已就绪', 'ok');
      else if (tries > 150) toast('SD 启动超时，点“日志”看看卡在哪', 'err');
    }
  }, 2000);
}

async function stopSd() {
  const r = await fetch('/api/sd/stop', { method: 'POST' })
    .then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || 'SD 已停止', r.ok ? 'ok' : 'err');
  setTimeout(() => pollState(true), 400);
}

/* ------------------------------------------------------------------ 语音合成
   IndexTTS2 runs as its own Gradio app; the hub uploads the reference voice and
   drives /gradio_api/call/gen_single on our behalf. */
async function startTts() {
  const other = state.models.find(m => m.up || m.loading);
  toast('正在启动语音合成…' + (other ? `（会先卸载 ${other.label}）` : ''));
  const r = await fetch('/api/tts/start', { method: 'POST' })
    .then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || (r.ok ? '开始启动' : '启动失败'), r.ok ? 'ok' : 'err');
  pollState(true);
  let tries = 0;
  const timer = setInterval(async () => {
    tries++;
    await pollState();
    const t = state.tts || {};
    if (t.up || tries > 200) {
      clearInterval(timer);
      if (t.up) toast('语音合成已就绪', 'ok');
      else if (tries > 200) toast('启动超时，点“日志”看看', 'err');
    }
  }, 2000);
}

async function stopTts() {
  const r = await fetch('/api/tts/stop', { method: 'POST' })
    .then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  toast(r.message || '已停止', r.ok ? 'ok' : 'err');
  setTimeout(() => pollState(true), 400);
}

async function openTtsLog() {
  $('#log-title').textContent = '语音合成 · 日志';
  $('#log-body').textContent = '读取中…';
  $('#log-modal').classList.add('open');
  try {
    const r = await fetch('/api/tts/log');
    const data = await r.json();
    const body = $('#log-body');
    body.textContent = data.log || '（日志为空）';
    body.parentElement.scrollTop = body.parentElement.scrollHeight;
  } catch (e) {
    $('#log-body').textContent = '读取日志失败：' + e;
  }
}

function ttsReady() {
  return !!(state.tts && state.tts.up);
}

/* Store the TTS panel's text + voice, so a half-written script survives a
   close or restart. `markSaved` also stamps the time, like the SD panel does. */
function saveTtsPreset(markSaved) {
  const txt = $('#tts-text');
  if (txt) state.settings.ttsText = txt.value;
  const sel = $('#tts-voice');
  if (sel && sel.value) state.settings.ttsVoice = sel.value;
  if (markSaved) state.settings.ttsSavedAt = Date.now();
  saveSettings();
  if (markSaved) showTtsSavedAt();
}

function showTtsSavedAt() {
  const el = $('#tts-saved-at');
  if (!el) return;
  const ts = state.settings.ttsSavedAt;
  if (!ts) { el.textContent = ''; return; }
  const t = new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  el.textContent = `已保存 ${t}`;
}

function openTts(prefill) {
  if (prefill != null) {
    $('#tts-text').value = prefill;
  } else if (state.settings.ttsText != null) {
    $('#tts-text').value = state.settings.ttsText;
  }
  const sel = $('#tts-voice');
  const voices = (state.tts && state.tts.voices) || [];
  const fallback = (state.tts && state.tts.defaultVoice) || (voices[0] && voices[0].name) || '';
  const saved = state.settings.ttsVoice || fallback;
  sel.innerHTML = voices.length
    ? voices.map(v => `<option value="${escapeHtml(v.name)}"${v.name === saved ? ' selected' : ''}>${escapeHtml(v.name.replace(/\.(wav|mp3|flac|m4a)$/i, ''))}${v.user ? ' · 我的' : ''}</option>`).join('')
    : '<option value="">（没有参考音频，放进 data\\voices）</option>';
  // keep the chosen voice in settings so 朗读 uses it too
  if (sel.value && sel.value !== state.settings.ttsVoice) {
    state.settings.ttsVoice = sel.value;
    saveSettings();
  }
  showTtsSavedAt();
  $('#tts-status').textContent = ttsReady() ? '' : '语音合成未启动，先点侧栏的“启动”';
  $('#tts-modal').classList.add('open');
}

/* Read a reply out loud.
 *
 * Two engines, picked by settings.ttsEngine:
 *   "browser" - Web Speech API, instant, no VRAM, no service to start
 *   "local"   - IndexTTS2, cloned voice, needs the GPU service running
 * Browser is the default because reading a sentence should never force you to
 * unload the chat model you are talking to. */
async function speakText(text, el) {
  // Messages are Markdown; reading the raw source makes the voice engine
  // announce "asterisk asterisk" and "hash hash". Strip it first. The chat
  // bubble keeps its formatting - this only affects what gets spoken.
  const raw = (text || '').trim();
  const body = (window.MarkdownSpeech ? window.MarkdownSpeech.strip(raw) : raw).trim();
  if (!body) return;

  const engine = state.settings.ttsEngine || 'browser';
  const canBrowser = window.BrowserTTS && window.BrowserTTS.available;

  if (engine === 'browser' && canBrowser) {
    speakWithBrowser(body, el);
    return;
  }

  if (!ttsReady()) {
    // no local service: fall back to the browser rather than failing outright
    if (canBrowser) {
      toast('语音服务没启动，改用浏览器朗读');
      speakWithBrowser(body, el);
      return;
    }
    toast('语音合成没有在运行，先点侧栏“语音”卡片上的启动', 'err');
    return;
  }

  if (el) {
    el.disabled = true;
    el.textContent = '合成中…';
  }
  try {
    const r = await fetch('/api/tts/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: body.slice(0, 800),
        voice: state.settings.ttsVoice || (state.tts.defaultVoice || (state.tts.voices || [])[0]?.name) || '',
      }),
    }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
    if (!r.ok) {
      toast(r.message || '合成失败', 'err');
      return;
    }
    toast(`语音已生成（${Math.round((r.bytes || 0) / 1024)} KB）`, 'ok');
    appendSpeechMessage(state.chat, r, body);
  } finally {
    if (el) {
      el.disabled = false;
      el.textContent = '朗读';
    }
  }
}

/* Speak immediately in the page, with a 停止 toggle on the button. */
function speakWithBrowser(text, el) {
  const BT = window.BrowserTTS;
  if (BT.speaking) {
    BT.stop();
    if (el) el.textContent = '朗读';
    return;
  }
  if (el) {
    el.disabled = false;
    el.textContent = '停止';
  }
  BT.speak(text, {
    voice: state.settings.browserVoice || '',
    rate: Number(state.settings.browserRate) || 1,
  }, () => {
    if (el) el.textContent = '朗读';
  });
}

/* Put an audio player into the conversation so it is kept with the chat. */
function appendSpeechMessage(chat, result, text) {
  if (!chat) return;
  const msg = {
    role: 'assistant', content: '', model: 'tts', ts: Date.now(),
    audio: result.url, spoken: text.slice(0, 200),
  };
  chat.messages.push(msg);
  chat.updatedAt = Date.now();
  persist();
  renderThread();
  scrollToBottom(true);
}

/* Speak a line typed into the chat box, and record both the text and the
   generated audio in the conversation. */
async function speakInChat(chat, text) {
  const body = (text || '').trim();
  if (!body) return;
  chat.messages.push({ role: 'user', content: body, images: [], ts: Date.now() });
  if (chat.title === '新对话') chat.title = body.slice(0, 40).replace(/\s+/g, ' ');
  chat.updatedAt = Date.now();
  renderThread();
  renderConvList();
  persist();
  scrollToBottom(true);

  const voice = state.settings.ttsVoice || (state.tts.defaultVoice || (state.tts.voices || [])[0]?.name) || '';
  const t0 = performance.now();

  // a placeholder in the thread that carries the live progress bar
  const holder = document.createElement('div');
  holder.className = 'msg assistant';
  holder.style.setProperty('--mcolor', '#8fd47a');
  holder.innerHTML = `
    <div class="avatar">TTS</div>
    <div class="body">
      <div class="who"><b>语音合成</b><span class="time">刚刚</span></div>
      <div class="bubble" style="padding:12px 14px"><div class="tts-prog"></div></div>
    </div>`;
  $('#thread-inner').appendChild(holder);
  scrollToBottom(true);
  const stopTrack = trackJob('tts', $('.tts-prog', holder), '合成中');
  holder.dataset.placeholder = '1';

  const r = await fetch('/api/tts/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: body.slice(0, 800), voice }),
  }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  stopTrack();
  holder.remove();

  if (!r.ok) {
    toast(r.message || '合成失败', 'err');
    const line = document.createElement('div');
    line.className = 'statusline error';
    line.innerHTML = `<span>${escapeHtml(r.message || '合成失败')}</span>`;
    const b = document.createElement('button');
    b.textContent = '打开语音面板';
    b.onclick = () => openTts();
    line.appendChild(b);
    $('#thread-inner').appendChild(line);
    scrollToBottom(true);
    return;
  }
  toast(`语音已生成（${Math.round((performance.now() - t0) / 1000)}s）`, 'ok');
  appendSpeechMessage(chat, r, body);
}

async function openSdLog() {
  $('#log-title').textContent = 'SD 绘图 · 启动日志';
  $('#log-body').textContent = '读取中…';
  $('#log-modal').classList.add('open');
  try {
    const r = await fetch('/api/sd/log');
    const data = await r.json();
    const body = $('#log-body');
    body.textContent = data.log || '（日志为空）';
    body.parentElement.scrollTop = body.parentElement.scrollHeight;
  } catch (e) {
    $('#log-body').textContent = '读取日志失败：' + e;
  }
}

function comfyReady() {
  const c = state.comfy || {};
  return !!(c.up && c.ready);
}

function sdReady() {
  return !!(state.sd && state.sd.up);
}

/* SD is installed but not running, as opposed to removed entirely. Used by the
   messages that would otherwise tell the user to start something that no longer
   exists. */
function sdInstalled() {
  const sd = state.sd || {};
  return sd.enabled !== false;
}

/* The right hint for "SD cannot draw right now". */
function sdHint() {
  return sdInstalled() ? 'SD 未启动，先点侧栏的“启动”' : 'SD 已卸载，用 Qwen 图像出图';
}

/* Which checkpoint is currently loaded, ignoring the hash suffix SD appends */
function sdCurrentName() {
  return String((state.sd && state.sd.model) || '').split(' [')[0].trim();
}

function sameCheckpoint(a, b) {
  const norm = s => String(s || '').split(' [')[0].trim()
    .replace(/\.(safetensors|ckpt)$/i, '');
  return norm(a) === norm(b);
}

/* Render the clickable checkpoint cards inside the chat page's draw panel. */
function renderDrawCheckpoints() {
  const box = $('#draw-ckpts');
  if (!box) return;
  const ckpts = (state.sd && state.sd.checkpoints) || [];
  const cur = sdCurrentName();
  box.innerHTML = '';
  if (!ckpts.length) {
    box.innerHTML = '<div class="hint" style="padding:4px 0">'
      + (state.sd && state.sd.loading ? 'SD 正在启动，稍后会自动出现模型列表。'
                                      : sdHint())
      + '</div>';
    return;
  }
  ckpts.forEach(c => {
    const name = String(c.name || '');
    const active = sameCheckpoint(name, state.sdSwitching ? state.sdSwitchTarget : cur);
    const display = c.display || name.replace(/\.(safetensors|ckpt)$/i, '');
    const note = c.note || '';
    const row = document.createElement('div');
    row.className = 'ck' + (active ? ' active' : '');
    row.innerHTML = `
      <div class="txt">
        <div class="nm" title="${escapeHtml(name)}">${escapeHtml(display)}</div>
        ${note ? `<div class="note">${escapeHtml(note)}</div>` : ''}
        <div class="st">${active ? (state.sdSwitching ? '正在加载…' : '当前使用中') : '点击切换'}</div>
      </div>
      <span class="pill">${active ? (state.sdSwitching ? '加载中' : '使用中') : '切换'}</span>`;
    row.onclick = () => switchDrawModel(name);
    box.appendChild(row);
  });
}

/* Switch the SD checkpoint from inside the chat page. */
/* Match the size / cfg controls to whichever checkpoint family is loaded. */
function applyFamilyDefaults(hit) {
  const fam = (hit && hit.family) || (state.sd && state.sd.family) || 'sd15';
  state.drawFamily = fam;
  const d = (hit && hit.defaults) || (state.sd && state.sd.defaults)
    || (fam === 'sdxl'
      ? { width: 1024, height: 1024, cfg: 5 }
      : { width: 832, height: 832, cfg: 7 });

  rebuildSizeOptions(fam, d);

  const cfg = $('#draw-cfg');
  if (cfg) {
    cfg.value = d.cfg;
    $('#draw-cfg-val').textContent = Number(d.cfg).toFixed(1);
  }

  const note = $('#draw-family-note');
  if (note) {
    note.textContent = fam === 'sdxl'
      ? `SDXL · 推荐 ${d.width}×${d.height}，CFG 5 左右`
      : `SD1.5 · 推荐 ${d.width}×${d.height}，CFG 7 左右`;
    note.dataset.family = fam;
  }
  saveDrawDraft();
}

/* Read the size the panel is currently asking for.

   Presets keep the old single-value shape; 「自定义」 reads the two number
   inputs. Always returns something the backend accepts: multiples of 8 within
   the range it clamps to, because odd numbers make SD produce smeared edges. */
/* ---- quick generation settings in the composer ----------------------------

   Same values as the drawing panel, just visible without opening it. The two
   are kept in sync in both directions so there is no second source of truth:
   editing here writes through to the panel and to the saved draft. */
function bindQuickGen() {
  const box = $('#quick-gen');
  if (!box || box._bound) return;
  box._bound = true;

  $('#qg-size').addEventListener('change', ev => {
    const v = ev.target.value;
    const sizeSel = $('#draw-size');
    if (sizeSel) {
      if (![...sizeSel.options].some(o => o.value === v)) {
        const opt = document.createElement('option');
        opt.value = v;
        const [a, b] = v.split('x');
        opt.textContent = `自定义 ${a}×${b}`;
        sizeSel.appendChild(opt);
      }
      sizeSel.value = v;
      sizeSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (v === 'custom') {
      const w = $('#draw-w');
      const h = $('#draw-h');
      if (w) $('#qg-w').value = w.value;
      if (h) $('#qg-h').value = h.value;
    } else {
      applyRecommendedFor(v);
    }
    renderQuickGen();
    saveDrawDraft();
  });

  ['#qg-w', '#qg-h'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => {
      const sizeSel = $('#draw-size');
      // typing a width/height means the size is custom: without this the panel
      // stayed on a preset and currentSize() kept returning the preset value
      if (sizeSel && sizeSel.value !== 'custom') {
        sizeSel.value = 'custom';
        sizeSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const target = id === '#qg-w' ? $('#draw-w') : $('#draw-h');
      if (target) {
        target.value = el.value;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      }
      saveDrawDraft();
    });
  });

  // 步数 / CFG 已从界面移除，固定走后端的分辨率预设，不再需要镜像输入框。
}

/* Mirror the panel state into the composer controls.

   Hidden entirely unless a drawing backend is running, because in chat mode
   these numbers mean nothing. */
function renderQuickGen() {
  const box = $('#quick-gen');
  if (!box) return;
  const drawing = comfyReady() || state.drawBackend === 'qwen' || state.drawBackend === 'comfy';
  box.hidden = !drawing;
  if (!drawing) return;

  // 面板第一次在 Qwen 模式下打开时，把尺寸列表和草稿按 Qwen 的预设铺一遍。
  // 步数 / CFG 已经不在界面上，由后端按分辨率预设决定，这里只需要把
  // 尺寸相关的状态对齐一次。
  if (!state._qwenSeeded && comfyReady()) {
    // Build the size options first: a saved 'custom' cannot be assigned to a
    // select that has no such option yet, which left the composer stuck.
    applyFamilyDefaults({ family: 'sdxl', defaults: qwenDefaults() });
    restoreDrawDraft();
    applyQwenDefaults(undefined, true);
    state._qwenSeeded = true;
  }

  const size = currentSize();
  const sel = $('#qg-size');
  const panelSel = $('#draw-size');
  if (sel) {
    // Respect the panel's explicit 「自定义」 even when the numbers happen to
    // match a preset - otherwise typing 2048x1152 flipped the dropdown back to
    // the preset and hid the number inputs mid-edit.
    const panelIsCustom = panelSel && panelSel.value === 'custom';
    if (panelIsCustom) {
      sel.value = 'custom';
    } else if ([...sel.options].some(o => o.value === size)) {
      sel.value = size;
    } else {
      sel.value = 'custom';
    }
  }

  const isCustom = sel && sel.value === 'custom';
  const cbox = $('#qg-custom');
  if (cbox) cbox.hidden = !isCustom;
  if (isCustom) {
    const [w, h] = size.split('x');
    const qw = $('#qg-w');
    const qh = $('#qg-h');
    if (qw && document.activeElement !== qw) qw.value = w;
    if (qh && document.activeElement !== qh) qh.value = h;
  }

  const steps = $('#qg-steps');
  const cfg = $('#qg-cfg');
  const ps = $('#draw-steps');
  const pc = $('#draw-cfg');
  if (steps && ps && document.activeElement !== steps) steps.value = ps.value;
  if (cfg && pc && document.activeElement !== cfg) cfg.value = pc.value;
}

function currentSize() {
  const sel = $('#draw-size');
  // 832x832 is the SD-era factory default; when Qwen drives, 2K is the fallback.
  const fallback = state.drawBackend === 'comfy' || comfyReady()
    ? `${qwenDefaults().width}x${qwenDefaults().height}`
    : '832x832';
  if (!sel) return fallback;
  if (sel.value !== 'custom') return sel.value || fallback;
  const w = snapSize(Number(($('#draw-w') || {}).value));
  const h = snapSize(Number(($('#draw-h') || {}).value));
  return `${w}x${h}`;
}

/* Round to a multiple of 8 and clamp to what the services accept. */
/* Presets served by the hub: size -> recommended steps / cfg.

   Kept server-side so the numbers live next to the measurements that produced
   them, and the UI just follows. */
function qwenPresets() {
  return state.qwenPresets || [];
}

/* The preset matching a size, or the nearest by pixel count. */
function presetForSize(size) {
  const list = qwenPresets();
  if (!list.length) return null;
  const [w, h] = String(size).split('x').map(Number);
  const exact = list.find(p => p.width === w && p.height === h);
  if (exact) return exact;
  const area = (w || 0) * (h || 0);
  return list.reduce((best, p) =>
    Math.abs(p.width * p.height - area) < Math.abs(best.width * best.height - area) ? p : best);
}

/* Apply the steps/cfg that suit a size, but only when the user has not dialled
   them in by hand - an explicit choice must survive a size change. */
function applyRecommendedFor(size, force) {
  const p = presetForSize(size);
  if (!p) return;
  // leave a hand-picked value alone unless the caller insists
  if (!force && state.manualSteps && state.manualCfg) return;
  const stepsEl = $('#draw-steps');
  const cfgEl = $('#draw-cfg');
  if (stepsEl && (force || !state.manualSteps)) stepsEl.value = String(p.steps);
  if (cfgEl && (force || !state.manualCfg)) cfgEl.value = String(p.cfg);
  const out = $('#draw-cfg-val');
  if (out) out.textContent = Number(cfgEl ? cfgEl.value : p.cfg).toFixed(1);
  const qs = $('#qg-steps');
  const qc = $('#qg-cfg');
  if (qs && (force || !state.manualSteps)) qs.value = String(stepsEl ? stepsEl.value : p.steps);
  if (qc && (force || !state.manualCfg)) qc.value = String(cfgEl ? cfgEl.value : p.cfg);
}

function snapSize(n) {
  if (!isFinite(n) || n <= 0) return qwenDefaults().height;
  // 16, not 8: the latent is half the target and must be a multiple of 8, so a
  // target of 1920x1080 would silently come back as 1920x1088.
  const max = maxSizeForBackend();
  return Math.max(256, Math.min(max, Math.round(n / 16) * 16));
}

/* The largest edge the current backend accepts. */
function maxSizeForBackend() {
  // Qwen handles 2K comfortably on 12 GB; SD's WebUI clamps much lower.
  return (comfyReady() || state.drawBackend === 'comfy') ? 4096 : 1536;
}

/* Show or hide the two number inputs and explain any problem with the values. */
/* Words that push the model toward grain.

   "detailed skin texture, visible pores" roughly doubles flat-area noise
   (1.37 -> 1.93 in measurement) because at this canvas size a pore is a few
   pixels wide - indistinguishable from sampling chatter.

   It is not always wrong: in a tight face shot the pores have enough pixels to
   actually be pores. So the hint only fires when the prompt does not also ask
   for a close-up. */
const GRAIN_WORDS = [
  /visible\s+pores?/i, /skin\s+pores?/i, /毛孔/,
  /detailed\s+skin\s+texture/i, /skin\s+texture/i, /皮肤纹理/, /肤质纹理/,
  /every\s+wrinkles?/i, /每条皱纹/, /细纹密布/,
  /hyper\s*-?\s*realistic\s+skin/i, /超写实皮肤/,
  /pores?/i,
];

/* Prompts that legitimately want pore-level detail. */
const CLOSEUP_WORDS = [
  /close\s*-?\s*up/i, /macro/i, /特写/, /微距/, /大特写/,
  /face\s+only/i, /portrait\s+of\s+the\s+face/i, /脸部特写/,
];

/* Built as HTML so the two things the reader needs can be emphasised: what
   went wrong, and what to type instead. */
const GRAIN_HINT_HTML =
  '提示词在要<em>很细的皮肤纹理</em>（毛孔、皮肤纹理这类）。'
  + '当前画面尺寸下，一层毛孔只有几个像素宽，渲染出来就是<em>颗粒噪点</em>'
  + '——皮肤显脏主要就是它。'
  + '想干净就换成「<em>干净光滑的皮肤 / soft skin</em>」；'
  + '确实要脸部大特写时可以忽略这条。';

/* Show or hide the grain hint for the current prompt. */
function renderPromptNote() {
  const note = $('#draw-prompt-note');
  const box = $('#draw-prompt');
  if (!note || !box) return;
  const text = box.value || '';
  const wantsGrain = GRAIN_WORDS.some(re => re.test(text));
  const isCloseUp = CLOSEUP_WORDS.some(re => re.test(text));
  const show = wantsGrain && !isCloseUp;
  note.hidden = !show;
  if (!show) return;
  const target = $('#draw-prompt-note-text');
  if (target) target.innerHTML = GRAIN_HINT_HTML;
  else note.innerHTML = GRAIN_HINT_HTML;
}

function syncSizeUi(fam) {
  const sel = $('#draw-size');
  const box = $('#draw-size-custom');
  const note = $('#draw-size-note');
  if (!sel || !box) return;
  // The input handlers cannot pass the family, so remember the last one that
  // applied. Without this the SDXL hint never fires while typing.
  if (fam) state.drawFamily = fam;
  const family = state.drawFamily || (state.sd && state.sd.family) || 'sd15';
  const custom = sel.value === 'custom';
  box.hidden = !custom;
  if (!note) return;

  if (!custom) {
    note.textContent = '';
    note.className = 'size-note';
    return;
  }

  const w = Number(($('#draw-w') || {}).value);
  const h = Number(($('#draw-h') || {}).value);
  const famName = family;
  const msgs = [];
  let level = '';

  if (!isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) {
    msgs.push('宽高要填正整数');
    level = 'bad';
  } else {
    // Must match snapSize(): 16, not 8. Saying 8 while snapping to 16 is a lie
    // the user notices the moment the file comes back 896 instead of 900.
    if (w % 16 || h % 16) {
      msgs.push(`会从 ${Math.round(w)}×${Math.round(h)} 对齐到 ${snapSize(w)}×${snapSize(h)}`);
      level = 'warn';
    }
    const maxEdge = maxSizeForBackend();
    if (w < 256 || h < 256 || w > maxEdge || h > maxEdge) {
      msgs.push(`超出 256-${maxEdge}，会被夹到边界`);
      level = 'bad';
    }
    const px = w * h;
    // a rough ceiling for 12 GB: this is where SD starts swapping to system RAM
    if (px > 1536 * 1536) {
      msgs.push('这个尺寸很大，12G 显存可能要分块，会变慢');
      level = level || 'warn';
    }
    if (famName === 'sd15' && Math.max(w, h) > 1024) {
      msgs.push('SD1.5 超过 1024 容易出现重复主体');
      level = level || 'warn';
    }
    if (famName === 'sdxl' && Math.max(w, h) < 768) {
      msgs.push('SDXL 低于 768 会糊');
      level = level || 'warn';
    }
    if (!msgs.length) {
      msgs.push(`将生成 ${snapSize(w)}×${snapSize(h)}`);
    } else if (level === 'warn') {
      // append the concrete output size so there is no guessing
      msgs.push(`实际出图 ${snapSize(w)}×${snapSize(h)}`);
    }
  }
  note.textContent = msgs.join('；');
  note.className = 'size-note' + (level ? ' ' + level : '');
}

/* Fill the number inputs from a preset value so switching away from 自定义
   keeps whatever was last on screen instead of jumping somewhere unexpected. */
function seedSizeInputs(value) {
  if (!value || value === 'custom') return;
  const [w, h] = String(value).split('x').map(Number);
  const iw = $('#draw-w');
  const ih = $('#draw-h');
  if (iw && isFinite(w)) iw.value = w;
  if (ih && isFinite(h)) ih.value = h;
}

function bindSizeInputs() {
  const sel = $('#draw-size');
  if (!sel || sel._sizeBound) return;
  sel._sizeBound = true;

  sel.addEventListener('change', () => {
    sel.dataset.touched = '1';
    if (sel.value === 'custom') {
      // start from whatever preset was showing, so the user edits a sane value
      const prev = [...sel.options].find(o => o.value !== 'custom' && o.defaultSelected);
      seedSizeInputs(sel.dataset.prev || (prev && prev.value) || '832x832');
    } else {
      seedSizeInputs(sel.value);
    }
    sel.dataset.prev = sel.value === 'custom'
      ? (sel.dataset.prev || '832x832') : sel.value;
    syncSizeUi();
    // a new resolution brings its own step count unless the user set one
    applyRecommendedFor(currentSize());
    saveDrawDraft();
  });

  ['#draw-w', '#draw-h'].forEach(id => {
    const el = $(id);
    if (el) {
      el.addEventListener('input', () => {
        el.dataset.touched = '1';
        syncSizeUi();
        saveDrawDraft();
      });
    }
  });

  // A step count or cfg the user typed is their choice: changing the
  // resolution must not quietly replace it.
  // warn about grain-inducing prompt words as they are typed
  const promptEl = $('#draw-prompt');
  if (promptEl) {
    promptEl.addEventListener('input', () => renderPromptNote());
  }

  const stepsEl = $('#draw-steps');
  if (stepsEl) {
    stepsEl.addEventListener('input', () => { state.manualSteps = true; });
  }
  const cfgEl = $('#draw-cfg');
  if (cfgEl) {
    cfgEl.addEventListener('input', () => { state.manualCfg = true; });
  }

  const swap = $('#draw-swap');
  if (swap) {
    swap.addEventListener('click', () => {
      const iw = $('#draw-w');
      const ih = $('#draw-h');
      const sel = $('#draw-size');
      if (!iw || !ih || !sel) return;
      // Swap whatever the panel is currently asking for, not just the two
      // inputs: when a preset was selected those inputs are only a mirror, so
      // swapping them changed nothing that currentSize() reports.
      const [cw, ch] = (sel.value === 'custom' ? currentSize() : sel.value).split('x');
      const a = Number(cw) || Number(iw.value) || qwenDefaults().width;
      const b = Number(ch) || Number(ih.value) || qwenDefaults().height;
      // a swapped size is by definition a custom one
      if (![...sel.options].some(o => o.value === `${b}x${a}`)) {
        const opt = document.createElement('option');
        opt.value = `${b}x${a}`;
        opt.textContent = `自定义 ${b}×${a}`;
        sel.appendChild(opt);
      }
      sel.value = `${b}x${a}`;
      if (sel.value !== `${b}x${a}`) {
        sel.value = 'custom';
        iw.value = b;
        ih.value = a;
      } else {
        iw.value = b;
        ih.value = a;
      }
      syncSizeUi();
      saveDrawDraft();
    });
  }
}

/* 尺寸下拉统一由 hub 的分辨率预设生成。

   之前这里靠 rebuildSizeOptions 在「切换模型族」时才重建，导致刚打开画一张
   看到的是 index.html 里写死的 SD 时代三项（768×1024 / 1024×768 /
   1024×1024），和实际出图的 2K 预设对不上。现在启动拿到 /api/state 里的
   qwenPresets 就重建，并且保留用户已经选中的那一项。 */
function rebuildSizeOptionsFromHub() {
  const sel = $('#draw-size');
  if (!sel) return;
  const presets = qwenPresets();
  if (!presets.length) return;      // 还没拿到 /api/state，保持现状

  // 列表没变就不动 DOM，免得每 4 秒轮询都把下拉重建一遍
  const sig = presets.map(p => `${p.width}x${p.height}`).join(',');
  const keep = sel.value;
  if (sel._hubSig === sig) {
    // 只是确保当前值仍然有效
    if (keep && [...sel.options].some(o => o.value === keep)) return;
  }
  sel._hubSig = sig;

  sel.innerHTML = presets.map(p =>
    `<option value="${p.width}x${p.height}">${p.label} ${p.width}×${p.height}</option>`
  ).join('') + '<option value="custom">自定义…</option>';

  // 优先保住用户当前的选择；没有就落到第一个（2K 宽屏）
  if (keep && [...sel.options].some(o => o.value === keep)) {
    sel.value = keep;
  } else {
    sel.value = `${presets[0].width}x${presets[0].height}`;
  }
  seedSizeInputs(sel.value);
  syncSizeUi();
}

function rebuildSizeOptions(fam, defaults) {
  const sel = $('#draw-size');
  if (!sel) return;
  const cur = sel.value;
  // Ordered high resolution first and defaulted to the top entry: Qwen-Image is
  // natively high-res, and starting at 512/832 was leaving quality on the table.
  //
  // Every value must be divisible by 16. The latent is half the target size and
  // must itself be a multiple of 8, so a target of 1920x1080 produces 1920x1088
  // - the requested size has to survive that rounding.
  const base = fam === 'sdxl'
    ? [['2048x1152', '2K 宽屏 2048×1152'],
       ['1920x1088', '1080p 宽屏 1920×1088'],
       ['1280x720', '720p 宽屏 1280×720'],
       ['1088x1920', '竖屏 1088×1920'],
       ['1328x1328', '方形 1328×1328'],
       ['1024x1024', '方形 1024×1024'],
       ['896x1152', '竖版 896×1152']]
    : [['2048x1152', '2K 宽屏 2048×1152'],
       ['1920x1088', '1080p 宽屏 1920×1088'],
       ['1280x720', '720p 宽屏 1280×720'],
       ['1088x1920', '竖屏 1088×1920'],
       ['1328x1328', '方形 1328×1328'],
       ['1024x1024', '方形 1024×1024'],
       ['1024x768', '横版 1024×768']];
  // 「自定义」stays available at the end, so a user who typed their own numbers
  // does not lose that choice just because the model family changed
  sel.innerHTML = base.map(([v, label], i) =>
    `<option value="${v}"${i === 0 ? ' selected' : ''}>${label}</option>`).join('')
    + '<option value="custom">自定义…</option>';
  // keep the user's choice if it still exists in the new list
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
  else sel.value = base[0][0];
  seedSizeInputs(sel.value);
  syncSizeUi(fam);
}

async function switchDrawModel(name) {
  if (state.sdSwitching || sameCheckpoint(name, sdCurrentName())) return;
  if (!sdReady()) { toast(sdHint(), 'err'); return; }
  state.sdSwitching = true;
  state.sdSwitchTarget = name;
  const hit = ((state.sd && state.sd.checkpoints) || []).find(c => sameCheckpoint(c.name, name));
  const short = (hit && hit.display) || name.split(' [')[0].replace(/\.(safetensors|ckpt)$/i, '');
  $('#draw-status').textContent = `切换中 → ${short}（加载要 20-60 秒，别关窗口）`;
  $('#draw-go').disabled = true;
  renderDrawCheckpoints();

  const t0 = Date.now();
  try {
    const r = await fetch('/api/sd/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkpoint: name }),
    }).then(x => x.json());
    if (!r.ok) throw new Error(r.message || '切换失败');
    await pollState(true);
    const secs = r.seconds != null ? r.seconds : ((Date.now() - t0) / 1000).toFixed(1);
    // SD1.5 and SDXL want different sizes / cfg; adopting the new model's
    // recommended values avoids 512px SDXL (mushy) and 1024px SD1.5 (twin heads)
    applyFamilyDefaults(hit);
    toast(`已切换到 ${short}（${secs}s）`, 'ok');
    $('#draw-status').textContent = `已切换 · ${short}（${secs}s）`;
  } catch (e) {
    toast('切换失败：' + e.message, 'err');
    $('#draw-status').textContent = '切换失败：' + e.message;
    await pollState(true);
  } finally {
    state.sdSwitching = false;
    state.sdSwitchTarget = null;
    $('#draw-go').disabled = false;
    renderDrawCheckpoints();
  }
}

/* Put the saved drawing draft back into the panel's fields. */
/* Remember the size-related settings before something calls
   applyFamilyDefaults(), which ends with saveDrawDraft() and would otherwise
   overwrite them with the family defaults. */
function snapshotSizeSettings() {
  const s = state.settings || {};
  // Also capture the live control values: applyFamilyDefaults rewrites both
  // the settings object and the DOM, so neither alone is enough to restore.
  return {
    drawSize: s.drawSize, drawWidth: s.drawWidth,
    drawHeight: s.drawHeight, drawCfg: s.drawCfg, drawSteps: s.drawSteps,
    selValue: ($('#draw-size') || {}).value,
    domW: ($('#draw-w') || {}).value,
    domH: ($('#draw-h') || {}).value,
    domCfg: ($('#draw-cfg') || {}).value,
  };
}

function restoreSizeSettings(snap, opts) {
  if (!snap) return;
  const keepCfg = !(opts && opts.keepCfg === false);
  const s = state.settings;
  if (snap.drawSize != null) s.drawSize = snap.drawSize;
  if (snap.drawWidth != null) s.drawWidth = snap.drawWidth;
  if (snap.drawHeight != null) s.drawHeight = snap.drawHeight;
  if (keepCfg) {
    if (snap.drawCfg != null) s.drawCfg = snap.drawCfg;
    if (snap.drawSteps != null) s.drawSteps = snap.drawSteps;
  }
  saveSettings();
  // put the controls back too, otherwise the panel shows the defaults
  const sel = $('#draw-size');
  if (sel && snap.selValue) {
    if ([...sel.options].some(o => o.value === snap.selValue)) sel.value = snap.selValue;
  }
  const w = $('#draw-w'); const h = $('#draw-h'); const c = $('#draw-cfg');
  if (w && snap.domW) w.value = snap.domW;
  if (h && snap.domH) h.value = snap.domH;
  if (c && snap.domCfg) { c.value = snap.domCfg; }
  syncSizeUi();
}

function restoreDrawDraft() {
  const s = state.settings || {};
  const set = (sel, val) => { const el = $(sel); if (el != null && val != null) el.value = val; };
  set('#draw-neg', s.drawNegative);
  // A saved size means the user chose it deliberately. The factory defaults
  // ('832x832' from the SD era) do not count: restoring them would override the
  // 2K that applyFamilyDefaults just set.
  const userSized = s.drawSize != null && s.drawSize !== '832x832'
    && !(s.drawWidth === 832 && s.drawHeight === 832);
  const hadSize = userSized;

  // The saved preset may not exist in the current family's list (832x832 is an
  // SD1.5 size, absent from the SDXL list). Assigning it would be dropped and
  // leave the select blank, so add the option first.
  const sel = $('#draw-size');
  if (sel && s.drawSize && s.drawSize !== 'custom'
      && ![...sel.options].some(o => o.value === s.drawSize)) {
    const opt = document.createElement('option');
    opt.value = s.drawSize;
    const [ow, oh] = String(s.drawSize).split('x');
    opt.textContent = `自定义 ${ow}×${oh}`;
    sel.appendChild(opt);
  }
  if (userSized) {
    set('#draw-size', s.drawSize);
    set('#draw-w', s.drawWidth);
    set('#draw-h', s.drawHeight);
  }
  set('#draw-steps', s.drawSteps);
  set('#draw-cfg', s.drawCfg);
  set('#draw-seed', s.drawSeed);
  set('#draw-prompt', s.drawPrompt);
  const cfgVal = $('#draw-cfg-val');
  if (cfgVal) cfgVal.textContent = Number(s.drawCfg || 7).toFixed(1);
  // make the custom row visible again if that is what was saved
  syncSizeUi();
  return hadSize;
}

/* Remember whatever is in the drawing fields, so it survives a close/restart. */
/* Anything that changes the drawing settings writes them through, so the
   panel reopens exactly as it was left. The explicit button only stamps a
   timestamp and shows a toast - the values are already saved. */
function saveDrawDraft(markSaved) {
  const get = (sel) => { const el = $(sel); return el ? el.value : null; };
  const prompt = get('#draw-prompt');
  if (prompt != null) state.settings.drawPrompt = prompt;
  const neg = get('#draw-neg');
  if (neg != null) state.settings.drawNegative = neg;
  const size = get('#draw-size');
  // 'custom' alone loses the numbers, so remember those separately
  if (size != null) state.settings.drawSize = size;
  const cw = get('#draw-w');
  const ch = get('#draw-h');
  if (cw != null) state.settings.drawWidth = Number(cw) || 832;
  if (ch != null) state.settings.drawHeight = Number(ch) || 832;
  const steps = get('#draw-steps');
  if (steps != null) state.settings.drawSteps = Number(steps) || 26;
  const cfg = get('#draw-cfg');
  if (cfg != null) state.settings.drawCfg = Number(cfg) || 7;
  const seed = get('#draw-seed');
  if (seed != null) state.settings.drawSeed = Number(seed);
  if (markSaved) state.settings.drawSavedAt = Date.now();
  saveSettings();
  if (markSaved) showDrawSavedAt();
}

/* "已保存 17:42" note next to the buttons */
function showDrawSavedAt() {
  const el = $('#draw-saved-at');
  if (!el) return;
  const ts = state.settings.drawSavedAt;
  if (!ts) { el.textContent = ''; return; }
  const t = new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  el.textContent = `已保存 ${t}`;
}

/* The Qwen-Image panel reuses the drawing modal (same prompt, size and
   button) but talks to ComfyUI instead of the SD WebUI. A flag on the state
   decides which backend the generate button reaches. */
/* The single source of truth for Qwen's generation parameters.
   Turbo is distilled for 8 steps at cfg 1.0; raising cfg softens the texture.
   Every place that needs these numbers reads them here instead of repeating
   literals, which is how the panel and the chat path drifted apart before. */
/* Fallback values, used before the hub's preset table arrives. The hub sends
   the measured ones; see comfy_backend.QWEN_PRESETS for how they were chosen. */
const QWEN_FALLBACK = { width: 2048, height: 1152, steps: 12, cfg: 1 };

/* The active preset: the one matching the current size, else the first. */
function qwenDefaults(size) {
  const list = qwenPresets();
  if (!list.length) return QWEN_FALLBACK;
  const p = size ? presetForSize(size) : list[0];
  return p || QWEN_FALLBACK;
}

/* Push the preset's values into the drawing controls.

   `keepManual` leaves a value the user typed alone: changing the resolution
   should not silently overwrite a step count they picked by hand. */
function applyQwenDefaults(size, keepManual) {
  const d = qwenDefaults(size);
  const cfg = $('#draw-cfg');
  const steps = $('#draw-steps');
  if (cfg && !(keepManual && state.manualCfg)) cfg.value = String(d.cfg);
  if (steps && !(keepManual && state.manualSteps)) steps.value = String(d.steps);
  const out = $('#draw-cfg-val');
  if (out) out.textContent = Number(cfg ? cfg.value : d.cfg).toFixed(1);
  const qs = $('#qg-steps');
  const qc = $('#qg-cfg');
  if (qs && !(keepManual && state.manualSteps)) qs.value = String(steps ? steps.value : d.steps);
  if (qc && !(keepManual && state.manualCfg)) qc.value = String(cfg ? cfg.value : d.cfg);
  renderPromptNote();
  const note = $('#draw-family-note');
  if (note) {
    note.textContent = `Qwen-Image 2.1 Turbo · ${d.width}×${d.height}，`
      + `${steps ? steps.value : d.steps} 步，CFG ${Number(cfg ? cfg.value : d.cfg).toFixed(1)}`;
  }
}

function openQwen(prefill) {
  state.drawBackend = 'comfy';
  const title = $('#draw-title');
  if (title) title.textContent = 'Qwen 图像';
  const modal = $('#draw-modal');
  if (!modal) return;
  const c = state.comfy || {};
  if (!c.up) {
    toast('Qwen 图像没在运行，先点侧栏的“启动”', 'err');
    return;
  }
  if (!c.ready) {
    const missing = (c.models || []).filter(m => !m.ok).map(m => m.role);
    toast('Qwen 图像缺模型：' + (missing.join('、') || '未知'), 'err');
    return;
  }

  // Restore first, decide second. restoreDrawDraft puts the saved size (custom
  // or preset) back into the controls; only when there is nothing to restore do
  // we fall back to Qwen's native 1024. Doing this in the other order meant the
  // saved numbers were overwritten every time the panel opened.
  // Values come from one place only (the hub's preset table), so the panel, the chat
  // path and the backend cannot drift apart. The <select> must contain its
  // options before a value can be assigned, hence applyFamilyDefaults first.
  const sizeSnap = snapshotSizeSettings();
  applyFamilyDefaults({ family: 'sdxl', defaults: qwenDefaults() });
  restoreSizeSettings(sizeSnap, { keepCfg: false });
  applyQwenDefaults(currentSize(), true);
  let hadDraft = false;
  if (prefill == null) hadDraft = restoreDrawDraft();
  if (!hadDraft) {
    const iw = $('#draw-w');
    const ih = $('#draw-h');
    if (iw) iw.value = qwenDefaults().width;
    if (ih) ih.value = qwenDefaults().height;
  }

  const note = $('#draw-family-note');
  if (note) note.textContent = 'Qwen-Image 2.1 Turbo · 默认 2K，8 步，CFG 1.0';
  if (prefill != null) $('#draw-prompt').value = prefill;

  // controlnet is an SD concept; hide it while Qwen drives
  const cn = $('#draw-cn-on');
  if (cn) {
    const block = cn.closest('.cn-block');
    if (block) block.hidden = true;
  }
  const cp = $('#draw-ckpts');
  if (cp) cp.hidden = true;

  bindSizeInputs();
  syncSizeUi('sdxl');
  $('#draw-status').textContent = '';
  modal.classList.add('open');
  setTimeout(() => $('#draw-prompt').focus(), 120);
}
function openDraw(prefill) {
  state.drawBackend = 'qwen';
  const title = $('#draw-title');
  if (title) title.textContent = 'Qwen 绘图';
  if (prefill != null) $('#draw-prompt').value = prefill;
  // 先按 hub 的预设把尺寸列表铺好，再恢复草稿里存的那一项，
  // 这样打开时看到的就是实际会用的尺寸。
  rebuildSizeOptionsFromHub();
  restoreDrawDraft();
  bindSizeInputs();
  syncSizeUi();
  showDrawSavedAt();
  $('#draw-status').textContent = '';
  const modal = $('#draw-modal');
  modal.classList.add('open');
  setTimeout(() => $('#draw-prompt').focus(), 120);
}

/* ---------------------------------------------------------------- 语音输入
   MediaRecorder captures WebM/Opus, which the local whisper service decodes
   directly - no ffmpeg, no temp files in the browser. Recording is disabled
   while another recording is running so the button cannot get out of sync. */
const Recorder = {
  media: null,
  chunks: [],
  active: false,
  startedAt: 0,
  maxMs: 60000,          // hard stop at 60 s so a forgotten recording ends
  _timer: null,
};

async function startRecording() {
  if (Recorder.active) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    toast('这个浏览器不支持录音', 'err');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast('拿不到麦克风权限：' + (e.message || e), 'err');
    return;
  }
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : '';
  let rec;
  try {
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    toast('录音初始化失败：' + (e.message || e), 'err');
    return;
  }
  Recorder.media = rec;
  Recorder.chunks = [];
  Recorder.active = true;
  Recorder.startedAt = Date.now();

  rec.ondataavailable = ev => { if (ev.data && ev.data.size) Recorder.chunks.push(ev.data); };
  rec.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    clearTimeout(Recorder._timer);
    Recorder.active = false;
    setMicState('idle');
    const blob = new Blob(Recorder.chunks, { type: rec.mimeType || 'audio/webm' });
    Recorder.chunks = [];
    if (blob.size < 1200) {           // basically silence / accidental tap
      toast('录音太短，没听到内容');
      return;
    }
    await transcribeBlob(blob);
  };

  rec.start();
  setMicState('recording');
  Recorder._timer = setTimeout(() => {
    if (Recorder.active) { stopRecording(); toast('录音到 60 秒上限，已停止'); }
  }, Recorder.maxMs);
}

function stopRecording() {
  if (!Recorder.active || !Recorder.media) return;
  try { Recorder.media.stop(); } catch { /* already stopped */ }
}

function setMicState(mode) {
  const btn = $('#mic');
  if (!btn) return;
  btn.classList.toggle('rec', mode === 'recording');
  btn.classList.toggle('busy', mode === 'busy');
  btn.title = mode === 'recording' ? '点击停止录音'
    : mode === 'busy' ? '识别中…'
    : '点击开始录音（再点一次结束）';
}

async function transcribeBlob(blob) {
  setMicState('busy');
  const input = $('#input');
  const before = input.value;
  toast('识别中…');
  try {
    const r = await fetch('/api/stt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
    }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
    if (!r.ok) {
      toast(r.message || '识别失败', 'err');
      return;
    }
    const text = (r.text || '').trim();
    if (!text) { toast('没听清，再试一次'); return; }
    // append rather than replace, so dictation can continue an existing draft
    input.value = before ? `${before}${/\s$/.test(before) ? '' : ' '}${text}` : text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    autoGrow();
    input.focus();
    toast(`已转写（${r.seconds || 0}s 音频）`, 'ok');
  } finally {
    setMicState('idle');
  }
}

/* ------------------------------------------------------------------ ControlNet
   The extension does the real work; we only carry a reference image plus a
   model choice to the backend. The image is sent as a data URL so nothing has
   to be written to disk for a one-off generation. */
function renderControlnetModels() {
  const sel = $('#draw-cn-model');
  if (!sel) return;
  const list = (state.sd && state.sd.controlnet) || [];
  const cur = state.settings.cnModel || '';
  if (!list.length) {
    sel.innerHTML = '<option value="">（没有找到 ControlNet 模型）</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = list.map(m =>
    `<option value="${escapeHtml(m.key)}"${m.key === cur ? ' selected' : ''}>`
    + `${escapeHtml(m.label)}</option>`).join('');
  if (!cur && list[0]) state.settings.cnModel = list[0].key;
}

/* Shrink the reference image before upload: SD only needs the structure, and a
   phone photo would otherwise be several MB through the local socket. */
function readControlImage(file, maxEdge = 1024) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('不是有效图片'));
      img.onload = () => {
        const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve({ dataUrl: cv.toDataURL('image/jpeg', 0.9), width: w, height: h,
                  name: file.name, bytes: file.size });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function showControlPreview(info) {
  const box = $('#draw-cn-preview');
  if (!box) return;
  if (!info) {
    box.hidden = true;
    $('#draw-cn-drop').hidden = true;
    return;
  }
  box.hidden = false;
  $('img', box).src = info.dataUrl;
  $('.cn-meta', box).textContent =
    `${info.width}×${info.height} · ${Math.round((info.bytes || 0) / 1024)} KB`;
  $('#draw-cn-drop').hidden = false;
}

/* What the backend expects for the controlnet field, or null when disabled. */
function controlnetPayload() {
  if (!$('#draw-cn-on') || !$('#draw-cn-on').checked) return null;
  if (!state.cnImage) {
    toast('ControlNet 已启用但还没选参考图', 'err');
    return false;   // false = abort
  }
  return {
    model: $('#draw-cn-model').value,
    image: state.cnImage.dataUrl,
    weight: Number($('#draw-cn-weight').value) || 1,
    guidance_end: Number($('#draw-cn-end').value) || 1,
    module: 'none',      // the picture is already the control map
  };
}

async function generateImage(opts = {}) {
  const prompt = (opts.prompt || '').trim();
  if (!prompt) { toast('先写点提示词', 'err'); return null; }

  // Qwen-Image goes through ComfyUI; everything else through the SD WebUI.
  // They are separate services, so the request shape differs.
  // Which service renders this? drawBackend only records the last panel that
  // was opened, so a new conversation (or typing straight into the box) would
  // use a stale value. Decide from what is actually running instead - the two
  // never coexist, so the running one is the only one that can answer.
  const useQwen = comfyReady() || state.drawBackend === 'qwen' || state.drawBackend === 'comfy';
  if (useQwen) {
    if (!((state.comfy || {}).ready)) {
      toast('Qwen 图像没就绪', 'err');
      return null;
    }
    const [qw, qh] = String(opts.size || '2048x1152').split('x').map(Number);
    const rq = await fetch('/api/comfy/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt,
        negative_prompt: opts.negative || '',
        width: qw, height: qh,
        steps: opts.steps, cfg_scale: opts.cfg,
        seed: opts.seed,
      }),
    }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
    if (!rq.ok) { toast(rq.message || '生成失败', 'err'); return null; }
    return rq;
  }

  if (!sdReady()) { toast(sdHint(), 'err'); return null; }

  const [w, h] = String(opts.size || '832x832').split('x').map(Number);
  const r = await fetch('/api/sd/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      negative_prompt: opts.negative || '',
      width: w, height: h,
      steps: opts.steps, cfg_scale: opts.cfg,
      seed: opts.seed, batch_size: opts.batch,
      checkpoint: opts.checkpoint || undefined,
      controlnet: opts.controlnet || undefined,
    }),
  }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
  if (!r.ok) { toast(r.message || '生成失败', 'err'); return null; }
  return r;
}

async function openLog(id) {
  const m = modelOf(id);
  state.currentLogModel = id;
  $('#log-title').textContent = `${m.label} · 服务日志`;
  $('#log-body').textContent = '读取中…';
  $('#log-modal').classList.add('open');
  try {
    const r = await fetch('/api/log?model=' + encodeURIComponent(id));
    const data = await r.json();
    const body = $('#log-body');
    body.textContent = data.log || '（日志为空）';
    body.parentElement.scrollTop = body.parentElement.scrollHeight;
  } catch (e) {
    $('#log-body').textContent = '读取日志失败：' + e;
  }
}

function openInfo(id) {
  const t = $('#info-title');
  if (t) t.textContent = '模型信息';

  const m = modelOf(id);
  $('#info-body').innerHTML = `
    <h4 style="margin-top:0">${escapeHtml(m.label)}</h4>
    <p style="color:var(--text-dim);font-size:12.8px;margin-top:0">${escapeHtml(m.about || m.blurb)}</p>
    <dl class="kv">
      <dt>状态</dt><dd>${m.up ? '运行中' : (m.loading ? '加载中' : '未启动')}</dd>
      <dt>接口</dt><dd>http://127.0.0.1:${m.port}/v1</dd>
      <dt>上下文</dt><dd>${m.n_ctx || m.ctx} tokens</dd>
      <dt>模型名</dt><dd>${escapeHtml(m.model || '—')}</dd>
      <dt>启动脚本</dt><dd>${escapeHtml(m.bat || '')}</dd>
      <dt>桌面快捷方式</dt><dd>${escapeHtml(m.shortcut || '')}</dd>
    </dl>
    <h4>怎么用</h4>
    <p style="color:var(--text-dim);font-size:12.8px">
      这个窗口就是专用聊天端：左侧选择模型，直接输入即可。模型服务由 hub 管理，
      不需要再单独双击 bat。想只换模型就点卡片上的“停止”；<b style="color:var(--text)">关掉本窗口会卸载模型、释放显存</b>，下次打开再重新加载。
    </p>`;
  $('#info-modal').classList.add('open');
}

/* Picture viewer with zoom and pan.
   A 1024 px render shown scaled-to-fit is too small to judge detail, so the
   viewer starts fitted but can zoom from 10% to 800%, drag to pan, and jump to
   1:1 for pixel-level inspection. */
const Viewer = {
  scale: 1,          // 1 = fitted to the window
  fitScale: 1,       // scale at which the whole picture fits
  natW: 0,
  natH: 0,
  open: false,
  bound: false,
};

function viewerApply(drag) {
  const img = $('#viewer-img');
  const label = $('#viewer-zoom');
  if (!img || !Viewer.natW) return;
  const px = Math.max(1, Math.round(Viewer.natW * Viewer.scale));
  img.style.width = px + 'px';
  img.style.height = 'auto';
  // 100% means one image pixel per screen pixel, which is what people expect
  // from a viewer; the fitted size is whatever percentage that works out to.
  if (label) label.textContent = Math.round(Viewer.scale * 100) + '%';
}

/* Scale at which the picture fits the stage without scrolling. */
function viewerFitScale() {
  const stage = $('#viewer-stage');
  if (!stage || !Viewer.natW) return 1;
  const pad = 32;
  const aw = Math.max(80, stage.clientWidth - pad);
  const ah = Math.max(80, stage.clientHeight - pad);
  return Math.min(aw / Viewer.natW, ah / Viewer.natH, 1);
}

/* Zoom around a point in the stage's coordinate space.

   The old version used the stage's scroll offset directly, but after the image
   grows the scroll range changes, so the anchor drifted and the picture jumped
   under the cursor. This keeps the point under the cursor at the same screen
   position by solving for the scroll offset after the resize. */
function viewerZoomAt(factor, clientX, clientY) {
  const stage = $('#viewer-stage');
  const img = $('#viewer-img');
  if (!stage || !img || !Viewer.natW) return;

  const before = Viewer.scale;
  const next = Math.max(0.1, Math.min(8, before * factor));
  if (Math.abs(next - before) < 1e-4) return;

  const r = stage.getBoundingClientRect();
  // position of the cursor inside the scrollable content
  const px = clientX - r.left + stage.scrollLeft;
  const py = clientY - r.top + stage.scrollTop;

  Viewer.scale = next;
  viewerApply();

  // after resizing, put the same content point back under the cursor
  const ratio = Viewer.scale / before;
  stage.scrollLeft = px * ratio - (clientX - r.left);
  stage.scrollTop = py * ratio - (clientY - r.top);
}

/* Zoom around the centre of the viewport (buttons, keyboard). */
function viewerZoom(factor) {
  const stage = $('#viewer-stage');
  if (!stage) return;
  const r = stage.getBoundingClientRect();
  viewerZoomAt(factor, r.left + r.width / 2, r.top + r.height / 2);
}

function viewerFit() {
  Viewer.scale = viewerFitScale();
  viewerApply();
  const stage = $('#viewer-stage');
  if (stage) { stage.scrollLeft = 0; stage.scrollTop = 0; }
}

function viewerActual() {
  const stage = $('#viewer-stage');
  if (!stage) return;
  Viewer.scale = 1;
  viewerApply();
  // centre the 1:1 view on the middle of the picture
  stage.scrollLeft = Math.max(0, (Viewer.natW - stage.clientWidth) / 2);
  stage.scrollTop = Math.max(0, (Viewer.natH - stage.clientHeight) / 2);
}

function bindViewerOnce() {
  if (Viewer.bound) return;
  Viewer.bound = true;
  const stage = $('#viewer-stage');
  const img = $('#viewer-img');
  const v = $('#viewer');
  if (!stage || !img || !v) return;

  $('#viewer-zoom-in').onclick = () => viewerZoom(1.25);
  $('#viewer-zoom-out').onclick = () => viewerZoom(1 / 1.25);
  $('#viewer-fit').onclick = () => viewerFit();
  $('#viewer-actual').onclick = () => viewerActual();

  // Wheel zooms around the cursor. A trackpad fires many small deltas, so the
  // step is derived from deltaY instead of a fixed factor - otherwise one
  // gesture jumps straight to 800%.
  stage.addEventListener('wheel', ev => {
    ev.preventDefault();
    const step = Math.min(0.25, Math.abs(ev.deltaY) / 400);
    const factor = ev.deltaY < 0 ? 1 + step : 1 / (1 + step);
    viewerZoomAt(factor, ev.clientX, ev.clientY);
  }, { passive: false });

  // Drag to pan. Pointer events cover mouse, pen and touch with one path.
  let dragging = false;
  let sx = 0, sy = 0, sl = 0, st = 0, moved = 0;

  stage.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    dragging = true;
    moved = 0;
    sx = ev.clientX; sy = ev.clientY;
    sl = stage.scrollLeft; st = stage.scrollTop;
    stage.classList.add('dragging');
    stage.setPointerCapture(ev.pointerId);
  });

  stage.addEventListener('pointermove', ev => {
    if (!dragging) return;
    const dx = ev.clientX - sx;
    const dy = ev.clientY - sy;
    moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
    stage.scrollLeft = sl - dx;
    stage.scrollTop = st - dy;
  });

  const endDrag = ev => {
    if (!dragging) return;
    dragging = false;
    stage.classList.remove('dragging');
    try { stage.releasePointerCapture(ev.pointerId); } catch { /* already gone */ }
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  // double click toggles between fitted and 1:1, centred on the click point
  img.addEventListener('dblclick', ev => {
    ev.stopPropagation();
    if (Math.abs(Viewer.scale - 1) < 0.02) {
      viewerFit();
    } else {
      const r = stage.getBoundingClientRect();
      Viewer.scale = 1;
      viewerApply();
      // zoom in towards the point that was double-clicked
      const px = ev.clientX - r.left + stage.scrollLeft;
      const py = ev.clientY - r.top + stage.scrollTop;
      stage.scrollLeft = px - (ev.clientX - r.left);
      stage.scrollTop = py - (ev.clientY - r.top);
    }
  });

  // A click on the backdrop closes; a drag must not count. `moved` is reset
  // when the drag starts, so a pan ending over the backdrop will not close it.
  stage.addEventListener('click', ev => {
    if (moved >= 6) return;
    if (ev.target === img) return;
    closeViewer();
  });

  // keep the fitted size correct when the window changes
  window.addEventListener('resize', () => {
    if (!Viewer.open || !Viewer.natW) return;
    const wasFitted = Math.abs(Viewer.scale - Viewer.fitScale) < 0.02;
    Viewer.fitScale = viewerFitScale();
    if (wasFitted) { Viewer.scale = Viewer.fitScale; viewerApply(); }
  });

  // keyboard: +/-/0/1 are handy once the viewer is open
  window.addEventListener('keydown', ev => {
    if (!Viewer.open) return;
    if (ev.key === '+' || ev.key === '=') { ev.preventDefault(); viewerZoom(1.25); }
    else if (ev.key === '-') { ev.preventDefault(); viewerZoom(1 / 1.25); }
    else if (ev.key === '0') { ev.preventDefault(); viewerFit(); }
    else if (ev.key === '1') { ev.preventDefault(); viewerActual(); }
  });
}

function openViewer(src) {
  const v = $('#viewer');
  const img = $('#viewer-img');
  if (!v || !img) return;
  bindViewerOnce();
  v.dataset.src = src;
  const btn = $('#viewer-save');
  if (btn) { btn.disabled = false; btn.textContent = '保存到本地'; }

  // reset scroll so the next picture starts centred, not at the old offset
  const stage = $('#viewer-stage');
  if (stage) { stage.scrollLeft = 0; stage.scrollTop = 0; }

  // Show first, then measure. A hidden element reports zero size, and the fit
  // scale depends on the stage's real dimensions.
  v.classList.add('open');
  Viewer.open = true;

  const fit = () => {
    // naturalWidth is 0 until the bitmap is decoded; a canvas data URL can be
    // "complete" but still measure 0 on the first frame, which made the zoom
    // math divide by zero and left the picture unscaled.
    Viewer.natW = img.naturalWidth || img.width || 1024;
    Viewer.natH = img.naturalHeight || img.height || 1024;
    Viewer.fitScale = viewerFitScale();
    Viewer.scale = Viewer.fitScale;
    viewerApply();
    if (stage) { stage.scrollLeft = 0; stage.scrollTop = 0; }
  };
  Viewer._fit = fit;

  img.onload = () => requestAnimationFrame(fit);
  img.onerror = () => { Viewer.natW = Viewer.natH = 1024; fit(); };
  img.src = src;

  // decode() resolves once the bitmap is ready, which is the reliable point to
  // measure; fall back to the load event for browsers without it.
  if (img.decode) {
    img.decode().then(() => requestAnimationFrame(fit)).catch(() => {});
  } else if (img.complete && img.naturalWidth) {
    requestAnimationFrame(fit);
  }
}

function closeViewer() {
  const v = $('#viewer');
  if (!v) return;
  v.classList.remove('open');
  Viewer.open = false;
}

/* Download the picture currently shown in the viewer via the hub, so the file
   lands in outputs\ instead of the browser's download folder. */
async function saveViewerImage() {
  const v = $('#viewer');
  const src = v.dataset.src || $('img', v).src;
  if (!src) return;
  const btn = $('#viewer-save');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const r = await fetch('/api/sd/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `strata-${stamp}.png`, dataUrl: src }),
    }).then(x => x.json());
    if (r.ok) {
      btn.textContent = '已保存';
      toast(`已保存到 ${r.path}`, 'ok');
    } else {
      btn.textContent = '保存失败';
      toast(r.message || '保存失败', 'err');
    }
  } catch (e) {
    btn.textContent = '保存失败';
    toast('保存失败：' + e, 'err');
  } finally {
    setTimeout(() => {
      if (btn) { btn.disabled = false; btn.textContent = '保存到本地'; }
    }, 2200);
  }
}

/* ---------------------------------------------------------------- persist */
let saveTimer = 0;

function persist() {
  const payload = {
    current: state.chat ? state.chat.id : null,
    chats: state.chats,
    deleted: [...deletedIds],
  };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const sending = [...deletedIds];
    fetch('/api/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(() => {
      // only forget a tombstone once the server has it
      sending.forEach(id => deletedIds.delete(id));
    }).catch(() => {
      // hub down: fall back to localStorage without images
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          current: payload.current,
          chats: payload.chats.map(c => ({
            ...c,
            messages: c.messages.map(m => ({ ...m, images: [] })),
          })),
        }));
      } catch { /* quota */ }
    });
  }, 500);
}

async function loadChats() {
  try {
    // Initial load skips image restoration — that re-reads every stored PNG
    // and base64-encodes it, which takes 10+ s on a chat with Qwen 图像
    // history. The lazy image loader fills them in on demand.
    const r = await fetch('/api/chats?no-images=true', { cache: 'no-store' });
    if (r.ok) {
      const data = await r.json();
      state.chats = (data.chats || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      state.chat = state.chats.find(c => c.id === data.current) || state.chats[0] || null;
      return;
    }
  } catch { /* fall through */ }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      state.chats = data.chats || [];
      state.chat = state.chats.find(c => c.id === data.current) || state.chats[0] || null;
    }
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------------- boot */
function autoGrow() {
  const ta = $('#input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(220, ta.scrollHeight) + 'px';
}

function bind() {
  const input = $('#input');
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  $('#send').onclick = () => send();

  $('#new-chat').onclick = () => newChat();
  $('#refresh-models').onclick = () => { pollState(true); toast('已刷新模型状态'); };
  $('#toggle-theme').onclick = () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(THEME_KEY, state.theme);
    applyTheme();
  };

  $('#attach').onclick = () => $('#file-input').click();
  $('#file-input').onchange = e => {
    addFiles(e.target.files);
    e.target.value = '';
  };

  // paste images straight into the composer
  input.addEventListener('paste', e => {
    const items = [...(e.clipboardData ? e.clipboardData.items : [])];
    const files = items.filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });

  // drag & drop
  const composer = $('#composer');
  ['dragenter', 'dragover'].forEach(t => composer.addEventListener(t, e => {
    e.preventDefault();
    composer.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach(t => composer.addEventListener(t, e => {
    e.preventDefault();
    if (t === 'dragleave' && composer.contains(e.relatedTarget)) return;
    composer.classList.remove('drag');
  }));
  composer.addEventListener('drop', e => {
    if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });

  // modals
  $$('[data-close]').forEach(b => b.onclick = () => {
    if (b.dataset.close === 'draw-modal') saveDrawDraft();
    if (b.dataset.close === 'tts-modal') saveTtsPreset();
    $(`#${b.dataset.close}`).classList.remove('open');
  });
  $('#log-refresh').onclick = () => openLog(state.currentLogModel || '35b');
  $$('.modal').forEach(m => m.addEventListener('click', e => {
    if (e.target === m) {
      if (m.id === 'draw-modal') saveDrawDraft();
      if (m.id === 'tts-modal') saveTtsPreset();
      m.classList.remove('open');
      // dismissing a prompt must not leave its promise hanging forever
      if (m._resolve) m._resolve(false);
    }
  }));
  // The stage handles its own click-to-close (it has to distinguish a click
  // from the end of a drag). This outer handler only covers the padding around
  // the stage, which the stage itself never sees.
  $('#viewer').onclick = ev => {
    if (ev.target.closest('.viewer-bar')) return;
    if (ev.target.closest('.viewer-stage')) return;
    closeViewer();
  };
  $('#viewer-save').onclick = saveViewerImage;

  $('#export-chat').onclick = async () => {
    const btn = $('#export-chat');
    btn.disabled = true;
    btn.textContent = '导出中…';
    try {
      const r = await fetch('/api/chats/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat: state.chat ? state.chat.id : '' }),
      }).then(x => x.json());
      if (r.ok) toast(r.message || '已导出', 'ok');
      else toast(r.message || '导出失败', 'err');
    } catch (e) {
      toast('导出失败：' + e, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '导出';
    }
  };

  $('#cleanup-images').onclick = async () => {
    const btn = $('#cleanup-images');
    btn.disabled = true;
    btn.textContent = '清理中…';
    try {
      const r = await fetch('/api/images/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days: 30 }),
      }).then(x => x.json());
      toast(r.message || `清理了 ${r.removed || 0} 个文件`, r.ok ? 'ok' : 'err');
    } catch (e) {
      toast('清理失败：' + e, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '清理图';
    }
  };

  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target || {}).tagName || '')
      || (e.target && e.target.isContentEditable);

    if (e.key === 'Escape') {
      // 有弹窗就先关弹窗；没有弹窗时，Esc 用来停止生成
      const openModals = $$('.modal.open');
      if (openModals.length) {
        openModals.forEach(m => {
          m.classList.remove('open');
          if (m._resolve) m._resolve(false);
        });
        closeViewer();
        return;
      }
      if (state.streaming) {
        e.preventDefault();
        stopStream();
        toast('已停止生成');
        return;
      }
    }

    // 输入框里只响应"带修饰键"的组合，避免干扰正常打字
    if (typing && !(e.ctrlKey || e.metaKey)) return;

    const mod = e.ctrlKey || e.metaKey;

    // Ctrl/Cmd+Shift+N 新对话
    if (mod && e.shiftKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newChat();
      return;
    }

    // Ctrl/Cmd+K 打开绘图面板
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openDraw();
      return;
    }

    // Ctrl/Cmd+, 打开设置
    if (mod && e.key === ',') {
      e.preventDefault();
      openSettings();
      return;
    }

    // Ctrl/Cmd+/ 显示快捷键帮助
    if (mod && e.key === '/') {
      e.preventDefault();
      showShortcuts();
      return;
    }

    // Ctrl/Cmd+E 导出当前对话
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      if ($('#export-chat')) $('#export-chat').click();
      return;
    }

    // 有弹窗打开时不处理下面的单键快捷键
    if ($$('.modal.open').length) return;

    // Ctrl/Cmd+Enter 强制发送（即使焦点不在输入框）
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      if ($('#input').value.trim()) $('#send').click();
      return;
    }

    // T 切主题，/ 聚焦输入框
    if (!mod && !e.altKey && !typing) {
      if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        $('#toggle-theme').click();
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        $('#input').focus();
        return;
      }
    }
  });

  $('#open-log').onclick = () => openLog(state.chat ? state.chat.model : (state.models[0] || {}).id || '35b');
  $('#open-draw').onclick = () => openDraw();

  // ---- 语音输入
  const mic = $('#mic');
  if (mic) {
    mic.onclick = () => {
      if (Recorder.active) stopRecording();
      else startRecording();
    };
  }

  // ---- ControlNet 控件
  const cnOn = $('#draw-cn-on');
  if (cnOn) {
    cnOn.checked = !!state.settings.cnEnabled;
    $('#draw-cn-body').hidden = !cnOn.checked;
    cnOn.onchange = () => {
      state.settings.cnEnabled = cnOn.checked;
      saveSettings();
      $('#draw-cn-body').hidden = !cnOn.checked;
      renderControlnetModels();
      if (cnOn.checked && !state.cnImage) {
        $('#draw-cn-hint').textContent = '还没选参考图，点上面的「选参考图」。';
      }
    };
  }
  const cnChoose = $('#draw-cn-choose');
  if (cnChoose) {
    cnChoose.onclick = () => $('#draw-cn-file').click();
  }
  const cnFile = $('#draw-cn-file');
  if (cnFile) {
    cnFile.onchange = async () => {
      const f = cnFile.files && cnFile.files[0];
      if (!f) return;
      try {
        state.cnImage = await readControlImage(f);
        showControlPreview(state.cnImage);
        $('#draw-cn-hint').textContent = '已就绪，直接点生成。';
      } catch (e) {
        toast('读取参考图失败：' + e.message, 'err');
      } finally {
        cnFile.value = '';   // allow choosing the same file again
      }
    };
  }
  const cnDrop = $('#draw-cn-drop');
  if (cnDrop) {
    cnDrop.onclick = () => {
      state.cnImage = null;
      showControlPreview(null);
      $('#draw-cn-hint').textContent = '选一张图，生成的画面会沿用它的结构。';
    };
  }
  const cnModel = $('#draw-cn-model');
  if (cnModel) {
    cnModel.onchange = () => {
      state.settings.cnModel = cnModel.value;
      saveSettings();
    };
  }
  const cnWeight = $('#draw-cn-weight');
  if (cnWeight) {
    cnWeight.oninput = () => {
      $('#draw-cn-weight-val').textContent =
        (Number(cnWeight.value) || 0).toFixed(2);
    };
    cnWeight.oninput();
  }
  const cnEnd = $('#draw-cn-end');
  if (cnEnd) {
    cnEnd.oninput = () => {
      $('#draw-cn-end-val').textContent = (Number(cnEnd.value) || 1).toFixed(2);
    };
    cnEnd.oninput();
  }
  $('#open-tts').onclick = () => openTts();

  // collapse group: default closed (the summary line already says what is up),
  // and the choice is remembered across restarts
  const svcHead = $('#toggle-services');
  if (svcHead) {
    svcHead.onclick = () => setServicesOpen(svcHead.getAttribute('aria-expanded') !== 'true');
    let saved = null;
    try { saved = localStorage.getItem('strata-services-open'); } catch { /* ignore */ }
    setServicesOpen(saved === '1');
  }

  // ---- 语音合成面板
  // explicit preset save / clear, matching the drawing panel
  $('#tts-save').onclick = () => {
    saveTtsPreset(true);
    toast('预设已保存', 'ok');
  };
  $('#tts-clear').onclick = () => {
    $('#tts-text').value = '';
    state.settings.ttsText = '';
    saveSettings();
    const el = $('#tts-saved-at');
    if (el) el.textContent = '';
    $('#tts-status').textContent = '已清空';
    $('#tts-text').focus();
  };
  // auto-save while typing or switching voice, and when the panel closes
  const ttsText = $('#tts-text');
  if (ttsText) {
    const auto = () => saveTtsPreset();
    ttsText.addEventListener('input', auto);
  }
  const ttsVoiceSel = $('#tts-voice');
  if (ttsVoiceSel) {
    const autoVoice = () => saveTtsPreset();
    ttsVoiceSel.addEventListener('change', autoVoice);
  }

  $('#tts-go').onclick = async () => {
    const btn = $('#tts-go');
    const status = $('#tts-status');
    const text = $('#tts-text').value.trim();
    if (!text) { status.textContent = '先写点要读的文字'; return; }
    if (!ttsReady()) { status.textContent = '语音合成未启动，先点侧栏的“启动”'; return; }
    btn.disabled = true;
    status.textContent = '';
    const barHost = $('#tts-progress');
    const stopTrack = trackJob('tts', barHost, '合成中', () => {
      if (barHost) barHost.innerHTML = '';
    });
    try {
      const voice = $('#tts-voice').value;
      if (voice) { state.settings.ttsVoice = voice; saveSettings(); }
      const r = await fetch('/api/tts/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice }),
      }).then(x => x.json()).catch(e => ({ ok: false, message: String(e) }));
      if (!r.ok) {
        status.textContent = r.message || '合成失败';
        return;
      }
      $('#tts-out').innerHTML = `
        <div style="margin-top:12px">
          <audio controls autoplay src="${escapeHtml(r.url)}" style="width:100%"></audio>
          <div class="hint" style="margin-top:6px">
            ${Math.round((r.bytes || 0) / 1024)} KB · 已存到 data\\speech
          </div>
        </div>`;
      status.textContent = '完成';
      if (!state.chat) newChat();
      appendSpeechMessage(state.chat, r, text);
    } finally {
      if (typeof stopTrack === 'function') stopTrack();
      if (barHost) barHost.innerHTML = '';
      btn.disabled = false;
    }
  };

  // persist the drawing draft as it is typed / changed (auto-save, no stamp)
  ['#draw-prompt', '#draw-neg', '#draw-size', '#draw-steps', '#draw-cfg', '#draw-seed']
    .forEach(sel => {
      const el = $(sel);
      if (!el) return;
      const auto = () => saveDrawDraft();
      el.addEventListener('input', auto);
      el.addEventListener('change', auto);
    });

  // explicit save: also stamps the time so you can see it took effect
  $('#draw-save').onclick = () => {
    saveDrawDraft(true);
    const w = $('#draw-w');
    const size = currentSize();
    toast(`已保存 · ${size}${w && w.dataset.touched === '1' ? '（自定义）' : ''}`, 'ok');
  };

  // clear the prompt fields (and forget the stored draft)
  $('#draw-clear').onclick = () => {
    $('#draw-prompt').value = '';
    const negEl = $('#draw-neg');
    if (negEl) negEl.value = '';
    state.settings.drawPrompt = '';
    state.settings.drawNegative = '';
    saveSettings();
    const el = $('#draw-saved-at');
    if (el) el.textContent = '';
    $('#draw-status').textContent = '已清空提示词';
    $('#draw-prompt').focus();
  };

  // ---- 结构化提示词组装 ----
  // 把主体/服装/风格等字段各填各的，一键拼成一段完整提示词。字段是自由
  // 文本，想写什么就写什么。组装结果写进 #draw-prompt，生成时直接用它。
  const PROMPT_FIELDS = [
    ['主体', 'draw-p-subject'],
    ['服装', 'draw-p-clothing'],
    ['配饰', 'draw-p-accessory'],
    ['场景', 'draw-p-scene'],
    ['画面风格', 'draw-p-style'],
    ['构图', 'draw-p-composition'],
    ['镜头', 'draw-p-camera'],
    ['光线', 'draw-p-light'],
    ['色彩', 'draw-p-color'],
    ['人物情绪', 'draw-p-emotion'],
    ['细节与质感', 'draw-p-detail'],
    ['渲染与材质', 'draw-p-render'],
    ['后期与特效', 'draw-p-post'],
    ['参考风格', 'draw-p-reference'],
    ['画面要求', 'draw-p-quality'],
  ];

  function assemblePrompt() {
    const parts = [];
    for (const [label, id] of PROMPT_FIELDS) {
      const el = document.getElementById(id);
      const v = (el && el.value || '').trim();
      if (v) parts.push(`${label}：${v}`);
    }
    return parts.join('；');
  }

  function assembleNegative() {
    const el = document.getElementById('draw-p-avoid');
    return (el && el.value || '').trim();
  }

  // 预设组合：点一个就把整套字段填好。字段都是自由文本，你随时可以
  // 在填好的基础上改，或者自己往里加任意大尺度提示词。
  //
  // BASE_VALUES 是每套共用的画面要求 / 请避免，PRESETS 只写各自差异，
  // 合并时自动补全，这样预设可以写得很多而代码不臃肿。
  const BASE_VALUES = {
    'draw-p-quality': '高分辨率，构图精良，光影细腻，色彩层次分明，边缘清晰，纹理细节丰富',
    'draw-p-avoid': '低分辨率、严重噪点、畸变、构图凌乱、不自然的人体比例或表情',
  };

  const PRESETS = [
    // ---- 人像 ----
    { group: '人像', name: '新中式·魅惑', subject: '女性、超高颜值、精致五官', clothing: '超短裙、辣妹风、修身剪裁', accessory: '脚踝缀饰、细链', scene: '卧室、暖色氛围灯', style: '新中式、超写实风格', composition: '景深透视、主体居中', camera: '低角度、仰拍', light: '漫反射、柔和补光', color: '陶瓷质感、暖调', emotion: '蔑视、性感、妩媚、妖娆、撩人、魅惑', detail: '纹理清晰、皮肤细节', render: '次表面散射', post: '噪点颗粒、电影感', reference: '曼·雷' },
    { group: '人像', name: '清纯·邻家', subject: '女性、清纯干净、邻家气质', clothing: '白衬衫、短裙、清新搭配', accessory: '发带、细项链', scene: '阳光客厅、温馨日常', style: '日系、超写实', composition: '中景、柔和留白', camera: '平视、近景', light: '自然柔光、窗光', color: '低饱和、清新色调', emotion: '温柔、羞涩、自然、清新', detail: '肤质细腻、自然细节', render: '次表面散射', post: '轻微颗粒', reference: '日系人像' },
    { group: '人像', name: '职场·御姐', subject: '女性、成熟干练、气场强大', clothing: '职业套装、包臀裙、高跟鞋', accessory: '耳钉、腕饰', scene: '现代办公室、落地窗', style: '都市写实、商务质感', composition: '中景、居中构图', camera: '平视、仰拍', light: '冷调室内光、轮廓光', color: '低饱和、高级灰调', emotion: '自信、冷峻、干练、从容', detail: '面料质感、妆容细节', render: '次表面散射', post: '轻微颗粒', reference: '时尚摄影' },
    { group: '人像', name: '校园·青春', subject: '女性、青春活力、清纯可爱', clothing: '校服、百褶裙', accessory: '发卡、书包', scene: '校园操场、教室', style: '日系、超写实', composition: '中景、自然构图', camera: '平视、近景', light: '明亮自然光、阳光', color: '清新、明亮色调', emotion: '活泼、羞涩、元气、自然', detail: '肤质细腻、织物细节', render: '次表面散射', post: '轻微颗粒', reference: '日系人像' },
    { group: '人像', name: '古风·仕女', subject: '女性、古典气质、温婉容颜', clothing: '汉服、齐胸襦裙', accessory: '步摇、玉佩', scene: '古风庭院、竹林', style: '工笔写意、超写实', composition: '留白构图、对称', camera: '平视、中景', light: '柔和自然光、晨光', color: '淡彩、水墨质感', emotion: '温婉、含蓄、端庄、灵动', detail: '织物纹理、发饰细节', render: '次表面散射', post: '轻微颗粒', reference: '陈逸飞' },
    { group: '人像', name: '旗袍·东方', subject: '女性、东方韵味、优雅身段', clothing: '旗袍、修身剪裁', accessory: '耳坠、手链', scene: '中式房间、古典陈设', style: '新中式、超写实', composition: '景深透视、中景', camera: '平视、近景', light: '柔和暖光、侧光', color: '复古、东方暖调', emotion: '优雅、妩媚、端庄、撩人', detail: '织物纹理、身段细节', render: '次表面散射', post: '噪点颗粒、电影感', reference: '陈逸飞' },
    { group: '人像', name: '和风·艺伎', subject: '女性、和风典雅、神秘气质', clothing: '和服、传统装束', accessory: '发簪、纸伞', scene: '日式庭院、竹林', style: '和风、超写实', composition: '留白构图、中景', camera: '平视、中景', light: '柔和自然光、暮光', color: '淡雅、和风色调', emotion: '神秘、优雅、含蓄、魅惑', detail: '和服纹理、发饰细节', render: '次表面散射', post: '轻微颗粒', reference: '浮世绘' },
    { group: '人像', name: '欧美·时尚', subject: '女性、欧美超模、立体五官', clothing: '时尚高定、紧身裙装', accessory: '耳饰、项链', scene: '摄影棚、极简背景', style: '时尚大片、超写实', composition: '中景、时尚构图', camera: '平视、特写', light: '专业布光、轮廓光', color: '高饱和、时尚色调', emotion: '自信、冷艳、气场、魅惑', detail: '妆容细节、面料质感', render: '次表面散射、光泽', post: '轻微颗粒', reference: '时尚杂志' },
    { group: '人像', name: '复古·胶片', subject: '女性、复古韵味、胶片质感', clothing: '复古裙装、年代感装束', accessory: '耳饰、发带', scene: '复古室内、暖调陈设', style: '胶片质感、复古写实', composition: '中景、电影构图', camera: '平视、近景', light: '暖调、胶片光感', color: '复古、暖黄调', emotion: '慵懒、妩媚、怀旧、撩人', detail: '胶片颗粒、肤质细节', render: '次表面散射', post: '胶片颗粒、光晕', reference: '复古摄影' },
    { group: '人像', name: '港风·复古', subject: '女性、港风浓颜、复古港姐气质', clothing: '复古衬衫、高腰裙', accessory: '珍珠耳环、发夹', scene: '老式茶餐厅、霓虹招牌', style: '港风、胶片质感', composition: '三分法构图、中景', camera: '平视、近景', light: '霓虹实景光、暖黄路灯', color: '高饱和红绿、暖黄调', emotion: '慵懒、妩媚、疏离', detail: '发丝蓬松、唇色饱满', render: '次表面散射', post: '胶片颗粒、轻微光晕', reference: '王家卫' },
    { group: '人像', name: '韩系·清透', subject: '女性、韩系清透、白皙肤质', clothing: '针织衫、半身裙', accessory: '细项链、珍珠发夹', scene: '白色室内、极简陈设', style: '韩系写真、超写实', composition: '中景、留白构图', camera: '平视、近景', light: '窗光、高调柔光', color: '低饱和、米白冷调', emotion: '温柔、恬静、清冷、自然', detail: '毛孔细腻、发丝柔顺', render: '次表面散射', post: '轻微颗粒', reference: '韩系写真' },
    { group: '人像', name: '泰式·浓颜', subject: '女性、泰式浓颜、五官立体', clothing: '贴身裙装、露肩设计', accessory: '金属耳环、颈链', scene: '热带室内、棕榈阴影', style: '东南亚写真、超写实', composition: '特写构图、胸前取景', camera: '平视、特写', light: '硬光、斑驳树影', color: '暖棕、高对比', emotion: '自信、魅惑、野性', detail: '小麦肤色、五官立体', render: '次表面散射', post: '轻微颗粒', reference: '泰式写真' },
    { group: '人像', name: '黑白·经典', subject: '女性、轮廓分明、气质优雅', clothing: '简约黑白装束', accessory: '极简耳饰', scene: '纯色背景、影棚', style: '黑白摄影、超写实', composition: '居中构图、半身', camera: '平视、中景', light: '伦勃朗光、强烈阴影', color: '纯黑白、高对比', emotion: '沉静、疏离、优雅', detail: '皮肤纹理、眼神光', render: '次表面散射、黑白', post: '颗粒、暗角', reference: '黑白人像' },
    { group: '人像', name: '杂志·封面', subject: '女性、高级脸、时尚气场', clothing: '高定礼服、夸张剪裁', accessory: 'statement 首饰', scene: '影棚、纯色背幕', style: '杂志封面、时尚大片', composition: '竖构图、留白给标题', camera: '平视、中景', light: '蝴蝶光、轮廓光', color: '高级灰、单色系', emotion: '冷艳、自信、疏离', detail: '妆容精致、布料褶皱', render: '次表面散射', post: '轻微颗粒', reference: 'Vogue 封面' },
    { group: '人像', name: '证件·精修', subject: '女性、端正五官、自然表情', clothing: '深色正装、衬衫', accessory: '无或极简', scene: '纯白背景、免冠', style: '证件照、精修写实', composition: '正面居中、胸像', camera: '平视、正面', light: '蝴蝶光、均匀补光', color: '自然肤色、白底', emotion: '平和、自然、端庄', detail: '五官清晰、肤色均匀', render: '次表面散射', post: '轻微锐化', reference: '证件照' },
    { group: '人像', name: '清冷·疏离', subject: '女性、清冷气质、眼神淡漠', clothing: '黑色高领、长外套', accessory: '极简银饰', scene: '灰调室内、空旷', style: '清冷写实、电影感', composition: '居中、留白', camera: '平视、近景', light: '冷调侧光、低饱和', color: '灰蓝、低饱和', emotion: '疏离、淡漠、克制', detail: '皮肤冷调、眼神空', render: '次表面散射', post: '颗粒、冷调', reference: '冷淡风人像' },
    { group: '人像', name: '甜辣·反差', subject: '女性、甜辣反差、笑起来张扬', clothing: '露腰短上衣、皮裙', accessory: 'choker、耳骨夹', scene: '涂鸦墙、街头', style: '街头写实、高饱和', composition: '低角度、动态', camera: '低角度、中景', light: '硬光直闪、反差大', color: '高饱和撞色', emotion: '张扬、自信、挑衅', detail: '唇部高光、皮肤反光', render: '次表面散射', post: '闪光颗粒、锐化', reference: '街头时尚' },
    { group: '人像', name: '文艺·书卷', subject: '女性、书卷气、素净面容', clothing: '棉麻衬衫、长裤、开衫', accessory: '细框眼镜、帆布包', scene: '旧书店、木质书架', style: '文艺写实、胶片', composition: '框架构图、中景', camera: '平视、中景', light: '柔和窗光、暖调', color: '暖木、低饱和', emotion: '安静、专注、温柔', detail: '纸张纹理、镜片反光', render: '次表面散射', post: '胶片颗粒', reference: '文艺摄影' },
    { group: '人像', name: '病弱·脆弱', subject: '女性、苍白肤色、病弱感', clothing: '宽松病号服、白裙', accessory: '无或氧气罩', scene: '白色病房、纱帘', style: '写实、冷白调', composition: '居中、狭窄空间', camera: '平视、近景', light: '均匀冷白、无阴影', color: '冷白、几乎无彩', emotion: '脆弱、疲惫、空洞', detail: '唇色发白、血管细节', render: '次表面散射', post: '轻微颗粒', reference: '医疗题材' },
    { group: '人像', name: '混血·立体', subject: '女性、混血面孔、深邃眼窝', clothing: '简约时尚装', accessory: '夸张耳饰', scene: '极简影棚、深色幕', style: '时尚大片、超写实', composition: '特写、侧三分', camera: '平视、特写', light: '蝴蝶光、轮廓光', color: '暖棕、高对比', emotion: '自信、魅惑、疏离', detail: '睫毛、虹膜纹理', render: '次表面散射、光泽', post: '轻微颗粒', reference: '混血妆容' },
    { group: '人像', name: '银发·冷艳', subject: '女性、银白长发、冷白皮', clothing: '白色针织、银灰裙', accessory: '水晶耳饰', scene: '雪白背景、冷光', style: '冷调写实、高级感', composition: '居中、半身', camera: '平视、中景', light: '冷调柔光、高调', color: '银白、冷灰', emotion: '冷艳、疏离、圣洁', detail: '发丝银光、皮肤通透', render: '次表面散射', post: '轻微冷调', reference: '银发写真' },
    { group: '人像', name: '短发·利落', subject: '女性、利落短发、轮廓清晰', clothing: '西装外套、衬衫', accessory: '耳钉、腕表', scene: '现代都市、玻璃幕墙', style: '都市写实、商务', composition: '三分法、中景', camera: '平视、中景', light: '自然光、轮廓光', color: '低饱和、驼色', emotion: '干练、自信、从容', detail: '发梢层次、面料挺括', render: '次表面散射', post: '轻微颗粒', reference: '都市女性' },
    { group: '人像', name: '雀斑·自然', subject: '女性、雀斑、素颜感、原生肌', clothing: '白色背心、亚麻衬衫', accessory: '极简', scene: '自然光室内、白墙', style: '原生写实、无修图', composition: '特写、正面', camera: '平视、特写', light: '窗光、柔和侧光', color: '自然肤色、暖调', emotion: '自然、坦率、松弛', detail: '雀斑点状、毛孔可见', render: '次表面散射', post: '不修图、颗粒', reference: '原生感写真' },
    { group: '人像', name: '眼镜·斯文', subject: '女性、戴眼镜、斯文气质', clothing: '针织衫、半身裙', accessory: '金属细框眼镜', scene: '书桌旁、台灯', style: '生活写实、暖调', composition: '中景、近景', camera: '平视、近景', light: '台灯暖光、局部照明', color: '暖黄、低饱和', emotion: '专注、温柔、知性', detail: '镜片反光、发丝', render: '次表面散射', post: '轻微颗粒', reference: '知性人像' },
    { group: '人像', name: '深肤·野性', subject: '女性、深色肌肤、野性美', clothing: '大地色系、皮革', accessory: '木质、骨质饰品', scene: '荒野、红土地', style: '自然写实、暖调', composition: '中景、三分法', camera: '平视、中景', light: '强烈阳光、硬光', color: '赭红、大地色', emotion: '野性、自信、自由', detail: '皮肤油光、腰腹线条', render: '次表面散射', post: '轻微颗粒', reference: '野性写真' },
    { group: '人像', name: '复古·港姐', subject: '女性、复古卷发、浓颜', clothing: '旗袍、垫肩外套', accessory: '珍珠、金饰', scene: '老式酒店走廊、暗红墙', style: '港风、胶片质感', composition: '中景、留白', camera: '平视、中景', light: '暖黄壁灯、局部光', color: '暗红金、暖调', emotion: '妩媚、从容、故事感', detail: '卷发弹性、唇色', render: '次表面散射', post: '胶片颗粒、光晕', reference: '港风电影' },
    { group: '人像', name: '东方·素雅', subject: '女性、东方骨相、素净', clothing: '素色棉麻、盘扣上衣', accessory: '木簪、素银', scene: '白墙黛瓦、天井', style: '新中式、写实', composition: '留白构图、对称', camera: '平视、中景', light: '天井漫射光、柔和', color: '素白、淡墨', emotion: '安静、内敛、从容', detail: '棉麻纹理、发丝', render: '次表面散射', post: '轻微颗粒', reference: '东方美学' },
    { group: '人像', name: '元气·运动', subject: '女性、元气满满、运动后红晕', clothing: '运动背心、短裤', accessory: '运动手表、发带', scene: '清晨公园、跑道', style: '运动写实、明亮', composition: '中景、动态', camera: '平视、中景', light: '清晨阳光、逆光', color: '明亮、活力色', emotion: '活力、畅快、自信', detail: '运动红晕、肌肉线条', render: '次表面散射', post: '轻微颗粒', reference: '运动摄影' },
    { group: '人像', name: '夜归·疲惫', subject: '女性、卸妆后疲惫感', clothing: '宽松卫衣、拖鞋', accessory: '钥匙、手机', scene: '深夜楼下、路灯', style: '纪实写实、冷调', composition: '中景、环境人像', camera: '平视、中景', light: '路灯顶光、冷调', color: '冷蓝、昏黄', emotion: '疲惫、放空、孤独', detail: '眼底倦意、凌乱发丝', render: '次表面散射', post: '颗粒、噪点', reference: '城市纪实' },
    // ---- 场景 ----
    { group: '场景', name: '都市·夜霓虹', subject: '女性、冷艳气质、身材高挑', clothing: '露肩紧身裙、都市辣妹风', accessory: '耳饰、颈链', scene: '夜晚都市街道、霓虹灯', style: '赛博朋克、超写实', composition: '纵深构图、前景虚化', camera: '低角度、广角', light: '霓虹实景光、侧逆光', color: '高饱和、霓虹冷调', emotion: '疏离、冷艳、魅惑、自信', detail: '发丝细节、金属质感', render: '次表面散射、光泽材质', post: '光晕、噪点颗粒', reference: '夜街摄影' },
    { group: '场景', name: '戈壁·公路', subject: '女性、自由气质、风吹发丝', clothing: '工装外套、短靴', accessory: '墨镜、围巾', scene: '戈壁公路、远处山脉', style: '公路电影、写实', composition: '环境人像、大留白', camera: '长焦、远景', light: '午后强光、长阴影', color: '土黄、灰蓝', emotion: '自由、辽阔、孤独', detail: '沙砾、风蚀纹理', render: '次表面散射', post: '颗粒', reference: '公路电影' },
    { group: '场景', name: '露台·午后', subject: '女性、慵懒、度假感', clothing: '亚麻连衣裙、草编鞋', accessory: '宽檐帽、手链', scene: '白色露台、盆栽绿植', style: '度假写实、明亮', composition: '三分法、中景', camera: '平视、中景', light: '午后阳光、软阴影', color: '白、米色', emotion: '放松、惬意、温柔', detail: '亚麻纹理、叶影', render: '次表面散射', post: '轻微颗粒', reference: '度假写真' },
    { group: '场景', name: '卧室·私密', subject: '女性、温柔性感、私密氛围', clothing: '睡裙、薄纱装束', accessory: '项链、发饰', scene: '卧室、柔和暖光', style: '写实、氛围质感', composition: '景深透视、近景', camera: '低角度、近景', light: '漫反射、暖调氛围光', color: '暖调、柔粉色调', emotion: '温柔、妩媚、慵懒、撩人', detail: '织物质感、肤质细节', render: '次表面散射', post: '噪点颗粒、柔光', reference: '氛围人像' },
    { group: '场景', name: '琴房·午后', subject: '女性、安静专注、文艺气质', clothing: '针织开衫、长裙', accessory: '耳机、乐谱', scene: '琴房、立式钢琴、木地板', style: '生活写实、暖调', composition: '框架构图、中景', camera: '平视、中景', light: '窗光斜射、暖光', color: '暖木、奶油', emotion: '专注、温柔、沉醉', detail: '琴键反光、乐谱纹理', render: '次表面散射', post: '轻微颗粒', reference: '生活写真' },
    { group: '场景', name: '森林·晨雾', subject: '女性、自然气质、仙气', clothing: '长裙、轻纱装束', accessory: '花饰、藤蔓', scene: '森林、晨雾、薄雾', style: '写实、自然光', composition: '环境人像、留白', camera: '平视、中景', light: '晨光穿林、光斑', color: '青绿、低饱和', emotion: '空灵、安静、神秘', detail: '雾气、苔藓纹理', render: '次表面散射', post: '轻微颗粒', reference: '自然写真' },
    { group: '场景', name: '雪景·冷艳', subject: '女性、冷白皮、冷艳气质', clothing: '大衣、毛呢裙、围巾', accessory: '手套、耳罩', scene: '雪原、落雪', style: '写实、冷调', composition: '全景、三分法', camera: '平视、中景', light: '雪地反射、柔漫光', color: '冷白、灰蓝调', emotion: '清冷、疏离、安静', detail: '雪花、呼吸白气', render: '次表面散射', post: '轻微颗粒', reference: '雪景摄影' },
    { group: '场景', name: '花田·春日', subject: '女性、明媚气质、笑容自然', clothing: '碎花裙、草帽', accessory: '丝带、草编包', scene: '花田、春日暖阳', style: '日系、清新写实', composition: '三分法、环境人像', camera: '平视、中景', light: '黄金时刻、逆光发丝', color: '明亮、花粉色调', emotion: '愉悦、温柔、自然', detail: '花瓣、发丝透光', render: '次表面散射', post: '轻微光晕', reference: '日系写真' },
    { group: '场景', name: '天台·黄昏', subject: '女性、独处感、情绪化', clothing: 'oversize 外套、短裤', accessory: '耳机、手链', scene: '城市天台、黄昏天际线', style: '电影感、写实', composition: '三分法、环境人像', camera: '平视、中景', light: '黄金时刻、逆光轮廓', color: '橙紫渐变、暖调', emotion: '孤独、平静、疏离', detail: '风吹发丝、建筑剪影', render: '次表面散射', post: '胶片颗粒', reference: '电影剧照' },
    { group: '场景', name: '地铁·通勤', subject: '女性、都市通勤、疲惫感', clothing: '风衣、通勤包', accessory: '耳机、腕表', scene: '地铁车厢、站台灯光', style: '纪实写实、电影感', composition: '框架构图、中景', camera: '平视、中景', light: '车厢冷白灯、窗光', color: '低饱和、青绿冷调', emotion: '疲惫、放空、疏离', detail: '玻璃反光、布纹', render: '次表面散射', post: '噪点颗粒', reference: '城市纪实' },
    { group: '场景', name: '咖啡馆·午后', subject: '女性、慵懒气质、生活感', clothing: '针织开衫、长裙', accessory: '细链、咖啡杯', scene: '咖啡馆、午后窗边', style: '写实、生活质感', composition: '三分法、中景', camera: '平视、近景', light: '窗光、柔和侧光', color: '暖褐、奶油色调', emotion: '慵懒、放松、温柔', detail: '咖啡热气、织物纹理', render: '次表面散射', post: '轻微颗粒', reference: '生活写真' },
    { group: '场景', name: '废墟·末世', subject: '女性、坚毅眼神、末世感', clothing: '机能风、战术装束', accessory: '护目镜、背包', scene: '废墟城市、残垣断壁', style: '末世写实、电影感', composition: '广角、纵深构图', camera: '低角度、广角', light: '烟尘漫射、侧逆光', color: '土黄、灰绿低饱和', emotion: '坚毅、警惕、孤勇', detail: '尘土、磨损材质', render: '次表面散射', post: '颗粒、灰尘光斑', reference: '末世电影' },
    { group: '场景', name: '图书馆·静谧', subject: '女性、书卷气、安静气质', clothing: '衬衫、针织背心', accessory: '眼镜、书', scene: '图书馆、木质书架', style: '写实、温暖质感', composition: '框架构图、中景', camera: '平视、中景', light: '窗光斜射、丁达尔', color: '暖棕、木色', emotion: '专注、安静、温柔', detail: '纸页纹理、尘埃光点', render: '次表面散射', post: '轻微颗粒', reference: '人文摄影' },
    { group: '场景', name: '雾夜·街头', subject: '女性、雾中独行、疏离感', clothing: '长风衣、高领毛衣', accessory: '手提包、手套', scene: '雾夜街道、路灯晕光', style: '电影写实、冷调', composition: '纵深构图、中景', camera: '平视、中景', light: '路灯雾中散射、冷调', color: '青灰、暗蓝', emotion: '疏离、孤寂、神秘', detail: '雾气层次、衣料纹理', render: '次表面散射、体积雾', post: '颗粒、雾感', reference: '迷雾电影' },
    { group: '场景', name: '舞台·聚光', subject: '女性、舞台气场、表演者', clothing: '舞台服、亮片装', accessory: '耳返、手饰', scene: '舞台、暗场', style: '舞台摄影、高对比', composition: '居中构图、全身', camera: '低角度、仰拍', light: '顶光聚光、烟雾光束', color: '高对比、单色聚光', emotion: '自信、张力、魅惑', detail: '亮片反光、灯光氛围', render: '次表面散射、光泽', post: '光晕、烟雾', reference: '舞台摄影' },
    { group: '场景', name: '敞篷·兜风', subject: '女性、兜风、风吹长发', clothing: '皮夹克、墨镜', accessory: '太阳镜、耳饰', scene: '敞篷车、盘山公路', style: '公路电影、暖调', composition: '侧向构图、中景', camera: '平视、中景', light: '黄金时刻、逆光', color: '暖橙、金属色', emotion: '自由、畅快、张扬', detail: '风吹发丝、车身反光', render: '次表面散射、金属', post: '轻微动态模糊', reference: '公路电影' },
    { group: '场景', name: '沙漠·落日', subject: '女性、沙漠孤影、风沙感', clothing: '长袍、纱巾', accessory: '纱巾、手环', scene: '沙漠沙丘、落日', style: '电影写实、暖调', composition: '环境人像、大留白', camera: '长焦、远景', light: '黄金时刻、长阴影', color: '赭金、暖红', emotion: '苍凉、坚韧、自由', detail: '沙纹、飞扬纱巾', render: '次表面散射', post: '颗粒、尘埃', reference: '沙漠电影' },
    { group: '场景', name: '草原·风起', subject: '女性、草原奔跑、舒展', clothing: '长裙、民族风上衣', accessory: '头巾、银饰', scene: '草原、远山、云影', style: '自然写实、开阔', composition: '全景、环境人像', camera: '平视、远景', light: '云隙光、斑驳', color: '草绿、天蓝', emotion: '自由、舒展、辽阔', detail: '草浪、衣摆飞扬', render: '次表面散射', post: '轻微颗粒', reference: '风光人像' },
    { group: '场景', name: '温室·绿意', subject: '女性、与植物共处、自然', clothing: '碎花裙、薄开衫', accessory: '藤编包', scene: '玻璃温室、热带植物', style: '自然写实、通透', composition: '框架构图、中景', camera: '平视、中景', light: '玻璃顶漫射光、散射', color: '翠绿、暖白', emotion: '安静、治愈、温柔', detail: '叶脉、光斑', render: '次表面散射', post: '轻微颗粒', reference: '植物人像' },
    { group: '场景', name: '美术馆·留白', subject: '女性、观展姿态、安静', clothing: '极简剪裁、素色', accessory: '手提包', scene: '美术馆白墙、画作', style: '极简写实、高级', composition: '大量留白、三分法', camera: '平视、中景', light: '顶部柔和射灯、均匀', color: '纯白、低饱和', emotion: '安静、沉思、疏离', detail: '画框质感、地面反光', render: '次表面散射', post: '轻微锐化', reference: '艺术馆摄影' },
    { group: '场景', name: '便利店·深夜', subject: '女性、深夜便利店、生活感', clothing: '卫衣、短裤、拖鞋', accessory: '购物篮', scene: '便利店、冷白灯管', style: '纪实写实、冷调', composition: '框架构图、中景', camera: '平视、中景', light: '冷白灯管、玻璃反射', color: '冷白、荧光绿', emotion: '疲惫、放空、日常', detail: '货架商品、玻璃反光', render: '次表面散射', post: '颗粒、轻微噪点', reference: '城市纪实' },
    { group: '场景', name: '老城·市井', subject: '女性、老城日常、烟火气', clothing: '便装、开衫', accessory: '布袋', scene: '老城区巷子、晾衣绳', style: '纪实写实、胶片', composition: '街头构图、中景', camera: '平视、中景', light: '午后斜阳、斑驳', color: '暖黄、旧墙灰', emotion: '平静、真实、怀旧', detail: '墙面斑驳、晾衣绳', render: '次表面散射', post: '胶片颗粒', reference: '人文纪实' },
    { group: '场景', name: '机场·启程', subject: '女性、拖行李、奔赴感', clothing: '风衣、阔腿裤', accessory: '行李箱、护照', scene: '机场大厅、落地玻璃', style: '都市写实、明亮', composition: '纵深构图、中景', camera: '平视、中景', light: '落地窗自然光、逆光', color: '冷白、天蓝', emotion: '期待、坚定、离别', detail: '行李箱反光、地面倒影', render: '次表面散射', post: '轻微颗粒', reference: '都市电影' },
    { group: '场景', name: '车厢·旅途', subject: '女性、靠窗独坐、放空', clothing: '针织衫、长裙', accessory: '耳机、书', scene: '火车车厢、窗外流动风景', style: '电影写实、暖调', composition: '侧向构图、中景', camera: '平视、中景', light: '车窗自然光、移动光斑', color: '暖黄、旧绿', emotion: '放空、怀旧、轻微孤独', detail: '玻璃反光、布座椅纹理', render: '次表面散射', post: '轻微动态模糊', reference: '公路电影' },
    { group: '场景', name: '教堂·彩窗', subject: '女性、静谧、仰望', clothing: '长裙、披肩', accessory: '十字架', scene: '教堂、彩色玻璃窗', style: '庄严写实、神圣', composition: '对称构图、全身', camera: '平视、全身', light: '彩窗透光、彩色光斑', color: '彩窗红蓝、暗调', emotion: '肃穆、虔诚、平静', detail: '彩窗纹理、浮尘', render: '次表面散射', post: '光束、颗粒', reference: '宗教绘画' },
    { group: '场景', name: '雪夜·街灯', subject: '女性、雪夜独行、呼出白气', clothing: '厚大衣、围巾、靴子', accessory: '手套、毛线帽', scene: '雪夜街道、暖黄路灯', style: '电影写实、冷暖对比', composition: '环境人像、纵深', camera: '平视、中景', light: '路灯暖光、雪地反光', color: '暖黄与冷蓝对比', emotion: '安静、孤独、温柔', detail: '落雪、白气、脚印', render: '次表面散射', post: '光晕、颗粒', reference: '雪夜电影' },
    { group: '场景', name: '露台·夜风', subject: '女性、夜风拂面、城市灯火', clothing: '吊带长裙、薄外套', accessory: '耳饰', scene: '城市露台、夜景天际线', style: '都市写实、夜调', composition: '三分法、中景', camera: '平视、中景', light: '城市灯火、轮廓光', color: '暖橙与冷蓝', emotion: '从容、微醺、疏离', detail: '风吹裙摆、玻璃反光', render: '次表面散射', post: '光晕、颗粒', reference: '都市夜景' },
    { group: '场景', name: '太空舱', subject: '女性、宇航员、失重感', clothing: '宇航服、内衬服', accessory: '头盔、控制面板', scene: '太空舱、舷窗外星球', style: '科幻写实、冷调', composition: '中景、框内构图', camera: '平视、中景', light: '冷白舱灯、舷窗强光', color: '冷白、深空蓝', emotion: '冷静、孤独、敬畏', detail: '金属接缝、仪表光', render: '次表面散射、金属', post: '镜头光晕、颗粒', reference: '科幻电影' },
    // ---- 光影 ----
    { group: '光影', name: '电影感·宽银幕', subject: '女性、故事感、情绪内敛', clothing: '大衣、素色装束', accessory: '极简', scene: '空旷场景、环境叙事', style: '电影剧照、宽银幕', composition: '宽幅、三分法', camera: '长焦压缩、中景', light: '侧逆光、低调布光', color: '青橙对比、低饱和', emotion: '克制、深沉、疏离', detail: '景深虚化、胶片层次', render: '次表面散射', post: '宽银幕黑边、颗粒', reference: '电影摄影' },
    { group: '光影', name: '伦勃朗·古典', subject: '女性、古典面容、沉静', clothing: '深色布料、垂坠感', accessory: '极简', scene: '暗色背景、影棚', style: '古典油画、超写实', composition: '四分之三侧面、胸像', camera: '平视、近景', light: '伦勃朗光、单侧主光', color: '暗棕、暖调', emotion: '沉静、内敛、庄严', detail: '面部三角光、皮肤质感', render: '次表面散射', post: '暗角、轻微颗粒', reference: '伦勃朗' },
    { group: '光影', name: '蝴蝶光·美妆', subject: '女性、精致妆容、对称五官', clothing: '简洁上衣', accessory: '耳饰', scene: '影棚、纯净背景', style: '美妆广告、超写实', composition: '正面居中、特写', camera: '平视、特写', light: '蝴蝶光、鼻下蝴蝶阴影', color: '干净肤色、高调', emotion: '自信、明艳、精致', detail: '毛孔质感、唇部高光', render: '次表面散射', post: '轻微锐化', reference: '美妆广告' },
    { group: '光影', name: '分割光·戏剧', subject: '女性、戏剧张力、眼神凌厉', clothing: '黑色紧身装', accessory: '金属耳饰', scene: '暗场、纯黑背景', style: '戏剧人像、高对比', composition: '正面居中、胸像', camera: '平视、近景', light: '分割光、半脸明暗', color: '黑白高对比', emotion: '危险、魅惑、强势', detail: '单侧眼神光、皮肤纹理', render: '次表面散射', post: '高对比、颗粒', reference: '戏剧人像' },
    { group: '光影', name: '蛤蜊光·柔美', subject: '女性、柔美气质、无瑕肤质', clothing: '轻薄纱裙', accessory: '细链', scene: '影棚、浅色背景', style: '柔美人像、超写实', composition: '中景、稍高机位', camera: '平视、近景', light: '蛤蜊光、上下夹光去阴影', color: '柔和、高明度', emotion: '温柔、纯净、亲和', detail: '零阴影、皮肤通透', render: '次表面散射', post: '轻微柔焦', reference: '柔光人像' },
    { group: '光影', name: '逆光·轮廓', subject: '女性、剪影感、发丝透光', clothing: '轻盈裙装', accessory: '耳饰', scene: '户外、开阔背景', style: '唯美写实、逆光', composition: '三分法、中景', camera: '平视、中景', light: '强逆光、轮廓光、镜头光晕', color: '暖金、高光溢出', emotion: '轻灵、温柔、自由', detail: '发丝透光、边缘光', render: '次表面散射', post: '光晕、耀斑', reference: '逆光人像' },
    { group: '光影', name: '黄金时刻·暖阳', subject: '女性、自然状态、松弛感', clothing: '亚麻衬衫、长裙', accessory: '草帽、手链', scene: '户外草地、日落', style: '自然光写实、温暖', composition: '环境人像、三分法', camera: '长焦、中景', light: '黄金时刻、低角度暖阳', color: '金橙、暖调', emotion: '温暖、松弛、幸福', detail: '皮肤暖光、发丝金边', render: '次表面散射', post: '轻微光晕', reference: '自然光摄影' },
    { group: '光影', name: '霓虹·实景光', subject: '女性、冷艳、夜行感', clothing: '皮衣、短裙', accessory: '金属饰品', scene: '霓虹招牌下、深夜街头', style: '赛博写实、夜景', composition: '近景、反射构图', camera: '平视、近景', light: '霓虹实景光、双色对撞', color: '品红青绿、高饱和', emotion: '冷艳、魅惑、疏离', detail: '皮肤映色、霓虹反光', render: '次表面散射', post: '光晕、颗粒', reference: '霓虹夜景' },
    { group: '光影', name: '高调·明亮', subject: '女性、干净气质、明亮笑容', clothing: '白色衬衫、浅色裙', accessory: '细链', scene: '白色影棚、极简', style: '高调人像、商业质感', composition: '居中构图、中景', camera: '平视、中景', light: '高调布光、几乎无阴影', color: '白净、高明度', emotion: '开朗、纯净、亲和', detail: '皮肤通透、细节干净', render: '次表面散射', post: '轻微锐化', reference: '商业人像' },
    { group: '光影', name: '低调·暗调', subject: '女性、神秘气质、眼神深邃', clothing: '深色衣物、丝绒', accessory: '金属点缀', scene: '暗场、黑色背景', style: '低调人像、电影感', composition: '特写、留暗部', camera: '平视、特写', light: '单点侧光、大面积阴影', color: '暗调、点状高光', emotion: '神秘、危险、魅惑', detail: '眼神光、皮肤暗部层次', render: '次表面散射', post: '暗角、颗粒', reference: '低调人像' },
    { group: '光影', name: '窗光·柔和', subject: '女性、安静、居家感', clothing: '宽松针织、家居服', accessory: '无', scene: '窗边、纱帘', style: '自然光写实、温柔', composition: '侧身、中景', camera: '平视、中景', light: '单侧窗光、柔和过渡', color: '奶油白、暖灰', emotion: '安静、温柔、私密', detail: '纱帘透光、皮肤柔和', render: '次表面散射', post: '轻微颗粒', reference: '窗光人像' },
    { group: '光影', name: '烛光·暧昧', subject: '女性、氛围感、眼神迷离', clothing: '薄纱、丝质睡衣', accessory: '细链', scene: '暗室、烛光晚餐', style: '氛围写实、暖调', composition: '近景、特写', camera: '平视、近景', light: '烛光、低色温、摇曳', color: '橙红、深暖调', emotion: '暧昧、慵懒、魅惑', detail: '烛光映脸、阴影摇曳', render: '次表面散射', post: '柔光、颗粒', reference: '烛光人像' },
    { group: '光影', name: '月光·冷调', subject: '女性、月色下、冷白肌肤', clothing: '轻薄长裙、披肩', accessory: '银饰', scene: '夜晚露台、月光', style: '写实、冷调氛围', composition: '中景、留白', camera: '平视、中景', light: '月光侧照、冷蓝', color: '冷蓝、银白', emotion: '静谧、神秘、清冷', detail: '月光边缘光、皮肤冷调', render: '次表面散射', post: '轻微颗粒', reference: '月色人像' },
    { group: '光影', name: '烟雾·光束', subject: '女性、烟雾中、光束穿身', clothing: '深色紧身装', accessory: '金属饰品', scene: '烟雾弥漫的暗场', style: '舞台写实、戏剧光', composition: '中景、光束分割', camera: '平视、中景', light: '丁达尔光束、烟雾散射', color: '冷白束光、暗背景', emotion: '神秘、张力、疏离', detail: '烟雾流动、光束轮廓', render: '次表面散射、体积光', post: '体积光、颗粒', reference: '舞台灯光' },
    { group: '光影', name: '纱幔·光影', subject: '女性、纱幔后的轮廓、光影斑驳', clothing: '轻薄长裙', accessory: '无', scene: '窗前纱幔、阳光穿过', style: '写实、光影实验', composition: '中景、隔纱构图', camera: '平视、中景', light: '阳光穿过纱幔、斑驳光斑', color: '暖白、柔金', emotion: '梦幻、安静、温柔', detail: '纱幔纹理、光斑落在皮肤', render: '次表面散射、体积光', post: '柔光、光斑', reference: '光影人像' },
    { group: '光影', name: '火焰·暖光', subject: '女性、火光映照、暖调', clothing: '薄纱、皮革', accessory: '金属饰品', scene: '篝火旁、暗夜', style: '写实、暖调', composition: '中景、近景', camera: '平视、近景', light: '火焰跳动暖光、强对比', color: '橙红、深棕', emotion: '温暖、野性、魅惑', detail: '火光映脸、飞火星', render: '次表面散射', post: '光晕、颗粒', reference: '篝火人像' },
    { group: '光影', name: '屏幕·冷光', subject: '女性、屏幕光映脸、专注', clothing: '卫衣、家居服', accessory: '耳机', scene: '深夜房间、显示器', style: '写实、冷调科技', composition: '特写、正面', camera: '平视、特写', light: '屏幕冷光、单侧照明', color: '冷蓝、荧光', emotion: '专注、沉浸、孤独', detail: '屏幕反光、瞳孔映光', render: '次表面散射', post: '轻微颗粒', reference: '科技写实' },
    { group: '光影', name: '直闪·硬派', subject: '女性、直视镜头、挑衅', clothing: '街头装、皮衣', accessory: '金属项链', scene: '夜晚街头、墙面', style: '直闪摄影、粗粝', composition: '中景、正面', camera: '平视、中景', light: '机顶直闪、硬阴影', color: '高对比、偏冷', emotion: '挑衅、酷、张扬', detail: '直闪高光、硬边阴影', render: '次表面散射', post: '闪光颗粒、暗角', reference: '直闪街拍' },
    { group: '光影', name: '车灯·夜行', subject: '女性、车灯扫过、瞬间感', clothing: '风衣、短裙', accessory: '手提包', scene: '夜路、车灯扫射', style: '电影写实、夜色', composition: '中景、动态', camera: '低角度、中景', light: '车灯扫射、冷暖交替', color: '冷蓝与暖黄交替', emotion: '紧张、疏离、故事感', detail: '光扫过身体、尘埃', render: '次表面散射', post: '光晕、颗粒', reference: '夜行电影' },
    { group: '光影', name: '阴天·柔光', subject: '女性、自然状态、柔和', clothing: '素色便装', accessory: '极简', scene: '阴天户外、灰白天空', style: '自然写实、低饱和', composition: '中景、留白', camera: '平视、中景', light: '阴天巨大柔光箱、无阴影', color: '灰调、低饱和', emotion: '平静、松弛、真实', detail: '柔和肤色、无硬阴影', render: '次表面散射', post: '轻微颗粒', reference: '阴天写真' },
    { group: '光影', name: '追光·舞台', subject: '女性、舞台追光、独唱', clothing: '亮片礼服、长裙', accessory: '耳返、手饰', scene: '暗场舞台、追光', style: '舞台摄影、戏剧', composition: '全身、居中', camera: '低角度、全身', light: '单束追光、周围全暗', color: '单色追光、暗背景', emotion: '专注、闪耀、孤独', detail: '亮片反光、光影层次', render: '次表面散射、光泽', post: '光晕、颗粒', reference: '演唱会摄影' },
    { group: '光影', name: '极光·梦幻', subject: '女性、极光下、仰望', clothing: '厚外套、毛帽', accessory: '围巾、手套', scene: '极地雪原、极光', style: '自然写实、梦幻色', composition: '环境人像、大留白', camera: '广角、远景', light: '极光绿紫、雪地反光', color: '极光绿紫、深蓝', emotion: '惊叹、敬畏、宁静', detail: '极光流动、雪粒', render: '次表面散射', post: '光晕、颗粒', reference: '极光摄影' },
    // ---- 风格 ----
    { group: '风格', name: '赛博·机甲', subject: '女性、未来感、机甲风格', clothing: '机甲装、紧身战衣', accessory: '发光饰品、机械配件', scene: '未来都市、霓虹夜城', style: '赛博朋克、超写实', composition: '纵深构图、广角', camera: '低角度、广角', light: '霓虹折射、科技光', color: '高饱和、霓虹冷调', emotion: '冷艳、疏离、魅惑、强势', detail: '机械质感、发光细节', render: '次表面散射、金属光泽', post: '光晕、噪点颗粒', reference: '赛博朋克' },
    { group: '风格', name: '奇幻·精灵', subject: '女性、精灵气质、空灵仙气', clothing: '精灵长裙、轻纱装束', accessory: '花冠、耳坠', scene: '奇幻森林、光影斑驳', style: '奇幻、超写实', composition: '景深透视、中景', camera: '平视、近景', light: '斑驳光影、柔光', color: '梦幻、清透色调', emotion: '空灵、温柔、仙气、神秘', detail: '轻纱质感、发丝细节', render: '次表面散射、光感', post: '光晕、轻微颗粒', reference: '奇幻插画' },
    { group: '风格', name: '动漫·二次元', subject: '女性、二次元、精致动漫风', clothing: '动漫装束、角色服饰', accessory: '发饰、饰品', scene: '动漫场景、梦幻背景', style: '二次元、动漫风格', composition: '中景、动漫构图', camera: '平视、近景', light: '明亮柔光、动漫光感', color: '高饱和、动漫色调', emotion: '可爱、魅惑、元气、撩人', detail: '动漫细节、发丝细节', render: '动漫渲染', post: '轻微颗粒', reference: '二次元插画' },
    { group: '风格', name: '油画·古典', subject: '女性、古典美感、端庄', clothing: '复古长裙、丝绒', accessory: '珍珠、缎带', scene: '古典室内、帷幔', style: '古典油画、笔触质感', composition: '三角构图、全身', camera: '平视、中景', light: '柔和天光、窗侧光', color: '暗棕金、油画色', emotion: '端庄、静谧、优雅', detail: '笔触肌理、布料褶皱', render: '油画质感', post: '画布纹理', reference: '古典油画' },
    { group: '风格', name: '水墨·写意', subject: '女性、东方气韵、含蓄', clothing: '素色长衫、飘逸', accessory: '玉佩、发簪', scene: '留白背景、远山', style: '水墨写意、国画', composition: '大量留白、对角构图', camera: '平视、全身', light: '均匀漫射、无硬阴影', color: '墨黑、留白', emotion: '含蓄、宁静、出尘', detail: '墨色晕染、笔锋', render: '水墨渲染', post: '宣纸纹理', reference: '水墨画' },
    { group: '风格', name: '胶片·柯达', subject: '女性、日常感、真实', clothing: '休闲装、牛仔', accessory: '极简', scene: '日常街景、生活场景', style: '柯达胶片、暖调写实', composition: '随手抓拍、三分法', camera: '35mm 定焦、中景', light: '自然光、轻微过曝', color: '暖黄、红晕', emotion: '真实、放松、怀旧', detail: '胶片颗粒、轻微漏光', render: '胶片质感', post: '柯达颗粒、光晕', reference: '柯达胶片' },
    { group: '风格', name: '胶片·富士', subject: '女性、清新感、通透', clothing: '清新裙装', accessory: '细链', scene: '街角、绿植背景', style: '富士胶片、青绿调', composition: '中景、留白', camera: '50mm、近景', light: '柔和自然光、阴天', color: '青绿、低饱和', emotion: '清新、安静、温柔', detail: '细腻颗粒、肤色通透', render: '胶片质感', post: '富士颗粒', reference: '富士胶片' },
    { group: '风格', name: '极简·留白', subject: '女性、极简造型、气质纯净', clothing: '纯色极简剪裁', accessory: '无或极简', scene: '纯色背景、大量留白', style: '极简主义、商业摄影', composition: '大量留白、黄金比例', camera: '平视、中景', light: '均匀柔光、单侧微光', color: '单色系、低饱和', emotion: '安静、高级、疏离', detail: '线条干净、质感克制', render: '次表面散射', post: '轻微锐化', reference: '极简摄影' },
    { group: '风格', name: '宝丽来·即时', subject: '女性、随意自然、生活瞬间', clothing: '休闲装', accessory: '极简', scene: '居家、窗外光', style: '宝丽来、即时成像', composition: '随手构图、居中', camera: '固定焦距、中景', light: '单一光源、轻微过曝', color: '偏色、低对比', emotion: '真实、随意、怀旧', detail: '相纸边框、色偏', render: '宝丽来质感', post: '相纸边框、褪色', reference: '宝丽来摄影' },
    { group: '风格', name: '素描·铅笔', subject: '女性、铅笔素描质感', clothing: '简约装束', accessory: '无', scene: '白纸背景、素描排线', style: '铅笔素描、手绘', composition: '半身、留白', camera: '平视、中景', light: '排线明暗、无彩色', color: '灰阶、纸白', emotion: '安静、素朴', detail: '排线笔触、纸纹', render: '素描渲染', post: '纸张纹理', reference: '铅笔素描' },
    { group: '风格', name: '水彩·晕染', subject: '女性、水彩晕染质感', clothing: '轻纱长裙', accessory: '花饰', scene: '淡水彩背景、色块', style: '水彩画、湿画法', composition: '留白、对角', camera: '平视、中景', light: '均匀、无硬阴影', color: '淡彩、透明叠色', emotion: '轻盈、温柔、梦幻', detail: '水痕、颜料扩散', render: '水彩渲染', post: '纸纹、水痕', reference: '水彩画' },
    { group: '风格', name: '粉彩·柔雾', subject: '女性、柔和轮廓、朦胧', clothing: '柔软针织、纱裙', accessory: '缎带', scene: '柔雾背景、粉彩色块', style: '粉彩画、柔雾', composition: '居中、半身', camera: '平视、近景', light: '漫射柔光、无对比', color: '粉紫、奶油', emotion: '柔软、梦幻、安静', detail: '边缘柔化、笔触', render: '粉彩渲染', post: '柔焦、纸纹', reference: '粉彩画' },
    { group: '风格', name: '拼贴·杂志', subject: '女性、拼贴构成、解构', clothing: '时尚装束、拼接', accessory: '杂志剪报元素', scene: '拼贴背景、文字碎片', style: '杂志拼贴、波普', composition: '非对称、碎片化', camera: '平视、中景', light: '平面化、高饱和', color: '高饱和、撞色', emotion: '先锋、张扬、实验', detail: '剪报边缘、网点', render: '拼贴渲染', post: '网点、剪贴痕', reference: '波普拼贴' },
    { group: '风格', name: '低多边形', subject: '女性、低多边形面片', clothing: '几何化服装', accessory: '几何饰品', scene: '几何背景、色块', style: '低多边形、3D 渲染', composition: '居中、立体', camera: '透视、中景', light: '硬边平面光、无渐变', color: '单色块、高对比', emotion: '冷静、未来、抽象', detail: '多边形面片、棱角', render: '低多边形渲染', post: '轻微锐化', reference: '低多边形艺术' },
    { group: '风格', name: '巴洛克·繁复', subject: '女性、华丽庄重、繁复装饰', clothing: '巴洛克长裙、金线刺绣', accessory: '宝石冠冕', scene: '宫殿、镀金装饰', style: '巴洛克绘画、古典', composition: '三角构图、全身', camera: '平视、全身', light: '戏剧性明暗、聚光', color: '金棕、深红', emotion: '庄重、威严、华丽', detail: '金线刺绣、宝石折射', render: '油画质感', post: '画布纹理', reference: '巴洛克绘画' },
    { group: '风格', name: '洛可可·轻盈', subject: '女性、娇柔、粉妆', clothing: '洛可可蓬裙、蕾丝', accessory: '扇子、缎带', scene: '花园亭、藤蔓', style: '洛可可绘画、轻盈', composition: 'S 形构图、全身', camera: '平视、全身', light: '柔和天光、粉调', color: '粉蓝、奶油白', emotion: '娇柔、轻佻、甜美', detail: '蕾丝、绸缎光泽', render: '油画质感', post: '轻微柔光', reference: '洛可可绘画' },
    { group: '风格', name: '装饰艺术', subject: '女性、Art Deco 造型、几何', clothing: '流苏礼服、几何剪裁', accessory: '几何耳饰、长烟杆', scene: '装饰艺术大厅、几何纹样', style: '装饰艺术、1920s', composition: '对称、几何构图', camera: '平视、中景', light: '金属反射、戏剧光', color: '黑金、翡翠绿', emotion: '优雅、冷艳、摩登', detail: '流苏、金属几何', render: '装饰艺术渲染', post: '轻微颗粒', reference: 'Art Deco' },
    { group: '风格', name: '孟菲斯·撞色', subject: '女性、几何撞色、俏皮', clothing: '撞色拼接装', accessory: '几何耳饰、彩色墨镜', scene: '孟菲斯风格背景、几何图形', style: '孟菲斯设计、波普', composition: '自由构图、扁平', camera: '平视、中景', light: '平面化、无阴影', color: '撞色、高饱和', emotion: '俏皮、活力、张扬', detail: '几何图形、粗线条', render: '平面插画渲染', post: '无噪点、锐利', reference: '孟菲斯设计' },
    { group: '风格', name: '复古·海报', subject: '女性、复古海报构图', clothing: '复古装束、收腰', accessory: '复古耳饰', scene: '纯色背景、印刷纹理', style: '复古海报、平涂', composition: '居中、竖向', camera: '平视、全身', light: '平面化、硬边', color: '限定色板、做旧', emotion: '摩登、优雅、怀旧', detail: '印刷网点、纸张质感', render: '海报平涂渲染', post: '网点、纸张纹理', reference: '复古海报' },
    // ---- 二次元 ----
    { group: '二次元', name: '萌系·日常', subject: '少女、动漫脸、大眼睛、呆毛', clothing: '水手服、短袜、制服鞋', accessory: '发卡、小挎包', scene: '校园走廊、午后阳光', style: '日系萌系、赛璐璐上色', composition: '中景、动漫构图', camera: '平视、近景', light: '明亮柔光、高光点缀', color: '高饱和、粉彩色调', emotion: '元气、可爱、害羞、活泼', detail: '发丝分层、眼睛高光', render: '动漫赛璐璐渲染', post: '轻微锐化、光斑', reference: '日系萌系动画' },
    { group: '二次元', name: '赛博·动漫', subject: '少女、义体改造、发光纹路', clothing: '机能外套、紧身战斗服', accessory: '机械耳机、发光饰件', scene: '霓虹都市、全息广告', style: '赛博朋克动画、厚涂', composition: '广角、纵深构图', camera: '低角度、广角', light: '霓虹实景光、屏幕映光', color: '霓虹蓝紫、高对比', emotion: '冷艳、疏离、酷飒', detail: '机械接缝、发光线条', render: '动漫厚涂渲染', post: '光晕、故障感', reference: '赛博朋克动画' },
    { group: '二次元', name: '国风·仙侠', subject: '女子、仙姿、长发飘逸', clothing: '广袖流仙裙、飘带', accessory: '发簪、玉饰', scene: '云海仙山、宫殿飞檐', style: '国风动画、水墨渲染', composition: '留白构图、全身', camera: '平视、全身', light: '柔光、云隙光', color: '青白、淡金', emotion: '清冷、仙气、孤高', detail: '飘带流动、发丝飞扬', render: '国风动漫渲染', post: '光晕、雾霭', reference: '国风动画' },
    { group: '二次元', name: '少年漫·热血', subject: '少年、锐利眼神、战斗姿态', clothing: '战袍、护具、披风', accessory: '武器、绷带', scene: '废墟战场、风暴', style: '少年漫、粗线条厚涂', composition: '对角构图、动态', camera: '低角度、仰拍', light: '强逆光、爆炸光效', color: '高饱和、强对比', emotion: '热血、坚毅、愤怒', detail: '肌肉线条、服装破碎', render: '少年漫渲染', post: '速度线、冲击波', reference: '热血少年漫' },
    { group: '二次元', name: '少女漫·唯美', subject: '少女、柔美五官、长发', clothing: '连衣裙、蕾丝边', accessory: '蝴蝶结、花饰', scene: '花海、飘落花瓣', style: '少女漫、柔光唯美', composition: '居中构图、半身', camera: '平视、近景', light: '柔光、逆光发丝', color: '粉紫、柔和渐变', emotion: '心动、羞涩、温柔', detail: '眼睫毛、发丝柔顺', render: '少女漫渲染', post: '柔光、星光点缀', reference: '少女漫画' },
    { group: '二次元', name: '治愈系·暖', subject: '少女、柔和笑容、松弛', clothing: ' oversized 毛衣、短裙', accessory: '围巾、小动物', scene: '暖色小屋、午后', style: '治愈系动画、厚涂', composition: '中景、温馨构图', camera: '平视、中景', light: '暖调窗光、柔和', color: '暖黄、奶咖色', emotion: '安心、温暖、治愈', detail: '毛绒质感、光线暖意', render: '治愈系渲染', post: '轻微颗粒、光斑', reference: '治愈系动画' },
    { group: '二次元', name: '蒸汽波·动漫', subject: '少女、复古未来感', clothing: '高腰裤、亮片上衣', accessory: '太阳镜、大耳环', scene: '粉紫渐变背景、几何图形', style: '蒸汽波、复古动漫', composition: '居中、对称', camera: '平视、中景', light: '霓虹粉紫、弥散光', color: '粉紫青、高饱和', emotion: '慵懒、酷、怀旧', detail: '网格线、镭射光泽', render: '蒸汽波动漫渲染', post: '扫描线、VHS 噪点', reference: '蒸汽波美学' },
    { group: '二次元', name: '哥特·萝莉', subject: '少女、苍白肤色、哥特妆容', clothing: '洛丽塔蓬裙、蕾丝、束腰', accessory: '蝴蝶结、十字架', scene: '哥特教堂、彩窗', style: '哥特动画、暗调厚涂', composition: '居中构图、全身', camera: '平视、中景', light: '彩窗透光、暗调', color: '黑红、暗紫', emotion: '神秘、冷漠、病娇', detail: '蕾丝细节、缎面反光', render: '哥特动漫渲染', post: '暗角、颗粒', reference: '哥特洛丽塔' },
    { group: '二次元', name: 'JK·制服', subject: '少女、清纯、双马尾', clothing: 'JK 制服、百褶裙、学生袜', accessory: '书包、发绳', scene: '樱花校道、放学时分', style: '日系动画、赛璐璐', composition: '中景、三分法', camera: '平视、中景', light: '黄金时刻、暖阳', color: '樱花粉、暖调', emotion: '青涩、元气、期待', detail: '裙摆褶皱、发丝', render: '赛璐璐渲染', post: '轻微光晕', reference: '校园动画' },
    { group: '二次元', name: '女仆·咖啡厅', subject: '少女、女仆装、微笑', clothing: '女仆装、围裙、头饰', accessory: '托盘、蝴蝶结', scene: '女仆咖啡厅、暖光', style: '日系动画、明亮厚涂', composition: '中景、正面', camera: '平视、中景', light: '室内暖光、柔和', color: '黑白配、暖粉点缀', emotion: '甜美、殷勤、害羞', detail: '蕾丝围裙、缎带', render: '动漫厚涂渲染', post: '轻微锐化', reference: '女仆题材动画' },
    { group: '二次元', name: '和风·巫女', subject: '少女、巫女、清冷气质', clothing: '巫女服、红白配色', accessory: '御币、发带', scene: '神社、石阶、鸟居', style: '和风动画、厚涂', composition: '对称构图、全身', camera: '平视、中景', light: '晨光、树影斑驳', color: '红白、青绿', emotion: '肃穆、清冷、温柔', detail: '布料垂坠、木纹', render: '和风动漫渲染', post: '轻微颗粒', reference: '和风动画' },
    { group: '二次元', name: '机甲·少女', subject: '少女、机甲驾驶员、坚毅', clothing: '驾驶服、装甲部件', accessory: '头盔、接口装置', scene: '机库、巨型机体背景', style: '机甲动画、精密厚涂', composition: '低角度、仰拍全身', camera: '低角度、广角', light: '机库冷光、警示灯', color: '金属灰、警示橙', emotion: '坚定、紧张、使命感', detail: '装甲接缝、金属划痕', render: '机甲动漫渲染', post: '镜头光晕、颗粒', reference: '机甲动画' },
    { group: '二次元', name: '魔法·少女', subject: '少女、魔法阵、飘逸长发', clothing: '魔法少女装、蓬蓬裙', accessory: '魔杖、星星饰品', scene: '夜空、魔法阵光效', style: '魔法少女动画、高饱和', composition: '动态构图、全身', camera: '低角度、仰拍', light: '魔法光效、轮廓光', color: '粉黄蓝、高饱和', emotion: '坚定、闪耀、纯真', detail: '星光粒子、缎带飞舞', render: '魔法少女渲染', post: '光斑、粒子', reference: '魔法少女动画' },
    { group: '二次元', name: '暗黑·病娇', subject: '少女、病娇眼神、凌乱发丝', clothing: '破损校服、绷带', accessory: '刀具、锁链', scene: '废弃教室、血迹暗示', style: '暗黑动画、低饱和', composition: '特写、压迫感构图', camera: '平视、特写', light: '顶光、强烈阴影', color: '暗红、灰绿低饱和', emotion: '疯狂、执念、危险', detail: '眼神空洞、发丝凌乱', render: '暗黑动漫渲染', post: '噪点、暗角', reference: '暗黑系动画' },
    { group: '二次元', name: '祭典·夏夜', subject: '少女、浴衣、夏日祭', clothing: '浴衣、木屐', accessory: '团扇、发饰', scene: '夏日祭、灯笼、烟花', style: '日系动画、节日氛围', composition: '中景、暖构图', camera: '平视、中景', light: '灯笼暖光、烟花光', color: '暖橙、深蓝', emotion: '期待、雀跃、温柔', detail: '浴衣花纹、木屐', render: '动漫渲染', post: '光斑、烟花', reference: '夏日祭动画' },
    { group: '二次元', name: '圣诞·限定', subject: '少女、节日装扮、笑容', clothing: '圣诞装、短裙、披肩', accessory: '圣诞帽、礼物', scene: '雪夜街道、彩灯', style: '日系动画、节日氛围', composition: '中景、暖构图', camera: '平视、中景', light: '彩灯暖光、雪地反光', color: '红绿金、暖调', emotion: '欢快、期待、温暖', detail: '绒毛边、雪花', render: '动漫渲染', post: '光斑、雪花', reference: '节日动画' },
    { group: '二次元', name: '厚涂·插画', subject: '少女、立体感、情绪化', clothing: '设计感服装', accessory: '饰品点缀', scene: '抽象背景、色块', style: '厚涂插画、笔触感', composition: '自由构图、半身', camera: '平视、近景', light: '戏剧化打光、色块明暗', color: '浓烈、对比色', emotion: '情绪化、张力', detail: '笔触肌理、厚涂层次', render: '厚涂插画渲染', post: '画布纹理', reference: '商业插画' },
    { group: '二次元', name: '像素·复古游戏', subject: '少女、像素化、8bit 风格', clothing: '像素服装', accessory: '像素道具', scene: '像素场景、复古游戏画面', style: '像素艺术、8bit', composition: '游戏画面构图', camera: '固定视角', light: '像素明暗、无渐变', color: '限定色板、高对比', emotion: '怀旧、可爱', detail: '像素颗粒、轮廓描边', render: '像素渲染', post: '扫描线', reference: '复古游戏' },
    { group: '二次元', name: '赛璐璐·复古', subject: '少女、90 年代动画脸', clothing: '复古制服、短外套', accessory: '发带、随身听', scene: '老街、夕阳逆光', style: '90 年代赛璐璐、颗粒感', composition: '中景、三分法', camera: '平视、中景', light: '逆光、暖夕阳', color: '低饱和、偏黄', emotion: '怀旧、青涩、温柔', detail: '赛璐璐色块、胶片颗粒', render: '赛璐璐渲染', post: '胶片颗粒、偏色', reference: '90 年代动画' },
    { group: '二次元', name: '水彩·动画', subject: '少女、柔和五官、轻纱', clothing: '轻纱连衣裙', accessory: '花饰、缎带', scene: '水彩晕染背景、花丛', style: '水彩动画、透明感', composition: '留白、半身', camera: '平视、近景', light: '柔和漫射、无硬阴影', color: '淡彩、透明叠色', emotion: '温柔、梦幻、安静', detail: '水痕、颜料扩散', render: '水彩动画渲染', post: '纸纹、水痕', reference: '水彩动画' },
    { group: '二次元', name: '国漫·写实', subject: '少女、国漫脸、立体五官', clothing: '设计感国风装', accessory: '玉饰、发簪', scene: '现代国风场景、霓虹与飞檐', style: '国漫、半写实', composition: '中景、三分法', camera: '平视、中景', light: '冷暖对撞、局部光', color: '青金、高对比', emotion: '飒爽、自信、魅惑', detail: '发丝分层、布料纹理', render: '国漫渲染', post: '轻微颗粒', reference: '国产动画' },
    { group: '二次元', name: 'Q版·萌', subject: 'Q 版少女、大头身、萌态', clothing: '可爱短装', accessory: '小道具', scene: '简明背景、色块', style: 'Q 版、萌系', composition: '居中、全身', camera: '平视、全身', light: '均匀、无阴影', color: '粉彩、高饱', emotion: '可爱、开心、搞怪', detail: '圆润线条、腮红', render: 'Q 版渲染', post: '轻微锐化', reference: 'Q 版插画' },
    { group: '二次元', name: '异世界·冒险', subject: '少女、冒险者、披风', clothing: '冒险者装备、皮甲', accessory: '短剑、背包', scene: '异世界草原、远处城堡', style: '异世界动画、明亮', composition: '全身、环境', camera: '平视、全身', light: '阳光、云隙光', color: '明亮、天蓝草绿', emotion: '期待、勇敢、元气', detail: '皮质纹理、金属扣', render: '动漫渲染', post: '轻微颗粒', reference: '异世界动画' },
    { group: '二次元', name: '克苏鲁·诡谲', subject: '少女、异变感、眼神空洞', clothing: '破损长裙、触手元素', accessory: '古神符号', scene: '雾中荒原、诡谲建筑', style: '克苏鲁、暗黑动画', composition: '倾斜构图、压迫感', camera: '低角度、近景', light: '幽绿冷光、雾中', color: '墨绿、暗紫', emotion: '疯狂、恐惧、神秘', detail: '触手纹理、粘液', render: '暗黑渲染', post: '噪点、暗角', reference: '克苏鲁神话' },
    { group: '二次元', name: '废土·末日', subject: '少女、废土幸存者、尘土', clothing: '拼接装备、护目镜', accessory: '改装武器、干粮袋', scene: '沙漠废墟、残破机械', style: '废土动画、粗粝', composition: '广角、纵深', camera: '低角度、广角', light: '沙尘漫射、强反差', color: '土黄、锈红', emotion: '坚韧、警惕、孤勇', detail: '磨损材质、沙尘', render: '废土渲染', post: '颗粒、尘埃', reference: '废土题材' },
    { group: '二次元', name: '校园·恋爱', subject: '少女、脸红心动、视线躲闪', clothing: '校服、开衫', accessory: '便当、信纸', scene: '教室窗边、樱花', style: '恋爱动画、柔光', composition: '中景、浅景深', camera: '平视、近景', light: '暖调窗光、柔光', color: '粉调、暖白', emotion: '心动、紧张、甜蜜', detail: '脸红、眼神躲闪', render: '恋爱动画渲染', post: '柔光、光斑', reference: '恋爱动画' },
    { group: '二次元', name: '百合·双人', subject: '两位少女、亲密互动、对视', clothing: '互补色系服装', accessory: '发饰、配饰', scene: '花海、午后', style: '百合动画、柔光', composition: '双人构图、对称', camera: '平视、中景', light: '柔和逆光、光斑', color: '粉紫、柔和', emotion: '温柔、亲密、心动', detail: '发丝交叠、指尖', render: '动漫渲染', post: '光斑、柔光', reference: '百合题材' },
    { group: '二次元', name: '兽耳·兽娘', subject: '兽耳少女、毛茸茸耳朵、尾巴', clothing: '兽耳配套装束', accessory: '铃铛、项圈', scene: '森林、阳光', style: '兽娘动画、可爱', composition: '中景、动态', camera: '平视、中景', light: '斑驳林光、柔光', color: '暖色、毛绒质感', emotion: '可爱、好奇、亲近', detail: '绒毛质感、耳朵抖动', render: '兽娘渲染', post: '轻微颗粒', reference: '兽娘题材' },
    { group: '二次元', name: '女武神·神圣', subject: '少女、女武神、英气', clothing: '银白战甲、披风', accessory: '长枪、羽翼', scene: '云海战场、金光', style: '神话动画、史诗', composition: '低角度、仰拍全身', camera: '低角度、全身', light: '天光降临、神圣光束', color: '金白、天蓝', emotion: '庄严、勇敢、神圣', detail: '金属战甲、羽翼质感', render: '神话动漫渲染', post: '光束、光晕', reference: '神话动画' },
    { group: '二次元', name: '吸血鬼·夜', subject: '少女、吸血鬼、尖牙红瞳', clothing: '复古礼服、高领斗篷', accessory: '十字架、古董饰品', scene: '古堡、烛台', style: '哥特动画、暗红调', composition: '中景、暗部留白', camera: '平视、近景', light: '烛光暖红、单人光源', color: '暗红、黑', emotion: '魅惑、危险、优雅', detail: '尖牙、红瞳、苍白衣', render: '哥特动漫渲染', post: '暗角、光晕', reference: '吸血鬼题材' },
    { group: '二次元', name: '天使·圣光', subject: '少女、天使、白色羽翼', clothing: '白色长裙、金饰', accessory: '光环、羽翼', scene: '云端、圣光', style: '神圣动画、高调', composition: '仰视、全身', camera: '低角度、全身', light: '圣光笼罩、光芒万丈', color: '纯白、金', emotion: '圣洁、温柔、超然', detail: '羽翼层次、光环发光', render: '神圣动漫渲染', post: '光晕、柔光', reference: '神圣题材' },
    { group: '二次元', name: '恶魔·魅惑', subject: '少女、恶魔角、红瞳', clothing: '皮革装束、破布拼接', accessory: '尖角、锁链', scene: '地狱熔岩、暗红天空', style: '暗黑动画、高对比', composition: '低角度、压迫构图', camera: '低角度、中景', light: '熔岩红光、背光', color: '暗红、黑', emotion: '魅惑、危险、狂放', detail: '肤质裂纹、皮革质感', render: '暗黑动漫渲染', post: '火焰光晕、颗粒', reference: '恶魔题材' },
    { group: '二次元', name: '龙娘·奇幻', subject: '龙娘、龙角鳞片、竖瞳', clothing: '异域装束、布料缠绕', accessory: '龙角、鳞片饰品', scene: '火山口、古龙巢穴', style: '奇幻动画、厚涂', composition: '中景、动态', camera: '低角度、中景', light: '熔岩与天光混合', color: '橙红、墨绿', emotion: '倔强、野性、高傲', detail: '鳞片反光、竖瞳', render: '奇幻动画渲染', post: '光晕、颗粒', reference: '龙娘题材' },
    { group: '二次元', name: '猫娘·日常', subject: '猫娘、猫耳、慵懒', clothing: '宽松家居服', accessory: '铃铛项圈', scene: '阳光窗台、抱枕', style: '日常动画、治愈', composition: '中景、温馨构图', camera: '平视、中景', light: '窗光暖调、柔和', color: '奶油、暖黄', emotion: '慵懒、可爱、亲近', detail: '猫耳抖动、绒毛', render: '治愈动漫渲染', post: '柔光、光斑', reference: '猫娘题材' },
    { group: '二次元', name: '召唤师·魔法', subject: '少女、召唤师、符文环绕', clothing: '长袍、符文刺绣', accessory: '法杖、魔法书', scene: '魔法阵、光纹环绕', style: '奇幻动画、高饱和', composition: '全身、中心构图', camera: '平视、全身', light: '符文自发光、冷蓝', color: '蓝紫、金色符文', emotion: '专注、神秘、威严', detail: '符文流动、魔法粒子', render: '奇幻动漫渲染', post: '粒子、光晕', reference: '奇幻题材' },
    // ---- 运动·活力 ----
    { group: '运动·活力', name: '瑜伽·柔韧', subject: '女性、柔韧身姿、呼吸感', clothing: '瑜伽服、紧身运动裤', accessory: '运动手环', scene: '落地窗练习室、晨光', style: '运动写实、柔和', composition: '全身、对角构图', camera: '平视、全身', light: '窗光、柔和侧光', color: '莫兰迪色、低饱和', emotion: '平静、专注、舒展', detail: '肌肉线条、布料贴身', render: '次表面散射', post: '轻微颗粒', reference: '瑜伽摄影' },
    { group: '运动·活力', name: '跑步·冲刺', subject: '女性、跑步姿态、呼吸急促', clothing: '跑步背心、紧身裤', accessory: '耳机、运动表', scene: '黄昏跑道、城市背景', style: '运动写实、动态', composition: '侧向构图、动态模糊', camera: '平视、跟拍', light: '黄金时刻、逆光', color: '暖橙、高对比', emotion: '坚定、畅快、专注', detail: '呼吸急促、肌肉紧绷', render: '次表面散射', post: '轻微动态模糊', reference: '运动广告' },
    { group: '运动·活力', name: '篮球·爆发', subject: '女性、篮球动作、爆发力', clothing: '篮球服、球鞋', accessory: '护腕、发带', scene: '夜晚球场、灯光', style: '运动写实、硬光', composition: '低角度、仰拍', camera: '低角度、广角', light: '球场顶光、硬阴影', color: '高饱和、橙蓝对比', emotion: '专注、爆发、决心', detail: '额头高光、球衣褶皱', render: '次表面散射', post: '轻微颗粒', reference: '运动摄影' },
    { group: '运动·活力', name: '网球·阳光', subject: '女性、网球装扮、阳光笑容', clothing: '网球裙、polo 衫', accessory: '发带、护腕', scene: '网球场、烈日', style: '运动写实、明亮', composition: '中景、动态', camera: '平视、中景', light: '正午硬光、强反光', color: '高饱和、白与绿', emotion: '活力、自信、开朗', detail: '皮肤油光、裙摆飞扬', render: '次表面散射', post: '轻微锐化', reference: '网球时尚' },
    { group: '运动·活力', name: '舞蹈·张力', subject: '女性、舞者体态、肢体张力', clothing: '舞蹈服、练功裙', accessory: '无', scene: '舞蹈室、镜墙', style: '舞蹈摄影、戏剧光', composition: '全身、动态构图', camera: '平视、全身', light: '侧逆光、轮廓光', color: '单色调、高对比', emotion: '专注、张力、沉醉', detail: '肌肉控制、布面褶皱', render: '次表面散射', post: '轻微颗粒', reference: '舞蹈摄影' },
    { group: '运动·活力', name: '滑板·街头', subject: '女性、滑板少女、街头感', clothing: 'oversize T恤、工装裤', accessory: '棒球帽、护膝', scene: '街头滑板场、涂鸦', style: '街头写实、胶片', composition: '低角度、动态', camera: '低角度、广角', light: '阴天漫射、硬边阴影', color: '高饱和、街头色', emotion: '酷、自由、张扬', detail: '滑板磨损、鞋底纹理', render: '次表面散射', post: '胶片颗粒', reference: '滑板文化' },
    { group: '运动·活力', name: '骑行·公路', subject: '女性、骑行姿态、公路感', clothing: '骑行服、头盔', accessory: '骑行镜、手套', scene: '沿海公路、日落', style: '运动写实、电影感', composition: '侧向、广角', camera: '平视、跟拍', light: '黄金时刻、长阴影', color: '暖橙、冷蓝对比', emotion: '自由、专注、畅快', detail: '尘土、路面纹理', render: '次表面散射', post: '轻微动态模糊', reference: '骑行摄影' },
    { group: '运动·活力', name: '拳击·凌厉', subject: '女性、拳击手、凌厉眼神', clothing: '拳击短裤、运动内衣', accessory: '拳套、护齿', scene: '拳馆、沙袋', style: '硬派写实、高对比', composition: '低角度、特写', camera: '低角度、中景', light: '顶光、强烈阴影', color: '暗红、黑金', emotion: '凌厉、专注、不屈', detail: '肌肉线条、绷紧发力', render: '次表面散射', post: '颗粒、高对比', reference: '拳击摄影' },
    { group: '运动·活力', name: '攀岩·岩壁', subject: '女性、攀岩者、专注坚毅', clothing: '攀岩服、护具', accessory: '粉袋、锁扣', scene: '室内攀岩墙、岩点', style: '运动写实、硬光', composition: '低角度、仰拍', camera: '低角度、中景', light: '顶部硬光、强阴影', color: '岩灰、警示色', emotion: '专注、坚韧、挑战', detail: '镁粉、肌肉线条', render: '次表面散射', post: '轻微颗粒', reference: '攀岩摄影' },
    { group: '运动·活力', name: '健身·力量', subject: '女性、健身线条、力量感', clothing: '运动内衣、紧身裤', accessory: '训练手套', scene: '健身房、器械', style: '健身写实、硬光', composition: '中景、低角度', camera: '低角度、中景', light: '顶部硬光、轮廓分明', color: '冷灰、金属色', emotion: '专注、坚毅、自律', detail: '腹肌线条、紧实肌肉', render: '次表面散射', post: '轻微颗粒', reference: '健身摄影' },
    // ---- 职业·制服 ----
    { group: '职业·制服', name: '护士·夜班', subject: '女性、护士装、略显疲惫', clothing: '护士服、护士帽', accessory: '听诊器、工牌', scene: '医院走廊、夜班灯光', style: '写实、冷白调', composition: '中景、走廊纵深', camera: '平视、中景', light: '冷白灯管、廊灯', color: '冷白、浅蓝', emotion: '疲惫、温柔、尽责', detail: '制服褶皱、口罩勒痕', render: '次表面散射', post: '轻微颗粒', reference: '医疗剧' },
    { group: '职业·制服', name: '空姐·云端', subject: '女性、空乘装扮、端庄微笑', clothing: '空乘制服、丝巾', accessory: '耳饰、工牌', scene: '机舱、舷窗', style: '商务写实、明亮', composition: '中景、对称', camera: '平视、中景', light: '舷窗自然光、柔光', color: '藏蓝、米白', emotion: '端庄、专业、亲切', detail: '丝巾折法、制服挺括', render: '次表面散射', post: '轻微锐化', reference: '航空摄影' },
    { group: '职业·制服', name: '警察·制服', subject: '女性、警服、干练严肃', clothing: '警服、战术腰带', accessory: '警徽、对讲机', scene: '警局、夜巡街头', style: '写实、硬调', composition: '中景、低角度', camera: '低角度、中景', light: '顶光、冷白', color: '藏青、冷调', emotion: '严肃、坚定、警觉', detail: '制服纹路、金属徽章', render: '次表面散射', post: '轻微颗粒', reference: '警匪剧' },
    { group: '职业·制服', name: '军装·飒爽', subject: '女性、军装、飒爽英姿', clothing: '军装、战术背心', accessory: '军帽、军牌', scene: '训练场、军营地', style: '军事写实、硬光', composition: '低角度、全身', camera: '低角度、全身', light: '烈日硬光、长阴影', color: '军绿、土黄', emotion: '坚毅、果敢、气势', detail: '布料磨损、金属扣', render: '次表面散射', post: '轻微颗粒', reference: '军事摄影' },
    { group: '职业·制服', name: '教师·讲台', subject: '女性、教师装扮、温和知性', clothing: '衬衫、西装外套、长裙', accessory: '眼镜、粉笔', scene: '教室、黑板', style: '写实、暖调', composition: '中景、正面', camera: '平视、中景', light: '窗光、柔和', color: '暖木、奶油', emotion: '温和、专注、知性', detail: '粉笔灰、书页', render: '次表面散射', post: '轻微颗粒', reference: '校园题材' },
    { group: '职业·制服', name: '秘书·职场', subject: '女性、秘书装扮、精明干练', clothing: '白衬衫、铅笔裙、丝袜', accessory: '眼镜、文件夹', scene: '办公室、落地窗', style: '职场写实、冷调', composition: '中景、三分法', camera: '平视、中景', light: '冷调办公灯、侧光', color: '黑白灰、冷调', emotion: '干练、精明、克制', detail: '丝袜质感、衬衫挺括', render: '次表面散射', post: '轻微颗粒', reference: '职场剧' },
    { group: '职业·制服', name: '厨师·后厨', subject: '女性、厨师服、专注神情', clothing: '厨师服、围裙', accessory: '厨师帽、毛巾', scene: '后厨、不锈钢台面', style: '写实、暖调', composition: '中景、近景', camera: '平视、中景', light: '厨房暖光、局部', color: '暖白、不锈钢色', emotion: '专注、利落、热情', detail: '食材质感、蒸汽', render: '次表面散射', post: '轻微颗粒', reference: '美食摄影' },
    { group: '职业·制服', name: '医生·查房', subject: '女性、白大褂、专业冷静', clothing: '白大褂、内搭衬衫', accessory: '听诊器、工牌', scene: '病房、医疗设备', style: '写实、冷白', composition: '中景、正面', camera: '平视、中景', light: '冷白医疗灯、均匀', color: '白、浅蓝', emotion: '冷静、专业、关切', detail: '布料干净、器械反光', render: '次表面散射', post: '轻微锐化', reference: '医疗剧' },
    { group: '职业·制服', name: '赛车·车手', subject: '女性、赛车手、眼神锐利', clothing: '赛车服、手套', accessory: '头盔、护目镜', scene: '赛道、赛车旁', style: '运动写实、高对比', composition: '低角度、中景', camera: '低角度、中景', light: '烈日硬光、金属反光', color: '赛车红、黑金', emotion: '锐利、专注、好胜', detail: '赛车涂装、轮胎纹理', render: '次表面散射、金属', post: '轻微颗粒', reference: '赛车摄影' },
    { group: '职业·制服', name: '调酒·吧台', subject: '女性、调酒师、从容手势', clothing: '背心、马甲、领结', accessory: '酒具、袖扣', scene: '酒吧吧台、背光酒架', style: '写实、暖暗调', composition: '中景、前景虚化', camera: '平视、中景', light: '背光酒瓶、暖调射灯', color: '琥珀、暗金', emotion: '从容、慵懒、魅惑', detail: '玻璃折射、酒液', render: '次表面散射、玻璃', post: '光晕、颗粒', reference: '酒吧摄影' },
    // ---- 情侣·双人 ----
    { group: '情侣·双人', name: '情侣·写真', subject: '情侣、自然互动、对视', clothing: '情侣装、同色系', accessory: '对戒、细饰', scene: '山坡草地、日落', style: '自然写实、暖调', composition: '双人构图、三分法', camera: '平视、中景', light: '黄金时刻、逆光轮廓', color: '暖橙、柔和', emotion: '甜蜜、温柔、幸福', detail: '牵手细节、发丝', render: '次表面散射', post: '轻微颗粒', reference: '情侣摄影' },
    { group: '情侣·双人', name: '双人·互动', subject: '两人、动态互动、张力', clothing: '风格协调的装束', accessory: '配饰呼应', scene: '街头、深夜', style: '电影写实、冷调', composition: '双人对角、动态', camera: '低角度、中景', light: '霓虹反射、侧逆光', color: '冷蓝与暖橙', emotion: '张力、亲密、故事感', detail: '肢体交叠、衣料褶皱', render: '次表面散射', post: '颗粒、光晕', reference: '电影剧照' },
    { group: '情侣·双人', name: '闺蜜·同行', subject: '两位女性、闺蜜、欢笑', clothing: '风格互补的休闲装', accessory: '同款包、墨镜', scene: '城市街头、咖啡店', style: '生活写实、明亮', composition: '双人中景、并排', camera: '平视、中景', light: '自然光、明亮', color: '清新、高饱和', emotion: '轻松、愉快、亲密', detail: '笑容细节、发丝', render: '次表面散射', post: '轻微颗粒', reference: '闺蜜写真' },
    { group: '情侣·双人', name: '共舞·双人', subject: '两人、共舞姿态、旋转', clothing: '礼服与长裙', accessory: '首饰、领结', scene: '舞厅、水晶灯', style: '古典写实、戏剧光', composition: '旋转构图、全身', camera: '平视、全身', light: '水晶灯暖光、聚光', color: '暖金、深红', emotion: '浪漫、沉醉、优雅', detail: '裙摆飞扬、布料流动', render: '次表面散射', post: '光晕、颗粒', reference: '舞会摄影' },
    { group: '情侣·双人', name: '姐弟·氛围', subject: '年长女性与少年、氛围感', clothing: '成熟与青涩对比装束', accessory: '细节呼应', scene: '室内暖光、沙发', style: '电影写实、暖调', composition: '双人中景、贴近', camera: '平视、中景', light: '暖色台灯、局部', color: '暖棕、暗调', emotion: '暧昧、克制、亲密', detail: '眼神交流、距离感', render: '次表面散射', post: '颗粒、暗角', reference: '电影剧照' },
    { group: '情侣·双人', name: '主仆·双人', subject: '主人与女仆、主从关系', clothing: '礼服与女仆装', accessory: '托盘、首饰', scene: '欧式宅邸、楼梯', style: '古典写实、戏剧', composition: '高低位构图、全身', camera: '平视、全身', light: '窗侧光、明暗对比', color: '暗红、金', emotion: '主从、克制、张力', detail: '制服细节、姿态差异', render: '次表面散射', post: '颗粒、暗角', reference: '古典题材' },
    // ---- 大尺度 ----
    { group: '大尺度', name: '大尺度·魅惑', subject: '女性、极致妖艳、勾人气质', clothing: '极短裙装、诱惑辣妹风', accessory: '脚踝缀饰、细带', scene: '卧室、私密氛围', style: '超写实、电影级质感', composition: '景深透视、身体曲线构图', camera: '低角度、特写', light: '漫反射、暖调氛围光', color: '陶瓷质感、肉感肤色', emotion: '魅惑、撩人、妖娆、挑逗、性感', detail: '皮肤纹理、身体细节清晰', render: '次表面散射、真实肌肤', post: '噪点颗粒、柔光', reference: '艺术人体摄影' },
    { group: '大尺度', name: '大尺度·极致', subject: '女性、极致性感、成熟魅惑', clothing: '极少布料、诱惑装束', accessory: '脚踝缀饰、细绳', scene: '卧室、昏暗暖光', style: '超写实、艺术人体', composition: '景深透视、聚焦身体曲线', camera: '低角度、特写', light: '漫反射、侧光勾勒轮廓', color: '陶瓷质感、暖肤色', emotion: '魅惑、撩人、妖娆、极致性感', detail: '皮肤纹理、身体细节丰富', render: '次表面散射、真实肌肤质感', post: '噪点颗粒、电影感', reference: '艺术人体摄影' },
    { group: '大尺度', name: '大尺度·诱惑', subject: '女性、极致诱惑、性感撩人', clothing: '透明薄纱、极少布料', accessory: '脚踝缀饰、细带', scene: '私密卧室、暧昧氛围', style: '超写实、艺术人体', composition: '景深透视、身体特写', camera: '低角度、特写', light: '漫反射、暖调氛围光', color: '陶瓷质感、暖肤色', emotion: '魅惑、撩人、挑逗、极致性感', detail: '皮肤纹理、身体细节丰富', render: '次表面散射、真实肌肤', post: '噪点颗粒、柔光', reference: '艺术人体摄影' },
    { group: '大尺度', name: '大尺度·妖娆', subject: '女性、妖娆魅惑、极致风情', clothing: '紧身诱惑装、极少布料', accessory: '脚踝缀饰、细绳', scene: '昏暗卧室、暧昧灯光', style: '超写实、电影级质感', composition: '景深透视、身体曲线', camera: '低角度、特写', light: '漫反射、侧光勾勒', color: '陶瓷质感、暖调肤色', emotion: '妖娆、魅惑、撩人、极致性感', detail: '皮肤纹理、身体细节', render: '次表面散射、真实肌肤', post: '噪点颗粒、柔光', reference: '艺术人体摄影' },
    { group: '大尺度', name: '大尺度·艺术人体', subject: '女性、艺术人体、极致美感', clothing: '艺术装束、极少布料', accessory: '脚踝缀饰、细带', scene: '摄影棚、柔和光影', style: '超写实、艺术人体', composition: '景深透视、艺术构图', camera: '低角度、特写', light: '漫反射、柔和补光', color: '陶瓷质感、艺术色调', emotion: '魅惑、优雅、极致性感', detail: '皮肤纹理、身体细节', render: '次表面散射、真实肌肤', post: '噪点颗粒、电影感', reference: '艺术人体摄影' },
    { group: '大尺度', name: '大尺度·纱光', subject: '女性、纱后若隐若现、慵懒', clothing: '薄纱、内衣', accessory: '细链', scene: '纱幔房、柔和光影', style: '超写实、氛围质感', composition: '景深透视、近景', camera: '低角度、近景', light: '纱幔透光、柔和斑驳', color: '暖白、柔和肤色', emotion: '魅惑、慵懒、撩人', detail: '纱质透光、皮肤质感', render: '次表面散射、体积光', post: '柔光、雾感', reference: '艺术人体摄影' },
    { group: '大尺度', name: '晨起·慵懒', subject: '女性、刚醒的慵懒状态', clothing: '宽松睡袍、吊带', accessory: '无', scene: '晨光卧室、凌乱床单', style: '写实、暖调氛围', composition: '近景、俯拍', camera: '高角度、近景', light: '晨光斜射、柔和', color: '暖白、肌肤色', emotion: '慵懒、柔软、撩人', detail: '凌乱发丝、床单褶皱', render: '次表面散射、真实肌肤', post: '柔光、颗粒', reference: '氛围人像' },
    { group: '大尺度', name: '丝袜·腿部', subject: '女性、腿部线条、丝袜质感', clothing: '吊带袜、短裙', accessory: '高跟鞋', scene: '暗调室内、沙发', style: '写实、质感特写', composition: '低角度、腿部特写', camera: '低角度、特写', light: '侧光勾勒、柔光', color: '黑色、肤色', emotion: '魅惑、挑逗、自信', detail: '丝袜纹理、皮肤光泽', render: '次表面散射', post: '轻微颗粒', reference: '时尚摄影' },
    { group: '大尺度', name: '皮革·硬派', subject: '女性、皮革质感、强势', clothing: '皮衣、紧身皮裤', accessory: '金属链条、choker', scene: '暗调车库、暖光', style: '硬派写实、高对比', composition: '中景、低角度', camera: '低角度、中景', light: '硬光、皮革高光', color: '黑、暗红', emotion: '强势、危险、魅惑', detail: '皮革反光、金属冷光', render: '次表面散射、光泽', post: '颗粒、高对比', reference: '硬派时尚' },
    { group: '大尺度', name: '绸缎·床品', subject: '女性、绸缎质感、慵懒', clothing: '绸缎吊带、宽松衬衫', accessory: '细链', scene: '绸缎床品、暖光', style: '写实、质感特写', composition: '俯拍、近景', camera: '高角度、近景', light: '暖调台灯、柔光', color: '香槟金、暖肤', emotion: '魅惑、慵懒、柔软', detail: '绸缎褶皱、皮肤光泽', render: '次表面散射、光泽', post: '柔光、颗粒', reference: '质感写真' },
    { group: '大尺度', name: '夜归·暧昧', subject: '女性、深夜归来、微醺', clothing: '吊带裙、外套半脱', accessory: '高跟鞋、手包', scene: '玄关、暖黄壁灯', style: '写实、暗调暖光', composition: '中景、近景', camera: '平视、近景', light: '壁灯暖光、阴影', color: '暖黄、暗红', emotion: '暧昧、慵懒、魅惑', detail: '肩颈线条、布料滑落', render: '次表面散射', post: '柔光、颗粒', reference: '氛围人像' },
    { group: '大尺度', name: '护士·私密', subject: '女性、护士装、私密氛围', clothing: '护士服、白色丝袜', accessory: '护士帽、听诊器', scene: '诊疗室、白色空间', style: '写实、冷白与暖调混合', composition: '中景、近景', camera: '平视、中景', light: '冷白灯与暖光混合', color: '白、浅粉', emotion: '魅惑、温柔、挑逗', detail: '制服褶皱、丝袜质感', render: '次表面散射', post: '柔光、颗粒', reference: '制服写真' },
    { group: '大尺度', name: '秘书·加班', subject: '女性、秘书装、加班深夜', clothing: '衬衫、包臀裙、丝袜', accessory: '眼镜、领带松垮', scene: '深夜办公室、台灯', style: '写实、暗调暖光', composition: '中景、桌面视角', camera: '平视、中景', light: '台灯暖光、屏幕冷光', color: '暖黄、冷蓝', emotion: '疲惫、魅惑、暧昧', detail: '衬衫褶皱、丝袜', render: '次表面散射', post: '颗粒、暗角', reference: '职场写真' },
    { group: '大尺度', name: '睡袍·晨雾', subject: '女性、丝质睡袍、晨雾感', clothing: '丝质睡袍、蕾丝边', accessory: '细链', scene: '清晨窗边、薄雾', style: '写实、柔雾氛围', composition: '近景、逆光', camera: '平视、近景', light: '晨雾漫射、逆光', color: '暖白、雾粉', emotion: '慵懒、温柔、撩人', detail: '丝绸垂坠、雾中轮廓', render: '次表面散射、光泽', post: '柔光、雾感', reference: '氛围人像' },
    { group: '大尺度', name: '沙发·午后', subject: '女性、慵懒倚靠、居家感', clothing: '紧身背心、短裤', accessory: '细链', scene: '午后客厅、皮沙发', style: '写实、暖调氛围', composition: '斜向构图、全身', camera: '平视、中景', light: '落地窗暖光、柔光', color: '暖棕、奶油', emotion: '慵懒、撩人、放松', detail: '布料贴身、皮肤暖光', render: '次表面散射、真实肌肤', post: '柔光、颗粒', reference: '居家写真' },
    { group: '大尺度', name: '屏风·光影', subject: '女性、屏风后、半遮半掩', clothing: '薄纱、内衣', accessory: '细链', scene: '中式屏风、暖光', style: '写实、东方氛围', composition: '中景、隔屏构图', camera: '平视、中景', light: '暖光透屏、斑驳', color: '暖棕、米白', emotion: '神秘、魅惑、含蓄', detail: '屏风纹理、纱质透光', render: '次表面散射', post: '柔光、颗粒', reference: '东方氛围' },
    { group: '大尺度', name: '落地窗·晨光', subject: '女性、背光剪影、晨起', clothing: '丝质睡袍、散开', accessory: '无', scene: '高层落地窗、城市晨光', style: '写实、逆光氛围', composition: '逆光剪影、全身', camera: '平视、全身', light: '强逆光、窗光包裹', color: '暖白、晨雾', emotion: '慵懒、静谧、撩人', detail: '轮廓光、布料透光', render: '次表面散射、逆光', post: '光晕、柔光', reference: '晨光写真' },
    { group: '大尺度', name: '镜前·自赏', subject: '女性、对镜自视、自信', clothing: '内衣套装、丝质', accessory: '项链', scene: '衣帽间、全身镜', style: '写实、镜面构图', composition: '镜中构图、全身', camera: '平视、全身', light: '镜前灯暖光、均匀', color: '暖白、肤色', emotion: '自信、魅惑、挑逗', detail: '镜面反射、皮肤光泽', render: '次表面散射、镜面', post: '轻微颗粒', reference: '镜前写真' },
    { group: '大尺度', name: '床沿·侧卧', subject: '女性、侧卧姿态、曲线', clothing: '吊带睡裙、滑落肩带', accessory: '细链', scene: '卧室、白色床单', style: '写实、柔光氛围', composition: '侧向构图、全身', camera: '平视、中景', light: '窗帘透光、柔光', color: '奶白、暖肤', emotion: '慵懒、魅惑、撩人', detail: '床单褶皱、肩带细节', render: '次表面散射、真实肌肤', post: '柔光、颗粒', reference: '卧姿写真' },
    { group: '大尺度', name: '纱帐·朦胧', subject: '女性、纱帐后、若隐若现', clothing: '薄纱、内衣', accessory: '无', scene: '床帐内、朦胧光线', style: '写实、朦胧氛围', composition: '隔纱构图、中景', camera: '平视、中景', light: '透光纱帐、柔散光', color: '白色、暖调', emotion: '神秘、魅惑、撩人', detail: '纱质透光、轮廓朦胧', render: '次表面散射、体积光', post: '柔焦、雾感', reference: '纱帐写真' },
    { group: '大尺度', name: '蕾丝·内衣', subject: '女性、蕾丝质感、精致', clothing: '蕾丝内衣套装', accessory: '细项链', scene: '柔和室内、纱帘', style: '写实、质感特写', composition: '近景、局部', camera: '平视、近景', light: '柔和侧光、皮肤高光', color: '黑蕾丝、肤色', emotion: '魅惑、精致、挑逗', detail: '蕾丝纹理、皮肤质感', render: '次表面散射、蕾丝', post: '轻微颗粒', reference: '内衣摄影' },
    { group: '大尺度', name: '吊带·丝质', subject: '女性、丝质吊带、光泽', clothing: '丝质吊带裙、细肩带', accessory: '耳饰', scene: '暗调室内、暖灯', style: '写实、丝绸质感', composition: '近景、中景', camera: '平视、中景', light: '暖色台灯、丝绸高光', color: '深红、暗金', emotion: '魅惑、慵懒、撩人', detail: '丝绸垂坠、肩带勾线', render: '次表面散射、光泽', post: '柔光、颗粒', reference: '丝绸写真' },
    { group: '大尺度', name: '梳妆·晨妆', subject: '女性、梳妆台前、晨间', clothing: '丝质睡袍、微敞', accessory: '发梳、耳饰', scene: '梳妆台、镜前灯', style: '写实、暖调', composition: '镜中构图、中景', camera: '平视、中景', light: '镜前灯柔光', color: '暖金、奶油', emotion: '慵懒、从容、魅惑', detail: '镜面反光、肤质', render: '次表面散射', post: '柔光、颗粒', reference: '氛围人像' },
    { group: '大尺度', name: '衣帽间·试衣', subject: '女性、试衣姿态、半穿', clothing: '半穿衬衫、短裙', accessory: '项链', scene: '衣帽间、衣架', style: '写实、生活质感', composition: '中景、镜面', camera: '平视、中景', light: '衣帽间射灯、暖光', color: '暖白、木色', emotion: '自信、挑逗、期待', detail: '衬衫敞开、布料纹理', render: '次表面散射', post: '轻微颗粒', reference: '试衣写真' },
    { group: '大尺度', name: '天台·夜风', subject: '女性、夜风拂衣、城市灯火', clothing: '吊带长裙、薄外套', accessory: '耳饰', scene: '城市天台、夜景灯火', style: '写实、夜景氛围', composition: '中景、纵深', camera: '平视、中景', light: '城市灯火、轮廓光', color: '暖橙、冷蓝', emotion: '自由、魅惑、疏离', detail: '风吹裙摆、发丝', render: '次表面散射', post: '光晕、颗粒', reference: '夜景写真' },
    { group: '大尺度', name: '篝火·野营', subject: '女性、火光映身、野性', clothing: '短上衣、短裤', accessory: '手环', scene: '野外营地、篝火', style: '写实、暖调氛围', composition: '中景、火光构图', camera: '平视、中景', light: '篝火跳动暖光、强对比', color: '橙红、深黑', emotion: '野性、魅惑、自由', detail: '火光映肤、火星', render: '次表面散射', post: '光晕、颗粒', reference: '野营写真' },
    { group: '大尺度', name: '车内·暧昧', subject: '女性、车内空间、近距离', clothing: '吊带、外套', accessory: '耳饰', scene: '夜晚车内、车窗夜色', style: '写实、暧昧氛围', composition: '近景、压缩空间', camera: '平视、近景', light: '路灯扫过、霓虹映光', color: '暖黄与冷蓝', emotion: '暧昧、紧张、撩人', detail: '车窗反光、皮肤光泽', render: '次表面散射', post: '光晕、颗粒', reference: '夜车写真' },
    { group: '大尺度', name: '酒店·落地窗', subject: '女性、倚窗远眺、都市夜', clothing: '浴袍、内衣', accessory: '细链', scene: '高层酒店、落地窗夜景', style: '写实、都市夜调', composition: '逆光构图、全身', camera: '平视、全身', light: '窗外霓虹、室内暖光', color: '暖橙与冷蓝', emotion: '疏离、魅惑、孤独', detail: '浴袍松垮、玻璃反光', render: '次表面散射', post: '光晕、颗粒', reference: '酒店写真' },
    { group: '大尺度', name: '山脊·落日', subject: '女性、山脊逆光、剪影感', clothing: '长裙、披肩', accessory: '脚链', scene: '山脊、落日云海', style: '写实、暖调剪影', composition: '剪影构图、全身', camera: '平视、中景', light: '落日逆光、云隙光', color: '橙红、金色', emotion: '自由、魅惑、舒展', detail: '发丝透光、衣料飞扬', render: '次表面散射', post: '光晕、颗粒', reference: '山地写真' },
    { group: '大尺度', name: '派对·微醺', subject: '女性、微醺状态、眼神迷离', clothing: '亮片短裙、细高跟', accessory: '金属耳饰', scene: '派对现场、彩灯', style: '写实、夜店氛围', composition: '中景、动态', camera: '平视、中景', light: '彩灯扫射、闪光', color: '高饱和霓虹', emotion: '迷离、魅惑、放纵', detail: '亮片反光、眼神迷离', render: '次表面散射、光泽', post: '光晕、颗粒', reference: '派对摄影' },
    { group: '大尺度', name: '舞池·贴身', subject: '女性、贴身舞姿、律动', clothing: '紧身短装、皮裤', accessory: 'choker', scene: '舞池、射灯', style: '写实、动感氛围', composition: '中景、动态模糊', camera: '低角度、中景', light: '射灯扫射、烟雾', color: '紫红、冷蓝', emotion: '魅惑、张扬、律动', detail: '皮肤光泽、肢体律动', render: '次表面散射', post: '动态模糊、光晕', reference: '舞池摄影' },
    { group: '大尺度', name: '挑逗·眼神', subject: '女性、直视镜头、眼神勾人', clothing: '低胸短装', accessory: '细链', scene: '暗调室内、单光源', style: '写实、特写氛围', composition: '特写、正面', camera: '平视、特写', light: '单侧柔光、眼神光', color: '暖肤、暗背景', emotion: '挑逗、魅惑、自信', detail: '眼神光、唇部高光', render: '次表面散射', post: '轻微颗粒', reference: '魅惑特写' },
    { group: '大尺度', name: '俯身·姿态', subject: '女性、俯身姿态、曲线', clothing: '紧身短装', accessory: '细链', scene: '室内、柔光背景', style: '写实、曲线构图', composition: '高角度、俯拍', camera: '高角度、俯拍', light: '顶部柔光、轮廓光', color: '暖肤、浅背景', emotion: '魅惑、挑逗、自信', detail: '背部曲线、布料贴身', render: '次表面散射、真实肌肤', post: '柔光、颗粒', reference: '姿态写真' },
    { group: '大尺度', name: '回眸·侧身', subject: '女性、回眸侧身、线条优美', clothing: '露背裙、细带', accessory: '耳饰', scene: '走廊、暖光', style: '写实、线条构图', composition: '侧身构图、全身', camera: '平视、中景', light: '侧光勾勒、暖调', color: '暖金、暗调', emotion: '魅惑、优雅、撩人', detail: '背部线条、裙摆流动', render: '次表面散射', post: '颗粒', reference: '回眸写真' },
    { group: '大尺度', name: '躺卧·曲线', subject: '女性、躺卧姿态、身体曲线', clothing: '吊带、短裙', accessory: '无', scene: '沙发、柔和光线', style: '写实、曲线构图', composition: '俯拍、全身', camera: '高角度、全身', light: '侧上方柔光、明暗过渡', color: '暖肤、米白', emotion: '慵懒、魅惑、撩人', detail: '曲线起伏、布料褶皱', render: '次表面散射、真实肌肤', post: '柔光、颗粒', reference: '卧姿写真' },
    { group: '大尺度', name: '抬腿·姿态', subject: '女性、抬腿姿态、腿部线条', clothing: '短裙、丝袜、高跟鞋', accessory: '脚链', scene: '暗调室内、沙发', style: '写实、腿部构图', composition: '低角度、腿部特写', camera: '低角度、特写', light: '侧光勾勒、柔光', color: '黑丝、肤色', emotion: '魅惑、挑逗、自信', detail: '丝袜纹理、肌肉线条', render: '次表面散射', post: '轻微颗粒', reference: '腿部写真' },
    { group: '大尺度', name: '黑丝·高跟', subject: '女性、黑丝高跟、腿部特写', clothing: '黑丝、短裙、高跟鞋', accessory: '脚链', scene: '暗调室内、地毯', style: '写实、质感特写', composition: '低角度、特写', camera: '低角度、特写', light: '侧光、丝袜反光', color: '黑色、暗红', emotion: '魅惑、强势、挑逗', detail: '丝袜光泽、高跟反光', render: '次表面散射', post: '颗粒、暗角', reference: '丝袜写真' },
    { group: '大尺度', name: '吊带袜·白', subject: '女性、白色吊带袜、清纯反差', clothing: '白色吊带袜、短裙', accessory: '蝴蝶结', scene: '白色房间、柔光', style: '写实、清纯反差', composition: '中景、近景', camera: '平视、中景', light: '柔和漫射、高调', color: '纯白、粉调', emotion: '清纯、魅惑、反差', detail: '蕾丝袜口、皮肤质感', render: '次表面散射', post: '柔光、颗粒', reference: '清纯写真' },
    { group: '大尺度', name: '皮革·束缚感', subject: '女性、皮革装束、强势', clothing: '皮革束腰、紧身皮裤', accessory: '金属链条、手套', scene: '暗调仓库、单光源', style: '硬派写实、高对比', composition: '低角度、中景', camera: '低角度、中景', light: '单侧硬光、强阴影', color: '黑、暗红', emotion: '强势、危险、魅惑', detail: '皮革反光、金属冷光', render: '次表面散射、光泽', post: '颗粒、高对比', reference: '硬派写真' },
    { group: '大尺度', name: '长发·垂落', subject: '女性、长发垂落、干爽蓬松', clothing: '白衬衫、宽松', accessory: '无', scene: '窗前、自然光', style: '写实、干净质感', composition: '特写、侧身', camera: '平视、近景', light: '窗光、发丝透光', color: '暖白、发色', emotion: '安静、温柔、撩人', detail: '发丝层次、皮肤质感', render: '次表面散射', post: '轻微颗粒', reference: '发丝特写' },
    { group: '大尺度', name: '半遮·薄纱', subject: '女性、薄纱半遮、若隐若现', clothing: '透明薄纱、内衣', accessory: '细链', scene: '柔和室内、逆光', style: '写实、透光质感', composition: '中景、逆光', camera: '平视、中景', light: '逆光穿透薄纱、轮廓光', color: '白色、暖调', emotion: '神秘、魅惑、撩人', detail: '薄纱透光、轮廓分明', render: '次表面散射、体积光', post: '柔光、雾感', reference: '薄纱写真' },
    { group: '大尺度', name: '逆光·剪影', subject: '女性、逆光剪影、身形轮廓', clothing: '紧身短装', accessory: '无', scene: '窗前、强逆光', style: '写实、剪影构图', composition: '剪影、全身', camera: '平视、全身', light: '强逆光、轮廓分明', color: '暖白、深暗', emotion: '神秘、魅惑、疏离', detail: '轮廓线、发丝透光', render: '次表面散射、逆光', post: '光晕、颗粒', reference: '剪影写真' },
    { group: '大尺度', name: '薄被·晨间', subject: '女性、薄被遮身、晨间慵懒', clothing: '无（薄被遮挡）', accessory: '无', scene: '晨光卧室、凌乱床', style: '写实、暖调氛围', composition: '高角度、俯拍', camera: '高角度、俯拍', light: '晨光斜射、柔光', color: '奶白、暖肤', emotion: '慵懒、温柔、撩人', detail: '被单褶皱、肩颈线条', render: '次表面散射、真实肌肤', post: '柔光、颗粒', reference: '晨间写真' },
    { group: '大尺度', name: '窗边·背影', subject: '女性、背影、窗前站立', clothing: '开背长裙、细带', accessory: '无', scene: '窗前、柔光', style: '写实、背影构图', composition: '背面构图、全身', camera: '平视、全身', light: '窗光包裹、轮廓光', color: '暖白、柔和', emotion: '神秘、疏离、撩人', detail: '背部线条、裙摆垂坠', render: '次表面散射', post: '柔光、颗粒', reference: '背影写真' },
    { group: '大尺度', name: '地毯·跪坐', subject: '女性、跪坐姿态、慵懒', clothing: '短裙、丝质上衣', accessory: '细链', scene: '厚地毯、低矮沙发', style: '写实、暖调', composition: '中景、低角度', camera: '低角度、中景', light: '侧窗光、柔和', color: '暖棕、驼色', emotion: '魅惑、慵懒、邀请', detail: '地毯绒毛、布料贴身', render: '次表面散射', post: '柔光、颗粒', reference: '氛围人像' },
  ];

  function presetValues(preset) {
    // 预设只写差异字段，画面要求 / 请避免 用共用基底补全
    const values = { ...BASE_VALUES };
    for (const [k, v] of Object.entries(preset)) {
      if (k === 'name' || k === 'group') continue;
      values['draw-p-' + k] = v;
    }
    return values;
  }

  function applyPreset(preset) {
    for (const [id, val] of Object.entries(presetValues(preset))) {
      const el = document.getElementById(id);
      if (el) el.value = val;
    }
    // 高亮选中的预设
    $$('#draw-presets .preset-chip').forEach(c => {
      c.classList.toggle('active', c.dataset.preset === preset.name);
    });
    // 选中预设就直接组装进提示词框，省得再滚到下面按一次按钮
    const text = assemblePrompt();
    if (text) $('#draw-prompt').value = text;
    const hint = $('#draw-assemble-hint');
    if (hint) hint.textContent = `已选「${preset.name}」并写入提示词（${text.length} 字）`;
  }

  function renderPresets() {
    const host = $('#draw-presets');
    if (!host) return;
    host.innerHTML = '';
    let lastGroup = '';
    PRESETS.forEach(p => {
      // 分组标题占一整行，用来把 70 多套预设分开，否则一排全是胶囊看不清
      if (p.group && p.group !== lastGroup) {
        lastGroup = p.group;
        const label = document.createElement('span');
        label.className = 'preset-group-label';
        label.textContent = p.group;
        host.appendChild(label);
      }
      const btn = document.createElement('button');
      btn.className = 'preset-chip';
      btn.dataset.preset = p.name;
      btn.textContent = p.name;
      btn.onclick = () => applyPreset(p);
      host.appendChild(btn);
    });
  }

  renderPresets();

  // 组装：把字段拼成提示词写进主输入框
  $('#draw-assemble').onclick = () => {
    const text = assemblePrompt();
    if (!text) {
      toast('结构化字段还是空的，先选个预设或填几项', 'err');
      return;
    }
    $('#draw-prompt').value = text;
    const hint = $('#draw-assemble-hint');
    if (hint) hint.textContent = `已组装 ${text.length} 字，点生成即可`;
    toast('提示词已组装', 'ok');
  };

  // 展开/收起结构化区块
  $('#draw-prompt-adv-toggle').onclick = () => {
    const box = $('#draw-prompt-adv');
    const label = $('#draw-prompt-adv-label');
    if (!box) return;
    const open = box.hasAttribute('hidden');
    if (open) {
      box.removeAttribute('hidden');
      if (label) label.textContent = '收起结构化提示词';
    } else {
      box.setAttribute('hidden', '');
      if (label) label.textContent = '结构化提示词';
    }
  };

  // ---- 提示词市集 ----
  // 分类标签页 → 分组关键词 → 点选打勾 → 一键组装成提示词。
  // 词库由 hub 的 /api/library* 提供，可以在「管理」里增删，也可以直接改
  // data/prompt-library.json。
  const Market = {
    data: null,        // 整份词库
    cat: null,         // 当前分类 id
    picked: new Set(), // 已选关键词
    collapsed: new Set(), // 已收起的分组 key
    admin: false,
  };

  function marketKey(catId, groupName) { return catId + '/' + groupName; }

  async function loadLibrary() {
    try {
      Market.data = await fetch('/api/library').then(r => r.json());
    } catch {
      Market.data = { categories: [] };
    }
    if (!Market.cat && Market.data.categories && Market.data.categories.length) {
      Market.cat = Market.data.categories[0].id;
    }
  }

  function renderMarketTabs() {
    const host = $('#market-tabs');
    if (!host) return;
    host.innerHTML = '';
    (Market.data && Market.data.categories || []).forEach(c => {
      const b = document.createElement('button');
      b.className = 'market-tab' + (c.id === Market.cat ? ' active' : '');
      b.textContent = c.name;
      b.onclick = () => {
        Market.cat = c.id;
        renderMarketTabs();
        renderMarketBody();
        renderAdminGroups();
      };
      host.appendChild(b);
    });
  }

  function renderMarketBody() {
    const host = $('#market-body');
    if (!host) return;
    host.innerHTML = '';
    const cats = (Market.data && Market.data.categories) || [];
    const cat = cats.find(c => c.id === Market.cat);
    if (!cat) {
      host.innerHTML = '<p class="hint">词库是空的，点「管理」先建个分类。</p>';
      return;
    }
    (cat.groups || []).forEach(g => {
      const key = marketKey(cat.id, g.name);
      const wrap = document.createElement('div');
      wrap.className = 'market-group';

      const head = document.createElement('div');
      head.className = 'market-group-head';
      const kws = g.keywords || [];
      const onCount = kws.filter(k => Market.picked.has(k)).length;
      head.innerHTML = `<span class="gname">${escapeHtml(g.name)}</span>` +
        `<span class="gcount">${onCount}/${kws.length}</span>`;
      const tg = document.createElement('button');
      tg.className = 'gtoggle';
      tg.textContent = Market.collapsed.has(key) ? '展开' : '收起';
      tg.onclick = () => {
        if (Market.collapsed.has(key)) Market.collapsed.delete(key);
        else Market.collapsed.add(key);
        renderMarketBody();
      };
      head.appendChild(tg);
      wrap.appendChild(head);

      if (!Market.collapsed.has(key)) {
        const box = document.createElement('div');
        box.className = 'market-kws';
        kws.forEach(kw => {
          const chip = document.createElement('button');
          const on = Market.picked.has(kw);
          chip.className = 'market-kw' + (on ? ' on' : '');
          chip.innerHTML = escapeHtml(kw) + (on ? '<span class="pick">✓</span>' : '');
          chip.onclick = () => {
            if (Market.picked.has(kw)) Market.picked.delete(kw);
            else Market.picked.add(kw);
            renderMarketBody();
            updateMarketCount();
          };
          box.appendChild(chip);
        });
        wrap.appendChild(box);
      }
      host.appendChild(wrap);
    });
  }

  function updateMarketCount() {
    const el = $('#market-count');
    if (el) el.textContent = `${Market.picked.size} 个已选`;
    const hint = $('#market-picked-hint');
    if (hint) {
      hint.textContent = Market.picked.size
        ? `市集里选了 ${Market.picked.size} 个词`
        : '';
    }
  }

  function renderAdminGroups() {
    const sel = $('#admin-group-sel');
    if (!sel) return;
    sel.innerHTML = '';
    const cats = (Market.data && Market.data.categories) || [];
    const cat = cats.find(c => c.id === Market.cat);
    if (!cat) return;
    (cat.groups || []).forEach(g => {
      const o = document.createElement('option');
      o.value = g.name;
      o.textContent = g.name;
      sel.appendChild(o);
    });
  }

  async function openMarket() {
    await loadLibrary();
    renderMarketTabs();
    renderMarketBody();
    updateMarketCount();
    const m = $('#market-modal');
    if (m) m.classList.add('open');
  }

  $('#open-market').onclick = openMarket;

  $('#market-apply').onclick = () => {
    if (!Market.picked.size) {
      toast('先选几个关键词', 'err');
      return;
    }
    // 按分类归组，拼成「分类：词1、词2；分类2：…」这样一段
    const byCat = new Map();
    const cats = (Market.data && Market.data.categories) || [];
    cats.forEach(c => {
      const hit = [];
      (c.groups || []).forEach(g => (g.keywords || []).forEach(k => {
        if (Market.picked.has(k)) hit.push(k);
      }));
      if (hit.length) byCat.set(c.name, hit);
    });
    const text = [...byCat.entries()]
      .map(([name, kws]) => `${name}：${kws.join('、')}`)
      .join('；');
    $('#draw-prompt').value = text;
    const status = $('#market-status');
    if (status) status.textContent = `已组装 ${text.length} 字`;
    toast('已放入提示词框', 'ok');
    const m = $('#market-modal');
    if (m) m.classList.remove('open');
  };

  $('#market-clear').onclick = () => {
    Market.picked.clear();
    renderMarketBody();
    updateMarketCount();
  };

  $('#market-random').onclick = async () => {
    try {
      const r = await fetch('/api/library/random', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: Market.cat, n: 5 }),
      }).then(x => x.json());
      if (r.ok && r.keywords) {
        r.keywords.forEach(k => Market.picked.add(k));
        renderMarketBody();
        updateMarketCount();
      }
    } catch { /* ignore */ }
  };

  $('#market-admin-toggle').onclick = () => {
    Market.admin = !Market.admin;
    const box = $('#market-admin');
    if (!box) return;
    if (Market.admin) { box.removeAttribute('hidden'); renderAdminGroups(); }
    else box.setAttribute('hidden', '');
  };

  async function libraryPost(path, payload) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(x => x.json()).catch(() => ({ ok: false, message: '请求失败' }));
    if (r.ok) {
      await loadLibrary();
      renderMarketTabs();
      renderMarketBody();
      renderAdminGroups();
    } else {
      toast(r.message || '操作失败', 'err');
    }
    return r;
  }

  $('#admin-add-kw').onclick = async () => {
    const kw = ($('#admin-kw').value || '').trim();
    const sel = $('#admin-group-sel');
    const group = sel ? sel.value : '';
    if (!kw || !group) { toast('填关键词并选分组', 'err'); return; }
    await libraryPost('/api/library/add', { category: Market.cat, group, keyword: kw });
    $('#admin-kw').value = '';
  };

  $('#admin-add-group').onclick = async () => {
    const name = ($('#admin-group-name').value || '').trim();
    if (!name) { toast('填分组名', 'err'); return; }
    await libraryPost('/api/library/group', { category: Market.cat, group: name });
    $('#admin-group-name').value = '';
  };

  $('#admin-add-cat').onclick = async () => {
    const id = ($('#admin-cat-id').value || '').trim();
    const name = ($('#admin-cat-name').value || '').trim();
    if (!id || !name) { toast('分类 id 和名称都要填', 'err'); return; }
    const r = await libraryPost('/api/library/category', { id, name });
    if (r.ok) Market.cat = id;
  };

  // ---- 我的提示词（收藏） ----
  async function loadFavorites() {
    try {
      const r = await fetch('/api/library/favorites').then(x => x.json());
      renderFavorites(r.items || []);
    } catch {
      renderFavorites([]);
    }
  }

  function renderFavorites(items) {
    const host = $('#fav-list');
    if (!host) return;
    host.innerHTML = '';
    if (!items.length) {
      host.innerHTML = '<p class="hint">还没有收藏。写好提示词后点「收藏当前提示词」。</p>';
      return;
    }
    items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'fav-item';
      row.innerHTML = `<span class="fname">${escapeHtml(it.name)}</span>` +
        `<span class="ftext">${escapeHtml(it.prompt)}</span>`;
      const del = document.createElement('button');
      del.className = 'fdel';
      del.textContent = '×';
      del.title = '删除';
      del.onclick = async (ev) => {
        ev.stopPropagation();
        await fetch('/api/library/favorites/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: it.name }),
        });
        loadFavorites();
      };
      row.appendChild(del);
      row.onclick = () => {
        $('#draw-prompt').value = it.prompt;
        toast(`已载入「${it.name}」`, 'ok');
        const m = $('#market-modal');
        if (m) m.classList.remove('open');
      };
      host.appendChild(row);
    });
  }

  $('#market-fav-toggle').onclick = () => {
    const box = $('#market-fav');
    if (!box) return;
    if (box.hasAttribute('hidden')) {
      box.removeAttribute('hidden');
      loadFavorites();
    } else {
      box.setAttribute('hidden', '');
    }
  };

  $('#fav-save').onclick = async () => {
    const prompt = ($('#draw-prompt').value || '').trim();
    if (!prompt) { toast('提示词框是空的', 'err'); return; }
    const name = ($('#fav-name').value || '').trim();
    const r = await fetch('/api/library/favorites/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, prompt }),
    }).then(x => x.json()).catch(() => ({ ok: false, message: '请求失败' }));
    if (r.ok) {
      toast(`已收藏「${r.name}」`, 'ok');
      $('#fav-name').value = '';
      loadFavorites();
    } else {
      toast(r.message || '收藏失败', 'err');
    }
  };

  // ---- drawing panel
  const cancelBtn = $('#draw-cancel');
  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = '正在停止…';
      await fetch('/api/sd/interrupt', { method: 'POST' }).catch(() => {});
      setTimeout(() => {
        cancelBtn.disabled = false;
        cancelBtn.textContent = '取消';
      }, 1500);
    };
  }
  $('#draw-go').onclick = async () => {
    const btn = $('#draw-go');
    const status = $('#draw-status');
    btn.disabled = true;
    const t0 = performance.now();
    // expose a cancel action while the render runs
    if (cancelBtn) cancelBtn.hidden = false;
    // 显示进度条。注意 'qwen' 也算 ComfyUI：openDraw 设的是 'qwen'，
    // 之前这里只认 'comfy'，于是去轮询根本不存在的 sd 任务，8 秒后
    // 放弃并清空——表现就是第一次出图没有进度。
    const barHost = $('#draw-progress');
    const jobKind = (comfyReady() || state.drawBackend === 'qwen'
                     || state.drawBackend === 'comfy') ? 'comfy' : 'sd';
    const stopTrack = trackJob(jobKind, barHost, '生成中', () => {
      if (barHost) barHost.innerHTML = '';
    });
    // 面板可能中途被关掉，输入框上方再挂一条全局进度
    const stopGlobal = watchGlobalProgress(jobKind);
    const cn = controlnetPayload();
    if (cn === false) {
      if (typeof stopTrack === 'function') stopTrack();
      if (typeof stopGlobal === 'function') stopGlobal();
      if (barHost) barHost.innerHTML = '';
      btn.disabled = false;
      return;
    }
    try {
      const [w, h] = currentSize().split('x').map(Number);
      // 步数 / CFG 固定由后端按分辨率预设决定（Turbo 就是 8 步 / CFG 1.0），
      // 界面上不再暴露这两个输入框。
      const r = await generateImage({
        prompt: $('#draw-prompt').value,
        negative: '',
        size: currentSize(),
        controlnet: cn || undefined,
      });
      const out = $('#draw-out');
      if (r) {
        out.innerHTML = '';
        r.images.forEach((src, i) => {
          const fig = document.createElement('figure');
          fig.innerHTML = `<img src="${src}" alt=""><figcaption>${w}×${h} · seed ${r.seed ?? '?'}</figcaption>`;
          $('img', fig).onclick = () => openViewer(src);
          out.appendChild(fig);
        });
        // also drop the result into the chat thread, so it is kept with the
        // conversation and survives closing this panel. The typed prompt goes
        // in as a user turn first, otherwise you only see the picture and
        // cannot tell what it was generated from.
        if (!state.chat) newChat();
        const chat = state.chat;
        const promptText = $('#draw-prompt').value.trim();
        chat.messages.push({ role: 'user', content: promptText, images: [], ts: Date.now() });
        if (chat.title === '新对话') chat.title = promptText.slice(0, 40).replace(/\s+/g, ' ');
        renderThread();          // show the typed prompt in the chat right away
        renderConvList();
        persist();
        appendSdResult(chat, promptText, r, performance.now() - t0, null);

        status.textContent = `完成 · ${r.images.length} 张（已发到聊天框）`;
      } else {
        status.textContent = '生成失败，看提示';
      }
    } finally {
      if (typeof stopTrack === 'function') stopTrack();
      if (typeof stopGlobal === 'function') stopGlobal();
      if (barHost) barHost.innerHTML = '';
      btn.disabled = false;
      if (cancelBtn) cancelBtn.hidden = true;
    }
  };

  // auto-continue toggle + settings
  $('#chip-continue').onclick = () => {
    state.settings.autoContinue = !state.settings.autoContinue;
    saveSettings();
    renderContinueChip();
    toast(state.settings.autoContinue
      ? `自动续写已开（最多 ${state.settings.continueRounds} 段）`
      : '自动续写已关', state.settings.autoContinue ? 'ok' : '');
  };
  $('#open-settings').onclick = openSettings;
  bindSettings();
}

function renderContinueChip() {
  const on = state.settings.autoContinue;
  const chip = $('#chip-continue');
  chip.classList.toggle('on', on);
  chip.title = on
    ? `输出被截断时自动续写，最多 ${state.settings.continueRounds} 段；点击关闭`
    : '已关闭自动续写；点击开启';
  $('#continue-label').textContent = on ? '自动续写' : '续写关闭';
}

/* Keyboard cheat sheet, opened with Ctrl+/. Kept as a plain modal because the
   list is short and does not need a route. */
const SHORTCUTS = [
  ['Ctrl / Cmd + Enter', '发送消息（焦点不在输入框时也能用）'],
  ['Enter', '发送（输入框内）'],
  ['Shift + Enter', '换行'],
  ['Esc', '关闭弹窗 / 停止生成'],
  ['Ctrl / Cmd + Shift + N', '新对话'],
  ['Ctrl / Cmd + K', '打开绘图面板'],
  ['Ctrl / Cmd + ,', '打开设置'],
  ['Ctrl / Cmd + E', '导出当前对话'],
  ['Ctrl / Cmd + /', '显示这个列表'],
  ['/', '聚焦输入框'],
  ['T', '切换深色 / 浅色'],
];

function showShortcuts() {
  const body = $('#info-body');
  if (!body) return;
  $('#info-title').textContent = '快捷键';
  body.innerHTML = `<table class="kbd-table">${
    SHORTCUTS.map(([k, d]) =>
      `<tr><td><kbd>${escapeHtml(k)}</kbd></td><td>${escapeHtml(d)}</td></tr>`
    ).join('')
  }</table>`;
  $('#info-modal').classList.add('open');
}

function openSettings() {
  $('#set-autoroute').checked = !!state.settings.autoRoute;
  $('#set-routeask').checked = !!state.settings.routeAsk;
  $('#set-autocontinue').checked = !!state.settings.autoContinue;
  $('#set-rounds').value = state.settings.continueRounds;
  $('#set-maxtokens').value = state.settings.maxTokens;
  $('#set-temp').value = state.settings.temperature;
  $('#temp-val').textContent = Number(state.settings.temperature).toFixed(2);
  $('#set-topp').value = state.settings.topP;
  $('#topp-val').textContent = Number(state.settings.topP).toFixed(2);
  $('#set-reasoning').checked = !!state.settings.reasoning;
  $('#set-system').value = state.settings.system || '';
  fillBrowserVoices();
  $('#settings-modal').classList.add('open');
}

/* Populate the system-voice picker from whatever the browser exposes. */
function fillBrowserVoices() {
  const sel = $('#set-browser-voice');
  if (!sel) return;
  const BT = window.BrowserTTS;
  const voices = BT ? BT.list() : [];
  const cur = state.settings.browserVoice || '';
  if (!voices.length) {
    sel.innerHTML = '<option value="">（系统没有可用的语音包）</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  // Prefer Simplified Chinese (zh-CN) over Traditional (zh-TW/HK), and the
  // "Natural" neural voices over the old robotic ones.
  const score = v => {
    let s = 0;
    if (/^zh[-_]?(CN|Hans|SG)/i.test(v.lang)) s += 100;
    else if (/^zh/i.test(v.lang)) s += 40;
    if (/natural/i.test(v.name)) s += 30;
    if (v.local) s += 5;
    return s;
  };
  const sorted = [...voices].sort((a, b) => score(b) - score(a)
    || a.name.localeCompare(b.name));
  sel.innerHTML = sorted.map(v =>
    `<option value="${escapeHtml(v.name)}"${v.name === cur ? ' selected' : ''}>`
    + `${escapeHtml(v.name)} · ${escapeHtml(v.lang)}${v.local ? '' : ' (在线)'}</option>`).join('');
  // only auto-pick when the user has not chosen one yet
  if (!cur && sorted[0]) {
    state.settings.browserVoice = sorted[0].name;
    saveSettings();
    sel.value = sorted[0].name;
  }
}

function bindSettings() {
  const read = () => {
    state.settings.autoRoute = $('#set-autoroute').checked;
    state.settings.routeAsk = $('#set-routeask').checked;
    state.settings.autoContinue = $('#set-autocontinue').checked;
    state.settings.continueRounds = Math.max(0, Math.min(10, parseInt($('#set-rounds').value, 10) || 0));
    state.settings.maxTokens = Math.max(128, Math.min(32768, parseInt($('#set-maxtokens').value, 10) || 3072));
    state.settings.temperature = parseFloat($('#set-temp').value);
    state.settings.topP = parseFloat($('#set-topp').value);
    state.settings.reasoning = $('#set-reasoning').checked;
    state.settings.system = $('#set-system').value;
    const eng = $('#set-tts-engine');
    if (eng) state.settings.ttsEngine = eng.value;
    const bv = $('#set-browser-voice');
    if (bv && bv.value) state.settings.browserVoice = bv.value;
    const br = $('#set-browser-rate');
    if (br) state.settings.browserRate = parseFloat(br.value) || 1;
    saveSettings();
    renderContinueChip();
  };
  ['#set-autoroute', '#set-routeask', '#set-autocontinue', '#set-rounds', '#set-maxtokens',
   '#set-temp', '#set-topp', '#set-reasoning', '#set-system',
   '#set-tts-engine', '#set-browser-voice', '#set-browser-rate']
    .forEach(sel => {
      const el = $(sel);
      if (el) el.addEventListener('input', read);
    });
  $('#set-browser-rate').addEventListener('input', () => {
    $('#rate-val').textContent = (parseFloat($('#set-browser-rate').value) || 1).toFixed(1) + '×';
  });
  $('#set-temp').addEventListener('input', () => {
    $('#temp-val').textContent = Number($('#set-temp').value).toFixed(2);
  });
  $('#set-topp').addEventListener('input', () => {
    $('#topp-val').textContent = Number($('#set-topp').value).toFixed(2);
  });
}

async function boot() {
  bindQuickGen();
  bind();
  applyTheme();
  renderAll();

  // --- Initial data load ---
  // Do chats + state in parallel. /api/chats can take 10+ s because it
  // re-encodes every stored image as a base64 data URL; /api/state takes
  // ~3.5 s because comfy_probe blocks while ComfyUI is down. Running them
  // serially meant the UI was blank for 14+ s on startup — which is exactly
  // what the user was seeing ("hub 绿点亮了但版本号不出来").
  let connected = false;
  const initDeadline = Date.now() + 20000;  // extended to cover both calls
  while (Date.now() < initDeadline) {
    try {
      const [_, stateOk] = await Promise.all([
        loadChats(),
        pollState(true),
      ]);
      connected = true;
      break;
    } catch { /* still booting — keep trying */ }
    await new Promise(r => setTimeout(r, 500));
  }
  if (!connected) {
    $('#hub-dot').classList.add('off');
    $('#hub-text').textContent = 'hub 启动中…';

    // Startup resilience: if this is the FIRST load of this window and the
    // hub never answered, reload once. The hub may have finished booting in
    // the meantime (it was still probing models when we first hit it). A
    // sessionStorage flag guarantees we only do this once per window, so a
    // genuinely-dead hub never traps us in a reload loop.
    let retried = false;
    try { retried = sessionStorage.getItem('chengxin-startup-retried') === '1'; }
    catch { retried = true; }  // sessionStorage unavailable → don't risk a loop
    if (!retried) {
      try { sessionStorage.setItem('chengxin-startup-retried', '1'); } catch {}
      location.reload();
      return;
    }
  } else {
    try { sessionStorage.removeItem('chengxin-startup-retried'); } catch {}
  }
  renderAll();
  setInterval(() => pollState(), 4000);
  autoGrow();
  $('#input').focus();

  // A shortcut can request a panel via #tts / #draw. Open it once state is
  // loaded so the voice or checkpoint lists are already populated.
  const want = (location.hash || '').replace('#', '').toLowerCase();
  if (want === 'tts') {
    openTts();
  } else if (want === 'draw') {
    openDraw();
  }
  if (want) history.replaceState(null, '', location.pathname);
}

/* A small, deliberate debug surface. Automated tests drive the app
   through this instead of poking at module-private state, which does not live
   on `window`. */
window.ChengXin = {
  get state() { return state; },
  controlnetPayload,
  applyFamilyDefaults,
  rebuildSizeOptions,
  renderControlnetModels,
  openDraw,
  openQwen,
  generateImage,
  currentSize,
  snapSize,
  syncSizeUi,
  openViewer,
  closeViewer,
  snapshotSizeSettings,
  restoreSizeSettings,
  restoreDrawDraft,
  get viewer() { return Viewer; },
  send,
  isQwenThread,
  comfyReady,
  openSettings,
  openTts,
  newChat,
  startRecording,
  stopRecording,
  startComfy,
  stopComfy,
  get recorder() { return Recorder; },
  version: () => (state.hubVersion || ''),
};

boot();
