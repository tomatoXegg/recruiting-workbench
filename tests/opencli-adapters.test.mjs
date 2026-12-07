import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as ehireCore from '../skills/recruit-init/adapters/opencli/ehire/core.js';
import * as zhaopinCore from '../skills/recruit-init/adapters/opencli/zhaopin-hr/core.js';
import { syncOpencliAdapters } from '../skills/recruit-init/scripts/sync-opencli-adapters.mjs';
import { LEDGER_COLUMNS } from '../skills/recruit-board/model.mjs';
import { serializeCSV, upsertCandidate } from '../skills/recruit-board/scripts/ledger.mjs';
import { backfillKeywords } from '../skills/recruit-board/scripts/keywords.mjs';
import { commitGreet, precheckGreet } from '../skills/recruit-board/scripts/daily-gate.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const syncCli = path.join(repoRoot, 'skills/recruit-init/scripts/sync-opencli-adapters.mjs');
const dailyGateCli = path.join(repoRoot, 'skills/recruit-board/scripts/daily-gate.mjs');
const keywordsCli = path.join(repoRoot, 'skills/recruit-board/scripts/keywords.mjs');

async function runCli(script, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      windowsHide: true
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? ''
    };
  }
}

/**
 * Installs a lightweight mock `@jackwener/opencli` package inside `opencliHome/node_modules`
 * so synced adapters can be imported and executed directly in offline CI without global opencli.
 */
async function installMockOpencliRuntime(opencliHome) {
  const pkgDir = path.join(opencliHome, 'node_modules', '@jackwener', 'opencli');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(opencliHome, 'package.json'),
    JSON.stringify({ name: 'opencli-test-runtime', private: true, type: 'module' }, null, 2),
    'utf8'
  );
  await writeFile(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@jackwener/opencli',
      version: '0.0.0-test',
      type: 'module',
      exports: {
        './registry': './registry.js',
        './errors': './errors.js'
      }
    }, null, 2),
    'utf8'
  );
  await writeFile(
    path.join(pkgDir, 'registry.js'),
    [
      'export const Strategy = { PUBLIC: "public", LOCAL: "local", COOKIE: "cookie", INTERCEPT: "intercept", UI: "ui" };',
      'const reg = (globalThis.__test_opencli_registry__ ??= new Map());',
      'export function cli(cmd) {',
      '  if (cmd.access !== "read" && cmd.access !== "write") throw new Error(`Missing access on ${cmd.site}/${cmd.name}`);',
      '  reg.set(`${cmd.site}/${cmd.name}`, cmd);',
      '  return cmd;',
      '}',
      'export function getRegistry() { return reg; }'
    ].join('\n'),
    'utf8'
  );
  await writeFile(
    path.join(pkgDir, 'errors.js'),
    [
      'export class CliError extends Error {',
      '  constructor(code, message, hint, exitCode = 1) { super(message); this.code = code; this.hint = hint; this.exitCode = exitCode; }',
      '}',
      'export class ArgumentError extends CliError { constructor(msg, hint) { super("ARGUMENT", msg, hint, 2); } }',
      'export class EmptyResultError extends CliError { constructor(cmd, hint) { super("EMPTY_RESULT", `${cmd} returned no data`, hint, 66); } }',
      'export class CommandExecutionError extends CliError { constructor(msg, hint) { super("COMMAND_EXEC", msg, hint, 1); } }',
      'export class AuthRequiredError extends CliError { constructor(domain, msg) { super("AUTH_REQUIRED", msg || `Not logged in to ${domain}`, domain, 77); } }',
      'export class TimeoutError extends CliError { constructor(label, secs) { super("TIMEOUT", `${label} timed out after ${secs}s`, "", 75); } }'
    ].join('\n'),
    'utf8'
  );
}

function createMockPage({
  cookies = [{ name: 'sid', value: 'ok' }],
  currentUrl = 'https://ehire.51job.com/Jobs/JobSearchPost.aspx',
  title = '网才招聘后台',
  bodySnippet = '正常页面内容',
  intercepted = [],
  evaluateQueue = []
} = {}) {
  let evalIdx = 0;
  let capturedSent = false;
  const calls = { goto: [], installInterceptor: [], wait: [] };
  return {
    calls,
    async getCookies() { return cookies; },
    async goto(url) { calls.goto.push(url); currentUrl = url; },
    async wait(secs) { calls.wait.push(secs); },
    async installInterceptor(pattern) { calls.installInterceptor.push(pattern); },
    async getInterceptedRequests() {
      if (capturedSent) return [];
      capturedSent = true;
      return intercepted;
    },
    async evaluate(js) {
      if (evalIdx < evaluateQueue.length) {
        const next = evaluateQueue[evalIdx++];
        return typeof next === 'function' ? next(js) : next;
      }
      if (js.includes('bodySnippet')) {
        return { url: currentUrl, title, bodySnippet };
      }
      return {};
    }
  };
}

