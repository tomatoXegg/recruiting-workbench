const state = {
  csrfToken: '',
  dataDir: '',
  settings: null,
  platformStatus: {
    boss: { installed: false, state: 'checking', message: '正在自动检查...' },
    liepin: { installed: false, state: 'checking', message: '正在自动检查...' }
  },
  navCounts: {
    step1Inbox: 0,
    step2RolesOpen: 0,
    step3PendingGreet: 0,
    step3RetryGreet: 0,
    step4NeedAsset: 0,
    step4ReadyQueue: 0
  },
  platformPollTimer: null,
  activePage: 'step1-inbox',
  roles: [],
  activeRoleId: '',
  // Step 1
  latestInboxRun: null,
  activeInboxCategory: 'all',
  inboxSelectedIds: new Set(),
  // Step 2
  activeDecisionTab: 'recommend',
  sourcingCandidates: [],
  sourcingSelectedIds: new Set(),
  // Step 3
  outboundTab: 'pending',
  outboundCandidates: [],
  outboundSelectedIds: new Set(),
  // Step 4
  collectTab: 'need_asset',
  collectCandidates: [],
  collectSelectedIds: new Set(),
  indexQueue: [],
  // Step 5
  statsWindow: 'today',
  statsSummary: null,
  expandedRoleIds: new Set(),
  ledgerCandidates: [],
  ledgerSelectedIds: new Set(),
  // Shared
  activeJobId: null,
  eventSource: null,
  editingRoleId: '',
  detailCandidateId: ''
};

const SOURCE_TEXT = { boss: 'BOSS直聘', liepin: '猎聘', local: '本地上传' };
const DECISION_TEXT = { recommend: '初筛通过', maybe: '待核', reject: '已排除' };
const GREET_TEXT = { pending: '未打招呼', sent: '已确认送达', verify_failed: '待补打(静默失败)', failed: '发送失败', skipped: '已跳过' };
const INBOX_CAT_TEXT = { delivery: '主动投递', greet_reply: '招呼回复', read_no_reply: '已读未回', other: '杂项' };
const LAYER_TEXT = { L1_hard_filter: 'L1硬筛', L2_card: 'L2卡片', L2_detail_text: 'L2正文深核', L2_detail_vision: 'L2多模态看图' };
const PRIORITY_TEXT = { urgent: '🔥急岗', normal: '常规', low: '低优' };

function $(id) { return document.getElementById(id); }

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(message, type = '') {
  const box = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.method && !['GET', 'HEAD'].includes(options.method.toUpperCase())) {
    headers['X-CSRF-Token'] = state.csrfToken;
  }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  return data;
}

async function fileToBase64(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/* ==================== Navigation & Badges ==================== */
function renderNavBadges() {
  const nc = state.navCounts || {};
  const b1 = $('nav-badge-1');
  if (b1) {
    b1.textContent = nc.step1Inbox || 0;
    b1.className = `nav-badge ${nc.step1Inbox > 0 ? 'active-cnt' : ''}`;
  }
  const b2 = $('nav-badge-2');
  if (b2) b2.textContent = nc.step2RolesOpen || 0;

  const b3 = $('nav-badge-3');
  if (b3) {
    const retry = nc.step3RetryGreet || 0;
    const pend = nc.step3PendingGreet || 0;
    b3.textContent = retry > 0 ? `${pend}/${retry}!` : `${pend}`;
    b3.className = `nav-badge ${retry > 0 ? 'alert' : pend > 0 ? 'active-cnt' : ''}`;
  }
  const b4 = $('nav-badge-4');
  if (b4) {
    const need = nc.step4NeedAsset || 0;
    b4.textContent = need;
    b4.className = `nav-badge ${need > 0 ? 'active-cnt' : ''}`;
  }
}

async function refreshNavCounts() {
  try {
    const { navCounts } = await api('/api/nav-counts');
    state.navCounts = navCounts;
    renderNavBadges();
  } catch {
    // ignore
  }
}

function switchPage(pageName) {
  state.activePage = pageName;
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === `page-${pageName}`));
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.page === pageName));
  void refreshNavCounts();
  if (pageName === 'step1-inbox') void loadLatestInbox();
  if (pageName === 'step2-sourcing') {
    renderSourcingRoleStrip();
    void loadSourcingCandidates();
  }
  if (pageName === 'step3-outbound') void loadOutboundCandidates();
  if (pageName === 'step4-collect') void loadCollectData();
  if (pageName === 'step5-board') void loadBoardPage();
}

/* ==================== Platform Status & Polling ==================== */
function formatPlatformUi(info) {
  const st = info?.state || 'checking';
  if (st === 'logged_in') {
    return { pillText: '已登录', pillCls: 'ok', detail: info.message || '已登录', actionHtml: '<span class="pill green">✓ 已登录</span>' };
  }
  if (st === 'not_installed') {
    return { pillText: '未安装', pillCls: 'err', detail: info.message || '尚未安装本机工具', actionHtml: '<button type="button" class="btn primary small btn-platform-action" data-action="install">一键安装</button>' };
  }
  if (st === 'installing') {
    return { pillText: '安装中…', pillCls: 'info', detail: info.message || '正在自动安装...', actionHtml: '<span class="pill info">安装中…</span>' };
  }
  if (st === 'need_login') {
    return { pillText: '未登录', pillCls: 'warn', detail: info.message || '当前未登录', actionHtml: '<button type="button" class="btn primary-outline small btn-platform-action" data-action="login">扫码登录</button>' };
  }
  if (st === 'logging_in') {
    return { pillText: '待确认扫码', pillCls: 'info', detail: info.message || '扫码完成后点右侧确认', actionHtml: '<button type="button" class="btn primary small btn-platform-action" data-action="confirm-login">我已扫完，确认登录</button>' };
  }
  return { pillText: '检测中…', pillCls: 'muted', detail: info?.message || '正在自动检查...', actionHtml: '<span class="pill gray">检测中…</span>' };
}

function schedulePlatformPolling() {
  const transient = new Set(['checking', 'installing', 'logging_in']);
  const needPoll = transient.has(state.platformStatus?.boss?.state) || transient.has(state.platformStatus?.liepin?.state);
  if (!needPoll) {
    if (state.platformPollTimer) { clearTimeout(state.platformPollTimer); state.platformPollTimer = null; }
    return;
  }
  if (state.platformPollTimer) return;
  state.platformPollTimer = setTimeout(async () => {
    state.platformPollTimer = null;
    try {
      const { platformStatus } = await api('/api/platforms/status');
      state.platformStatus = platformStatus;
      renderStatusIndicators();
    } catch {
      schedulePlatformPolling();
    }
  }, 2500);
}

function renderStatusIndicators() {
  const llmEl = $('status-llm');
  const hasLlm = Boolean(state.settings?.llm?.hasApiKey && state.settings?.llm?.model);
  llmEl.textContent = hasLlm ? '已配置' : '未配置';
  llmEl.className = `dot-pill ${hasLlm ? 'ok' : 'muted'}`;

  for (const [key, badgeId, detailId, slotId] of [
    ['boss', 'status-boss', 'boss-detail-status', 'boss-action-slot'],
    ['liepin', 'status-liepin', 'liepin-detail-status', 'liepin-action-slot']
  ]) {
    const ui = formatPlatformUi(state.platformStatus?.[key]);
    $(badgeId).textContent = ui.pillText;
    $(badgeId).className = `dot-pill ${ui.pillCls}`;
    $(detailId).textContent = ui.detail;
    const slot = $(slotId);
    if (slot) {
      slot.innerHTML = ui.actionHtml;
      const btn = slot.querySelector('.btn-platform-action');
      if (btn) btn.dataset.platform = key;
    }
  }
  schedulePlatformPolling();
}

/* ==================== Global Job SSE ==================== */
function watchJob(job) {
  state.activeJobId = job.id;
  if (state.eventSource) { state.eventSource.close(); state.eventSource = null; }
  renderJobBanner(job);
  const es = new EventSource(`/api/jobs/${encodeURIComponent(job.id)}/events`);
  state.eventSource = es;
  es.onmessage = (ev) => {
    const snap = JSON.parse(ev.data);
    renderJobBanner(snap);
    if (snap.status !== 'running') {
      es.close();
      state.eventSource = null;
      void refreshNavCounts();
      if (state.activePage === 'step1-inbox') void loadLatestInbox();
      if (state.activePage === 'step2-sourcing') void loadSourcingCandidates();
      if (state.activePage === 'step3-outbound') void loadOutboundCandidates();
      if (state.activePage === 'step4-collect') void loadCollectData();
      if (state.activePage === 'step5-board') void loadBoardPage();
      if (snap.status === 'risk_paused') {
        toast('触发平台安全保护，任务已自动暂停，请检查浏览器窗口', 'error');
      } else if (snap.status === 'completed') {
        toast(snap.message || '任务已完成', 'ok');
      }
    }
  };
  es.onerror = () => { es.close(); state.eventSource = null; };
}

