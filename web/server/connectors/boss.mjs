import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const WEDGED_BROWSER_RE = /Network\.enable timed out|protocolTimeout|Target closed|Session closed/i;

function buildBossEnv(allowForeground = false) {
  const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
  const currentPath = process.env.PATH || '';
  const mergedPath = [...extraPaths, currentPath].filter(Boolean).join(path.delimiter);
  return {
    ...process.env,
    PATH: mergedPath,
    BOSS_BROWSER_NO_FOREGROUND: allowForeground ? 'false' : 'true'
  };
}

const RISK_PATTERNS = [
  /验证码/i,
  /安全验证/i,
  /行为异常/i,
  /第三方辅助工具/i,
  /账号限制|账号异常/i,
  /登录已过期|请先登录|未登录/i,
  /浏览上限|额度已耗尽|每日查看上限/i,
  /about:blank/i
];

export class PlatformRiskError extends Error {
  constructor(platform, reason, rawOutput = '') {
    super(`[${platform}] 触发平台安全/登录保护：${reason}`);
    this.name = 'PlatformRiskError';
    this.code = 'PLATFORM_RISK';
    this.platform = platform;
    this.reason = reason;
    this.rawOutput = String(rawOutput || '').slice(0, 400);
  }
}

export function detectRiskSignal(platform, text) {
  const str = String(text || '');
  for (const re of RISK_PATTERNS) {
    const m = str.match(re);
    if (m) return new PlatformRiskError(platform, `检测到「${m[0]}」，已立即停止后续操作，请人工在浏览器确认`, str);
  }
  return null;
}

export async function defaultExecBoss(args, { timeoutMs = 90000, allowForeground = false, autoRecoverWedged = true } = {}) {
  const runOnce = async () => {
    try {
      const { stdout, stderr } = await execFileAsync('boss', args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: buildBossEnv(allowForeground)
      });
      return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
    } catch (err) {
      const stdout = String(err?.stdout || '');
      const stderr = String(err?.stderr || err?.message || '');
      return { ok: false, stdout, stderr, code: err?.code };
    }
  };

  let res = await runOnce();
  const combined = `${res.stdout}\n${res.stderr}`;
  // 原项目 channels.md 实测坑：常驻浏览器被拧死报 Network.enable timed out 时（注意 CLI 可能仍 exit 0），
  // 执行一次 boss shutdown 释放卡死进程（保留登录态），再重试只读/登录命令
  if (autoRecoverWedged && args[0] !== 'shutdown' && args[0] !== 'greet' && WEDGED_BROWSER_RE.test(combined)) {
    await execFileAsync('boss', ['shutdown'], { timeout: 15000, env: buildBossEnv(false) }).catch(() => {});
    res = await runOnce();
  }
  return res;
}

export async function checkBossCli(execCli = defaultExecBoss) {
  if (execCli === defaultExecBoss) {
    const locateCmd = process.platform === 'win32' ? 'where' : 'which';
    try {
      const { stdout } = await execFileAsync(locateCmd, ['boss'], { timeout: 5000 });
      if (String(stdout || '').trim()) {
        return { installed: true, version: '已安装', message: '已安装' };
      }
    } catch {
      return { installed: false, version: '', message: '未检测到 boss 命令' };
    }
  }
  const res = await execCli(['version'], { timeoutMs: 8000 });
  if (!res.ok) {
    return { installed: false, version: '', message: '未检测到 boss 命令' };
  }
  return {
    installed: true,
    version: res.stdout.trim().split('\n')[0] || '已安装',
    message: '已安装'
  };
}

export async function installBossCli() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const { stdout, stderr } = await execFileAsync(
    npmCmd,
    ['install', '-g', '@viyzhu/boss-cli-fork@0.8.10', '--registry=https://registry.npmjs.org/'],
    { timeout: 180000, maxBuffer: 4 * 1024 * 1024 }
  );
  return { ok: true, output: `${stdout}\n${stderr}`.trim().slice(0, 300) };
}