test('ehire 与 zhaopin-hr core 护栏：严禁 C 端域名、物理隔离扣点接口、拦截 WAF 与扣点弹层、禁止 silent-clamp', () => {
  // 1) B 端 vs C 端隔离
  assert.throws(() => ehireCore.assertBEndUrl('https://we.51job.com/pc/search'), /B_END_BOUNDARY_VIOLATION/);
  assert.throws(() => ehireCore.assertBEndUrl('https://search.51job.com/list/000000'), /B_END_BOUNDARY_VIOLATION/);
  assert.equal(ehireCore.assertBEndUrl('https://ehire.51job.com/Candidate/ResumeView.aspx'), 'https://ehire.51job.com/Candidate/ResumeView.aspx');

  assert.throws(() => zhaopinCore.assertBEndUrl('https://sou.zhaopin.com/?jl=489'), /B_END_BOUNDARY_VIOLATION/);
  assert.throws(() => zhaopinCore.assertBEndUrl('https://www.zhaopin.com/'), /B_END_BOUNDARY_VIOLATION/);
  assert.equal(zhaopinCore.assertBEndUrl('https://rd6.zhaopin.com/app/position/list'), 'https://rd6.zhaopin.com/app/position/list');

  // 2) 只读简历物理隔离扣点/下载/查看联系方式 URL
  assert.throws(() => ehireCore.assertReadOnlyResumeUrl('https://ehire.51job.com/api/resume/download?id=1'), /CREDIT_ENDPOINT_BLOCKED/);
  assert.throws(() => ehireCore.assertReadOnlyResumeUrl('https://ehire.51job.com/api/getPhone?id=1'), /CREDIT_ENDPOINT_BLOCKED/);
  assert.throws(() => zhaopinCore.assertReadOnlyResumeUrl('https://rd6.zhaopin.com/api/resume/unlockContact'), /CREDIT_ENDPOINT_BLOCKED/);
  assert.throws(() => zhaopinCore.assertReadOnlyResumeUrl('https://rd6.zhaopin.com/api/order-create'), /CREDIT_ENDPOINT_BLOCKED/);

  // 3) 扣点弹层硬熔断检测
  assert.equal(ehireCore.detectCreditPrompt('本次操作将扣除1个简历下载数，是否继续？').detected, true);
  assert.equal(ehireCore.detectCreditPrompt('查看联系方式需要消耗点数').detected, true);
  assert.equal(zhaopinCore.detectCreditPrompt('确认消耗2个智联币并继续沟通？').detected, true);
  assert.equal(zhaopinCore.detectCreditPrompt('脱敏在线简历预览').detected, false);

  // 4) WAF / 登录检测
  assert.equal(ehireCore.detectWafOrAuth('https://ehire.51job.com/punish?x5secdata=abc').kind, 'waf');
  assert.equal(ehireCore.detectWafOrAuth('请先登录 MainLogin').kind, 'auth');
  assert.equal(zhaopinCore.detectRiskOrAuth('https://passport.zhaopin.com/login').kind, 'auth');
  assert.equal(zhaopinCore.detectRiskOrAuth('系统检测到访问过于频繁，请完成滑动验证').kind, 'risk');

  // 5) 禁止 silent clamp
  assert.throws(() => ehireCore.normalizeLimit(0, 20, 50), err => err.coreErrorKind === 'ARGUMENT');
  assert.throws(() => ehireCore.normalizeLimit(999, 20, 50), err => err.coreErrorKind === 'ARGUMENT');
  assert.throws(() => zhaopinCore.normalizePositiveInteger(-1, 1, 'page'), err => err.coreErrorKind === 'ARGUMENT');
});

