const state = {
  csrfToken: '',
  dataDir: '',
  settings: null,
  platformStatus: {
    boss: { installed: false, state: 'checking', message: '正在自动检查...' },
    liepin: { installed: false, state: 'checking', message: '正在自动检查...' }
  },
  platformPollTimer: null,
  roles: [],
  activeRoleId: '',
  activeDecisionTab: 'recommend',
  candidates: [],
  selectedIds: new Set(),
  ledgerCandidates: [],
  ledgerSelectedIds: new Set(),
  activeJobId: null,
  eventSource: null,
  editingRoleId: '',
  detailCandidateId: ''
};

const SOURCE_TEXT = { boss: 'BOSS直聘', liepin: '猎聘', local: '本地上传' };
const DECISION_TEXT = { recommend: '推荐', maybe: '待定', reject: '不符合' };
const GREET_TEXT = { pending: '未打招呼', sent: '已打招呼', failed: '发送失败', skipped: '已跳过' };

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
  setTimeout(() => el.remove(), 3500);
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

function switchPage(pageName) {
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === `page-${pageName}`));
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.page === pageName));
  if (pageName === 'ledger') loadLedger();
  if (pageName === 'screening') loadScreeningCandidates();
}

function formatPlatformUi(info) {
  const st = info?.state || 'checking';
  if (st === 'logged_in') {
    return {
      pillText: '已登录',
      pillCls: 'ok',
      detail: info.message || '已登录，可直接拉取人选与打招呼',
      actionHtml: '<span class="pill green">✓ 已登录</span>'
    };
  }
  if (st === 'not_installed') {
    return {
      pillText: '未安装',
      pillCls: 'err',
      detail: info.message || '尚未安装本机工具',
      actionHtml: '<button type="button" class="btn primary small btn-platform-action" data-action="install">一键安装</button>'
    };
  }
  if (st === 'installing') {
    return {
      pillText: '安装中…',
      pillCls: 'info',
      detail: info.message || '正在自动安装本机工具，请稍候...',
      actionHtml: '<span class="pill info">安装中…</span>'
    };
  }
  if (st === 'need_login') {
    return {
      pillText: '未登录',
      pillCls: 'warn',
      detail: info.message || '本机工具已装好，当前未登录',
      actionHtml: '<button type="button" class="btn primary-outline small btn-platform-action" data-action="login">扫码登录</button>'
    };
  }
  if (st === 'logging_in') {
    return {
      pillText: '待确认扫码',
      pillCls: 'info',
      detail: info.message || '请在弹出的浏览器中扫码，完成后点右侧确认',
      actionHtml: '<button type="button" class="btn primary small btn-platform-action" data-action="confirm-login">我已扫完，确认登录</button>'
    };
  }
  return {
    pillText: '检测中…',
    pillCls: 'muted',
    detail: info?.message || '正在自动检查安装与登录状态...',
    actionHtml: '<span class="pill gray">检测中…</span>'
  };
}

