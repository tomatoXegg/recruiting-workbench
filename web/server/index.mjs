import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { WorkbenchStore } from './store.mjs';
import { JobRunner } from './job-runner.mjs';
import { extractRoleFromJd, testLlmConnection } from './engine/llm-screener.mjs';
import { checkBossCli, installBossCli, launchBossLogin, probeBossBrowserState, verifyBossLogin } from './connectors/boss.mjs';
import { checkLiepinCli, installLiepinCli, launchLiepinLogin, probeLiepinBrowserState, startLiepinInteractiveLogin, verifyLiepinLogin } from './connectors/liepin.mjs';
import { exportCandidatesToCsv } from './exporter.mjs';
import { archiveResumeBuffer, exportViyNineColumnCsv } from './engine/asset-archiver.mjs';
import { buildRoleFacets, previewBatchJdFiles } from './parsers/jd-batch-importer.mjs';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
const ALLOWED_DEEPSEEK_MODELS = new Set(['deepseek-flash', 'deepseek-v4-pro']);

const STATIC_ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'"
};

function maskSettings(settings) {
  const clone = structuredClone(settings);
  const key = clone.llm?.apiKey || '';
  clone.llm.baseUrl = DEEPSEEK_BASE_URL;
  if (!ALLOWED_DEEPSEEK_MODELS.has(clone.llm.model)) {
    clone.llm.model = 'deepseek-flash';
  }
  clone.llm.hasApiKey = Boolean(key);
  clone.llm.apiKeyMasked = key
    ? (key.length > 8 ? `${key.slice(0, 4)}****${key.slice(-4)}` : '****')
    : '';
  clone.llm.apiKey = '';
  return clone;
}