test('sync-opencli-adapters 同步 ehire/zhaopin-hr、保护已有 sites 记忆并拒绝 C 端站点名', async t => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'rc-opencli-home-'));
  t.after(() => rm(tmpHome, { recursive: true, force: true }));

  // 拒绝 C 端命名
  const forbidden = await runCli(syncCli, ['--opencli-home', tmpHome, '--sites', '51job']);
  assert.equal(forbidden.exitCode, 2);
  assert.match(forbidden.stderr, /OPENCLI_C_SIDE_FORBIDDEN/);

  // --check 在同步前应报告未同步 (exit 1)
  const checkBefore = await runCli(syncCli, ['--opencli-home', tmpHome, '--check', '--json']);
  assert.equal(checkBefore.exitCode, 1);
  assert.equal(JSON.parse(checkBefore.stdout).inSync, false);

  // 首次同步
  const synced = await syncOpencliAdapters({ opencliHome: tmpHome });
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.sites, ['ehire', 'zhaopin-hr']);
  assert.ok(synced.pendingChanges > 0);

  // 模拟用户真机抓包后修改 endpoints.json，二次同步不得覆盖
  const userEndpointFile = path.join(tmpHome, 'sites', 'ehire', 'endpoints.json');
  await writeFile(userEndpointFile, JSON.stringify({ verified_at: '2026-12-05', custom: true }), 'utf8');

  const resync = await syncOpencliAdapters({ opencliHome: tmpHome });
  assert.equal(resync.inSync, true);
  const preserved = JSON.parse(await readFile(userEndpointFile, 'utf8'));
  assert.equal(preserved.verified_at, '2026-12-05');
  assert.equal(preserved.custom, true);

  // --check 同步后通过 (exit 0)
  const checkAfter = await runCli(syncCli, ['--opencli-home', tmpHome, '--check', '--json']);
  assert.equal(checkAfter.exitCode, 0);
  assert.equal(JSON.parse(checkAfter.stdout).inSync, true);
});

