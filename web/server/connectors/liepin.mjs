import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { detectRiskSignal } from './boss.mjs';

const execFileAsync = promisify(execFile);

function buildLiepinEnv() {
  const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
  const currentPath = process.env.PATH || '';
  return {
    ...process.env,
    PATH: [...extraPaths, currentPath].filter(Boolean).join(path.delimiter)
  };
}

export async function defaultExecLiepin(args, { timeoutMs = 45000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('liepin', args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: buildLiepinEnv()
    });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || ''),
      code: err?.code
    };
  }
}

/**
 * 猎聘 CLI 输出经常带非 JSON 前缀（如 "正在跳转..."），按原项目实测经验从首个 `[` 或 `{` 截取
 */
export function parseLiepinJsonOutput(stdout) {
  const raw = String(stdout || '').trim();
  const arrIdx = raw.indexOf('[');
  const objIdx = raw.indexOf('{');
  let start = -1;
  if (arrIdx >= 0 && objIdx >= 0) start = Math.min(arrIdx, objIdx);
  else start = Math.max(arrIdx, objIdx);
  if (start < 0) throw new Error('猎聘 CLI 输出中未找到有效 JSON');
  return JSON.parse(raw.slice(start));
}

export async function checkLiepinCli(execCli = defaultExecLiepin) {
  if (execCli === defaultExecLiepin) {
    const locateCmd = process.platform === 'win32' ? 'where' : 'which';
    try {
      const { stdout } = await execFileAsync(locateCmd, ['liepin'], { timeout: 5000 });
      if (String(stdout || '').trim()) {
        return { installed: true, version: '已安装', message: '已安装' };
      }
    } catch {
      return { installed: false, version: '', message: '未检测到 liepin 命令' };
    }
  }
  const res = await execCli(['--version'], { timeoutMs: 8000 });
  if (!res.ok) {
    return { installed: false, version: '', message: '未检测到 liepin 命令' };
  }
  return {
    installed: true,
    version: res.stdout.trim().split('\n')[0] || '已安装',
    message: '已安装'
  };
}

export async function installLiepinCli() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const { stdout, stderr } = await execFileAsync(
    npmCmd,
    ['install', '-g', '@viyzhu/liepin-cli', '--registry=https://registry.npmjs.org/'],
    { timeout: 180000, maxBuffer: 4 * 1024 * 1024 }
  );
  return { ok: true, output: `${stdout}\n${stderr}`.trim().slice(0, 300) };
}

export async function probeLiepinBrowserState(port = Number(process.env.LIEPIN_BROWSER_REMOTE_DEBUGGING_PORT) || 53471) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return { running: false, status: 'down', url: '' };
    const targets = await res.json();
    if (!Array.isArray(targets)) return { running: true, status: 'no_liepin_tab', url: '' };

    const pages = targets.filter(t => {
      if (t?.type !== 'page' || !t?.url) return false;
      try {
        return new URL(t.url).hostname.includes('liepin.com');
      } catch {
        return false;
      }
    });
    if (pages.length === 0) return { running: true, status: 'no_liepin_tab', url: '' };
    for (const p of pages) {
      if (/captchaPage_PC|\/secure\/intercept-abroad-ip/i.test(p.url)) {
        return { running: true, status: 'risk', url: p.url };
      }
    }
    for (const p of pages) {
      if (/\/login|\/signin|\/passport/i.test(p.url)) {
        return { running: true, status: 'on_login_page', url: p.url };
      }
    }
    for (const p of pages) {
      if (new URL(p.url).hostname.includes('lpt.liepin.com')) {
        return { running: true, status: 'lpt_page', url: p.url };
      }
    }
    return { running: true, status: 'unknown_liepin', url: pages[0].url };
  } catch {
    return { running: false, status: 'down', url: '' };
  }
}

export function launchLiepinLogin() {
  const child = spawn('liepin', ['login', '--timeout', '180'], {
    detached: true,
    stdio: 'ignore',
    env: buildLiepinEnv()
  });
  child.unref();
  return { started: true, message: '已拉起猎聘浏览器登录窗口，请在弹出的浏览器中扫码登录，完成后点击「我已扫完，确认登录」' };
}