const BOSS_RISK_URL_RE = /\/web\/common\/(?:403|nonsupport)\.html|\/web\/user\/safe\/verify|\/web\/passport\/(?:zp\/(?:403|verify|security)\.html|cm\/(?:403|verify|security-check)\.html)/i;

/**
 * 纯被动零干扰 CDP 探针：仅读取 Chrome /json/list 元数据，不建 WebSocket、不跳转、不刷新页面。
 */
export async function probeBossBrowserState(port = Number(process.env.BOSS_BROWSER_REMOTE_DEBUGGING_PORT) || 53470) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return { running: false, status: 'down', url: '' };
    const targets = await res.json();
    if (!Array.isArray(targets)) return { running: true, status: 'no_zhipin_tab', url: '' };

    const zhipinPages = targets.filter(t => {
      if (t?.type !== 'page' || !t?.url) return false;
      try {
        return new URL(t.url).hostname.includes('zhipin.com');
      } catch {
        return false;
      }
    });
    if (zhipinPages.length === 0) return { running: true, status: 'no_zhipin_tab', url: '' };

    for (const p of zhipinPages) {
      if (BOSS_RISK_URL_RE.test(p.url)) {
        return { running: true, status: 'risk', url: p.url };
      }
    }
    for (const p of zhipinPages) {
      const pathname = new URL(p.url).pathname.replace(/\/+$/, '') || '/';
      if (pathname === '/web/chat' || pathname.startsWith('/web/chat/')) {
        return { running: true, status: 'logged_in', url: p.url };
      }
    }
    for (const p of zhipinPages) {
      const pathname = new URL(p.url).pathname;
      if (pathname.includes('/web/user/') || /login|passport/i.test(pathname)) {
        return { running: true, status: 'on_login_page', url: p.url };
      }
    }
    return { running: true, status: 'unknown_zhipin', url: zhipinPages[0].url };
  } catch {
    return { running: false, status: 'down', url: '' };
  }
}

export async function launchBossLogin(execCli = defaultExecBoss, probeFn = probeBossBrowserState) {
  if (probeFn) {
    const probe = await probeFn();
    if (probe.status === 'logged_in') {
      return {
        started: true,
        alreadyLoggedIn: true,
        message: '检测到 BOSS 直聘已处于登录状态，无需重复扫码'
      };
    }
  }
  // boss login 打开可见登录页后会立即返回；强制 allowForeground=true 确保窗口前置到前台
  const res = await execCli(['login'], { timeoutMs: 30000, allowForeground: true, autoRecoverWedged: true });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (!res.ok || WEDGED_BROWSER_RE.test(combined)) {
    throw new Error(`打开 BOSS 登录浏览器失败：${combined.slice(0, 180) || '请检查 Chrome 是否正常'}`);
  }
  return {
    started: true,
    alreadyLoggedIn: false,
    message: '已打开 BOSS 登录页，扫码成功后系统将自动识别（无需重登）'
  };
}