async function readJsonBody(request, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('请求体超过大小限制（最大 25MB）'), { status: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求正文不是合法 JSON'), { status: 400 });
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function checkCsrf(req, expectedToken) {
  const provided = String(req.headers['x-csrf-token'] || '');
  if (!provided || provided.length !== expectedToken.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expectedToken));
}

/**
 * 招聘平台自动巡检与单按钮状态机
 * 状态流转：checking -> not_installed | need_login | logged_in
 *           not_installed -> installing -> checking
 *           need_login -> logging_in --(自动轮询)--> logged_in | need_login
 */
class PlatformMonitor {
  constructor(ops = {}) {
    const customLiepin = Boolean(ops.liepin && ops.liepin.launchLogin && !ops.liepin.startInteractiveLogin);
    this.ops = {
      boss: {
        checkInstalled: checkBossCli,
        install: installBossCli,
        launchLogin: launchBossLogin,
        verifyLogin: verifyBossLogin,
        probePassive: probeBossBrowserState,
        ...(ops.boss || {})
      },
      liepin: {
        checkInstalled: checkLiepinCli,
        install: installLiepinCli,
        launchLogin: launchLiepinLogin,
        verifyLogin: verifyLiepinLogin,
        probePassive: probeLiepinBrowserState,
        startInteractiveLogin: customLiepin ? null : startLiepinInteractiveLogin,
        ...(ops.liepin || {})
      }
    };
    this.pollIntervalMs = ops.pollIntervalMs ?? 2000;
    this.loginTimeoutMs = ops.loginTimeoutMs ?? 180000;
    this.disposed = false;
    this.timers = new Map();
    this.activeChildren = new Map();
    this.state = {
      boss: { installed: false, state: 'checking', message: '正在自动检查安装与登录状态...' },
      liepin: { installed: false, state: 'checking', message: '正在自动检查安装与登录状态...' }
    };
  }

  getStatus() {
    return {
      boss: { ...this.state.boss },
      liepin: { ...this.state.liepin }
    };
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const child of this.activeChildren.values()) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.activeChildren.clear();
  }

  _clearTimer(platform) {
    const t = this.timers.get(platform);
    if (t) {
      clearTimeout(t);
      this.timers.delete(platform);
    }
  }

  markNeedLogin(platform, reason = '登录态已过期，请重新扫码登录') {
    if (!this.state[platform]) return;
    this._clearTimer(platform);
    this.state[platform] = {
      installed: true,
      state: 'need_login',
      message: reason
    };
  }

  async checkOne(platform) {
    if (this.disposed) return this.state[platform];
    const op = this.ops[platform];
    this._clearTimer(platform);
    this.state[platform] = {
      installed: this.state[platform].installed,
      state: 'checking',
      message: '正在自动检查安装与登录状态...'
    };

    try {
      const inst = await op.checkInstalled();
      if (this.disposed) return this.state[platform];
      if (!inst.installed) {
        this.state[platform] = {
          installed: false,
          state: 'not_installed',
          message: '尚未安装本机工具，点击右侧「一键安装」即可自动配置'
        };
        return this.state[platform];
      }

      const verify = await op.verifyLogin();
      if (this.disposed) return this.state[platform];
      if (verify.loggedIn) {
        this.state[platform] = {
          installed: true,
          state: 'logged_in',
          message: '已登录，可直接拉取人选与打招呼'
        };
      } else {
        this.state[platform] = {
          installed: true,
          state: 'need_login',
          message: '本机工具已装好，当前未登录，点击右侧「扫码登录」即可'
        };
      }
    } catch (err) {
      if (this.disposed) return this.state[platform];
      this.state[platform] = {
        installed: this.state[platform].installed,
        state: this.state[platform].installed ? 'need_login' : 'not_installed',
        message: `检查未完成：${err?.message || '请稍后重试'}`
      };
    }
    return this.state[platform];
  }

  startInitialChecks() {
    // 后台并发自动巡检 BOSS 直聘 + 猎聘
    void this.checkOne('boss');
    void this.checkOne('liepin');
  }

  startInstall(platform) {
    const op = this.ops[platform];
    if (!op) throw Object.assign(new Error('未知平台'), { status: 400 });
    if (this.state[platform].state === 'installing') {
      return { started: true, status: this.getStatus() };
    }
    this._clearTimer(platform);
    this.state[platform] = {
      installed: false,
      state: 'installing',
      message: '正在自动安装本机工具，预计需要 30–60 秒...'
    };

    (async () => {
      try {
        await op.install();
        await this.checkOne(platform);
      } catch (err) {
        if (!this.disposed) {
          this.state[platform] = {
            installed: false,
            state: 'not_installed',
            message: `自动安装失败：${(err?.message || '请检查网络后重试').slice(0, 120)}`
          };
        }
      }
    })();

    return { started: true, status: this.getStatus() };
  }

  async startLogin(platform) {
    const op = this.ops[platform];
    if (!op) throw Object.assign(new Error('未知平台'), { status: 400 });
    this._clearTimer(platform);

    if (platform === 'liepin' && typeof op.startInteractiveLogin === 'function') {
      const prevChild = this.activeChildren.get('liepin');
      if (prevChild) {
        try { prevChild.kill(); } catch { /* ignore */ }
        this.activeChildren.delete('liepin');
      }
      this.state.liepin = {
        installed: true,
        state: 'logging_in',
        message: '已打开猎聘登录浏览器，扫码成功后系统将自动识别...'
      };
      const res = op.startInteractiveLogin({
        onResult: ({ loggedIn, message }) => {
          this.activeChildren.delete('liepin');
          if (this.disposed) return;
          this.state.liepin = {
            installed: true,
            state: loggedIn ? 'logged_in' : 'need_login',
            message: message || (loggedIn ? '已登录，可直接拉取人选与打招呼' : '猎聘登录未完成，请重试')
          };
        }
      });
      if (res?.child) this.activeChildren.set('liepin', res.child);
      return { started: true, message: res?.message || '已打开猎聘登录浏览器', platformStatus: this.getStatus() };
    }

    const launchRes = await op.launchLogin();
    if (launchRes?.alreadyLoggedIn) {
      this.state[platform] = {
        installed: true,
        state: 'logged_in',
        message: '已登录，可直接拉取人选与打招呼'
      };
      return { ...launchRes, platformStatus: this.getStatus() };
    }

    this.state[platform] = {
      installed: true,
      state: 'logging_in',
      message: '已打开登录浏览器，请从容扫码，成功后系统将自动识别（也可点右侧确认）'
    };

    // 仅使用纯被动 CDP /json/list 探测（严禁调用 CLI，绝不刷新或干扰扫码页）
    if (typeof op.probePassive === 'function') {
      const deadline = Date.now() + this.loginTimeoutMs;
      const pollPassive = async () => {
        if (this.disposed || this.state[platform].state !== 'logging_in') return;
        try {
          const probe = await op.probePassive();
          if (this.disposed || this.state[platform].state !== 'logging_in') return;
          if (probe?.status === 'logged_in') {
            this.state[platform] = {
              installed: true,
              state: 'logged_in',
              message: '已登录，可直接拉取人选与打招呼'
            };
            return;
          }
        } catch {
          // 忽略偶发探测失败，继续等待扫码
        }
        if (Date.now() >= deadline) {
          this.state[platform] = {
            installed: true,
            state: 'need_login',
            message: '扫码超时未检测到登录完成，可重新点击「扫码登录」'
          };
          return;
        }
        const timer = setTimeout(pollPassive, this.pollIntervalMs);
        this.timers.set(platform, timer);
      };
      const firstTimer = setTimeout(pollPassive, this.pollIntervalMs);
      this.timers.set(platform, firstTimer);
    }

    return { ...launchRes, platformStatus: this.getStatus() };
  }

  async confirmLogin(platform) {
    const op = this.ops[platform];
    if (!op) throw Object.assign(new Error('未知平台'), { status: 400 });
    await this.checkOne(platform);
    return { platformStatus: this.getStatus() };
  }
}