test('12 个 OpenCLI B 端 adapter 模块加载、列契约、免费脱敏简历、--dry-run 与扣点硬熔断回归', async t => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'rc-opencli-run-'));
  t.after(() => rm(tmpHome, { recursive: true, force: true }));

  await syncOpencliAdapters({ opencliHome: tmpHome });
  await installMockOpencliRuntime(tmpHome);

  globalThis.__test_opencli_registry__ = new Map();
  const commands = ['joblist', 'inbox', 'search', 'resume', 'chatmsg', 'greet'];
  for (const site of ['ehire', 'zhaopin-hr']) {
    for (const cmd of commands) {
      const fileUrl = `${pathToFileURL(path.join(tmpHome, 'clis', site, `${cmd}.js`)).href}?t=${Date.now()}`;
      await import(fileUrl);
    }
  }

  const registry = globalThis.__test_opencli_registry__;
  assert.equal(registry.size, 12);

  // 契约元数据校验
  for (const site of ['ehire', 'zhaopin-hr']) {
    for (const cmd of commands) {
      const def = registry.get(`${site}/${cmd}`);
      assert.ok(def, `Missing command ${site}/${cmd}`);
      assert.equal(def.browser, true, `${site}/${cmd} must run in headful browser`);
      assert.equal(def.siteSession, 'persistent', `${site}/${cmd} must reuse persistent session`);
      assert.equal(def.access, cmd === 'greet' ? 'write' : 'read');
      if (site === 'zhaopin-hr' && cmd !== 'greet') {
        assert.equal(def.strategy, 'intercept', `zhaopin-hr/${cmd} must use Strategy.INTERCEPT`);
      }
    }
  }

  // ehire search & resume (columns 严格对齐 + 免费脱敏零扣点)
  const ehireSearch = registry.get('ehire/search');
  const searchRows = await ehireSearch.func(
    createMockPage({
      intercepted: [{ candidates: [{ resumeId: 'E1001', candidateName: '张*', age: 30, workYear: '6年', education: '本科', city: '深圳', lastJobTitle: 'FPGA工程师', lastCompany: '某仪器厂', expectSalary: '22K', activeTime: '今日活跃' }] }]
    }),
    { keyword: 'FPGA', page: 1, limit: 10 }
  );
  assert.equal(searchRows.length, 1);
  assert.deepEqual(Object.keys(searchRows[0]), ehireSearch.columns);

  const ehireResume = registry.get('ehire/resume');
  const resumeRows = await ehireResume.func(
    createMockPage({
      intercepted: [{ data: { resumeId: 'E1001', candidateName: '张*', age: 30, workYear: '6年', degree: '本科', city: '深圳', expectSalary: '22K', workExperience: '负责高速采集板 FPGA 逻辑开发', education: '华科 电子信息', skills: ['FPGA', 'AXI4'] } }]
    }),
    { candidateId: 'E1001' }
  );
  assert.equal(resumeRows.length, 1);
  assert.deepEqual(Object.keys(resumeRows[0]), ehireResume.columns);
  assert.equal(resumeRows[0].desensitized, true);
  assert.equal(resumeRows[0].creditConsumed, 0);

  // ehire resume 命中扣点提示必须立刻熔断
  await assert.rejects(
    () => ehireResume.func(
      createMockPage({ bodySnippet: '查看该候选人完整简历需扣除1个下载数，是否确认扣除？' }),
      { candidateId: 'E1001' }
    ),
    err => err.code === 'COMMAND_EXEC' && /CREDIT_DEDUCTION_BLOCKED/.test(err.message)
  );

  // zhaopin-hr search + chatmsg (Strategy.INTERCEPT)
  const zpSearch = registry.get('zhaopin-hr/search');
  const zpPage = createMockPage({
    currentUrl: 'https://rd6.zhaopin.com/app/search/index',
    intercepted: [{ talents: [{ resumeNumber: 'ZP8801', userName: '李*', age: 29, workYears: '5年', eduLevel: '硕士', cityName: '杭州', jobTitle: '数字IC验证', companyName: '某芯片厂', desiredSalary: '25K', activeTag: '本周活跃' }] }]
  });
  const zpRows = await zpSearch.func(zpPage, { keyword: 'FPGA', page: 1, limit: 10 });
  assert.equal(zpPage.calls.installInterceptor[0], 'search');
  assert.equal(zpRows.length, 1);
  assert.deepEqual(Object.keys(zpRows[0]), zpSearch.columns);

  // 空结果抛 EmptyResultError (exit 66)，绝不 return []
  await assert.rejects(
    () => zpSearch.func(createMockPage({ currentUrl: 'https://rd6.zhaopin.com/app/search/index', intercepted: [] }), { keyword: '无命中词', page: 1, limit: 10 }),
    err => err.code === 'EMPTY_RESULT' && err.exitCode === 66
  );

  // greet 安全契约：无 --dry-run 且缺 --confirm/--auth 直接拒绝 (exit 2)
  const zpGreet = registry.get('zhaopin-hr/greet');
  await assert.rejects(
    () => zpGreet.func(createMockPage({ currentUrl: 'https://rd6.zhaopin.com/resume/detail' }), { candidateId: 'ZP8801', message: '您好' }),
    err => err.code === 'ARGUMENT' && err.exitCode === 2
  );

  // greet --dry-run 仅预演不发送
  const dryRes = await zpGreet.func(
    createMockPage({
      currentUrl: 'https://rd6.zhaopin.com/resume/detail',
      evaluateQueue: [
        { url: 'https://rd6.zhaopin.com/resume/detail?resumeNumber=ZP8801', title: '智联简历', bodySnippet: '免费脱敏预览' },
        { dialogText: '', targetName: '李*', hasTrigger: true, triggerLabel: '打招呼' }
      ]
    }),
    { candidateId: 'ZP8801', message: '您好，看到您有高速接口背景', 'dry-run': true }
  );
  assert.equal(dryRes.length, 1);
  assert.deepEqual(Object.keys(dryRes[0]), zpGreet.columns);
  assert.equal(dryRes[0].mode, 'dry_run');
  assert.equal(dryRes[0].sent, false);
  assert.equal(dryRes[0].creditGuard, 'passed');

  // greet 遇扣点/智联币弹层硬熔断
  const ehireGreet = registry.get('ehire/greet');
  await assert.rejects(
    () => ehireGreet.func(
      createMockPage({
        currentUrl: 'https://ehire.51job.com/Candidate/ResumeView.aspx',
        evaluateQueue: [
          { url: 'https://ehire.51job.com/Candidate/ResumeView.aspx?hidUserID=E1001', title: '简历预览', bodySnippet: '正常预览' },
          { dialogText: '本操作将消耗1个沟通点数，点数不足请去充值', targetName: '张*', hasTrigger: true, triggerLabel: '立即沟通' }
        ]
      }),
      { candidateId: 'E1001', message: '您好', confirm: true, auth: '用户本轮同意打招呼' }
    ),
    err => err.code === 'COMMAND_EXEC' && /CREDIT_DEDUCTION_BLOCKED/.test(err.message)
  );
});