export function startLiepinInteractiveLogin({ onResult } = {}) {
  const child = spawn('liepin', ['login', '--timeout', '180'], {
    env: buildLiepinEnv(),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  let settled = false;

  const notify = (result) => {
    if (settled) return;
    settled = true;
    if (typeof onResult === 'function') onResult(result);
  };

  const handleChunk = (chunk) => {
    output += String(chunk || '');
    if (/登录成功|登录态仍然有效/.test(output)) {
      notify({ loggedIn: true, message: '猎聘已登录，可直接拉取人选' });
    }
  };

  child.stdout?.on('data', handleChunk);
  child.stderr?.on('data', handleChunk);
  child.on('error', (err) => {
    notify({ loggedIn: false, message: `启动猎聘登录失败：${err?.message || '未知错误'}` });
  });
  child.on('close', (code) => {
    if (settled) return;
    if (/登录成功|登录态仍然有效/.test(output) || (code === 0 && !/[❌⛔]/.test(output))) {
      notify({ loggedIn: true, message: '猎聘已登录，可直接拉取人选' });
      return;
    }
    const hintLine = output
      .split(/\r?\n/)
      .map(l => l.trim())
      .find(l => /[⛔❌⚠️]/.test(l));
    notify({
      loggedIn: false,
      message: hintLine || '猎聘登录未完成或已超时，可重新点击「扫码登录」'
    });
  });

  return {
    started: true,
    child,
    message: '已打开猎聘登录浏览器，扫码成功后系统将自动识别'
  };
}

export async function verifyLiepinLogin(execCli = defaultExecLiepin) {
  const res = await execCli(['joblist', '--limit', '1', '--json'], { timeoutMs: 25000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('猎聘', combined);
  if (risk) {
    return { loggedIn: false, loginState: 'need_login', message: risk.reason };
  }
  if (!res.ok) {
    return {
      loggedIn: false,
      loginState: 'need_login',
      message: `未检测到有效登录态：${(res.stderr || res.stdout || '请先扫码登录').slice(0, 120)}`
    };
  }
  try {
    parseLiepinJsonOutput(res.stdout);
  } catch {
    return {
      loggedIn: false,
      loginState: 'need_login',
      message: '未检测到有效的猎聘登录会话，请点击「扫码登录」'
    };
  }
  return { loggedIn: true, loginState: 'logged_in', message: '猎聘已登录，可直接拉取人选' };
}

export async function fetchLiepinCandidates({ role, mode = 'recommend', keyword = '', limit = 20, execCli = defaultExecLiepin }) {
  const args = [];
  if (mode === 'search') {
    const kw = String(keyword || role.searchKeywords?.[0] || role.name || '').trim();
    if (!kw) throw new Error('请填写搜索关键词后再拉取猎聘搜索列表');
    args.push('search', kw);
    if (role.hardRules?.city) {
      const firstCity = String(role.hardRules.city).split(/[/、,，\s]+/).map(s => s.trim()).filter(Boolean)[0];
      if (firstCity) args.push('--city', firstCity);
    }
    if (role.hardRules?.minYears != null || role.hardRules?.maxYears != null) {
      const lo = role.hardRules?.minYears ?? 0;
      const hi = role.hardRules?.maxYears ?? 10;
      if (lo <= hi) args.push('--experience', `${lo}-${hi}年`);
    }
    args.push('--json');
  } else {
    args.push('recommend', '--json');
  }

  const res = await execCli(args);
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('猎聘', combined);
  if (risk) throw risk;

  if (!res.ok) {
    throw new Error(`猎聘 CLI 执行失败：${(res.stderr || res.stdout || '未知错误').slice(0, 240)}`);
  }

  const data = parseLiepinJsonOutput(res.stdout);
  const items = Array.isArray(data) ? data : (Array.isArray(data?.list) ? data.list : []);

  const candidates = items.slice(0, limit).map((item, idx) => {
    const resumeId = String(item.resume_id || item.resumeId || item.talentId || item.id || `lp_${idx}`);
    const name = String(item.name || item.realName || item.resName || `猎聘人选#${idx + 1}`).trim();
    const age = Number.isFinite(Number(item.age)) ? Number(item.age) : null;
    const years = Number.isFinite(Number(item.workYears ?? item.years))
      ? Number(item.workYears ?? item.years)
      : null;
    const degree = String(item.degree || item.eduLevel || '').trim();
    const city = String(item.city || item.dqName || '').trim();
    const company = String(item.company || item.lastCompany || '').trim();
    const title = String(item.title || item.lastTitle || '').trim();
    const currentTitle = [company, title].filter(Boolean).join(' · ');

    return {
      source: 'liepin',
      sourceSubType: mode,
      platformCandidateId: resumeId,
      platformMeta: {
        resumeId,
        talentId: String(item.talentId || resumeId),
        imId: String(item.im_id || item.imId || ''),
        userId: String(item.user_id || item.userId || ''),
        subType: mode
      },
      name,
      age,
      years,
      degree,
      city,
      salary: String(item.salary || item.expectSalary || '').trim(),
      currentTitle,
      rawText: [
        `姓名：${name}`,
        degree ? `学历：${degree}` : '',
        years != null ? `年限：${years}年` : '',
        age != null ? `年龄：${age}岁` : '',
        city ? `城市：${city}` : '',
        currentTitle ? `现职：${currentTitle}` : '',
        item.summary ? `简介：${item.summary}` : ''
      ].filter(Boolean).join('\n'),
      greetStatus: item.greeted ? 'sent' : 'pending'
    };
  });

  return { candidates };
}

export async function fetchLiepinResumeDetail({ candidate, execCli = defaultExecLiepin }) {
  const talentId = candidate.platformMeta?.talentId || candidate.platformCandidateId;
  if (!talentId) return '';
  const source = candidate.platformMeta?.subType || 'recommend';
  const res = await execCli(['resume', String(talentId), '--source', source]);
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('猎聘', combined);
  if (risk) throw risk;
  if (!res.ok) return '';
  return res.stdout.trim();
}

export async function greetLiepinCandidate({ candidate, role, message, ejobId = '', execCli = defaultExecLiepin }) {
  if (candidate.greetStatus === 'sent') {
    return { ok: true, skipped: true, message: '台账记录已打过招呼，已自动跳过防重发' };
  }
  const resumeId = candidate.platformMeta?.resumeId || candidate.platformCandidateId;
  if (!resumeId) throw new Error('缺少猎聘 resume_id，无法发送打招呼');

  let resolvedJobId = String(ejobId || '').trim();
  if (!resolvedJobId) {
    const jobRes = await execCli(['joblist', '--json']);
    const risk = detectRiskSignal('猎聘', `${jobRes.stdout}\n${jobRes.stderr}`);
    if (risk) throw risk;
    if (jobRes.ok) {
      try {
        const jobs = parseLiepinJsonOutput(jobRes.stdout);
        const list = Array.isArray(jobs) ? jobs : [];
        const matched = list.find(j => String(j.title || j.jobName || '').includes(role?.name || '')) || list[0];
        if (matched) resolvedJobId = String(matched.jobId || matched.ejobId || matched.id || '');
      } catch {
        // 忽略 joblist 解析异常，由下方报错提示
      }
    }
  }
  if (!resolvedJobId) throw new Error('未能自动获取猎聘在招职位 ID（ejobId），请先确认猎聘已发布对应职位');

  const finalMsg = String(message || role?.greetTemplate || '您好，看到您的履历很匹配，方便沟通一下吗？')
    .replace(/\{姓名\}/g, candidate.name || '')
    .replace(/\{岗位\}/g, role?.name || '');

  const source = candidate.platformMeta?.subType || 'recommend';
  const res = await execCli([
    'greet',
    String(resumeId),
    '--ejobId',
    resolvedJobId,
    '--message',
    finalMsg,
    '--source',
    source,
    '--json'
  ]);
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('猎聘', combined);
  if (risk) throw risk;

  if (!res.ok) {
    throw new Error(`猎聘打招呼失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  return { ok: true, skipped: false, message: '已通过猎聘发出打招呼消息' };
}

export async function fetchLiepinRecentChats({ execCli = defaultExecLiepin } = {}) {
  const res = await execCli(['chatlist', '--json'], { timeoutMs: 35000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const risk = detectRiskSignal('猎聘', combined);
  if (risk) throw risk;
  if (!res.ok) {
    throw new Error(`读取猎聘聊天列表失败：${(res.stderr || res.stdout || '未知错误').slice(0, 200)}`);
  }
  let parsed = [];
  try {
    const data = parseLiepinJsonOutput(res.stdout);
    parsed = Array.isArray(data) ? data : (Array.isArray(data?.list) ? data.list : []);
  } catch {
    parsed = [];
  }
  const items = parsed.map((c, idx) => ({
    platform: 'liepin',
    index: idx + 1,
    imId: String(c.im_id || c.imId || c.contactId || ''),
    resumeId: String(c.resume_id || c.resumeId || ''),
    name: String(c.name || c.realName || c.cName || `猎聘会话#${idx + 1}`).trim(),
    unreadCount: Number.parseInt(c.unread_count ?? c.unreadCount ?? 0, 10) || 0,
    jobTitle: String(c.jobTitle || c.jobName || '').trim(),
    lastMessage: String(c.lastMessage || c.lastMsg || c.content || '').trim(),
    lastTime: String(c.lastTime || c.updateTime || '').trim(),
    entryType: 'chat'
  }));
  return {
    platform: 'liepin',
    badgeCount: items.reduce((sum, x) => sum + (x.unreadCount > 0 ? 1 : 0), 0),
    items
  };
}

export async function fetchLiepinUnreadInbox({ execCli = defaultExecLiepin } = {}) {
  const chatResult = await fetchLiepinRecentChats({ execCli });
  const unreadChats = chatResult.items.filter(x => x.unreadCount > 0);

  // 同时拉取猎聘 LPT 投递箱（talent），合并去重
  let talentItems = [];
  const talentRes = await execCli(['talent', '--json'], { timeoutMs: 35000 });
  const talentRisk = detectRiskSignal('猎聘', `${talentRes.stdout}\n${talentRes.stderr}`);
  if (talentRisk) throw talentRisk;
  if (talentRes.ok) {
    try {
      const data = parseLiepinJsonOutput(talentRes.stdout);
      const list = Array.isArray(data) ? data : (Array.isArray(data?.list) ? data.list : []);
      talentItems = list.map((t, idx) => ({
        platform: 'liepin',
        index: idx + 1,
        imId: String(t.im_id || t.imId || ''),
        resumeId: String(t.resume_id || t.resumeId || t.talentId || t.id || ''),
        name: String(t.name || t.realName || `猎聘投递#${idx + 1}`).trim(),
        unreadCount: 1,
        jobTitle: String(t.jobTitle || t.jobName || '').trim(),
        lastMessage: String(t.summary || '主动投递简历').trim(),
        lastTime: String(t.applyTime || t.createTime || '').trim(),
        entryType: 'talent_delivery'
      }));
    } catch {
      talentItems = [];
    }
  }

  const seen = new Set();
  const merged = [];
  for (const item of [...talentItems, ...unreadChats]) {
    const key = item.resumeId || item.imId || `${item.name}::${item.jobTitle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  return {
    platform: 'liepin',
    badgeCount: merged.length,
    unreadChatCount: unreadChats.length,
    talentDeliveryCount: talentItems.length,
    items: merged
  };
}

export async function readLiepinChatMsg({ imId, execCli = defaultExecLiepin }) {
  if (!imId) return { ok: false, resumeId: '', historyText: '' };
  const res = await execCli(['chatmsg', String(imId), '--resolve-resume', '--json'], { timeoutMs: 30000 });
  const risk = detectRiskSignal('猎聘', `${res.stdout}\n${res.stderr}`);
  if (risk) throw risk;
  if (!res.ok) return { ok: false, resumeId: '', historyText: '' };
  try {
    const data = parseLiepinJsonOutput(res.stdout);
    const msgs = Array.isArray(data?.messages) ? data.messages : (Array.isArray(data) ? data : []);
    const historyText = msgs.map(m => `${m.sender || m.from || ''}: ${m.content || m.text || ''}`).join('\n');
    return {
      ok: true,
      resumeId: String(data?.resume_id || data?.resumeId || ''),
      historyText: historyText.trim() || res.stdout.trim().slice(0, 2000)
    };
  } catch {
    return { ok: true, resumeId: '', historyText: res.stdout.trim().slice(0, 2000) };
  }
}

export async function requestLiepinResume({ resumeId, execCli = defaultExecLiepin }) {
  if (!resumeId) throw new Error('缺少猎聘 resume_id，无法索要简历');
  const res = await execCli(['request-resume', String(resumeId)], { timeoutMs: 30000 });
  const risk = detectRiskSignal('猎聘', `${res.stdout}\n${res.stderr}`);
  if (risk) throw risk;
  if (!res.ok) throw new Error(`猎聘索要简历失败：${(res.stderr || res.stdout || '').slice(0, 180)}`);
  return { ok: true, message: '已通过猎聘向候选人索要简历' };
}