export async function verifyBossLogin(execCli = defaultExecBoss, probeFn = probeBossBrowserState) {
  const useProbe = typeof probeFn === 'function' && (execCli === defaultExecBoss || probeFn !== probeBossBrowserState);
  if (useProbe) {
    const probe = await probeFn();
    if (probe.status === 'logged_in') {
      return { loggedIn: true, loginState: 'logged_in', message: 'BOSS 直聘已登录，可直接拉取人选' };
    }
    if (probe.status === 'risk') {
      return { loggedIn: false, loginState: 'need_login', message: 'BOSS 页面处于安全验证，请在浏览器完成验证' };
    }
    if (probe.status === 'on_login_page') {
      return { loggedIn: false, loginState: 'need_login', message: '当前停留在 BOSS 登录页，请完成扫码登录' };
    }
  }

  // 仅当浏览器未启动或无 zhipin 页面时唤醒常驻浏览器加载历史 Cookie
  const res = await execCli(['list', '--unread'], { timeoutMs: 35000, allowForeground: false, autoRecoverWedged: true });
  const combined = `${res.stdout}\n${res.stderr}`;

  if (useProbe) {
    const afterProbe = await probeFn();
    if (afterProbe.status === 'logged_in') {
      return { loggedIn: true, loginState: 'logged_in', message: 'BOSS 直聘已登录，可直接拉取人选' };
    }
    if (afterProbe.status === 'risk') {
      return { loggedIn: false, loginState: 'need_login', message: 'BOSS 页面处于安全验证，请在浏览器完成验证' };
    }
    if (afterProbe.status === 'on_login_page') {
      return { loggedIn: false, loginState: 'need_login', message: '当前停留在 BOSS 登录页，请完成扫码登录' };
    }
  }

  if (WEDGED_BROWSER_RE.test(combined)) {
    return {
      loggedIn: false,
      loginState: 'need_login',
      message: 'BOSS 浏览器连接超时，请点击「扫码登录」重新拉起浏览器'
    };
  }
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) {
    return { loggedIn: false, loginState: 'need_login', message: risk.reason };
  }
  if (!res.ok || /Waiting failed:/i.test(combined)) {
    return {
      loggedIn: false,
      loginState: 'need_login',
      message: `未检测到有效登录态：${(res.stderr || res.stdout || '请先扫码登录').slice(0, 120)}`
    };
  }
  return { loggedIn: true, loginState: 'logged_in', message: 'BOSS 直聘已登录，可正常拉取人选' };
}

/**
 * 清理岗位名中的编号、地点括号等后缀（如 "硬件测试工程师(J10313)" -> "硬件测试工程师"，"FPGA工程师（深圳岗）" -> "FPGA工程师"）
 */
