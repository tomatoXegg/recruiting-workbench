import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEDGER_COLUMNS } from '../skills/recruit-board/model.mjs';
import { cleanContext, focusRole, validateWorkspace } from '../skills/recruit-board/scripts/workspace.mjs';
import { buildRoleContext } from '../skills/recruit-board/scripts/role-context.mjs';
import { batchUpsertCandidates, getLedgerStats, serializeCSV, upsertCandidate } from '../skills/recruit-board/scripts/ledger.mjs';
import { backfillKeywords } from '../skills/recruit-board/scripts/keywords.mjs';
import { generateReport } from '../skills/recruit-board/scripts/report.mjs';
import { checkDailyStep, commitGreet, precheckGreet } from '../skills/recruit-board/scripts/daily-gate.mjs';
import { recordProgress } from '../skills/recruit-board/scripts/progress.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dailyGateCli = path.join(repoRoot, 'skills/recruit-board/scripts/daily-gate.mjs');
const reportCli = path.join(repoRoot, 'skills/recruit-board/scripts/report.mjs');
const keywordsCli = path.join(repoRoot, 'skills/recruit-board/scripts/keywords.mjs');
const workspaceCli = path.join(repoRoot, 'skills/recruit-board/scripts/workspace.mjs');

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

async function createHardGateWorkspace(t, { multiActive = false, withPendingInContext = false, unfilledInternal = false, legacyKeywordTable = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rc-hard-gates-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(path.join(root, '01-jd/_internal/logs'), { recursive: true });
  await mkdir(path.join(root, '02-sourcing'), { recursive: true });
  await mkdir(path.join(root, 'docs'), { recursive: true });

  await writeFile(path.join(root, '01-jd/fpga-dl.md'), '# FPGA工程师（数字逻辑）\n', 'utf8');
  await writeFile(path.join(root, '01-jd/hw-test.md'), '# 硬件测试工程师\n', 'utf8');
  await writeFile(path.join(root, '01-jd/_internal/hw-test.md'), '# 硬件测试 — 对内档案\n', 'utf8');
  await writeFile(path.join(root, 'docs/CHANGELOG.md'), '# 招聘工作区变更日志\n\n', 'utf8');
  await writeFile(path.join(root, 'AGENTS.md'), 'node skills/recruit-board/scripts/workspace.mjs validate --workspace .\n', 'utf8');

  const fpgaInternal = unfilledInternal
    ? [
        '# FPGA工程师（数字逻辑）— JD 对内笔记',
        '',
        '## 单岗硬条件表',
        '| 维度 | 当前生效口径 | 备注/放宽条件 |',
        '|---|---|---|',
        '| 城市与坐班 | 〔如：深圳坐班〕 | — |',
        '',
        '## 当前搜索词卡片',
        '- **当前有效词**：〔R1 待验证假设词〕'
      ].join('\n')
    : legacyKeywordTable
      ? [
          '# FPGA工程师（数字逻辑）— JD 对内笔记',
          '',
          '## 单岗硬条件表',
          '| 维度 | 当前生效口径 | 备注/放宽条件 |',
          '|---|---|---|',
          '| 城市与坐班 | 深圳坐班 | 不接受远程 |',
          '| 学历底线 | 统招本科及以上 | 不接受非全日制 |',
          '',
          '## 命脉技能（一票否决项）',
          '- 高速接口（AXI4/PCIe/JESD204B）与时序收敛实操',
          '',
          '## 排除信号（看着像、其实不对）',
          '- 纯单片机点灯或纯黑盒测试',
          '',
          '## 交互钩子（打招呼差异化话术）',
          '- **首句钩子**：看到你在高速采集板做过 JESD204B 与时序收敛，和我们示波器数字逻辑岗非常契合',
          '- **追问焦点**：目前负责的 FPGA 器件型号和最高采样率是多少？',
          '',
          '## 关键词迭代表',
          '| 轮次 | 日期 | 有效词 | 无效词 | 积极信号 | 拒绝模式 |',
          '|---|---|---|---|---|---|',
          '| R0 | 2026-11-30 | FPGA、AXI4 | 单片机 | 示波器 | 黑盒测试 |'
        ].join('\n')
      : [
          '# FPGA工程师（数字逻辑）— JD 对内笔记',
          '',
          '## 单岗硬条件表',
          '| 维度 | 当前生效口径 | 备注/放宽条件 |',
          '|---|---|---|',
          '| 城市与坐班 | 深圳坐班 | 不接受远程 |',
          '| 学历底线 | 统招本科及以上 | 不接受非全日制 |',
          '| 薪资带宽 | 15-25K·13薪 | — |',
          '',
          '## 命脉技能（一票否决项）',
          '- 高速接口（AXI4/PCIe/JESD204B）与时序收敛实操',
          '',
          '## 目标公司锚点（去哪挖）',
          '- 29所、航天南湖、普源精电',
          '',
          '## 排除信号（看着像、其实不对）',
          '- 纯单片机点灯或纯黑盒测试',
          '',
          '## 交互钩子（打招呼差异化话术）',
          '- **首句钩子**：看到你在高速采集板做过 JESD204B 与时序收敛，和我们示波器数字逻辑岗非常契合',
          '- **追问焦点**：目前负责的 FPGA 器件型号和最高采样率是多少？',
          '',
          '## 当前搜索词卡片',
          '- **当前有效词**：FPGA、JESD204B、AXI4',
          '- **已证无效词**：单片机',
          '- **积极信号**：29所、示波器',
          '- **拒绝模式**：黑盒测试',
          '- **最近更新**：2026-12-01（轮次：R0）'
        ].join('\n');

  await writeFile(path.join(root, '01-jd/_internal/fpga-dl.md'), `${fpgaInternal}\n`, 'utf8');

  const contextText = [
    '# CONTEXT.md —— 招聘工作区极简总控与唯一事实源',
    '',
    '## 一、公司与业务背景',
    '测试测量仪器研发公司（长篇背景介绍仅在 full 模式加载）。',
    '',
    '## 二、招聘底层方法论',
    '- 深度 > 广度',
    '',
    '## 三、初筛硬规则（全岗位通用）',
    '- 绝不自动在平台上点"不合适"，先落台账等用户确认。',
    '',
    '## 四、在招岗位与优先级',
    '| role_id | 岗位 | 优先级 | 状态 | 对外 JD | 对内档案 | 最近变更 |',
    '|---|---|---|---|---|---|---|',
    '| FPGA-DL | FPGA工程师（数字逻辑） | 最高 | 在招 | `01-jd/fpga-dl.md` | `01-jd/_internal/fpga-dl.md` | — |',
    `| HW-TEST | 硬件测试工程师 | 急岗 | ${multiActive ? '在招' : '暂停'} | \`01-jd/hw-test.md\` | \`01-jd/_internal/hw-test.md\` | — |`,
    '',
    '## 五、术语表',
    '| 术语 | 含义 |',
    '|---|---|',
    '| DL | 数字逻辑 |',
    '',
    '## 六、已对齐决策',
    ...(withPendingInContext ? ['- 2026-11-30 旧历史记录应迁入 CHANGELOG'] : ['- （无）']),
    '',
    '## 七、待定决策清单',
    ...(withPendingInContext
      ? ['- 待确认：杭电是否按211计', '- 待确认：李明康非全日制大专是否破例']
      : ['- （无）']),
    ''
  ].join('\n');

  await writeFile(path.join(root, 'CONTEXT.md'), contextText, 'utf8');
  await writeFile(
    path.join(root, '02-sourcing/dedup-ledger.csv'),
    serializeCSV(LEDGER_COLUMNS, [], { bom: true, eol: '\r\n' }),
    'utf8'
  );
  return root;
}

test('workspace focus 单岗聚焦切换与 clean-context 清理 CONTEXT 堆积待办', async t => {
  const root = await createHardGateWorkspace(t, { multiActive: true, withPendingInContext: true });

  const strictBefore = await validateWorkspace(root, { singleRoleOnly: true, forbidPendingInContext: true });
  assert.equal(strictBefore.ok, false);
  assert.ok(strictBefore.errors.some(e => e.code === 'MULTI_ACTIVE_ROLES'));
  assert.ok(strictBefore.errors.some(e => e.code === 'PENDING_DECISIONS_IN_CONTEXT'));

  const focused = await focusRole({ workspace: root, role: 'FPGA-DL', now: '2026-12-01T01:00:00.000Z' });
  assert.equal(focused.ok, true);
  assert.equal(focused.changed, true);
  assert.equal(focused.pausedRoles.length, 1);
  assert.equal(focused.pausedRoles[0].roleId, 'HW-TEST');

  const run = await recordProgress({
    workspace: root,
    id: 'run-clean-01',
    workflow: 'daily',
    role: 'FPGA工程师（数字逻辑）',
    trigger: 'manual',
    action: { type: 'start' }
  });
  assert.equal(run.id, 'run-clean-01');

  const cleaned = await cleanContext({ workspace: root, runId: 'run-clean-01', now: '2026-12-01T01:05:00.000Z' });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.archivedAligned.length, 1);
  assert.equal(cleaned.migratedPending.length, 2);
  assert.equal(cleaned.registeredDecisionIds.length, 2);

  const strictAfter = await validateWorkspace(root, { singleRoleOnly: true, forbidPendingInContext: true });
  assert.equal(strictAfter.ok, true, JSON.stringify(strictAfter.errors));

  const cliFocusRes = await runCli(workspaceCli, ['validate', '--workspace', root, '--single-role', '--forbid-pending']);
  assert.equal(cliFocusRes.exitCode, 0);
});