function renderJobBanner(job) {
  const banner = $('job-banner');
  banner.classList.remove('hidden', 'risk');
  if (job.status === 'risk_paused' || job.status === 'failed') banner.classList.add('risk');
  $('job-title').textContent = job.title;
  const badge = $('job-status-badge');
  const map = {
    running: ['运行中', 'info'],
    completed: ['已完成', 'green'],
    cancelled: ['已停止', 'gray'],
    risk_paused: ['风控已暂停', 'red'],
    failed: ['执行失败', 'red']
  };
  const [text, cls] = map[job.status] || ['处理中', 'info'];
  badge.textContent = text;
  badge.className = `pill ${cls}`;
  const pct = job.total > 0 ? Math.min(100, Math.round((job.processed / job.total) * 100)) : (job.status === 'completed' ? 100 : 15);
  $('job-progress-fill').style.width = `${pct}%`;
  $('job-message').textContent = job.message || '';
  $('btn-cancel-job').classList.toggle('hidden', job.status !== 'running');
}

/* ==================== Role Selectors Sync ==================== */
function renderRoleSelectors() {
  const outSel = $('outbound-filter-role');
  const ledSel = $('ledger-filter-role');
  const prevOut = outSel?.value || '';
  const prevLed = ledSel?.value || '';
  if (outSel) outSel.innerHTML = '<option value="">全部岗位</option>';
  if (ledSel) ledSel.innerHTML = '<option value="">全部岗位</option>';

  for (const r of state.roles) {
    if (outSel) {
      const o = document.createElement('option');
      o.value = r.id;
      o.textContent = r.name;
      outSel.appendChild(o);
    }
    if (ledSel) {
      const o = document.createElement('option');
      o.value = r.id;
      o.textContent = r.name;
      ledSel.appendChild(o);
    }
  }
  if (outSel) outSel.value = prevOut;
  if (ledSel) ledSel.value = prevLed;

  if (state.roles.length === 0) {
    state.activeRoleId = '';
    $('no-role-guide').classList.remove('hidden');
    $('sourcing-workspace').classList.add('hidden');
  } else {
    $('no-role-guide').classList.add('hidden');
    $('sourcing-workspace').classList.remove('hidden');
    if (!state.roles.some(r => r.id === state.activeRoleId)) {
      state.activeRoleId = state.roles[0].id;
    }
    renderSourcingRoleStrip();
  }
}

/* ==================== STEP 1: 收件日清 ==================== */
async function loadLatestInbox() {
  try {
    const { latest } = await api('/api/inbox/latest');
    state.latestInboxRun = latest;
    state.inboxSelectedIds.clear();
    renderInboxPanel();
  } catch {
    // ignore
  }
}

function updateInboxBatchBtn() {
  const n = state.inboxSelectedIds.size;
  const btn = $('btn-inbox-batch-screen');
  btn.disabled = n === 0;
  btn.textContent = n > 0 ? `将勾选 ${n} 人送入三层初筛` : '勾选送入三层初筛';
}

function renderInboxPanel() {
  const run = state.latestInboxRun;
  const gateBar = $('inbox-gate-bar');
  const h2Box = $('inbox-h2-banner');
  const listEl = $('inbox-list');

  if (!run) {
    gateBar.className = 'gate-bar card';
    h2Box.textContent = '尚未执行今日收件扫描，点击右上角「全量扫未读与投递（BOSS+猎聘）」开始第一步。';
    listEl.innerHTML = '<div class="empty-card">今日暂无收件记录。建议先全量扫一遍 BOSS + 猎聘未读与投递，确认平账后再进入 ② 选岗寻源初筛。</div>';
    updateInboxBatchBtn();
    return;
  }

  const platLines = [];
  let hasWarn = false;
  let allBalanced = true;
  for (const [p, info] of Object.entries(run.platforms || {})) {
    const label = p === 'boss' ? 'BOSS' : '猎聘';
    if (info.error) {
      hasWarn = true;
      allBalanced = false;
      platLines.push(`${label}：${info.error}`);
    } else if (info.warning) {
      if (!info.balanced) { hasWarn = true; allBalanced = false; }
      platLines.push(`${label}：${info.warning}`);
    } else if (info.recoveredCount !== undefined) {
      platLines.push(`${label} H3回捞：扫描 ${info.scannedCount} 条会话，补捞 ${info.recoveredCount} 位缺失人选`);
    }
  }
  gateBar.className = `gate-bar card ${hasWarn ? 'warn' : allBalanced ? 'ok' : ''}`;
  h2Box.textContent = platLines.join(' ｜ ') || '收件已完成';

  const items = run.items || [];
  const counts = { all: items.length, delivery: 0, greet_reply: 0, read_no_reply: 0, other: 0 };
  for (const it of items) {
    if (counts[it.category] !== undefined) counts[it.category] += 1;
  }
  for (const k of Object.keys(counts)) {
    const el = $(`inbox-cnt-${k}`);
    if (el) el.textContent = counts[k];
  }

  const visible = state.activeInboxCategory === 'all'
    ? items
    : items.filter(it => it.category === state.activeInboxCategory);

  $('inbox-check-all').checked = visible.length > 0 && visible.every(it => state.inboxSelectedIds.has(it.candidateId));

  if (visible.length === 0) {
    listEl.innerHTML = '<div class="empty-card">当前分类下暂无收件人选。</div>';
    updateInboxBatchBtn();
    return;
  }

  listEl.innerHTML = visible.map(it => {
    const checked = state.inboxSelectedIds.has(it.candidateId) ? 'checked' : '';
    const catCls = it.category === 'delivery' ? 'green' : it.category === 'greet_reply' ? 'info' : 'amber';
    return `
      <div class="cand-card ${checked ? 'selected' : ''}">
        <input type="checkbox" class="inbox-check" data-id="${escapeHtml(it.candidateId)}" ${checked}>
        <div>
          <div class="cand-head">
            <span class="cand-name">${escapeHtml(it.name)}</span>
            <span class="pill gray">${escapeHtml(SOURCE_TEXT[it.platform] || it.platform)}</span>
            <span class="pill ${catCls}">${escapeHtml(INBOX_CAT_TEXT[it.category] || it.category)}</span>
            ${it.roleName ? `<span class="pill gray">${escapeHtml(it.roleName)}</span>` : ''}
            ${it.lastTime ? `<span class="muted-text" style="font-size:12px;">${escapeHtml(it.lastTime)}</span>` : ''}
          </div>
          <div class="cand-meta">${escapeHtml(it.reason || '')}${it.jobTitle ? ` · 平台职位：${escapeHtml(it.jobTitle)}` : ''}</div>
          <div class="cand-summary">${escapeHtml(it.lastMessage || '无最新消息摘要')}</div>
          <div class="inline-actions">
            <button class="btn primary-outline small btn-inbox-screen-one" data-id="${escapeHtml(it.candidateId)}" data-role="${escapeHtml(it.roleId || '')}">送入三层初筛</button>
            <button class="btn secondary small btn-mark-interested" data-id="${escapeHtml(it.candidateId)}">标有意愿(进④取件)</button>
            <button class="btn secondary small btn-req-resume" data-id="${escapeHtml(it.candidateId)}">向对方求简历</button>
            <button class="btn secondary small btn-collect-one" data-id="${escapeHtml(it.candidateId)}">抓在线简历</button>
            <button class="btn secondary small btn-view-detail" data-id="${escapeHtml(it.candidateId)}">详情/传附件</button>
          </div>
        </div>
        <div></div>
      </div>
    `;
  }).join('');
  updateInboxBatchBtn();
}

/* ==================== STEP 2: 选岗寻源初筛 ==================== */
function renderSourcingRoleStrip() {
  const strip = $('sourcing-role-strip');
  if (!strip) return;
  const sorted = [...state.roles].sort((a, b) => {
    const rank = { urgent: 0, normal: 1, low: 2 };
    return (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1);
  });
  strip.innerHTML = sorted.map(r => {
    const active = r.id === state.activeRoleId ? 'active' : '';
    const pText = PRIORITY_TEXT[r.priority] || '常规';
    return `
      <button type="button" class="role-pill-card ${active}" data-role-id="${escapeHtml(r.id)}">
        <div class="role-pill-top"><span>${pText}</span><span>${escapeHtml(r.name)}</span></div>
        <div class="role-pill-sub">${escapeHtml([r.hardRules?.city, r.hardRules?.minDegree !== '不限' ? r.hardRules?.minDegree : '', `目标 ${r.dailyTarget || 20}人`].filter(Boolean).join(' · '))}</div>
      </button>
    `;
  }).join('');

  const role = state.roles.find(r => r.id === state.activeRoleId);
  const presetEl = $('role-preset-strip');
  if (role && presetEl) {
    const dp = role.hardRules?.degreePolicy || {};
    const parts = [
      role.hardRules?.city ? `城市:${role.hardRules.city}` : '城市:不限',
      `学历:${role.hardRules?.minDegree || '不限'}${dp.schoolTier && dp.schoolTier !== '不限' ? `(${dp.schoolTier})` : ''}`,
      dp.allowNonFullTime === false ? '禁非全日制' : '',
      dp.allowUpgradeFromCollege === false ? '禁专升本' : '',
      (role.hardRules?.minYears != null || role.hardRules?.maxYears != null) ? `年限:${role.hardRules?.minYears ?? 0}-${role.hardRules?.maxYears ?? '不限'}年` : '',
      role.hardRules?.maxAge ? `≤${role.hardRules.maxAge}岁` : '',
      role.hardRules?.salaryRange ? `薪资:${role.hardRules.salaryRange}` : '',
      role.coreSkills?.length ? `命脉(${role.coreSkills.length}):${role.coreSkills.slice(0, 3).join(' / ')}` : '⚠ 未配命脉技能',
      role.targetCompanies?.length ? `目标司:${role.targetCompanies.slice(0, 4).join('、')}` : ''
    ].filter(Boolean);
    presetEl.innerHTML = `
      <div><strong>当前生效标准（G18 回显）：</strong>${escapeHtml(parts.join(' ｜ '))}</div>
      <button type="button" class="btn secondary small" id="btn-edit-active-role">修改本岗标准</button>
    `;
    const kwInput = $('src-keyword');
    if (kwInput && !kwInput.value) {
      kwInput.value = (role.searchKeywords || [])[0] || role.name || '';
    }
  }
}