export async function createWorkbenchServer({
  dataDir,
  connectors,
  evaluateLlm,
  sleepFn,
  platformOps,
  testLlmFn = testLlmConnection
} = {}) {
  const store = new WorkbenchStore(dataDir);
  await store.init();
  const jobRunner = new JobRunner({ store, connectors, evaluateLlm, sleepFn });
  const csrfToken = randomBytes(24).toString('hex');
  const monitor = new PlatformMonitor(platformOps);
  monitor.startInitialChecks();

  const server = http.createServer(async (req, res) => {
    try {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 4318;
      const hostHeader = String(req.headers.host || '');
      const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1', 'localhost']);
      if (hostHeader && !allowedHosts.has(hostHeader)) {
        sendJson(res, 403, { error: '仅允许本机访问招聘初筛工作台' });
        return;
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // 静态前端资源
      if ((method === 'GET' || method === 'HEAD') && STATIC_ASSETS.has(pathname)) {
        const [fileName, contentType] = STATIC_ASSETS.get(pathname);
        const content = await readFile(path.join(publicDir, fileName));
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': contentType });
        res.end(method === 'HEAD' ? undefined : content);
        return;
      }

      // 写操作统一校验 CSRF Token
      if (pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(method)) {
        if (!checkCsrf(req, csrfToken)) {
          sendJson(res, 403, { error: '安全令牌无效，请刷新页面后重试' });
          return;
        }
      }

      // --- Bootstrap ---
      if (method === 'GET' && pathname === '/api/bootstrap') {
        const [settings, roleQuery, navCounts] = await Promise.all([
          store.getSettings(),
          store.queryRoles({}),
          store.computeNavCounts()
        ]);
        sendJson(res, 200, {
          csrfToken,
          dataDir: store.dataDir,
          settings: maskSettings(settings),
          roles: roleQuery.roles,
          roleFacets: roleQuery.facets,
          navCounts,
          platformStatus: monitor.getStatus(),
          jobs: jobRunner.listJobs()
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/nav-counts') {
        const navCounts = await store.computeNavCounts();
        sendJson(res, 200, { navCounts });
        return;
      }

      if (method === 'GET' && pathname === '/api/index-queue') {
        const queue = await store.rebuildIndexQueue();
        sendJson(res, 200, { queue });
        return;
      }

      // --- Settings ---
      if (method === 'GET' && pathname === '/api/settings') {
        const settings = await store.getSettings();
        sendJson(res, 200, { settings: maskSettings(settings) });
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const current = await store.getSettings();
        const llmPatch = body.llm ? { ...body.llm } : null;
        if (llmPatch) {
          llmPatch.baseUrl = DEEPSEEK_BASE_URL;
          llmPatch.model = ALLOWED_DEEPSEEK_MODELS.has(llmPatch.model) ? llmPatch.model : 'deepseek-flash';
          if (!llmPatch.apiKey && !body.clearApiKey) {
            llmPatch.apiKey = current.llm.apiKey;
          }
        }
        const saved = await store.saveSettings({
          company: body.company,
          llm: llmPatch || current.llm,
          safety: body.safety
        });
        sendJson(res, 200, { settings: maskSettings(saved) });
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/test-llm') {
        const body = await readJsonBody(req);
        const current = await store.getSettings();
        const requestedModel = String(body.model || current.llm.model || 'deepseek-flash').trim();
        if (!ALLOWED_DEEPSEEK_MODELS.has(requestedModel)) {
          sendJson(res, 400, { error: '仅支持 DeepSeek V4.1 Flash（deepseek-flash）或 DeepSeek V4 Pro（deepseek-v4-pro）' });
          return;
        }
        const cfg = {
          providerPreset: 'deepseek',
          baseUrl: DEEPSEEK_BASE_URL,
          apiKey: String(body.apiKey || current.llm.apiKey || '').trim(),
          model: requestedModel,
          temperature: current.llm.temperature
        };
        const result = await testLlmFn(cfg);
        const saved = await store.saveSettings({ llm: cfg });
        sendJson(res, 200, { ...result, settings: maskSettings(saved) });
        return;
      }

      // --- Platforms ---
      if (method === 'GET' && pathname === '/api/platforms/status') {
        sendJson(res, 200, { platformStatus: monitor.getStatus() });
        return;
      }

      const platformActionMatch = pathname.match(/^\/api\/platforms\/(boss|liepin)\/(install|login|confirm-login)$/);
      if (platformActionMatch && method === 'POST') {
        const [, platform, action] = platformActionMatch;
        if (action === 'install') {
          const result = monitor.startInstall(platform);
          sendJson(res, 202, { ...result, platformStatus: monitor.getStatus() });
          return;
        }
        if (action === 'confirm-login') {
          const result = await monitor.confirmLogin(platform);
          const st = result.platformStatus[platform];
          sendJson(res, 200, {
            ...result,
            loggedIn: st.state === 'logged_in',
            message: st.state === 'logged_in' ? '登录确认成功！' : '尚未检测到登录完成，请确认扫码后再试'
          });
          return;
        }
        const result = await monitor.startLogin(platform);
        sendJson(res, 200, result);
        return;
      }

      // --- Roles ---
      if (method === 'GET' && pathname === '/api/roles') {
        const result = await store.queryRoles({
          q: url.searchParams.get('q') || url.searchParams.get('query') || '',
          status: url.searchParams.get('status') || '',
          priority: url.searchParams.get('priority') || '',
          city: url.searchParams.get('city') || '',
          tag: url.searchParams.get('tag') || url.searchParams.get('skill') || '',
          salaryBand: url.searchParams.get('salaryBand') || '',
          minSalaryK: url.searchParams.get('minSalaryK') || '',
          maxSalaryK: url.searchParams.get('maxSalaryK') || '',
          sort: url.searchParams.get('sort') || ''
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/roles') {
        const body = await readJsonBody(req);
        const role = await store.createRole(body);
        sendJson(res, 201, { role });
        return;
      }

      if (method === 'POST' && pathname === '/api/roles/extract-jd') {
        const body = await readJsonBody(req);
        const settings = await store.getSettings();
        const extracted = await extractRoleFromJd(settings.llm, body.jdText);
        sendJson(res, 200, { extracted });
        return;
      }

      if (method === 'POST' && pathname === '/api/roles/batch-import/preview') {
        const body = await readJsonBody(req, 35 * 1024 * 1024);
        const existingRoles = await store.listRoles();
        const preview = previewBatchJdFiles({
          files: Array.isArray(body.files) ? body.files : [],
          existingRoles
        });
        sendJson(res, 200, preview);
        return;
      }

      if (method === 'POST' && pathname === '/api/roles/batch-import/commit') {
        const body = await readJsonBody(req, 35 * 1024 * 1024);
        const committed = await store.batchImportRoles(
          Array.isArray(body.items) ? body.items : [],
          { defaultConflictPolicy: body.conflictPolicy || 'skip' }
        );
        const navCounts = await store.computeNavCounts();
        sendJson(res, 200, {
          ...committed,
          facets: buildRoleFacets(committed.roles),
          navCounts
        });
        return;
      }

      const roleMatch = pathname.match(/^\/api\/roles\/([^/]+)$/);
      if (roleMatch) {
        const roleId = decodeURIComponent(roleMatch[1]);
        if (method === 'GET') {
          const role = await store.getRole(roleId);
          if (!role) {
            sendJson(res, 404, { error: '未找到指定岗位' });
            return;
          }
          const candidates = await store.listCandidates({ roleId });
          sendJson(res, 200, {
            role,
            candidateStats: {
              total: candidates.length,
              recommend: candidates.filter(c => c.decision === 'recommend').length,
              maybe: candidates.filter(c => c.decision === 'maybe').length,
              reject: candidates.filter(c => c.decision === 'reject').length
            }
          });
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const role = await store.updateRole(roleId, body);
          sendJson(res, 200, { role });
          return;
        }
        if (method === 'DELETE') {
          const result = await store.deleteRole(roleId);
          sendJson(res, 200, result);
          return;
        }
      }

      // --- Candidates ---
      if (method === 'GET' && pathname === '/api/candidates') {
        const filter = {
          roleId: url.searchParams.get('roleId') || '',
          decision: url.searchParams.get('decision') || '',
          source: url.searchParams.get('source') || '',
          greetStatus: url.searchParams.get('greetStatus') || '',
          assetStatus: url.searchParams.get('assetStatus') || '',
          query: url.searchParams.get('query') || ''
        };
        const candidates = await store.listCandidates(filter);
        sendJson(res, 200, { candidates });
        return;
      }

      if (method === 'GET' && pathname === '/api/stats/summary') {
        const window = url.searchParams.get('window') || 'today';
        const roleId = url.searchParams.get('roleId') || '';
        const summary = await store.computeStatsSummary({ window, roleId });
        sendJson(res, 200, summary);
        return;
      }

      if (method === 'GET' && pathname === '/api/inbox/latest') {
        const runs = await store.listInboxRuns(10);
        sendJson(res, 200, { latest: runs[0] || null, runs });
        return;
      }

      if (method === 'GET' && pathname === '/api/export/viy-ledger.csv') {
        const roleId = url.searchParams.get('roleId') || '';
        const candidates = await store.listCandidates(roleId ? { roleId } : {});
        const csv = exportViyNineColumnCsv(candidates);
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="dedup-ledger-${stamp}.csv"`
        });
        res.end(csv);
        return;
      }

      if (method === 'GET' && pathname === '/api/candidates/export.csv') {
        const idsParam = url.searchParams.get('ids') || '';
        const filter = {
          roleId: url.searchParams.get('roleId') || '',
          decision: url.searchParams.get('decision') || '',
          source: url.searchParams.get('source') || '',
          greetStatus: url.searchParams.get('greetStatus') || '',
          query: url.searchParams.get('query') || ''
        };
        let candidates = await store.listCandidates(filter);
        if (idsParam) {
          const idSet = new Set(idsParam.split(',').map(s => s.trim()).filter(Boolean));
          candidates = candidates.filter(c => idSet.has(c.id));
        }
        const csv = exportCandidatesToCsv(candidates);
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="candidates-${stamp}.csv"`
        });
        res.end(csv);
        return;
      }

      if (method === 'POST' && pathname === '/api/candidates/batch-decision') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        const decision = body.decision;
        if (!['recommend', 'maybe', 'reject'].includes(decision)) {
          sendJson(res, 400, { error: '无效的筛选结论值' });
          return;
        }
        const updated = [];
        for (const id of ids) {
          updated.push(await store.updateCandidate(id, { decision }));
        }
        sendJson(res, 200, { updatedCount: updated.length });
        return;
      }

      const candAttachMatch = pathname.match(/^\/api\/candidates\/([^/]+)\/attach-resume$/);
      if (candAttachMatch && method === 'POST') {
        const candId = decodeURIComponent(candAttachMatch[1]);
        const cand = await store.getCandidate(candId);
        if (!cand) {
          sendJson(res, 404, { error: '未找到指定候选人' });
          return;
        }
        const body = await readJsonBody(req);
        const fileName = String(body.name || 'resume.pdf');
        const buffer = Buffer.from(String(body.contentBase64 || ''), 'base64');
        const asset = await archiveResumeBuffer({ store, candidate: cand, fileName, buffer });
        sendJson(res, 200, { asset });
        return;
      }

      const candReqResumeMatch = pathname.match(/^\/api\/candidates\/([^/]+)\/request-resume$/);
      if (candReqResumeMatch && method === 'POST') {
        const candId = decodeURIComponent(candReqResumeMatch[1]);
        const cand = await store.getCandidate(candId);
        if (!cand) {
          sendJson(res, 404, { error: '未找到指定候选人' });
          return;
        }
        let result;
        if (cand.source === 'boss') {
          result = await jobRunner.connectors.requestBossAttachmentResume({ name: cand.name });
        } else if (cand.source === 'liepin') {
          const rid = cand.platformMeta?.resumeId || cand.platformCandidateId;
          result = await jobRunner.connectors.requestLiepinResume({ resumeId: rid });
        } else {
          sendJson(res, 400, { error: '本地上传简历无需向平台索要' });
          return;
        }
        const stamp = new Date().toISOString().slice(0, 10);
        const nextNote = [cand.manualNote, `${stamp} 已发求简历请求`].filter(Boolean).join('；');
        await store.updateCandidate(cand.id, { manualNote: nextNote });
        sendJson(res, 200, { ok: true, message: result?.message || '已发送求简历请求' });
        return;
      }

      const candDownloadMatch = pathname.match(/^\/api\/candidates\/([^/]+)\/download-asset$/);
      if (candDownloadMatch && method === 'GET') {
        const candId = decodeURIComponent(candDownloadMatch[1]);
        const cand = await store.getCandidate(candId);
        const filePath = cand?.resumeAsset?.filePath || cand?.filePath || '';
        if (!filePath || !path.resolve(filePath).startsWith(path.resolve(store.dataDir))) {
          sendJson(res, 404, { error: '该候选人暂无归档原件' });
          return;
        }
        const buf = await readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : ext === '.txt' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
        const safeFileName = encodeURIComponent(path.basename(filePath));
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': mime,
          'Content-Disposition': `inline; filename*=UTF-8''${safeFileName}`
        });
        res.end(buf);
        return;
      }

      const candPreviewMatch = pathname.match(/^\/api\/candidates\/([^/]+)\/preview-image$/);
      if (candPreviewMatch && method === 'GET') {
        const candId = decodeURIComponent(candPreviewMatch[1]);
        const cand = await store.getCandidate(candId);
        const imgPath = cand?.resumeAsset?.previewImagePath || (cand?.resumeAsset?.ext === '.png' ? cand?.resumeAsset?.filePath : '');
        if (!imgPath || !path.resolve(imgPath).startsWith(path.resolve(store.dataDir))) {
          sendJson(res, 404, { error: '该候选人暂无在线简历预览图' });
          return;
        }
        const buf = await readFile(imgPath);
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'image/png' });
        res.end(buf);
        return;
      }

      const candMatch = pathname.match(/^\/api\/candidates\/([^/]+)$/);
      if (candMatch && method === 'PATCH') {
        const candId = decodeURIComponent(candMatch[1]);
        const body = await readJsonBody(req);
        const candidate = await store.updateCandidate(candId, body);
        sendJson(res, 200, { candidate });
        return;
      }

      // --- Jobs ---
      if (method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { jobs: jobRunner.listJobs() });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/inbox-sync') {
        const body = await readJsonBody(req);
        const platforms = Array.isArray(body.platforms) && body.platforms.length > 0 ? body.platforms : ['boss', 'liepin'];
        const job = jobRunner.startInboxSyncJob({ platforms, roleId: body.roleId || '' });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/inbox-backfill') {
        const body = await readJsonBody(req);
        const platform = body.platform === 'liepin' ? 'liepin' : 'boss';
        const job = jobRunner.startInboxBackfillJob({ platform, roleId: body.roleId || '' });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/fetch') {
        const body = await readJsonBody(req);
        const platform = body.platform;
        if (!['boss', 'liepin'].includes(platform)) {
          sendJson(res, 400, { error: '仅支持 boss 或 liepin 平台' });
          return;
        }
        const job = jobRunner.startPlatformFetchJob({
          platform,
          roleId: body.roleId,
          mode: body.mode === 'search' ? 'search' : 'recommend',
          keyword: body.keyword || '',
          keywordMode: body.keywordMode === 'four_groups' ? 'four_groups' : 'single',
          limit: Number(body.limit) || 20,
          enableLayer2Detail: body.enableLayer2Detail !== false
        });
        // 若任务触发风控/登录过期，自动把对应平台切回 need_login
        const unsub = jobRunner.subscribe(job.id, (snap) => {
          if (snap.status === 'risk_paused') {
            monitor.markNeedLogin(platform, snap.message);
          }
          if (snap.status !== 'running') unsub();
        });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/upload') {
        const body = await readJsonBody(req);
        const roleId = body.roleId;
        const rawFiles = Array.isArray(body.files) ? body.files : [];
        if (!roleId) {
          sendJson(res, 400, { error: '请先选择要筛选的岗位' });
          return;
        }
        if (rawFiles.length === 0) {
          sendJson(res, 400, { error: '请至少选择 1 份简历文件' });
          return;
        }
        const files = rawFiles.map(f => ({
          name: String(f.name || 'resume.txt'),
          buffer: Buffer.from(String(f.contentBase64 || ''), 'base64')
        }));
        const job = jobRunner.startLocalUploadJob({ roleId, files });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/greet') {
        const body = await readJsonBody(req);
        const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : [];
        if (candidateIds.length === 0) {
          sendJson(res, 400, { error: '请先勾选要打招呼的候选人' });
          return;
        }
        const job = jobRunner.startBatchGreetJob({
          candidateIds,
          message: body.message || '',
          verifyBossDelivery: body.verifyBossDelivery !== false
        });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/favorite') {
        const body = await readJsonBody(req);
        const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : [];
        if (candidateIds.length === 0) {
          sendJson(res, 400, { error: '请先勾选要收藏的 BOSS 候选人' });
          return;
        }
        const job = jobRunner.startBatchFavoriteJob({ candidateIds });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/screen-existing') {
        const body = await readJsonBody(req);
        const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : [];
        if (candidateIds.length === 0) {
          sendJson(res, 400, { error: '请先选择要送入初筛的候选人' });
          return;
        }
        const job = jobRunner.startScreenExistingJob({
          candidateIds,
          roleId: body.roleId || ''
        });
        sendJson(res, 202, { job });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs/collect-resumes') {
        const body = await readJsonBody(req);
        const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : [];
        if (candidateIds.length === 0) {
          sendJson(res, 400, { error: '请先勾选要取件归档的候选人' });
          return;
        }
        const job = jobRunner.startCollectResumesJob({ candidateIds });
        sendJson(res, 202, { job });
        return;
      }

      const jobEventMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/events$/);
      if (jobEventMatch && method === 'GET') {
        const jobId = decodeURIComponent(jobEventMatch[1]);
        const job = jobRunner.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: '未找到指定任务' });
          return;
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Connection': 'keep-alive'
        });
        const sendEvent = (payload) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        sendEvent(job);
        if (job.status !== 'running') {
          res.end();
          return;
        }
        const unsubscribe = jobRunner.subscribe(jobId, (snapshot) => {
          sendEvent(snapshot);
          if (snapshot.status !== 'running') {
            unsubscribe();
            res.end();
          }
        });
        req.on('close', () => unsubscribe());
        return;
      }

      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (jobCancelMatch && method === 'POST') {
        const jobId = decodeURIComponent(jobCancelMatch[1]);
        const job = jobRunner.cancelJob(jobId);
        sendJson(res, 200, { job });
        return;
      }

      const jobGetMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobGetMatch && method === 'GET') {
        const jobId = decodeURIComponent(jobGetMatch[1]);
        const job = jobRunner.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: '未找到指定任务' });
          return;
        }
        sendJson(res, 200, { job });
        return;
      }

      sendJson(res, 404, { error: '接口不存在' });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, { error: err?.message || '服务端内部错误' });
    }
  });

  server.on('close', () => monitor.dispose());

  return { server, store, jobRunner, csrfToken, monitor };
}