test('role-context --mode brief 精简切片并由 --require-ready 拦截未填模板占位符', async t => {
  const unfilledRoot = await createHardGateWorkspace(t, { unfilledInternal: true });
  await assert.rejects(
    () => buildRoleContext({ workspace: unfilledRoot, role: 'FPGA-DL', brief: true, requireReady: true }),
    err => err.code === 'ROLE_TEMPLATE_UNFILLED'
  );

  const readyRoot = await createHardGateWorkspace(t);
  const fullCtx = await buildRoleContext({ workspace: readyRoot, role: 'FPGA-DL', brief: false, requireReady: true });
  const briefCtx = await buildRoleContext({ workspace: readyRoot, role: 'FPGA-DL', brief: true, requireReady: true });

  assert.ok(briefCtx.stats.bundleBytes < fullCtx.stats.bundleBytes);
  assert.doesNotMatch(briefCtx.markdown, /公司与业务背景/);
  assert.doesNotMatch(briefCtx.markdown, /目标公司锚点/);
  assert.match(briefCtx.markdown, /单岗硬条件表/);
  assert.match(briefCtx.markdown, /交互钩子/);
  assert.deepEqual(briefCtx.parsedInternal.searchCard.validKeywords, ['FPGA', 'JESD204B', 'AXI4']);
});