async function loadSourcingCandidates() {
  if (!state.activeRoleId) return;
  const { candidates } = await api(`/api/candidates?roleId=${encodeURIComponent(state.activeRoleId)}`);
  state.sourcingCandidates = candidates;
  state.sourcingSelectedIds.clear();
  renderSourcingList();
}

function renderSourcingList() {
  const counts = { recommend: 0, maybe: 0, reject: 0 };
  for (const c of state.sourcingCandidates) {
    if (counts[c.decision] !== undefined) counts[c.decision] += 1;
  }
  $('count-recommend').textContent = counts.recommend;
  $('count-maybe').textContent = counts.maybe;
  $('count-reject').textContent = counts.reject;

  const filtered = state.sourcingCandidates.filter(c => c.decision === state.activeDecisionTab);
  const container = $('candidate-cards');
  $('check-all-current').checked = filtered.length > 0 && filtered.every(c => state.sourcingSelectedIds.has(c.id));

  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-card">当前「${DECISION_TEXT[state.activeDecisionTab]}」分类暂无候选人。使用上方控制条拉取 BOSS/猎聘或拖入本地简历即可开始。</div>`;
    updateSourcingBatchBar();
    return;
  }

  container.innerHTML = filtered.map(c => {
    const checked = state.sourcingSelectedIds.has(c.id) ? 'checked' : '';
    const stars = c.stars ? '★'.repeat(Math.max(1, Math.min(3, Number(c.stars)))) : '';
    const meta = [c.degree, c.years != null ? `${c.years}年` : '', c.age != null ? `${c.age}岁` : '', c.city, c.salary, c.currentTitle].filter(Boolean).join(' · ');
    const reasonsHtml = (c.reasons || []).map(r => `<li>${escapeHtml(r)}</li>`).join('');
    const risksHtml = (c.risks || []).map(r => `<span class="risk-chip">⚠ ${escapeHtml(r)}</span>`).join('');
    const skillsHtml = (c.coreSkillsCheck || []).map(sk => {
      const icon = sk.status === 'matched' ? '✓' : sk.status === 'partial' ? '△' : '✗';
      return `<span class="skill-chip ${escapeHtml(sk.status)}" title="${escapeHtml(sk.evidence || '')}">${icon} ${escapeHtml(sk.skill)}</span>`;
    }).join('');
    const layerPill = c.screenLayer ? `<span class="pill gray">${escapeHtml(LAYER_TEXT[c.screenLayer] || c.screenLayer)}</span>` : '';
    const targetPill = c.targetCompanyHit ? `<span class="pill green">目标司: ${escapeHtml(c.targetCompanyHit)}</span>` : '';
    const favPill = c.favoriteStatus === 'favorited' ? '<span class="pill amber">★ 已收藏</span>' : '';
    const greetPill = c.greetStatus === 'sent'
      ? `<span class="pill info">${c.greetVerified ? '✓ 已确认打招呼' : '已打招呼'}</span>`
      : c.greetStatus === 'verify_failed'
        ? '<span class="pill red">待补打</span>'
        : '';

    return `
      <div class="cand-card ${checked ? 'selected' : ''}">
        <input type="checkbox" class="cand-check" data-id="${escapeHtml(c.id)}" ${checked}>
        <div>
          <div class="cand-head">
            <span class="cand-name">${escapeHtml(c.name)}</span>
            <span class="pill gray">${escapeHtml(SOURCE_TEXT[c.source] || c.source)}</span>
            ${layerPill}
            ${targetPill}
            <span class="stars">${stars}</span>
            ${greetPill}
            ${favPill}
          </div>
          <div class="cand-meta">${escapeHtml(meta || '基础信息待补充')}</div>
          <div class="cand-summary">${escapeHtml(c.oneLineSummary || '')}</div>
          ${skillsHtml ? `<div class="skill-chips">${skillsHtml}</div>` : ''}
          ${c.followUpQuestion ? `<div class="greet-preview-box">💡 建议追问：${escapeHtml(c.followUpQuestion)}</div>` : ''}
          ${reasonsHtml ? `<ul class="cand-reasons">${reasonsHtml}</ul>` : ''}
          ${risksHtml ? `<div class="cand-risks">${risksHtml}</div>` : ''}
        </div>
        <div class="cand-actions">
          <button class="btn secondary small btn-view-detail" data-id="${escapeHtml(c.id)}">查看详情</button>
        </div>
      </div>
    `;
  }).join('');
  updateSourcingBatchBar();
}

function updateSourcingBatchBar() {
  const n = state.sourcingSelectedIds.size;
  $('selected-count').textContent = n;
  $('batch-bar').classList.toggle('hidden', n === 0);
}

/* ==================== STEP 3: 出站与补打 ==================== */
async function loadOutboundCandidates() {
  const params = new URLSearchParams();
  if ($('outbound-filter-role')?.value) params.set('roleId', $('outbound-filter-role').value);
  if ($('outbound-filter-source')?.value) params.set('source', $('outbound-filter-source').value);
  const { candidates } = await api(`/api/candidates?${params.toString()}`);
  state.outboundCandidates = candidates.filter(c => c.source !== 'local');
  state.outboundSelectedIds.clear();
  renderOutboundList();
}

function renderRenderedGreetPreview(cand) {
  const role = state.roles.find(r => r.id === cand.roleId);
  const tpl = role?.greetTemplate || '您好{姓名}，看到您的履历与我们在招的{岗位}方向比较匹配，方便发一份简历进一步沟通吗？';
  const rendered = tpl
    .replace(/\{姓名\}/g, cand.name || '')
    .replace(/\{岗位\}/g, role?.name || cand.roleName || '')
    .replace(/\{追问\}/g, cand.followUpQuestion || '');
  return cand.followUpQuestion && !tpl.includes('{追问}') ? `${rendered} ${cand.followUpQuestion}` : rendered;
}

function renderOutboundList() {
  const pendingList = state.outboundCandidates.filter(c => c.decision === 'recommend' && c.greetStatus === 'pending');
  const retryList = state.outboundCandidates.filter(c => c.greetStatus === 'verify_failed' || c.greetStatus === 'failed');
  const doneList = state.outboundCandidates.filter(c => c.greetStatus === 'sent' || c.favoriteStatus === 'favorited');

  $('out-cnt-pending').textContent = pendingList.length;
  $('out-cnt-retry').textContent = retryList.length;
  $('out-cnt-done').textContent = doneList.length;

  const list = state.outboundTab === 'pending' ? pendingList : state.outboundTab === 'retry' ? retryList : doneList;
  $('outbound-check-all').checked = list.length > 0 && list.every(c => state.outboundSelectedIds.has(c.id));
  $('outbound-action-bar').classList.toggle('hidden', state.outboundTab === 'done');
  $('btn-outbound-manual-confirm').classList.toggle('hidden', state.outboundTab !== 'retry');
  $('outbound-selected-count').textContent = state.outboundSelectedIds.size;

  const container = $('outbound-list');
  if (list.length === 0) {
    container.innerHTML = `<div class="empty-card">${state.outboundTab === 'retry' ? '当前无疑似静默失败或待补打人选。' : '当前队列暂无候选人。'}</div>`;
    return;
  }

  container.innerHTML = list.map(c => {
    const checked = state.outboundSelectedIds.has(c.id) ? 'checked' : '';
    const previewMsg = renderRenderedGreetPreview(c);
    return `
      <div class="cand-card ${checked ? 'selected' : ''}">
        <input type="checkbox" class="outbound-check" data-id="${escapeHtml(c.id)}" ${checked}>
        <div>
          <div class="cand-head">
            <span class="cand-name">${escapeHtml(c.name)}</span>
            <span class="pill gray">${escapeHtml(SOURCE_TEXT[c.source] || c.source)}</span>
            <span class="pill gray">${escapeHtml(c.roleName)}</span>
            <span class="pill ${c.greetStatus === 'sent' ? 'green' : c.greetStatus === 'verify_failed' ? 'red' : 'info'}">${escapeHtml(GREET_TEXT[c.greetStatus] || c.greetStatus)}</span>
            ${c.favoriteStatus === 'favorited' ? '<span class="pill amber">★ 已收藏</span>' : ''}
          </div>
          <div class="cand-summary">${escapeHtml(c.oneLineSummary || '')}</div>
          ${c.greetNote ? `<div class="cand-meta" style="color:${c.greetStatus === 'verify_failed' ? '#b91c1c' : '#475569'};">回查记录：${escapeHtml(c.greetNote)}</div>` : ''}
          ${state.outboundTab !== 'done' ? `<div class="greet-preview-box">将发话术预览：${escapeHtml(previewMsg)}</div>` : ''}
        </div>
        <div class="cand-actions">
          <button class="btn secondary small btn-view-detail" data-id="${escapeHtml(c.id)}">详情</button>
        </div>
      </div>
    `;
  }).join('');
}