export function cleanRoleKeyword(roleName) {
  const cleaned = String(roleName || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || String(roleName || '').trim();
}

/**
 * 多行分块解析 @viyzhu/boss-cli-fork@0.8.10 的 boss recommend / boss search 真实输出
 * - boss recommend 输出：
 *     当前岗位：硬件测试工程师
 *     常规推荐（15）
 *       - 1. 张三 | 看过｜薪资:20-25K｜信息:29岁 / 5年 / 本科 / 在职｜期望:深圳·硬件测试｜经历:工作: ...｜可打招呼
 *         优势: 熟悉示波器、PCIe...
 * - boss search 输出：
 *     常规搜索结果（关键词：FPGA；当前岗位：不限职位；...）
 *     1. 李先生｜今日活跃｜29岁·5年·本科｜标签:985
 *        摘要: ...
 *        亮点: ...
 *        期望: 深圳 · FPGA工程师 · 20-30K
 *        经历: ...
 */
export function parseBossListOutput(stdout, subType = 'recommend') {
  const rawLines = String(stdout || '').split(/\r?\n/);
  const candidates = [];
  const seenNames = new Set();

  let matchedBossJob = '';
  const jobMatch = String(stdout || '').match(/当前岗位[:：]\s*([^\n；;）)]+)/);
  if (jobMatch) matchedBossJob = jobMatch[1].trim();

  const HEADER_SKIP_RE = /^(?:当前岗位|筛选条件|共找到|共\s*\d+\s*人|正在|提示|---|推荐列表|常规推荐|打招呼产生的推荐|常规搜索结果|[-•]\s*暂无|暂无)/;
  const ITEM_START_RE = /^(?:[-•]\s*)?(?:#|\[)?(\d{1,3})(?:\]|\.|、)\s*(.+)$/;

  const blocks = [];
  let current = null;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (HEADER_SKIP_RE.test(line)) {
      current = null;
      continue;
    }
    const startMatch = line.match(ITEM_START_RE);
    if (startMatch) {
      current = {
        index: Number.parseInt(startMatch[1], 10),
        headerLine: line,
        body: startMatch[2].trim(),
        detailLines: []
      };
      blocks.push(current);
    } else if (current) {
      current.detailLines.push(line);
    }
  }

  for (const block of blocks) {
    // 起始行优先按全角｜拆分，再兼容半角 | / ·
    const pipeParts = block.body.split(/\s*[|｜]\s*/).map(s => s.trim()).filter(Boolean);
    if (pipeParts.length === 0) continue;

    // 剥离 ` | 看过`（recommend.js 第 428 行）和括号备注
    const rawName = pipeParts[0].split(/\s*·\s*/)[0] || '';
    const name = rawName.replace(/\s*\(.*?\)\s*/g, '').replace(/\s*（.*?）\s*/g, '').trim();
    if (!name || name.length > 24) continue;

    if (subType === 'recommend' && seenNames.has(name)) continue;
    seenNames.add(name);

    const fullBlock = [block.headerLine, ...block.detailLines].join('\n');
    const ageMatch = fullBlock.match(/(\d{2})\s*岁/);
    const yearsMatch = fullBlock.match(/(\d{1,2})\s*年/);
    const isFreshGrad = !yearsMatch && /应届|在校/.test(fullBlock);
    const degreeMatch = fullBlock.match(/(统招本科|全日制本科|博士|硕士|研究生|本科|大专|专科)/);
    const salaryMatch = fullBlock.match(/(?:薪资[:：]\s*)?(\d+\s*[-~]\s*\d+\s*[KkWw万](?:·\d+薪)?)/);
    const expectMatch = fullBlock.match(/期望[:：]\s*([^\s|｜·]+)/);
    const greeted = /已打招呼|已沟通|沟通中/.test(block.body);

    // 优先提取经历/摘要作为现职背景展示
    const expLine = block.detailLines.find(l => /^(?:经历|工作)[:：]/.test(l))
      || pipeParts.find(p => /^(?:经历|工作)[:：]/.test(p))
      || block.detailLines.find(l => /^(?:摘要|优势)[:：]/.test(l))
      || '';
    const fallbackTitle = pipeParts
      .slice(1)
      .filter(p => !/^看过$/.test(p) && !/^\d{2}岁$/.test(p) && !/^\d{1,2}年$/.test(p) && !/^(?:可打招呼|已打招呼|已沟通)$/.test(p))
      .join(' · ');
    const currentTitle = (expLine.replace(/^(?:经历|工作|摘要|优势)[:：]\s*/, '').trim() || fallbackTitle).slice(0, 140);

    candidates.push({
      source: 'boss',
      sourceSubType: subType,
      platformCandidateId: subType === 'recommend' ? `boss_rec_${name}` : `boss_idx_${block.index}_${name}`,
      platformMeta: { index: block.index, subType, bossJob: matchedBossJob },
      name,
      age: ageMatch ? Number(ageMatch[1]) : null,
      years: yearsMatch ? Number(yearsMatch[1]) : (isFreshGrad ? 0 : null),
      degree: degreeMatch ? degreeMatch[1] : '',
      salary: salaryMatch ? salaryMatch[1] : '',
      city: expectMatch ? expectMatch[1] : '',
      currentTitle,
      rawText: fullBlock,
      greetStatus: greeted ? 'sent' : 'pending'
    });
  }
  return candidates;
}

/**
 * 将岗位 5 项硬门槛映射为 @viyzhu/boss-cli-fork@0.8.10 `boss search` 合法筛选参数
 * 严格遵守 normal-search.js 的合法区间（学历 7 档 / 经验 应届,1-10,10+ / 年龄 16-46）
 */