test('ledger 支持 --inbox 暂存未梳理岗位来件、batch-upsert 批量写入与 stats 统计', async t => {
  const root = await createHardGateWorkspace(t);

  await assert.rejects(
    () => upsertCandidate({
      workspace: root,
      role: '调测工程师',
      name: '蒋孟洋',
      status: '已打招呼',
      bg: '29所整机测试',
      inbox: true
    }),
    err => err.code === 'LEDGER_INBOX_STATUS_FORBIDDEN'
  );

  const inboxRes = await upsertCandidate({
    workspace: root,
    role: '调测工程师',
    name: '蒋孟洋',
    status: '待确认',
    bg: '29所整机测试，相控阵经验',
    round: '20261201boss未读',
    inbox: true
  });
  assert.equal(inboxRes.ok, true);
  assert.match(inboxRes.row.note, /\[未梳理岗暂存\]/);

  const batchRes = await batchUpsertCandidates({
    workspace: root,
    items: [
      { role: 'FPGA-DL', name: '王强', status: '初筛通过', bg: '航天南湖 5年FPGA', rating: '⭐⭐⭐', round: '20261201boss推荐' },
      { role: 'FPGA-DL', name: '李弱', status: '初筛不合适', bg: '纯单片机点灯', rating: '⭐', round: '20261201boss推荐', note: '命中排除信号' }
    ]
  });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.processed, 2);

  const stats = await getLedgerStats({ workspace: root, role: 'FPGA-DL', roundPrefix: '20261201' });
  assert.equal(stats.matchedRows, 2);
  assert.equal(stats.byStatus['初筛通过'], 1);
  assert.equal(stats.byStatus['初筛不合适'], 1);
  assert.equal(stats.transientUnscreenedCount, 0);
});