/* ==================== STEP 4: 取件归档 ==================== */
async function loadCollectData() {
  const [{ candidates }, { queue }] = await Promise.all([
    api('/api/candidates'),
    api('/api/index-queue')
  ]);
  state.collectCandidates = candidates.filter(c => (c.decision === 'recommend' || c.intentStatus === 'interested') && !(c.resumeAsset?.filePath || c.filePath));
  state.indexQueue = queue || [];
  state.collectSelectedIds.clear();
  renderCollectList();
}

function renderCollectList() {
  $('col-cnt-need').textContent = state.collectCandidates.length;
  $('col-cnt-ready').textContent = state.indexQueue.length;
  $('collect-select-all-wrap').classList.toggle('hidden', state.collectTab !== 'need_asset');
  $('btn-collect-batch').classList.toggle('hidden', state.collectTab !== 'need_asset');

  const container = $('collect-list');

  if (state.collectTab === 'ready_queue') {
    if (state.indexQueue.length === 0) {
      container.innerHTML = '<div class="empty-card">待推队列（index.jsonl）暂无已归档简历。请先在「待取件」中抓取或拖入 PDF/PNG 原件。</div>';
      return;
    }
    container.innerHTML = state.indexQueue.map(item => `
      <div class="cand-card">
        <div></div>
        <div>
          <div class="cand-head">
            <span class="cand-name">${escapeHtml(item.name)}</span>
            <span class="pill gray">${escapeHtml(SOURCE_TEXT[item.platform] || item.platform)}</span>
            <span class="pill gray">${escapeHtml(item.roleName)}</span>
            <span class="pill green">校验归档 ✓</span>
            <span class="pill amber">${item.pushedToAts ? '已推北森' : '待推北森（待接API）'}</span>
          </div>
          <div class="cand-meta">
            原件：<code>${escapeHtml(item.filePath.split('/').pop())}</code>
            ｜ SHA-256：<code>${escapeHtml(String(item.fileHash || '').slice(0, 12) || '—')}</code>
            ｜ 身份键：<code>${escapeHtml(item.platformId || item.resumeId || item.candidateId)}</code>
          </div>
        </div>
        <div class="cand-actions" style="display:flex;gap:6px;">
          <a class="btn secondary small" href="/api/candidates/${encodeURIComponent(item.candidateId)}/download-asset" target="_blank">查看原件</a>
          <button class="btn secondary small btn-view-detail" data-id="${escapeHtml(item.candidateId)}">详情</button>
        </div>
      </div>
    `).join('');
    return;
  }

  $('collect-check-all').checked = state.collectCandidates.length > 0 && state.collectCandidates.every(c => state.collectSelectedIds.has(c.id));
  if (state.collectCandidates.length === 0) {
    container.innerHTML = '<div class="empty-card">所有初筛通过与有意愿人选均已完成取件归档！</div>';
    return;
  }

  container.innerHTML = state.collectCandidates.map(c => {
    const checked = state.collectSelectedIds.has(c.id) ? 'checked' : '';
    return `
      <div class="cand-card ${checked ? 'selected' : ''}">
        <input type="checkbox" class="collect-check" data-id="${escapeHtml(c.id)}" ${checked}>
        <div>
          <div class="cand-head">
            <span class="cand-name">${escapeHtml(c.name)}</span>
            <span class="pill gray">${escapeHtml(SOURCE_TEXT[c.source] || c.source)}</span>
            <span class="pill gray">${escapeHtml(c.roleName)}</span>
            ${c.intentStatus === 'interested' ? '<span class="pill green">有意愿</span>' : '<span class="pill info">初筛通过</span>'}
          </div>
          <div class="cand-summary">${escapeHtml(c.oneLineSummary || '')}</div>
          <div class="inline-actions">
            <button class="btn primary-outline small btn-collect-one" data-id="${escapeHtml(c.id)}">抓在线/平台简历</button>
            <button class="btn secondary small btn-req-resume" data-id="${escapeHtml(c.id)}">向对方求简历</button>
            <label class="inline-drop" data-drop-cand-id="${escapeHtml(c.id)}">
              📄 拖入或点击上传 PDF/DOCX/PNG 原件
              <input type="file" class="inline-attach-input" data-id="${escapeHtml(c.id)}" accept=".pdf,.docx,.txt,.png,.jpg,.jpeg" hidden>
            </label>
          </div>
        </div>
        <div class="cand-actions">
          <button class="btn secondary small btn-view-detail" data-id="${escapeHtml(c.id)}">详情</button>
        </div>
      </div>
    `;
  }).join('');
}

/* ==================== STEP 5: 今日看板与台账 (dashboard-v3) ==================== */
async function loadBoardPage() {
  await Promise.all([loadStatsSummary(), loadLedger()]);
}

async function loadStatsSummary() {
  try {
    const data = await api(`/api/stats/summary?window=${encodeURIComponent(state.statsWindow)}`);
    state.statsSummary = data;
    const o = data.overall || {};
    $('st-deliveries').textContent = o.deliveries ?? 0;
    $('st-passed').textContent = o.passed ?? 0;
    $('st-rejected').textContent = o.rejected ?? 0;
    $('st-greeted').textContent = o.greeted ?? 0;
    $('st-interested').textContent = o.interested ?? 0;
    $('st-collected').textContent = o.collected ?? 0;
    renderBoardRolesTable();
  } catch {
    // ignore
  }
}

function renderBoardRolesTable() {
  const tbody = $('board-roles-tbody');
  const rows = state.statsSummary?.byRole || [];
  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#64748b;padding:18px;">暂无岗位统计数据</td></tr>';
    return;
  }
  const htmlParts = [];
  for (const r of rows) {
    const isExp = state.expandedRoleIds.has(r.roleId);
    htmlParts.push(`
      <tr class="role-summary-row" data-expand-role="${escapeHtml(r.roleId)}">
        <td><strong>${isExp ? '▼' : '▶'} ${escapeHtml(r.roleName)}</strong></td>
        <td>${escapeHtml(PRIORITY_TEXT[r.priority] || '常规')}</td>
        <td>${r.deliveries}</td>
        <td><strong style="color:#059669;">${r.passed}</strong></td>
        <td>${r.rejected}</td>
        <td><strong style="color:#2563eb;">${r.greeted}</strong></td>
        <td>${r.interested}</td>
        <td>${r.collected}</td>
      </tr>
    `);
    if (isExp) {
      const ly = r.layers || {};
      const kw = r.keywords || {};
      const pl = r.platforms || {};
      const hits = (kw.targetHits || []).map(h => `${h.name}(${h.company})`).join('、') || '暂无';
      htmlParts.push(`
        <tr class="role-expand-row">
          <td colspan="8">
            <div class="q4-grid">
              <div class="q4-box">
                <h4>1. 跑得对不对（标准与分层分布）</h4>
                <div>生效硬规则：${escapeHtml(r.hardRulesSummary || '未配置基础硬规则')}</div>
                <div>L1硬筛淘汰 <strong>${ly.l1Hard || 0}</strong> ｜ L2卡片 <strong>${ly.l2Card || 0}</strong> ｜ L2深核(正文/看图) <strong>${ly.l2Detail || 0}</strong> ｜ L3缺证据排除 <strong>${ly.l3StrictReject || 0}</strong></div>
              </div>
              <div class="q4-box">
                <h4>2. 关键词与目标公司锚点</h4>
                <div>已配置搜索词总数：<strong>${kw.totalConfigured || 0}</strong> 个 ｜ 目标公司：${escapeHtml((kw.targetCompanies || []).join('、') || '未配')}</div>
                <div>本窗命中目标司：${escapeHtml(hits)}</div>
              </div>
              <div class="q4-box">
                <h4>3. 平台分布对比（BOSS vs 猎聘）</h4>
                <div>BOSS：进池 <strong>${pl.boss?.total || 0}</strong> / 通过 <strong>${pl.boss?.passed || 0}</strong> / 打招呼 <strong>${pl.boss?.greeted || 0}</strong></div>
                <div>猎聘：进池 <strong>${pl.liepin?.total || 0}</strong> / 通过 <strong>${pl.liepin?.passed || 0}</strong> / 打招呼 <strong>${pl.liepin?.greeted || 0}</strong> ｜ 本地上传：${pl.local?.total || 0}</div>
              </div>
              <div class="q4-box">
                <h4>4. 候选人明细与下钻</h4>
                <div>本时间窗累计处理 <strong>${r.total}</strong> 人（日目标 ${r.dailyTarget || 20} 人）。</div>
                <div style="margin-top:6px;"><button type="button" class="btn primary-outline small btn-drill-role" data-role-id="${escapeHtml(r.roleId)}">在下方流水表仅看本岗明细</button></div>
              </div>
            </div>
          </td>
        </tr>
      `);
    }
  }
  tbody.innerHTML = htmlParts.join('');
}

function updateLedgerExportBtn() {
  const n = state.ledgerSelectedIds.size;
  $('btn-export-ledger').textContent = n > 0 ? `导出选中 ${n} 条 Excel` : '导出 Excel (CSV)';
  const allChecked = state.ledgerCandidates.length > 0 && state.ledgerCandidates.every(c => state.ledgerSelectedIds.has(c.id));
  if ($('ledger-check-all')) $('ledger-check-all').checked = allChecked;
}