export function buildBossSearchFilterArgs(hardRules = {}) {
  const args = [];
  const cityRaw = String(hardRules.city || '').trim();
  if (cityRaw) {
    const firstCity = cityRaw.split(/[/、,，\s]+/).map(s => s.trim()).filter(Boolean)[0];
    if (firstCity) args.push('--city', firstCity);
  }

  const minDegree = String(hardRules.minDegree || '').trim();
  const degreeRangeMap = {
    大专: '大专-博士',
    本科: '本科-博士',
    统招本科: '本科-博士',
    硕士: '硕士-博士',
    博士: '博士-博士'
  };
  if (degreeRangeMap[minDegree]) {
    args.push('--degree-range', degreeRangeMap[minDegree]);
    const tier = String(hardRules.degreePolicy?.schoolTier || '').trim();
    if (tier === '985') {
      args.push('--school', '985');
    } else if (tier === '211及以上') {
      args.push('--school', '211');
    } else if (minDegree === '统招本科') {
      args.push('--school', '统招本科');
    }
  }

  const minY = hardRules.minYears != null && hardRules.minYears !== '' ? Number(hardRules.minYears) : null;
  const maxY = hardRules.maxYears != null && hardRules.maxYears !== '' && Number(hardRules.maxYears) > 0
    ? Number(hardRules.maxYears)
    : null;
  if ((minY !== null && Number.isFinite(minY)) || (maxY !== null && Number.isFinite(maxY))) {
    const validOrder = minY === null || maxY === null || minY <= maxY;
    if (validOrder) {
      const minTok = minY === null || minY <= 0 ? '应届' : (minY > 10 ? '10+' : String(Math.round(minY)));
      const maxTok = maxY === null || maxY > 10 ? '10+' : String(Math.round(maxY));
      args.push('--exp-range', `${minTok}-${maxTok}`);
    }
  }

  const maxAge = hardRules.maxAge != null && hardRules.maxAge !== '' ? Number(hardRules.maxAge) : null;
  if (maxAge !== null && Number.isFinite(maxAge) && maxAge >= 18 && maxAge <= 46) {
    args.push('--age-range', `18-${Math.round(maxAge)}`);
  }

  return args;
}

export async function fetchBossCandidates({ role, mode = 'recommend', keyword = '', limit = 20, execCli = defaultExecBoss }) {
  const cleanJob = cleanRoleKeyword(role?.name);
  let args = [];
  if (mode === 'search') {
    const rawKw = String(keyword || role?.searchKeywords?.[0] || cleanJob || '').trim();
    const kw = rawKw.slice(0, 20).trim();
    if (!kw) throw new Error('请填写搜索关键词后再拉取 BOSS 搜索列表');
    args = ['search', ...kw.split(/\s+/).filter(Boolean), ...buildBossSearchFilterArgs(role?.hardRules)];
  } else {
    args = ['recommend'];
    if (cleanJob) args.push(cleanJob);
  }

  let res = await execCli(args);
  let combined = `${res.stdout}\n${res.stderr}`;
  let risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;

  // 若推荐页因本地岗位名与 BOSS 后台发布名不一致导致未找到匹配岗位，自动回退读取当前默认在招职位推荐池
  if (!res.ok && mode === 'recommend' && args.length > 1 && /未找到匹配岗位|job-selecter-options|chat-job-search|waitForRecommendJob/i.test(combined)) {
    args = ['recommend'];
    res = await execCli(args);
    combined = `${res.stdout}\n${res.stderr}`;
    risk = detectRiskSignal('BOSS直聘', combined);
    if (risk) throw risk;
  }

  // 原项目 v0.7.0 机制：若推荐/搜索主壳初始化超时且提示 boss reload，自动执行 1 次 reload 后重试只读查询
  if (!res.ok && /boss reload|初始化超时|Waiting failed/i.test(combined)) {
    const reloadRes = await execCli(['reload'], { timeoutMs: 30000, allowForeground: true });
    const reloadRisk = detectRiskSignal('BOSS直聘', `${reloadRes.stdout}\n${reloadRes.stderr}`);
    if (reloadRisk) throw reloadRisk;
    if (reloadRes.ok) {
      res = await execCli(args, { timeoutMs: 45000, allowForeground: true });
      combined = `${res.stdout}\n${res.stderr}`;
      risk = detectRiskSignal('BOSS直聘', combined);
      if (risk) throw risk;
    }
  }

  if (!res.ok) {
    if (/初始化超时|Waiting failed/i.test(combined)) {
      throw new Error(
        `BOSS 推荐页加载超时（已尝试自动 reload）。请确认：① BOSS 浏览器窗口未被最小化且已登录；② BOSS 后台已发布「${cleanJob || '对应'}」在招职位（若无匹配职位，请改用「按关键词搜索」模式）。`
      );
    }
    throw new Error(`BOSS CLI 执行失败：${(res.stderr || res.stdout || '未知错误').slice(0, 240)}`);
  }

  const parsed = parseBossListOutput(res.stdout, mode);
  return {
    candidates: parsed.slice(0, limit),
    rawStdout: res.stdout
  };
}