test('daily-gate.mjs 与 keywords.mjs 支持 ehire / zhaopin-hr 并拦截 C 端误用', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rc-bside-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(path.join(root, '01-jd/_internal/logs'), { recursive: true });
  await mkdir(path.join(root, '02-sourcing'), { recursive: true });
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, '01-jd/fpga-dl.md'), '# FPGA工程师\n', 'utf8');
  await writeFile(
    path.join(root, '01-jd/_internal/fpga-dl.md'),
    [
      '# FPGA工程师 — 对内笔记',
      '## 单岗硬条件表',
      '| 维度 | 当前生效口径 | 备注/放宽条件 |',
      '|---|---|---|',
      '| 城市 | 深圳 | — |',
      '## 命脉技能',
      '- 高速接口 AXI4 / JESD204B',
      '## 排除信号',
      '- 纯单片机',
      '## 交互钩子',
      '- 首句提及 JESD204B',
      '## 当前搜索词卡片',
      '- **当前有效词**：FPGA、AXI4'
    ].join('\n'),
    'utf8'
  );
  await writeFile(
    path.join(root, 'CONTEXT.md'),
    [
      '# CONTEXT.md',
      '## 四、在招岗位与优先级',
      '| role_id | 岗位 | 优先级 | 状态 | 对外 JD | 对内档案 | 最近变更 |',
      '|---|---|---|---|---|---|---|',
      '| FPGA-DL | FPGA工程师 | 最高 | 在招 | `01-jd/fpga-dl.md` | `01-jd/_internal/fpga-dl.md` | — |',
      '## 七、待定决策清单',
      '- （无）'
    ].join('\n'),
    'utf8'
  );
  await writeFile(
    path.join(root, '02-sourcing/dedup-ledger.csv'),
    serializeCSV(LEDGER_COLUMNS, [], { bom: true, eol: '\r\n' }),
    'utf8'
  );

  await upsertCandidate({
    workspace: root,
    role: 'FPGA-DL',
    name: '陈明',
    status: '初筛通过',
    bg: '6年FPGA',
    rating: '⭐⭐⭐',
    round: '20261205ehire',
    note: 'eid=E1001'
  });

  // 1) C 端渠道名在 precheck-greet / commit-greet / keywords.mjs 均被拦截
  const badPre = await runCli(dailyGateCli, [
    'precheck-greet', '--workspace', root, '--role', 'FPGA-DL', '--name', '陈明', '--auth', '本轮允许', '--channel', '51job'
  ]);
  assert.equal(badPre.exitCode, 2);
  assert.match(badPre.stderr, /CHANNEL_C_SIDE_FORBIDDEN/);

  const badKw = await runCli(keywordsCli, [
    'backfill', '--workspace', root, '--role', 'FPGA-DL', '--round', 'R1', '--channel', 'boss+zhaopin', '--valid', 'FPGA'
  ]);
  assert.equal(badKw.exitCode, 2);
  assert.match(badKw.stderr, /KEYWORDS_CHANNEL_FORBIDDEN/);

  // 2) B 端 ehire precheck -> chatmsg 回读证据 -> commit-greet 闭环
  const preOk = await precheckGreet({
    workspace: root,
    role: 'FPGA-DL',
    name: '陈明',
    auth: '用户本轮同意打招呼',
    channel: 'ehire'
  });
  assert.equal(preOk.allowed, true);
  assert.equal(preOk.channel, 'ehire');
  assert.equal(preOk.channelPolicy.creditCircuitBreaker, true);
  assert.match(preOk.channelPolicy.verifyCommand, /opencli ehire chatmsg/);

  const commitOk = await commitGreet({
    workspace: root,
    role: 'FPGA-DL',
    name: '陈明',
    channel: 'ehire',
    verifiedSession: 'opencli ehire chatmsg E1001 回读 16:40 已送达'
  });
  assert.equal(commitOk.ok, true);
  assert.equal(commitOk.channel, 'ehire');
  assert.equal(commitOk.status, '已打招呼');

  // 3) keywords.mjs 支持四渠道组合回填
  const kwOk = await backfillKeywords({
    workspace: root,
    role: 'FPGA-DL',
    round: 'R2',
    channel: 'boss+liepin+ehire+zhaopin-hr',
    valid: 'FPGA,AXI4',
    date: '2026-12-05'
  });
  assert.equal(kwOk.ok, true);
  assert.equal(kwOk.channel, 'boss+liepin+ehire+zhaopin-hr');
  const logText = await readFile(path.join(root, kwOk.logPath), 'utf8');
  assert.match(logText, /boss\+liepin\+ehire\+zhaopin-hr/);
});

test('resume-review SKILL.md 包含 51job 与智联邮件域名白名单与查询词', async () => {
  const skillText = await readFile(path.join(repoRoot, 'skills/resume-review/SKILL.md'), 'utf8');
  assert.match(skillText, /\+triage --query "51job"/);
  assert.match(skillText, /\+triage --query "zhaopinmail"/);
  assert.match(skillText, /\.51job\.com/);
  assert.match(skillText, /\.zhaopinmail\.com/);
  assert.match(skillText, /\.zhaopin\.com/);
});