function schedulePlatformPolling() {
  // /api/platforms/status 仅读后端内存，后端采用纯被动 /json/list 探测，绝不干扰扫码页
  const transient = new Set(['checking', 'installing', 'logging_in']);
  const bossSt = state.platformStatus?.boss?.state;
  const needPoll = transient.has(bossSt);

  if (!needPoll) {
    if (state.platformPollTimer) {
      clearTimeout(state.platformPollTimer);
      state.platformPollTimer = null;
    }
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
      // 忽略偶发网络抖动，下轮继续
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

function renderRoleSelectors() {
  const activeSel = $('active-role-select');
  const ledgerSel = $('ledger-filter-role');
  const prevActive = state.activeRoleId;

  activeSel.innerHTML = '';
  ledgerSel.innerHTML = '<option value="">全部岗位</option>';

  for (const r of state.roles) {
    const opt1 = document.createElement('option');
    opt1.value = r.id;
    opt1.textContent = `${r.name}${r.status === 'paused' ? '（暂停）' : ''}`;
    activeSel.appendChild(opt1);

    const opt2 = document.createElement('option');
    opt2.value = r.id;
    opt2.textContent = r.name;
    ledgerSel.appendChild(opt2);
  }

  if (state.roles.length === 0) {
    state.activeRoleId = '';
    $('no-role-guide').classList.remove('hidden');
    $('screening-workspace').classList.add('hidden');
  } else {
    $('no-role-guide').classList.add('hidden');
    $('screening-workspace').classList.remove('hidden');
    state.activeRoleId = state.roles.some(r => r.id === prevActive) ? prevActive : state.roles[0].id;
    activeSel.value = state.activeRoleId;
  }
}

async function loadScreeningCandidates() {
  if (!state.activeRoleId) return;
  const { candidates } = await api(`/api/candidates?roleId=${encodeURIComponent(state.activeRoleId)}`);
  state.candidates = candidates;
  state.selectedIds.clear();
  renderScreeningList();
}

function renderScreeningList() {
  const counts = { recommend: 0, maybe: 0, reject: 0 };
  for (const c of state.candidates) {
    if (counts[c.decision] !== undefined) counts[c.decision] += 1;
  }
  $('count-recommend').textContent = counts.recommend;
  $('count-maybe').textContent = counts.maybe;
  $('count-reject').textContent = counts.reject;

  const filtered = state.candidates.filter(c => c.decision === state.activeDecisionTab);
  const container = $('candidate-cards');
  $('check-all-current').checked = filtered.length > 0 && filtered.every(c => state.selectedIds.has(c.id));

  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-card">当前「${DECISION_TEXT[state.activeDecisionTab]}」分类暂无候选人。点击上方按钮拉取平台人选或拖拽本地简历开始初筛。</div>`;
    updateBatchBar();
    return;
  }

  container.innerHTML = filtered.map(c => {
    const checked = state.selectedIds.has(c.id) ? 'checked' : '';
    const stars = c.stars ? '★'.repeat(Math.max(1, Math.min(3, Number(c.stars)))) : '';
    const meta = [
      c.degree,
      c.years != null ? `${c.years}年` : '',
      c.age != null ? `${c.age}岁` : '',
      c.city,
      c.salary,
      c.currentTitle
    ].filter(Boolean).join(' · ');
    const reasonsHtml = (c.reasons || []).map(r => `<li>${escapeHtml(r)}</li>`).join('');
    const risksHtml = (c.risks || []).map(r => `<span class="risk-chip">⚠ ${escapeHtml(r)}</span>`).join('');
    const greetPill = c.greetStatus === 'sent'
      ? '<span class="pill info">已打招呼</span>'
      : c.greetStatus === 'failed'
        ? '<span class="pill red">发送失败</span>'
        : '';

    return `
      <div class="cand-card ${checked ? 'selected' : ''}" data-cand-id="${escapeHtml(c.id)}">
        <input type="checkbox" class="cand-check" data-id="${escapeHtml(c.id)}" ${checked}>
        <div>
          <div class="cand-head">
            <span class="cand-name">${escapeHtml(c.name)}</span>
            <span class="pill gray">${escapeHtml(SOURCE_TEXT[c.source] || c.source)}</span>
            <span class="stars">${stars}</span>
            ${greetPill}
          </div>
          <div class="cand-meta">${escapeHtml(meta || '基础信息待补充')}</div>
          <div class="cand-summary">${escapeHtml(c.oneLineSummary || '')}</div>
          ${reasonsHtml ? `<ul class="cand-reasons">${reasonsHtml}</ul>` : ''}
          ${risksHtml ? `<div class="cand-risks">${risksHtml}</div>` : ''}
        </div>
        <div class="cand-actions">
          <button class="btn secondary small btn-view-detail" data-id="${escapeHtml(c.id)}">查看详情</button>
        </div>
      </div>
    `;
  }).join('');

  updateBatchBar();
}

function updateBatchBar() {
  const n = state.selectedIds.size;
  $('selected-count').textContent = n;
  $('batch-bar').classList.toggle('hidden', n === 0);
}

/* --- Jobs & SSE --- */
function watchJob(job) {
  state.activeJobId = job.id;
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  renderJobBanner(job);
  const es = new EventSource(`/api/jobs/${encodeURIComponent(job.id)}/events`);
  state.eventSource = es;
  es.onmessage = (ev) => {
    const snap = JSON.parse(ev.data);
    renderJobBanner(snap);
    if (snap.status !== 'running') {
      es.close();
      state.eventSource = null;
      loadScreeningCandidates();
      if (snap.status === 'risk_paused') {
        toast('触发平台安全保护，任务已自动暂停，请检查浏览器窗口', 'error');
      } else if (snap.status === 'completed') {
        toast(snap.message || '任务已完成', 'ok');
      }
    }
  };
  es.onerror = () => {
    es.close();
    state.eventSource = null;
  };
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

/* --- File Upload --- */
async function handleLocalFiles(fileList) {
  if (!state.activeRoleId) {
    toast('请先新建并选择一个岗位', 'error');
    return;
  }
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const payloadFiles = [];
  for (const file of files) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    payloadFiles.push({ name: file.name, contentBase64: btoa(binary) });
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

/* --- Roles Page --- */
function renderRolesList() {
  const listEl = $('roles-list');
  if (state.roles.length === 0) {
    listEl.innerHTML = '<div class="muted-text" style="padding:12px;">暂无岗位，请在右侧填写后保存。</div>';
    return;
  }
  listEl.innerHTML = state.roles.map(r => `
    <div class="role-item ${r.id === state.editingRoleId ? 'active' : ''}" data-role-id="${escapeHtml(r.id)}">
      <div class="role-item-title">
        <span>${escapeHtml(r.name)}</span>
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
  $('role-search-kw').value = (role?.searchKeywords || []).join(', ');
  $('role-must-kw').value = (role?.mustKeywords || []).join(', ');
  $('role-exclude').value = role?.excludeNotes || '';
  $('role-greet').value = role?.greetTemplate || '您好{姓名}，看到您的履历与我们在招的{岗位}方向比较匹配，方便发一份简历进一步沟通吗？';
  renderRolesList();
}

/* --- Ledger Page --- */
function updateLedgerExportBtn() {
  const n = state.ledgerSelectedIds.size;
  $('btn-export-ledger').textContent = n > 0 ? `导出选中 ${n} 条 Excel (CSV)` : '一键导出 Excel (CSV)';
  const allChecked = state.ledgerCandidates.length > 0 && state.ledgerCandidates.every(c => state.ledgerSelectedIds.has(c.id));
  const allBox = $('ledger-check-all');
  if (allBox) allBox.checked = allChecked;
}

async function loadLedger() {
  const params = new URLSearchParams();
  if ($('ledger-filter-role').value) params.set('roleId', $('ledger-filter-role').value);
  if ($('ledger-filter-decision').value) params.set('decision', $('ledger-filter-decision').value);
  if ($('ledger-filter-source').value) params.set('source', $('ledger-filter-source').value);
  if ($('ledger-filter-greet').value) params.set('greetStatus', $('ledger-filter-greet').value);
  if ($('ledger-filter-query').value.trim()) params.set('query', $('ledger-filter-query').value.trim());

  const { candidates } = await api(`/api/candidates?${params.toString()}`);
  state.ledgerCandidates = candidates;
  const visibleIds = new Set(candidates.map(c => c.id));
  for (const id of Array.from(state.ledgerSelectedIds)) {
    if (!visibleIds.has(id)) state.ledgerSelectedIds.delete(id);
  }
  const tbody = $('ledger-tbody');
  if (candidates.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;color:#64748b;padding:24px;">暂无匹配的候选人记录</td></tr>';
    updateLedgerExportBtn();
    return;
  }
  tbody.innerHTML = candidates.map(c => {
    const checked = state.ledgerSelectedIds.has(c.id) ? 'checked' : '';
    const info = [c.degree, c.years != null ? `${c.years}年` : '', c.age != null ? `${c.age}岁` : '', c.city].filter(Boolean).join(' / ');
    const pillCls = c.decision === 'recommend' ? 'green' : c.decision === 'maybe' ? 'amber' : 'gray';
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
        <td><button class="btn secondary small btn-view-detail" data-id="${escapeHtml(c.id)}">详情</button></td>
      </tr>
    `;
  }).join('');
  updateLedgerExportBtn();
}

/* --- Settings Page --- */
function fillSettingsForm() {
  const s = state.settings;
  if (!s) return;
  $('settings-data-dir').textContent = state.dataDir;
  $('set-company-name').value = s.company?.name || '';
  $('set-company-intro').value = s.company?.intro || '';
  $('set-company-rules').value = (s.company?.universalRules || []).join('\n');
  $('set-llm-key').value = '';
  $('set-key-hint').textContent = s.llm?.hasApiKey ? `（已保存：${s.llm.apiKeyMasked}）` : '（尚未配置）';
  $('set-llm-model').value = ['deepseek-flash', 'deepseek-v4-pro'].includes(s.llm?.model)
    ? s.llm.model
    : 'deepseek-flash';
  $('set-max-fetch').value = s.safety?.maxFetchPerRun || 20;
}

/* --- Detail Modal --- */
async function openDetailModal(candidateId) {
  let cand = state.candidates.find(c => c.id === candidateId);
  if (!cand) {
    const { candidates } = await api('/api/candidates');
    cand = candidates.find(c => c.id === candidateId);
  }
  if (!cand) return;
  state.detailCandidateId = cand.id;
  $('detail-title').textContent = `${cand.name} · ${cand.roleName}（${DECISION_TEXT[cand.decision] || cand.decision}）`;
  $('detail-note').value = cand.manualNote || '';
  $('detail-body').innerHTML = `
    <p><strong>一句话结论：</strong>${escapeHtml(cand.oneLineSummary || '—')}</p>
    <p><strong>评估理由：</strong>${escapeHtml((cand.reasons || []).join('；') || '—')}</p>
    <p><strong>风险提示：</strong>${escapeHtml((cand.risks || []).join('；') || '无')}</p>
    <p><strong>打招呼状态：</strong>${escapeHtml(GREET_TEXT[cand.greetStatus] || cand.greetStatus)} ${cand.greetNote ? `（${escapeHtml(cand.greetNote)}）` : ''}</p>
    <div style="margin-top:8px;font-weight:600;">简历/列表原文：</div>
    <div class="detail-raw">${escapeHtml(cand.rawText || '暂无正文')}</div>
  `;
  $('detail-modal').classList.remove('hidden');
}

/* --- Event Bindings --- */
function bindEvents() {
  $('main-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (btn) switchPage(btn.dataset.page);
  });

  $('btn-goto-roles').addEventListener('click', () => {
    switchPage('roles');
    fillRoleForm(null);
  });

  $('active-role-select').addEventListener('change', (e) => {
    state.activeRoleId = e.target.value;
    loadScreeningCandidates();
  });

  document.querySelectorAll('.triage-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.triage-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeDecisionTab = btn.dataset.decision;
      renderScreeningList();
    });
  });

  $('check-all-current').addEventListener('change', (e) => {
    const filtered = state.candidates.filter(c => c.decision === state.activeDecisionTab);
    for (const c of filtered) {
      if (e.target.checked) state.selectedIds.add(c.id);
      else state.selectedIds.delete(c.id);
    }
    renderScreeningList();
  });

  $('candidate-cards').addEventListener('click', (e) => {
    const check = e.target.closest('.cand-check');
    if (check) {
      const id = check.dataset.id;
      if (check.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      renderScreeningList();
      return;
    }
    const detailBtn = e.target.closest('.btn-view-detail');
    if (detailBtn) openDetailModal(detailBtn.dataset.id);
  });

  $('ledger-tbody').addEventListener('click', (e) => {
    const check = e.target.closest('.ledger-check');
    if (check) {
      if (check.checked) state.ledgerSelectedIds.add(check.dataset.id);
      else state.ledgerSelectedIds.delete(check.dataset.id);
      updateLedgerExportBtn();
      return;
    }
    const detailBtn = e.target.closest('.btn-view-detail');
    if (detailBtn) openDetailModal(detailBtn.dataset.id);
  });

  $('ledger-check-all').addEventListener('change', (e) => {
    for (const c of state.ledgerCandidates) {
      if (e.target.checked) state.ledgerSelectedIds.add(c.id);
      else state.ledgerSelectedIds.delete(c.id);
    }
    document.querySelectorAll('.ledger-check').forEach(box => { box.checked = e.target.checked; });
    updateLedgerExportBtn();
  });

  // Upload & Dropzone
  $('local-file-input').addEventListener('change', (e) => {
    handleLocalFiles(e.target.files);
    e.target.value = '';
  });
  const dz = $('dropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    handleLocalFiles(e.dataTransfer.files);
  });

  // Fetch Platform Modal
  const openFetchModal = (platform) => {
    const role = state.roles.find(r => r.id === state.activeRoleId);
    $('fetch-platform').value = platform;
    $('fetch-modal-title').textContent = platform === 'boss' ? '拉取 BOSS 直聘人选' : '拉取猎聘人选';
    $('fetch-keyword').value = (role?.searchKeywords || [])[0] || role?.name || '';
    $('fetch-limit').value = state.settings?.safety?.maxFetchPerRun || 20;
    $('fetch-mode').value = 'recommend';
    $('fetch-keyword-field').classList.add('hidden');
    $('fetch-modal').classList.remove('hidden');
  };
  $('btn-open-boss-modal').addEventListener('click', () => openFetchModal('boss'));
  $('btn-open-liepin-modal').addEventListener('click', () => openFetchModal('liepin'));
  $('fetch-mode').addEventListener('change', (e) => {
    $('fetch-keyword-field').classList.toggle('hidden', e.target.value !== 'search');
  });

  $('fetch-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('fetch-modal').classList.add('hidden');
    try {
      const { job } = await api('/api/jobs/fetch', {
        method: 'POST',
        body: JSON.stringify({
          platform: $('fetch-platform').value,
          roleId: state.activeRoleId,
          mode: $('fetch-mode').value,
          keyword: $('fetch-keyword').value.trim(),
          limit: Number($('fetch-limit').value) || 20
        })
      });
      watchJob(job);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('btn-cancel-job').addEventListener('click', async () => {
    if (!state.activeJobId) return;
    try {
      await api(`/api/jobs/${encodeURIComponent(state.activeJobId)}/cancel`, { method: 'POST' });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Batch Actions
  const batchChangeDecision = async (decision) => {
    const ids = Array.from(state.selectedIds);
    if (ids.length === 0) return;
    try {
      await api('/api/candidates/batch-decision', {
        method: 'POST',
        body: JSON.stringify({ ids, decision })
      });
      toast(`已将 ${ids.length} 位候选人调整为「${DECISION_TEXT[decision]}」`, 'ok');
      await loadScreeningCandidates();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('btn-mark-recommend').addEventListener('click', () => batchChangeDecision('recommend'));
  $('btn-mark-maybe').addEventListener('click', () => batchChangeDecision('maybe'));
  $('btn-mark-reject').addEventListener('click', () => batchChangeDecision('reject'));

  $('btn-export-selected').addEventListener('click', () => {
    const ids = Array.from(state.selectedIds).join(',');
    window.location.href = `/api/candidates/export.csv?ids=${encodeURIComponent(ids)}`;
  });

  $('btn-batch-greet').addEventListener('click', () => {
    const ids = Array.from(state.selectedIds);
    const role = state.roles.find(r => r.id === state.activeRoleId);
    $('greet-confirm-desc').textContent = `即将对选中的 ${ids.length} 位候选人按安全频率（随机间隔 3-5 秒）逐一打招呼；已打过招呼或本地上传简历将自动跳过。`;
    $('greet-message').value = role?.greetTemplate || '';
    $('greet-modal').classList.remove('hidden');
  });

  $('btn-confirm-greet').addEventListener('click', async () => {
    $('greet-modal').classList.add('hidden');
    try {
      const { job } = await api('/api/jobs/greet', {
        method: 'POST',
        body: JSON.stringify({
          candidateIds: Array.from(state.selectedIds),
          message: $('greet-message').value.trim()
        })
      });
      watchJob(job);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Roles Page Events
  $('btn-new-role').addEventListener('click', () => fillRoleForm(null));
  $('roles-list').addEventListener('click', (e) => {
    const item = e.target.closest('.role-item');
    if (!item) return;
    const role = state.roles.find(r => r.id === item.dataset.roleId);
    if (role) fillRoleForm(role);
  });

  $('btn-extract-jd').addEventListener('click', async () => {
    const jdText = $('role-jd').value.trim();
    if (!jdText) {
      toast('请先在上方粘贴岗位 JD 文本', 'error');
      return;
    }
    const btn = $('btn-extract-jd');
    btn.disabled = true;
    btn.textContent = 'AI 提取中...';
    try {
      const { extracted } = await api('/api/roles/extract-jd', {
        method: 'POST',
        body: JSON.stringify({ jdText })
      });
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
      toast('已自动提取硬条件与搜索词，请核对后保存', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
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
      jdText: $('role-jd').value.trim(),
      hardRules: {
        city: $('role-city').value.trim(),
        minDegree: $('role-degree').value,
        salaryRange: $('role-salary').value.trim(),
        minYears: $('role-min-years').value,
        maxYears: $('role-max-years').value,
        maxAge: $('role-max-age').value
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
      toast('岗位标准已保存', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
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
      toast('岗位已删除', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Ledger Events
  $('btn-ledger-refresh').addEventListener('click', loadLedger);
  $('btn-export-ledger').addEventListener('click', () => {
    if (state.ledgerSelectedIds.size > 0) {
      const ids = Array.from(state.ledgerSelectedIds).join(',');
      window.location.href = `/api/candidates/export.csv?ids=${encodeURIComponent(ids)}`;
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

  // Settings Events: DeepSeek 单按钮测试并保存
  $('llm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btn-test-save-llm');
    btn.disabled = true;
    btn.textContent = '测试并保存中...';
    try {
      const res = await api('/api/settings/test-llm', {
        method: 'POST',
        body: JSON.stringify({
          model: $('set-llm-model').value,
          apiKey: $('set-llm-key').value.trim()
        })
      });
      if (res.settings) {
        state.settings = res.settings;
        fillSettingsForm();
        renderStatusIndicators();
      }
      toast(`DeepSeek 连通成功并已保存！模型 ${res.model}（耗时 ${res.latencyMs}ms）`, 'ok');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '测试并保存';
    }
  });

  // Settings Events: 公司通用底线保存
  $('company-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const rules = $('set-company-rules').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    try {
      const { settings } = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          company: {
            name: $('set-company-name').value.trim(),
            intro: $('set-company-intro').value.trim(),
            universalRules: rules
          },
          safety: {
            maxFetchPerRun: Number($('set-max-fetch').value) || 20
          }
        })
      });
      state.settings = settings;
      fillSettingsForm();
      toast('公司信息已保存', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Settings Events: 平台单按钮状态机操作委托（一键安装 / 扫码登录）
  for (const slotId of ['boss-action-slot', 'liepin-action-slot']) {
    $(slotId).addEventListener('click', async (e) => {
      const btn = e.target.closest('.btn-platform-action');
      if (!btn) return;
      const platform = btn.dataset.platform;
      const action = btn.dataset.action;
      btn.disabled = true;
      try {
        const res = await api(`/api/platforms/${platform}/${action}`, { method: 'POST' });
        if (res.platformStatus) {
          state.platformStatus = res.platformStatus;
          renderStatusIndicators();
        }
        if (res.message) toast(res.message, 'ok');
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
      }
    });
  }

  // Detail note save & Close modals
  $('btn-save-detail-note').addEventListener('click', async () => {
    if (!state.detailCandidateId) return;
    try {
      await api(`/api/candidates/${encodeURIComponent(state.detailCandidateId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ manualNote: $('detail-note').value.trim() })
      });
      $('detail-modal').classList.add('hidden');
      toast('备注已保存', 'ok');
      await loadScreeningCandidates();
    } catch (err) {
      toast(err.message, 'error');
    }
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
    state.platformStatus = data.platformStatus;

    renderStatusIndicators();
    renderRoleSelectors();
    fillRoleForm(state.roles[0] || null);
    fillSettingsForm();
    if (state.activeRoleId) await loadScreeningCandidates();
  } catch (err) {
    toast(`初始化失败：${err.message}`, 'error');
  }
}

bootstrap();