export async function greetBossCandidate({ candidate, role, execCli = defaultExecBoss }) {
  if (candidate.greetStatus === 'sent') {
    return { ok: true, skipped: true, message: '台账记录已打过招呼，已自动跳过防重发' };
  }
  const subType = candidate.platformMeta?.subType || candidate.sourceSubType || 'recommend';
  const args = ['greet'];
  if (subType === 'search' && candidate.platformMeta?.index) {
    args.push('--index', String(candidate.platformMeta.index));
    const cleanJob = cleanRoleKeyword(role?.name);
    if (cleanJob) args.push('--job', cleanJob);
  } else {
    args.push(candidate.name);
    const bossJob = String(candidate.platformMeta?.bossJob || '').trim();
    if (bossJob && bossJob !== '默认' && bossJob !== '不限职位') {
      args.push('--job', bossJob);
    }
  }

  const res = await execCli(args);
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;

  if (!res.ok) {
    throw new Error(`BOSS 打招呼失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  return { ok: true, skipped: false, message: '已向 BOSS 发出打招呼请求', raw: res.stdout.trim().slice(0, 200) };
}

/**
 * 解析 boss list / boss list --unread 输出
 * 提取顶部未读角标总数（若有）以及每条会话的序号、姓名、未读数、岗位、消息摘要与时间。
 */
export function parseBossChatListOutput(stdout) {
  const raw = String(stdout || '');
  const badgeMatch = raw.match(/其中\s*(\d+)\s*人有未读/)
    || raw.match(/(?:未读(?:消息|会话)?|角标)[:：\s]*(\d+)/)
    || raw.match(/共\s*(\d+)\s*条未读/);
  const badgeCount = badgeMatch ? Number.parseInt(badgeMatch[1], 10) : null;

  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const items = [];
  const ITEM_RE = /^(?:[-•]\s*)?(?:#|\[)?(\d{1,3})(?:\]|\.|、)\s*(.+)$/;

  for (const line of lines) {
    const m = line.match(ITEM_RE);
    if (!m) continue;
    const index = Number.parseInt(m[1], 10);
    const body = m[2].trim();
    const parts = body.split(/\s*[|｜]\s*/).map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) continue;

    const rawName = parts[0].replace(/\s*[\(（]未读\s*\d+[\)）]/g, '').trim();
    const name = rawName.replace(/\s*\(.*?\)\s*/g, '').replace(/\s*（.*?）\s*/g, '').trim();
    if (!name || name.length > 24) continue;

    const unreadMatch = body.match(/未读[:：\s]*(\d+)/) || body.match(/\[(\d+)\s*未读\]/);
    const unreadCount = unreadMatch ? Number.parseInt(unreadMatch[1], 10) : (/\b未读\b/.test(body) ? 1 : 0);
    const explicitJob = parts.find(p => /^(?:岗位|职位)[:：]/.test(p));
    const implicitJob = (!explicitJob && parts[1] && !/^(?:未读|时间|消息|最新|内容)[:：]/.test(parts[1])) ? parts[1] : '';
    const jobTitle = (explicitJob ? explicitJob.replace(/^(?:岗位|职位)[:：]\s*/, '') : implicitJob).trim();
    const msgPart = parts.find(p => /^(?:消息|最新|内容)[:：]/.test(p)) || parts[parts.length - 1] || '';
    const timePart = (parts.find(p => /^(?:时间)[:：]/.test(p)) || parts.find(p => /\d{1,2}:\d{2}|昨天|前天|\d+月\d+日|\d{4}-\d{2}-\d{2}/.test(p)) || '')
      .replace(/^时间[:：]\s*/, '').trim();

    items.push({
      platform: 'boss',
      index,
      name,
      unreadCount,
      jobTitle,
      lastMessage: msgPart.replace(/^(?:消息|最新|内容)[:：]\s*/, '').trim(),
      lastTime: timePart,
      rawLine: line
    });
  }

  return {
    badgeCount: badgeCount !== null ? badgeCount : items.filter(i => i.unreadCount > 0).length,
    items
  };
}

export async function fetchBossUnreadInbox({ execCli = defaultExecBoss } = {}) {
  const res = await execCli(['list', '--unread'], { timeoutMs: 75000, allowForeground: false });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;
  if (!res.ok) {
    throw new Error(`读取 BOSS 未读列表失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  const parsed = parseBossChatListOutput(res.stdout);
  // --unread 列表里未显式标未读数的行默认视为至少 1 条未读
  const items = parsed.items.map(it => ({ ...it, unreadCount: it.unreadCount || 1 }));
  return {
    platform: 'boss',
    badgeCount: parsed.badgeCount || items.length,
    items,
    rawStdout: res.stdout
  };
}

export async function fetchBossRecentChats({ execCli = defaultExecBoss } = {}) {
  const res = await execCli(['list'], { timeoutMs: 75000, allowForeground: false });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;
  if (!res.ok) {
    throw new Error(`读取 BOSS 全部会话列表失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  const parsed = parseBossChatListOutput(res.stdout);
  return {
    platform: 'boss',
    badgeCount: parsed.badgeCount,
    items: parsed.items,
    rawStdout: res.stdout
  };
}

export async function readBossChatHistory({ name, index = null, unread = false, execCli = defaultExecBoss }) {
  const chatArgs = ['chat'];
  if (name) chatArgs.push(name);
  if (index) chatArgs.push('--index', String(index));
  if (unread) chatArgs.push('--unread');
  chatArgs.push('--strict');

  const openRes = await execCli(chatArgs, { timeoutMs: 30000 });
  const openCombined = `${openRes.stdout}\n${openRes.stderr}`;
  const openRisk = detectRiskSignal('BOSS直聘', openCombined);
  if (openRisk) throw openRisk;
  if (!openRes.ok) {
    return { ok: false, historyText: '', message: (openRes.stderr || openRes.stdout || '').slice(0, 180) };
  }

  const histRes = await execCli(['action', 'history'], { timeoutMs: 30000 });
  const histCombined = `${histRes.stdout}\n${histRes.stderr}`;
  const histRisk = detectRiskSignal('BOSS直聘', histCombined);
  if (histRisk) throw histRisk;
  return {
    ok: histRes.ok,
    historyText: String(histRes.stdout || '').trim(),
    message: histRes.ok ? '已读取聊天记录' : (histRes.stderr || '').slice(0, 180)
  };
}

export function extractSavedPngPath(text) {
  const raw = String(text || '');
  const prefixed = raw.match(/(?:简历预览截图(?:已保存)?|在线简历(?:截图)?|保存路径|截图路径)[:：]\s*(.+?\.png)\s*$/im);
  if (prefixed && prefixed[1]) return prefixed[1].trim();
  const fallback = raw.match(/((?:\/|[A-Za-z]:\\)[^\r\n"'`<>|]+?\.png)/i);
  return fallback ? fallback[1].trim() : '';
}

export async function previewBossResume({ candidate, execCli = defaultExecBoss }) {
  const name = String(candidate?.name || '').trim();
  if (!name) return { ok: false, imagePath: '', message: '缺少候选人姓名' };
  const args = ['preview', name];
  if (candidate?.platformMeta?.index) {
    args.push('--index', String(candidate.platformMeta.index));
  }
  const res = await execCli(args, { timeoutMs: 75000, allowForeground: true });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;
  const imagePath = extractSavedPngPath(combined);
  if (!res.ok || !imagePath) {
    return { ok: false, imagePath: '', message: (res.stderr || res.stdout || '未获取到在线简历截图').slice(0, 200) };
  }
  return { ok: true, imagePath, message: '已截取在线简历 PNG' };
}

export async function collectBossOnlineResume({ name, execCli = defaultExecBoss }) {
  if (!name) throw new Error('缺少候选人姓名，无法从会话取在线简历');
  const openRes = await execCli(['chat', name, '--strict'], { timeoutMs: 30000, allowForeground: true });
  const openRisk = detectRiskSignal('BOSS直聘', `${openRes.stdout}\n${openRes.stderr}`);
  if (openRisk) throw openRisk;
  if (!openRes.ok) {
    return { ok: false, imagePath: '', message: `未能打开 ${name} 的会话` };
  }
  const res = await execCli(['action', 'resume'], { timeoutMs: 45000, allowForeground: true });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;
  const imagePath = extractSavedPngPath(combined);
  if (!res.ok || !imagePath) {
    return { ok: false, imagePath: '', message: (res.stderr || res.stdout || '未获取到在线简历图片').slice(0, 200) };
  }
  return { ok: true, imagePath, message: '已从会话获取在线简历 PNG' };
}

export async function requestBossAttachmentResume({ name, execCli = defaultExecBoss }) {
  const openRes = await execCli(['chat', name, '--strict'], { timeoutMs: 30000 });
  const openRisk = detectRiskSignal('BOSS直聘', `${openRes.stdout}\n${openRes.stderr}`);
  if (openRisk) throw openRisk;
  if (!openRes.ok) throw new Error(`未能打开 ${name} 的会话`);
  const res = await execCli(['action', 'request-attachment-resume'], { timeoutMs: 30000 });
  const risk = detectRiskSignal('BOSS直聘', `${res.stdout}\n${res.stderr}`);
  if (risk) throw risk;
  if (!res.ok) throw new Error(`求简历失败：${(res.stderr || res.stdout || '').slice(0, 180)}`);
  return { ok: true, message: '已向对方发送「求简历」请求' };
}

export async function favoriteBossCandidate({ candidate, remove = false, execCli = defaultExecBoss }) {
  const args = ['favorite'];
  if (candidate?.name) args.push(candidate.name);
  if (candidate?.platformMeta?.index) {
    args.push('--index', String(candidate.platformMeta.index));
  }
  if (remove) args.push('--remove');

  const res = await execCli(args, { timeoutMs: 30000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;
  if (!res.ok) {
    throw new Error(`BOSS 收藏操作失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  return { ok: true, message: remove ? '已取消 BOSS 收藏' : '已加入 BOSS 收藏牛人' };
}

export async function listBossFavorites({ execCli = defaultExecBoss } = {}) {
  const res = await execCli(['favorite', '--list'], { timeoutMs: 35000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('BOSS直聘', combined);
  if (risk) throw risk;
  if (!res.ok) {
    throw new Error(`读取 BOSS 收藏列表失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  return {
    candidates: parseBossListOutput(res.stdout, 'favorite'),
    rawStdout: res.stdout
  };
}