test('daily-gate 硬门禁：拦截先打招呼后初筛、拦截终态/无核验打招呼、拦截缺台账日报与漏回填词卡', async t => {
  const root = await createHardGateWorkspace(t, { legacyKeywordTable: true });
  const runId = 'run-daily-20261201';
  await recordProgress({
    workspace: root,
    id: runId,
    workflow: 'daily',
    role: 'FPGA工程师（数字逻辑）',
    trigger: 'manual',
    action: { type: 'start' }
  });

  // 1) 未初筛入账直接打招呼 -> 必须拦截 (exit 2)
  const unscreenedGreet = await runCli(dailyGateCli, [
    'precheck-greet', '--workspace', root, '--role', 'FPGA-DL', '--name', '李明康', '--auth', '本轮允许打招呼'
  ]);
  assert.equal(unscreenedGreet.exitCode, 2);
  assert.match(unscreenedGreet.stderr, /GREET_NOT_IN_LEDGER/);

  // 2) 写入 1 位不合适、1 位通过、1 位未初筛
  await upsertCandidate({ workspace: root, role: 'FPGA-DL', name: '李明康', status: '初筛不合适', bg: '非全日制', round: '20261201boss' });
  await upsertCandidate({ workspace: root, role: 'FPGA-DL', name: '鄂小明', status: '初筛通过', bg: '5年FPGA高速采集', rating: '⭐⭐⭐', round: '20261201boss' });
  await upsertCandidate({ workspace: root, role: 'FPGA-DL', name: '未闭环人', status: '待初筛', bg: '待读正文', round: '20261201boss' });

  // 终态打招呼 -> 拦截
  await assert.rejects(
    () => precheckGreet({ workspace: root, role: 'FPGA-DL', name: '李明康', auth: '本轮允许打招呼' }),
    err => err.code === 'GREET_TERMINAL_BLOCKED'
  );

  // 无授权打招呼 -> 拦截
  await assert.rejects(
    () => precheckGreet({ workspace: root, role: 'FPGA-DL', name: '鄂小明', auth: '' }),
    err => err.code === 'GREET_AUTH_MISSING'
  );

  // 合规预检通过并返回交互钩子
  const okPre = await precheckGreet({ workspace: root, role: 'FPGA-DL', name: '鄂小明', auth: '用户回复：可以打招呼', runId });
  assert.equal(okPre.allowed, true);
  assert.match(okPre.hooks, /JESD204B/);

  // 无会话回读证据提交打招呼 -> 拦截
  await assert.rejects(
    () => commitGreet({ workspace: root, role: 'FPGA-DL', name: '鄂小明', verifiedSession: '', runId }),
    err => err.code === 'GREET_UNVERIFIED'
  );

  // 带会话回读证据原子提交打招呼 -> 同时推进台账与 run 收据
  const committed = await commitGreet({
    workspace: root,
    role: 'FPGA-DL',
    name: '鄂小明',
    verifiedSession: 'boss list 排第 1，职位 J10370，16:35 已建会话',
    runId
  });
  assert.equal(committed.ok, true);
  assert.equal(committed.status, '已打招呼');
  assert.equal(committed.runRecorded, true);

  // 3) 存在待初筛未闭环记录 -> report.mjs 硬拦截 (exit 2)
  const blockedReport = await runCli(reportCli, [
    'generate', '--workspace', root, '--date', '2026-12-01', '--role', 'FPGA-DL', '--run', runId
  ]);
  assert.equal(blockedReport.exitCode, 2);
  assert.match(blockedReport.stderr, /REPORT_UNSCREENED_REMAINING/);

  // 将「未闭环人」当场闭环后，再次生成日报成功
  await upsertCandidate({ workspace: root, role: 'FPGA-DL', name: '未闭环人', status: '初筛不合适', round: '20261201boss', note: '无FPGA经验' });
  const repRes = await generateReport({
    workspace: root,
    date: '2026-12-01',
    role: 'FPGA-DL',
    runId,
    headline: '单岗 FPGA-DL 跑通，已核验打招呼 1 人。'
  });
  assert.equal(repRes.ok, true);
  assert.equal(repRes.stats.greeted, 1);
  assert.equal(repRes.stats.rejected, 2);
  assert.match(repRes.markdown, /鄂小明/);

  // 4) 尚未回填搜索词卡片与冷日志 -> complete 硬门禁拦截 (exit 2)
  const blockedComplete = await runCli(dailyGateCli, [
    'check-step', '--workspace', root, '--target-step', 'complete', '--role', 'FPGA-DL', '--run', runId, '--date', '2026-12-01'
  ]);
  assert.equal(blockedComplete.exitCode, 2);
  assert.match(blockedComplete.stderr, /GATE_KEYWORDS_NOT_BACKFILLED/);

  // 5) 一键回填词卡（自动把旧版关键词迭代表迁移成紧凑 15 行词卡 + 追加冷日志）
  const kwCliRes = await runCli(keywordsCli, [
    'backfill', '--workspace', root, '--role', 'FPGA-DL', '--round', 'R1', '--channel', 'boss+liepin',
    '--valid', 'FPGA,JESD204B,AXI4', '--invalid', '单片机,STM32', '--positive', '29所,示波器',
    '--reject', '黑盒测试', '--date', '2026-12-01', '--run', runId
  ]);
  assert.equal(kwCliRes.exitCode, 0, kwCliRes.stderr);
  const kwJson = JSON.parse(kwCliRes.stdout);
  assert.equal(kwJson.migratedLegacyTable, true);

  const internalAfter = await readFile(path.join(root, '01-jd/_internal/fpga-dl.md'), 'utf8');
  assert.match(internalAfter, /## 当前搜索词卡片/);
  assert.doesNotMatch(internalAfter, /## 关键词迭代表/);

  const logAfter = await readFile(path.join(root, '01-jd/_internal/logs/fpga-dl-sourcing-log.md'), 'utf8');
  assert.match(logAfter, /\| 2026-12-01 \| R1 \| boss\+liepin \|/);

  // 6) 再次校验 complete 硬门禁 -> 全部通过
  const completeOk = await checkDailyStep({
    workspace: root,
    targetStep: 'complete',
    role: 'FPGA-DL',
    runId,
    date: '2026-12-01'
  });
  assert.equal(completeOk.ok, true);
  assert.equal(completeOk.readyToComplete, true);
});