function openBrowser(url) {
  const platform = process.platform;
  if (platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else if (platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function listenWithFallback(server, preferredPort) {
  for (let offset = 0; offset < 20; offset++) {
    const port = preferredPort + offset;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      return port;
    } catch (err) {
      if (err?.code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(`端口 ${preferredPort}-${preferredPort + 19} 均被占用`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const shouldOpen = args.includes('--open');
  const portArgIdx = args.indexOf('--port');
  const preferredPort = portArgIdx >= 0
    ? Number.parseInt(args[portArgIdx + 1], 10) || 4318
    : Number.parseInt(process.env.PORT || '4318', 10) || 4318;
  const dataDirArgIdx = args.indexOf('--data-dir');
  const explicitDataDir = dataDirArgIdx >= 0 ? args[dataDirArgIdx + 1] : undefined;

  const { server, store } = await createWorkbenchServer({ dataDir: explicitDataDir });
  const actualPort = await listenWithFallback(server, preferredPort);
  const url = `http://127.0.0.1:${actualPort}`;
  console.log(`\n================================================`);
  console.log(`  简历初筛工作台已启动：${url}`);
  console.log(`  本机数据目录：${store.dataDir}`);
  console.log(`  按 Ctrl+C 可停止服务`);
  console.log(`================================================\n`);
  if (shouldOpen) openBrowser(url);
}