async function loadLedger() {
  const params = new URLSearchParams();
  if ($('ledger-filter-role').value) params.set('roleId', $('ledger-filter-role').value);
  if ($('ledger-filter-decision').value) params.set('decision', $('ledger-filter-decision').value);
  if ($('ledger-filter-source').value) params.set('source', $('ledger-filter-source').value);
  if ($('ledger-filter-greet').value) params.set('greetStatus', $('ledger-filter-greet').value);
  if ($('ledger-filter-asset').value) params.set('assetStatus', $('ledger-filter-asset').value);
  if ($('ledger-filter-query').value.trim()) params.set('query', $('ledger-filter-query').value.trim());

  const { candidates } = await api(`/api/candidates?${params.toString()}`);
  state.ledgerCandidates = candidates;
  const visibleIds = new Set(candidates.map(c => c.id));
  for (const id of Array.from(state.ledgerSelectedIds)) {
    if (!visibleIds.has(id)) state.ledgerSelectedIds.delete(id);
  }
  const tbody = $('ledger-tbody');
  if (candidates.length === 0) {
    tbody.innerHTML = '<tr><td colspan="11" style="text-align:center;color:#64748b;padding:24px;">暂无匹配的候选人记录</td></tr>';
    updateLedgerExportBtn();
    return;
  }
  tbody.innerHTML = candidates.map(c => {
    const checked = state.ledgerSelectedIds.has(c.id) ? 'checked' : '';
    const info = [c.degree, c.years != null ? `${c.years}年` : '', c.age != null ? `${c.age}岁` : '', c.city].filter(Boolean).join(' / ');
    const pillCls = c.decision === 'recommend' ? 'green' : c.decision === 'maybe' ? 'amber' : 'gray';
    const hasAsset = Boolean(c.resumeAsset?.filePath || c.filePath);
    return `
      <tr>
        <td><input type="checkbox" class="ledger-check" data-id="${escapeHtml(c.id)}" ${checked}></td>
        <td>${escapeHtml(String(c.updatedAt || '').slice(0, 10))}</td>
        <td>${escapeHtml(c.roleName)}</td>
        <td><strong>${escapeHtml(c.name)}</strong></td>
        <td>${escapeHtml(SOURCE_TEXT[c.source] || c.source)}</td>
        <td>${escapeHtml(info || '—')}</td>
        <td><span class="pill ${pillCls}">${escapeHtml(DECISION_TEXT[c.decision] || c.decision)}</span></td>
        <td>${escapeHtml(c.oneLineSummary || '')}</td>
        <td>${escapeHtml(GREET_TEXT[c.greetStatus] || c.greetStatus)}</td>
        <td>${hasAsset ? '<span class="pill green">已归档</span>' : '<span class="muted-text">未取件</span>'}</td>
        <td><button class="btn secondary small btn-view-detail" data-id="${escapeHtml(c.id)}">详情</button></td>
      </tr>
    `;
  }).join('');
  updateLedgerExportBtn();
}

/* ==================== Roles & Settings Pages ==================== */
function renderRolesList() {
  const listEl = $('roles-list');
  if (state.roles.length === 0) {
    listEl.innerHTML = '<div class="muted-text" style="padding:12px;">暂无岗位，请在右侧填写后保存。</div>';
    return;
  }
  listEl.innerHTML = state.roles.map(r => `
    <div class="role-item ${r.id === state.editingRoleId ? 'active' : ''}" data-role-id="${escapeHtml(r.id)}">
      <div class="role-item-title">
        <span>${escapeHtml(PRIORITY_TEXT[r.priority] || '')} ${escapeHtml(r.name)}</span>
        <span class="pill ${r.status === 'open' ? 'green' : 'gray'}">${r.status === 'open' ? '在招' : '暂停'}</span>
      </div>
      <div class="role-item-sub">${escapeHtml([r.hardRules?.city, r.hardRules?.minDegree !== '不限' ? r.hardRules?.minDegree : '', r.hardRules?.salaryRange].filter(Boolean).join(' · ') || '基础筛选标准')}</div>
    </div>
  `).join('');
}

function fillRoleForm(role) {
  state.editingRoleId = role?.id || '';
  $('role-form-title').textContent = role ? `编辑岗位：${role.name}` : '新建岗位';
  $('btn-delete-role').classList.toggle('hidden', !role);
  $('role-id').value = role?.id || '';
  $('role-name').value = role?.name || '';
  $('role-status').value = role?.status || 'open';
  $('role-jd').value = role?.jdText || '';
  $('role-city').value = role?.hardRules?.city || '';
  $('role-degree').value = role?.hardRules?.minDegree || '不限';
  $('role-salary').value = role?.hardRules?.salaryRange || '';
  $('role-min-years').value = role?.hardRules?.minYears ?? '';
  $('role-max-years').value = role?.hardRules?.maxYears ?? '';
  $('role-max-age').value = role?.hardRules?.maxAge ?? '';
  $('role-priority').value = role?.priority || 'normal';
  $('role-school-tier').value = role?.hardRules?.degreePolicy?.schoolTier || '不限';
  $('role-aliases').value = (role?.roleAliases || []).join(', ');
  $('role-allow-nonfulltime').checked = role?.hardRules?.degreePolicy?.allowNonFullTime !== false;
  $('role-allow-upgrade').checked = role?.hardRules?.degreePolicy?.allowUpgradeFromCollege !== false;
  $('role-core-skills').value = (role?.coreSkills || []).join('\n');
  $('role-target-companies').value = (role?.targetCompanies || []).join(', ');
  $('role-search-kw').value = (role?.searchKeywords || []).join(', ');
  $('role-kw-ability').value = (role?.keywordGroups?.ability || []).join(', ');
  $('role-kw-tools').value = (role?.keywordGroups?.tools || []).join(', ');
  $('role-kw-product').value = (role?.keywordGroups?.product || []).join(', ');
  $('role-kw-jargon').value = (role?.keywordGroups?.jargon || []).join(', ');
  $('role-must-kw').value = (role?.mustKeywords || []).join(', ');
  $('role-exclude').value = role?.excludeNotes || '';
  $('role-greet').value = role?.greetTemplate || '您好{姓名}，看到您的履历与我们在招的{岗位}方向比较匹配，方便发一份简历进一步沟通吗？';
  renderRolesList();
}

function fillSettingsForm() {
  const s = state.settings;
  if (!s) return;
  $('settings-data-dir').textContent = state.dataDir;
  $('set-company-name').value = s.company?.name || '';
  $('set-company-intro').value = s.company?.intro || '';
  $('set-company-rules').value = (s.company?.universalRules || []).join('\n');
  $('set-llm-key').value = '';
  $('set-key-hint').textContent = s.llm?.hasApiKey ? `（已保存：${s.llm.apiKeyMasked}）` : '（尚未配置）';
  $('set-llm-model').value = ['deepseek-flash', 'deepseek-v4-pro'].includes(s.llm?.model) ? s.llm.model : 'deepseek-flash';
  $('set-max-fetch').value = s.safety?.maxFetchPerRun || 20;
}

/* ==================== Shared Helpers & Detail Modal ==================== */
async function handleLocalFiles(fileList) {
  if (!state.activeRoleId) { toast('请先新建并选择一个岗位', 'error'); return; }
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  const payloadFiles = [];
  for (const file of files) {
    payloadFiles.push({ name: file.name, contentBase64: await fileToBase64(file) });
  }
  try {
    const { job } = await api('/api/jobs/upload', {
      method: 'POST',
      body: JSON.stringify({ roleId: state.activeRoleId, files: payloadFiles })
    });
    watchJob(job);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function attachSingleResumeFile(candidateId, file) {
  const contentBase64 = await fileToBase64(file);
  await api(`/api/candidates/${encodeURIComponent(candidateId)}/attach-resume`, {
    method: 'POST',
    body: JSON.stringify({ name: file.name, contentBase64 })
  });
  toast(`已校验并归档 ${file.name}（已更新 identity.jsonl 与待推队列）`, 'ok');
  void refreshNavCounts();
  if (state.activePage === 'step4-collect') void loadCollectData();
  if (state.activePage === 'step5-board') void loadBoardPage();
}

async function openDetailModal(candidateId) {
  const { candidates } = await api('/api/candidates');
  const cand = candidates.find(c => c.id === candidateId);
  if (!cand) return;
  state.detailCandidateId = cand.id;
  $('detail-title').textContent = `${cand.name} · ${cand.roleName}（${DECISION_TEXT[cand.decision] || cand.decision}）`;
  $('detail-note').value = cand.manualNote || '';

  const skillsBlock = (cand.coreSkillsCheck || []).length > 0
    ? `<p><strong>命脉技能核对：</strong>${cand.coreSkillsCheck.map(s => `${s.status === 'matched' ? '✓' : s.status === 'partial' ? '△' : '✗'} ${escapeHtml(s.skill)}${s.evidence ? `（${escapeHtml(s.evidence)}）` : ''}`).join('；')}</p>`
    : '';
  const followUpBlock = cand.followUpQuestion ? `<p><strong>建议追问话术：</strong>${escapeHtml(cand.followUpQuestion)}</p>` : '';
  const assetBlock = cand.resumeAsset?.fileName
    ? `<p><strong>阶段四归档原件：</strong><a href="/api/candidates/${encodeURIComponent(cand.id)}/download-asset" target="_blank">${escapeHtml(cand.resumeAsset.fileName)}</a>（SHA-256: <code>${escapeHtml(String(cand.resumeAsset.fileHash || '').slice(0, 12))}</code>）</p>`
    : '';
  const hasPreviewImg = Boolean(cand.resumeAsset?.previewImagePath || cand.resumeAsset?.ext === '.png');
  const previewBlock = hasPreviewImg
    ? `<div style="margin-top:8px;"><div style="font-weight:600;">在线简历截图（已供 DeepSeek 4.1 多模态直读）：</div><img class="detail-preview-img" src="/api/candidates/${encodeURIComponent(cand.id)}/preview-image" alt="在线简历截图"></div>`
    : '';

  $('detail-body').innerHTML = `
    <p><strong>评估层级：</strong>${escapeHtml(LAYER_TEXT[cand.screenLayer] || cand.screenLayer || 'L2卡片')}</p>
    <p><strong>一句话结论：</strong>${escapeHtml(cand.oneLineSummary || '—')}</p>
    ${skillsBlock}
    <p><strong>评估理由：</strong>${escapeHtml((cand.reasons || []).join('；') || '—')}</p>
    <p><strong>风险/缺失证据：</strong>${escapeHtml((cand.risks || []).join('；') || '无')}</p>
    ${followUpBlock}
    <p><strong>打招呼状态：</strong>${escapeHtml(GREET_TEXT[cand.greetStatus] || cand.greetStatus)} ${cand.greetNote ? `（${escapeHtml(cand.greetNote)}）` : ''}</p>
    ${assetBlock}
    ${previewBlock}
    <div style="margin-top:8px;font-weight:600;">简历/列表原文：</div>
    <div class="detail-raw">${escapeHtml(cand.rawText || '暂无正文')}</div>
  `;
  $('detail-attach-file').value = '';
  $('detail-modal').classList.remove('hidden');
}

/* ==================== Event Bindings ==================== */
function bindEvents() {
  $('main-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (btn) switchPage(btn.dataset.page);
  });

  $('btn-goto-step2').addEventListener('click', () => switchPage('step2-sourcing'));
  $('btn-goto-roles').addEventListener('click', () => { switchPage('roles'); fillRoleForm(null); });
  $('btn-sourcing-goto-roles').addEventListener('click', () => switchPage('roles'));
  $('btn-cancel-job').addEventListener('click', async () => {
    if (!state.activeJobId) return;
    try { await api(`/api/jobs/${encodeURIComponent(state.activeJobId)}/cancel`, { method: 'POST' }); } catch (err) { toast(err.message, 'error'); }
  });

  // --- Step 1: Inbox ---
  $('btn-inbox-sync').addEventListener('click', async () => {
    try {
      const { job } = await api('/api/jobs/inbox-sync', { method: 'POST', body: JSON.stringify({ platforms: ['boss', 'liepin'], roleId: state.activeRoleId }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('btn-inbox-backfill-boss').addEventListener('click', async () => {
    try {
      const { job } = await api('/api/jobs/inbox-backfill', { method: 'POST', body: JSON.stringify({ platform: 'boss', roleId: state.activeRoleId }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('btn-inbox-backfill-liepin').addEventListener('click', async () => {
    try {
      const { job } = await api('/api/jobs/inbox-backfill', { method: 'POST', body: JSON.stringify({ platform: 'liepin', roleId: state.activeRoleId }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('inbox-filters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip-btn');
    if (!chip) return;
    $('inbox-filters').querySelectorAll('.chip-btn').forEach(b => b.classList.remove('active'));
    chip.classList.add('active');
    state.activeInboxCategory = chip.dataset.cat;
    renderInboxPanel();
  });
  $('inbox-check-all').addEventListener('change', (e) => {
    const items = state.latestInboxRun?.items || [];
    const visible = state.activeInboxCategory === 'all' ? items : items.filter(it => it.category === state.activeInboxCategory);
    for (const it of visible) {
      if (e.target.checked) state.inboxSelectedIds.add(it.candidateId);
      else state.inboxSelectedIds.delete(it.candidateId);
    }
    renderInboxPanel();
  });
  $('btn-inbox-batch-screen').addEventListener('click', async () => {
    const ids = Array.from(state.inboxSelectedIds);
    if (ids.length === 0) return;
    try {
      const { job } = await api('/api/jobs/screen-existing', { method: 'POST', body: JSON.stringify({ candidateIds: ids }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('inbox-list').addEventListener('click', async (e) => {
    const chk = e.target.closest('.inbox-check');
    if (chk) {
      if (chk.checked) state.inboxSelectedIds.add(chk.dataset.id);
      else state.inboxSelectedIds.delete(chk.dataset.id);
      renderInboxPanel();
      return;
    }
    const scrBtn = e.target.closest('.btn-inbox-screen-one');
    if (scrBtn) {
      try {
        const { job } = await api('/api/jobs/screen-existing', { method: 'POST', body: JSON.stringify({ candidateIds: [scrBtn.dataset.id], roleId: scrBtn.dataset.role || '' }) });
        watchJob(job);
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const intBtn = e.target.closest('.btn-mark-interested');
    if (intBtn) {
      try {
        await api(`/api/candidates/${encodeURIComponent(intBtn.dataset.id)}`, { method: 'PATCH', body: JSON.stringify({ intentStatus: 'interested' }) });
        toast('已标为有意愿，已同步进入 ④ 取件归档清单', 'ok');
        void refreshNavCounts();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const reqBtn = e.target.closest('.btn-req-resume');
    if (reqBtn) {
      try {
        const res = await api(`/api/candidates/${encodeURIComponent(reqBtn.dataset.id)}/request-resume`, { method: 'POST' });
        toast(res.message || '已发送求简历请求', 'ok');
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const colBtn = e.target.closest('.btn-collect-one');
    if (colBtn) {
      try {
        const { job } = await api('/api/jobs/collect-resumes', { method: 'POST', body: JSON.stringify({ candidateIds: [colBtn.dataset.id] }) });
        watchJob(job);
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const detBtn = e.target.closest('.btn-view-detail');
    if (detBtn) void openDetailModal(detBtn.dataset.id);
  });

  // --- Step 2: Sourcing ---
  $('sourcing-role-strip').addEventListener('click', (e) => {
    const card = e.target.closest('.role-pill-card');
    if (!card) return;
    state.activeRoleId = card.dataset.roleId;
    $('src-keyword').value = '';
    renderSourcingRoleStrip();
    void loadSourcingCandidates();
  });
  $('role-preset-strip').addEventListener('click', (e) => {
    if (e.target.closest('#btn-edit-active-role')) {
      const role = state.roles.find(r => r.id === state.activeRoleId);
      switchPage('roles');
      if (role) fillRoleForm(role);
    }
  });
  $('src-mode').addEventListener('change', (e) => {
    $('src-kw-wrap').classList.toggle('hidden', e.target.value !== 'search_single');
  });
  $('btn-start-sourcing').addEventListener('click', async () => {
    if (!state.activeRoleId) { toast('请先选择岗位', 'error'); return; }
    const rawMode = $('src-mode').value;
    const mode = rawMode === 'recommend' ? 'recommend' : 'search';
    const keywordMode = rawMode === 'search_four' ? 'four_groups' : 'single';
    try {
      const { job } = await api('/api/jobs/fetch', {
        method: 'POST',
        body: JSON.stringify({
          platform: $('src-platform').value,
          roleId: state.activeRoleId,
          mode,
          keywordMode,
          keyword: $('src-keyword').value.trim(),
          limit: Number($('src-limit').value) || 20,
          enableLayer2Detail: $('src-enable-l2').checked
        })
      });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('local-file-input').addEventListener('change', (e) => { handleLocalFiles(e.target.files); e.target.value = ''; });
  const dz = $('dropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('dragover'); handleLocalFiles(e.dataTransfer.files); });

  document.querySelectorAll('#page-step2-sourcing .triage-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#page-step2-sourcing .triage-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeDecisionTab = btn.dataset.decision;
      renderSourcingList();
    });
  });
  $('check-all-current').addEventListener('change', (e) => {
    const filtered = state.sourcingCandidates.filter(c => c.decision === state.activeDecisionTab);
    for (const c of filtered) {
      if (e.target.checked) state.sourcingSelectedIds.add(c.id);
      else state.sourcingSelectedIds.delete(c.id);
    }
    renderSourcingList();
  });
  $('candidate-cards').addEventListener('click', (e) => {
    const check = e.target.closest('.cand-check');
    if (check) {
      if (check.checked) state.sourcingSelectedIds.add(check.dataset.id);
      else state.sourcingSelectedIds.delete(check.dataset.id);
      renderSourcingList();
      return;
    }
    const detailBtn = e.target.closest('.btn-view-detail');
    if (detailBtn) void openDetailModal(detailBtn.dataset.id);
  });

  $('btn-goto-step3-with-selected').addEventListener('click', async () => {
    const ids = Array.from(state.sourcingSelectedIds);
    if (ids.length === 0) return;
    $('outbound-filter-role').value = state.activeRoleId;
    switchPage('step3-outbound');
    await loadOutboundCandidates();
    for (const id of ids) state.outboundSelectedIds.add(id);
    renderOutboundList();
  });
  $('btn-batch-favorite').addEventListener('click', async () => {
    const ids = Array.from(state.sourcingSelectedIds);
    if (ids.length === 0) return;
    try {
      const { job } = await api('/api/jobs/favorite', { method: 'POST', body: JSON.stringify({ candidateIds: ids }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  const batchChangeDecision = async (decision) => {
    const ids = Array.from(state.sourcingSelectedIds);
    if (ids.length === 0) return;
    try {
      await api('/api/candidates/batch-decision', { method: 'POST', body: JSON.stringify({ ids, decision }) });
      toast(`已调整 ${ids.length} 位候选人为「${DECISION_TEXT[decision]}」`, 'ok');
      await loadSourcingCandidates();
      void refreshNavCounts();
    } catch (err) { toast(err.message, 'error'); }
  };
  $('btn-mark-recommend').addEventListener('click', () => batchChangeDecision('recommend'));
  $('btn-mark-reject').addEventListener('click', () => batchChangeDecision('reject'));
  $('btn-export-selected').addEventListener('click', () => {
    window.location.href = `/api/candidates/export.csv?ids=${encodeURIComponent(Array.from(state.sourcingSelectedIds).join(','))}`;
  });

  // --- Step 3: Outbound ---
  $('outbound-filter-role').addEventListener('change', loadOutboundCandidates);
  $('outbound-filter-source').addEventListener('change', loadOutboundCandidates);
  $('outbound-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.triage-tab');
    if (!tab) return;
    $('outbound-tabs').querySelectorAll('.triage-tab').forEach(b => b.classList.remove('active'));
    tab.classList.add('active');
    state.outboundTab = tab.dataset.outtab;
    state.outboundSelectedIds.clear();
    renderOutboundList();
  });
  $('outbound-check-all').addEventListener('change', (e) => {
    const boxes = document.querySelectorAll('.outbound-check');
    boxes.forEach(box => {
      box.checked = e.target.checked;
      if (e.target.checked) state.outboundSelectedIds.add(box.dataset.id);
      else state.outboundSelectedIds.delete(box.dataset.id);
    });
    renderOutboundList();
  });
  $('outbound-list').addEventListener('click', (e) => {
    const chk = e.target.closest('.outbound-check');
    if (chk) {
      if (chk.checked) state.outboundSelectedIds.add(chk.dataset.id);
      else state.outboundSelectedIds.delete(chk.dataset.id);
      renderOutboundList();
      return;
    }
    const det = e.target.closest('.btn-view-detail');
    if (det) void openDetailModal(det.dataset.id);
  });
  $('btn-outbound-send').addEventListener('click', () => {
    const ids = Array.from(state.outboundSelectedIds);
    if (ids.length === 0) { toast('请先勾选要发送打招呼的人选', 'error'); return; }
    $('greet-confirm-desc').textContent = `即将对选中的 ${ids.length} 人按安全频率（3.2–5.5 秒随机间隔）发送打招呼；猎聘发前自动查会话去重，BOSS 发后自动执行 D25 会话回查防静默失败。`;
    $('greet-message').value = '';
    $('greet-modal').classList.remove('hidden');
  });
  $('btn-confirm-greet').addEventListener('click', async () => {
    $('greet-modal').classList.add('hidden');
    try {
      const { job } = await api('/api/jobs/greet', {
        method: 'POST',
        body: JSON.stringify({
          candidateIds: Array.from(state.outboundSelectedIds),
          message: $('greet-message').value.trim(),
          verifyBossDelivery: true
        })
      });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('btn-outbound-favorite').addEventListener('click', async () => {
    const ids = Array.from(state.outboundSelectedIds);
    if (ids.length === 0) return;
    try {
      const { job } = await api('/api/jobs/favorite', { method: 'POST', body: JSON.stringify({ candidateIds: ids }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('btn-outbound-manual-confirm').addEventListener('click', async () => {
    const ids = Array.from(state.outboundSelectedIds);
    if (ids.length === 0) return;
    try {
      for (const id of ids) {
        await api(`/api/candidates/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ greetStatus: 'sent', greetVerified: true, greetNote: '人工在平台核实已送达' })
        });
      }
      toast(`已人工核销 ${ids.length} 人为已送达`, 'ok');
      await loadOutboundCandidates();
      void refreshNavCounts();
    } catch (err) { toast(err.message, 'error'); }
  });

  // --- Step 4: Collect ---
  $('btn-collect-refresh').addEventListener('click', loadCollectData);
  $('collect-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.triage-tab');
    if (!tab) return;
    $('collect-tabs').querySelectorAll('.triage-tab').forEach(b => b.classList.remove('active'));
    tab.classList.add('active');
    state.collectTab = tab.dataset.coltab;
    renderCollectList();
  });
  $('collect-check-all').addEventListener('change', (e) => {
    for (const c of state.collectCandidates) {
      if (e.target.checked) state.collectSelectedIds.add(c.id);
      else state.collectSelectedIds.delete(c.id);
    }
    renderCollectList();
  });
  $('btn-collect-batch').addEventListener('click', async () => {
    const ids = Array.from(state.collectSelectedIds);
    if (ids.length === 0) { toast('请先勾选待取件人选', 'error'); return; }
    try {
      const { job } = await api('/api/jobs/collect-resumes', { method: 'POST', body: JSON.stringify({ candidateIds: ids }) });
      watchJob(job);
    } catch (err) { toast(err.message, 'error'); }
  });
  $('collect-list').addEventListener('click', async (e) => {
    const chk = e.target.closest('.collect-check');
    if (chk) {
      if (chk.checked) state.collectSelectedIds.add(chk.dataset.id);
      else state.collectSelectedIds.delete(chk.dataset.id);
      renderCollectList();
      return;
    }
    const colOne = e.target.closest('.btn-collect-one');
    if (colOne) {
      try {
        const { job } = await api('/api/jobs/collect-resumes', { method: 'POST', body: JSON.stringify({ candidateIds: [colOne.dataset.id] }) });
        watchJob(job);
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const reqOne = e.target.closest('.btn-req-resume');
    if (reqOne) {
      try {
        const res = await api(`/api/candidates/${encodeURIComponent(reqOne.dataset.id)}/request-resume`, { method: 'POST' });
        toast(res.message || '已发送求简历请求', 'ok');
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const det = e.target.closest('.btn-view-detail');
    if (det) void openDetailModal(det.dataset.id);
  });
  $('collect-list').addEventListener('change', async (e) => {
    const inp = e.target.closest('.inline-attach-input');
    const file = inp?.files?.[0];
    if (!inp || !file) return;
    try { await attachSingleResumeFile(inp.dataset.id, file); } catch (err) { toast(err.message, 'error'); }
    inp.value = '';
  });
  $('collect-list').addEventListener('dragover', (e) => {
    const box = e.target.closest('.inline-drop');
    if (box) { e.preventDefault(); box.classList.add('dragover'); }
  });
  $('collect-list').addEventListener('dragleave', (e) => {
    const box = e.target.closest('.inline-drop');
    if (box) box.classList.remove('dragover');
  });
  $('collect-list').addEventListener('drop', async (e) => {
    const box = e.target.closest('.inline-drop');
    if (!box) return;
    e.preventDefault();
    box.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    try { await attachSingleResumeFile(box.dataset.dropCandId, file); } catch (err) { toast(err.message, 'error'); }
  });

  // --- Step 5: Board & Ledger ---
  $('stats-window-switch').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip-btn');
    if (!btn) return;
    $('stats-window-switch').querySelectorAll('.chip-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.statsWindow = btn.dataset.win;
    void loadStatsSummary();
  });
  $('board-roles-tbody').addEventListener('click', (e) => {
    const drill = e.target.closest('.btn-drill-role');
    if (drill) {
      $('ledger-filter-role').value = drill.dataset.roleId;
      void loadLedger();
      return;
    }
    const row = e.target.closest('.role-summary-row');
    if (!row) return;
    const rid = row.dataset.expandRole;
    if (state.expandedRoleIds.has(rid)) state.expandedRoleIds.delete(rid);
    else state.expandedRoleIds.add(rid);
    renderBoardRolesTable();
  });
  $('btn-ledger-refresh').addEventListener('click', loadLedger);
  $('btn-export-viy-ledger').addEventListener('click', () => {
    const roleId = $('ledger-filter-role').value;
    window.location.href = `/api/export/viy-ledger.csv${roleId ? `?roleId=${encodeURIComponent(roleId)}` : ''}`;
  });
  $('btn-export-ledger').addEventListener('click', () => {
    if (state.ledgerSelectedIds.size > 0) {
      window.location.href = `/api/candidates/export.csv?ids=${encodeURIComponent(Array.from(state.ledgerSelectedIds).join(','))}`;
      return;
    }
    const params = new URLSearchParams();
    if ($('ledger-filter-role').value) params.set('roleId', $('ledger-filter-role').value);
    if ($('ledger-filter-decision').value) params.set('decision', $('ledger-filter-decision').value);
    if ($('ledger-filter-source').value) params.set('source', $('ledger-filter-source').value);
    if ($('ledger-filter-greet').value) params.set('greetStatus', $('ledger-filter-greet').value);
    if ($('ledger-filter-query').value.trim()) params.set('query', $('ledger-filter-query').value.trim());
    window.location.href = `/api/candidates/export.csv?${params.toString()}`;
  });
  $('ledger-tbody').addEventListener('click', (e) => {
    const chk = e.target.closest('.ledger-check');
    if (chk) {
      if (chk.checked) state.ledgerSelectedIds.add(chk.dataset.id);
      else state.ledgerSelectedIds.delete(chk.dataset.id);
      updateLedgerExportBtn();
      return;
    }
    const det = e.target.closest('.btn-view-detail');
    if (det) void openDetailModal(det.dataset.id);
  });
  $('ledger-check-all').addEventListener('change', (e) => {
    for (const c of state.ledgerCandidates) {
      if (e.target.checked) state.ledgerSelectedIds.add(c.id);
      else state.ledgerSelectedIds.delete(c.id);
    }
    document.querySelectorAll('.ledger-check').forEach(b => { b.checked = e.target.checked; });
    updateLedgerExportBtn();
  });

  // --- Roles ---
  $('btn-new-role').addEventListener('click', () => fillRoleForm(null));
  $('roles-list').addEventListener('click', (e) => {
    const item = e.target.closest('.role-item');
    if (!item) return;
    const role = state.roles.find(r => r.id === item.dataset.roleId);
    if (role) fillRoleForm(role);
  });
  $('btn-extract-jd').addEventListener('click', async () => {
    const jdText = $('role-jd').value.trim();
    if (!jdText) { toast('请先粘贴岗位 JD 文本', 'error'); return; }
    const btn = $('btn-extract-jd');
    btn.disabled = true;
    btn.textContent = 'AI 提取中...';
    try {
      const { extracted } = await api('/api/roles/extract-jd', { method: 'POST', body: JSON.stringify({ jdText }) });
      if (extracted.name && !$('role-name').value.trim()) $('role-name').value = extracted.name;
      if (extracted.hardRules?.city) $('role-city').value = extracted.hardRules.city;
      if (extracted.hardRules?.minDegree) $('role-degree').value = extracted.hardRules.minDegree;
      if (extracted.hardRules?.salaryRange) $('role-salary').value = extracted.hardRules.salaryRange;
      if (extracted.hardRules?.minYears != null) $('role-min-years').value = extracted.hardRules.minYears;
      if (extracted.hardRules?.maxYears != null) $('role-max-years').value = extracted.hardRules.maxYears;
      if (extracted.hardRules?.maxAge != null) $('role-max-age').value = extracted.hardRules.maxAge;
      if (extracted.searchKeywords?.length) $('role-search-kw').value = extracted.searchKeywords.join(', ');
      if (extracted.mustKeywords?.length) $('role-must-kw').value = extracted.mustKeywords.join(', ');
      if (extracted.excludeNotes) $('role-exclude').value = extracted.excludeNotes;
      if (extracted.greetTemplate) $('role-greet').value = extracted.greetTemplate;
      if (extracted.roleAliases?.length) $('role-aliases').value = extracted.roleAliases.join(', ');
      if (extracted.coreSkills?.length) $('role-core-skills').value = extracted.coreSkills.join('\n');
      if (extracted.targetCompanies?.length) $('role-target-companies').value = extracted.targetCompanies.join(', ');
      if (extracted.hardRules?.degreePolicy) {
        $('role-school-tier').value = extracted.hardRules.degreePolicy.schoolTier || '不限';
        $('role-allow-nonfulltime').checked = extracted.hardRules.degreePolicy.allowNonFullTime !== false;
        $('role-allow-upgrade').checked = extracted.hardRules.degreePolicy.allowUpgradeFromCollege !== false;
      }
      if (extracted.keywordGroups) {
        $('role-kw-ability').value = (extracted.keywordGroups.ability || []).join(', ');
        $('role-kw-tools').value = (extracted.keywordGroups.tools || []).join(', ');
        $('role-kw-product').value = (extracted.keywordGroups.product || []).join(', ');
        $('role-kw-jargon').value = (extracted.keywordGroups.jargon || []).join(', ');
      }
      toast('已自动提取硬条件、命脉技能、院校政策与四类词，请核对后保存', 'ok');
    } catch (err) { toast(err.message, 'error'); } finally {
      btn.disabled = false;
      btn.textContent = 'AI 自动提取以下条件';
    }
  });
  $('role-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('role-id').value;
    const payload = {
      name: $('role-name').value.trim(),
      status: $('role-status').value,
      priority: $('role-priority').value,
      roleAliases: $('role-aliases').value,
      jdText: $('role-jd').value.trim(),
      hardRules: {
        city: $('role-city').value.trim(),
        minDegree: $('role-degree').value,
        degreePolicy: {
          schoolTier: $('role-school-tier').value,
          allowNonFullTime: $('role-allow-nonfulltime').checked,
          allowUpgradeFromCollege: $('role-allow-upgrade').checked
        },
        salaryRange: $('role-salary').value.trim(),
        minYears: $('role-min-years').value,
        maxYears: $('role-max-years').value,
        maxAge: $('role-max-age').value
      },
      coreSkills: $('role-core-skills').value,
      targetCompanies: $('role-target-companies').value,
      keywordGroups: {
        ability: $('role-kw-ability').value,
        tools: $('role-kw-tools').value,
        product: $('role-kw-product').value,
        jargon: $('role-kw-jargon').value
      },
      searchKeywords: $('role-search-kw').value,
      mustKeywords: $('role-must-kw').value,
      excludeNotes: $('role-exclude').value.trim(),
      greetTemplate: $('role-greet').value.trim()
    };
    try {
      const res = id
        ? await api(`/api/roles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/api/roles', { method: 'POST', body: JSON.stringify(payload) });
      const { roles } = await api('/api/roles');
      state.roles = roles;
      renderRoleSelectors();
      fillRoleForm(res.role);
      void refreshNavCounts();
      toast('岗位标准已保存', 'ok');
    } catch (err) { toast(err.message, 'error'); }
  });
  $('btn-delete-role').addEventListener('click', async () => {
    const id = $('role-id').value;
    if (!id || !confirm('确定删除这个岗位吗？（已有候选人历史记录仍保留在台账中）')) return;
    try {
      await api(`/api/roles/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const { roles } = await api('/api/roles');
      state.roles = roles;
      renderRoleSelectors();
      fillRoleForm(state.roles[0] || null);
      void refreshNavCounts();
      toast('岗位已删除', 'ok');
    } catch (err) { toast(err.message, 'error'); }
  });

  // --- Settings ---
  $('llm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btn-test-save-llm');
    btn.disabled = true;
    btn.textContent = '测试并保存中...';
    try {
      const res = await api('/api/settings/test-llm', {
        method: 'POST',
        body: JSON.stringify({ model: $('set-llm-model').value, apiKey: $('set-llm-key').value.trim() })
      });
      if (res.settings) { state.settings = res.settings; fillSettingsForm(); renderStatusIndicators(); }
      toast(`DeepSeek 连通成功并已保存！模型 ${res.model}（耗时 ${res.latencyMs}ms）`, 'ok');
    } catch (err) { toast(err.message, 'error'); } finally {
      btn.disabled = false;
      btn.textContent = '测试并保存';
    }
  });
  $('company-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const rules = $('set-company-rules').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    try {
      const { settings } = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          company: { name: $('set-company-name').value.trim(), intro: $('set-company-intro').value.trim(), universalRules: rules },
          safety: { maxFetchPerRun: Number($('set-max-fetch').value) || 20 }
        })
      });
      state.settings = settings;
      fillSettingsForm();
      toast('公司信息已保存', 'ok');
    } catch (err) { toast(err.message, 'error'); }
  });
  for (const slotId of ['boss-action-slot', 'liepin-action-slot']) {
    $(slotId).addEventListener('click', async (e) => {
      const btn = e.target.closest('.btn-platform-action');
      if (!btn) return;
      btn.disabled = true;
      try {
        const res = await api(`/api/platforms/${btn.dataset.platform}/${btn.dataset.action}`, { method: 'POST' });
        if (res.platformStatus) { state.platformStatus = res.platformStatus; renderStatusIndicators(); }
        if (res.message) toast(res.message, 'ok');
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    });
  }

  // --- Detail Modal ---
  $('detail-attach-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.detailCandidateId) return;
    try {
      await attachSingleResumeFile(state.detailCandidateId, file);
      await openDetailModal(state.detailCandidateId);
    } catch (err) { toast(err.message, 'error'); } finally { e.target.value = ''; }
  });
  $('btn-save-detail-note').addEventListener('click', async () => {
    if (!state.detailCandidateId) return;
    try {
      await api(`/api/candidates/${encodeURIComponent(state.detailCandidateId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ manualNote: $('detail-note').value.trim() })
      });
      $('detail-modal').classList.add('hidden');
      toast('备注已保存', 'ok');
    } catch (err) { toast(err.message, 'error'); }
  });
  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => $(btn.dataset.closeModal).classList.add('hidden'));
  });
}

async function bootstrap() {
  bindEvents();
  try {
    const data = await api('/api/bootstrap');
    state.csrfToken = data.csrfToken;
    state.dataDir = data.dataDir;
    state.settings = data.settings;
    state.roles = data.roles || [];
    state.navCounts = data.navCounts || state.navCounts;
    state.platformStatus = data.platformStatus;

    renderStatusIndicators();
    renderNavBadges();
    renderRoleSelectors();
    fillRoleForm(state.roles[0] || null);
    fillSettingsForm();
    // 默认落在「① 收件日清」
    await loadLatestInbox();
  } catch (err) {
    toast(`初始化失败：${err.message}`, 'error');
  }
}

bootstrap();
