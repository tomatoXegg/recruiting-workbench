import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readRoleTable } from '../model.mjs';
import { resolveWorkspace } from './reader.mjs';
import { readLedgerEntries } from './ledger.mjs';
import { listDecisions } from './decisions.mjs';
import { recordProgress } from './progress.mjs';
import {
  ensureSafeDirectory,
  readSafeWorkspaceFile,
  sanitizeWorkspaceMessage,
  writeAtomicFile
} from './workspace-io.mjs';

const reportError = (code, message, status = 400, exitCode = 1, extra = {}) =>
  Object.assign(new Error(message), { code, status, exitCode, ...extra });

function escapeCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replaceAll('|', '｜').trim() || '—';
}

/**
 * Verifies ledger completeness against an optional run record and checks zero transient unscreened rows
 * for the scoped role / roundPrefix.
 */
export async function verifyReportPreconditions({ workspace, role, roundPrefix, runId } = {}) {
  const { root, roleIndex, entries } = await readLedgerEntries(workspace);
  const targetRole = role
    ? (roleIndex.rolesById.get(role.trim()) ?? roleIndex.rolesByName.get(role.trim()) ?? null)
    : null;
  if (role && !targetRole) {
    throw reportError('ROLE_NOT_FOUND', `未找到岗位：${role}`, 404, 1);
  }
  const prefix = typeof roundPrefix === 'string' && roundPrefix.trim() ? roundPrefix.trim() : null;

  const scoped = entries.filter(item => {
    if (targetRole && item.canonicalRole !== targetRole.canonicalRole) return false;
    if (prefix && !item.round.startsWith(prefix)) return false;
    return true;
  });

  const unscreened = scoped.filter(item => item.status === '未初筛' || item.status === '待初筛');
  if (unscreened.length > 0) {
    throw reportError(
      'REPORT_UNSCREENED_REMAINING',
      `存在 ${unscreened.length} 条未当场闭环的待初筛记录（${unscreened.slice(0, 5).map(i => `${i.name}/${i.canonicalRole}`).join('、')}），禁止生成日报，请先完成初筛落台账`,
      409,
      2,
      { unscreened: unscreened.map(i => ({ name: i.name, role: i.canonicalRole, status: i.status })) }
    );
  }

  let runRecord = null;
  if (runId) {
    const runRel = `runtime/recruit-board/runs/${runId}.json`;
    const runRes = await readSafeWorkspaceFile(root, runRel, { label: runRel, decode: true });
    if (runRes.status !== 'ok') {
      throw reportError('RUN_NOT_FOUND', `未找到轮次记录：${runId}`, 404, 1);
    }
    runRecord = JSON.parse(runRes.text);
    const ledgerByKey = new Map();
    for (const item of entries) {
      ledgerByKey.set(`${item.name}::${item.canonicalRole}`, item);
      ledgerByKey.set(`${item.name}::${item.rawRole}`, item);
    }

    const missingInLedger = [];
    const greetMismatch = [];
    for (const res of runRecord.results ?? []) {
      if (!['unread', 'screen', 'greet'].includes(res.stepId)) continue;
      let parsedPair;
      try { parsedPair = JSON.parse(res.candidateId); } catch { continue; }
      if (!Array.isArray(parsedPair) || parsedPair.length !== 2) continue;
      const [candName, candRole] = parsedPair;
      const resolvedAlias = Object.hasOwn(roleIndex.config.roleAliases, candRole)
        ? roleIndex.config.roleAliases[candRole]
        : candRole;
      const hit = ledgerByKey.get(`${candName}::${candRole}`) ?? ledgerByKey.get(`${candName}::${resolvedAlias}`);
      if (!hit) {
        missingInLedger.push({ name: candName, role: candRole, stepId: res.stepId });
      } else if (res.stepId === 'greet' && /已打招呼|已发送|已送达/.test(res.outcome ?? '') && ['screen', 'contact'].includes(hit.stage)) {
        greetMismatch.push({ name: candName, role: candRole, ledgerStatus: hit.status });
      }
    }

    if (missingInLedger.length > 0 || greetMismatch.length > 0) {
      const reasons = [];
      if (missingInLedger.length > 0) {
        reasons.push(`轮次收据中有 ${missingInLedger.length} 人未写入台账（${missingInLedger.slice(0, 5).map(m => `${m.name}/${m.role}`).join('、')}）`);
      }
      if (greetMismatch.length > 0) {
        reasons.push(`轮次收据中有 ${greetMismatch.length} 人已打招呼但台账状态未推进（${greetMismatch.slice(0, 5).map(m => `${m.name}:${m.ledgerStatus}`).join('、')}）`);
      }
      throw reportError(
        'REPORT_LEDGER_MISMATCH',
        `台账与本轮执行收据不一致，禁止出日报：${reasons.join('；')}`,
        409,
        2,
        { missingInLedger, greetMismatch }
      );
    }
  }

  return { root, roleIndex, targetRole, prefix, entries, scoped, runRecord };
}

/**
 * Deterministically renders `runtime/reports/<date>.md` strictly from `dedup-ledger.csv`, `CONTEXT.md`, and `decisions/`.
 */
export async function generateReport({
  workspace,
  date,
  role,
  roundPrefix,
  runId,
  headline,
  channelNotes,
  dryRun = false
} = {}) {
  const dateStamp = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
    ? date.trim()
    : new Date().toISOString().slice(0, 10);
  const effectivePrefix = roundPrefix ?? dateStamp.replaceAll('-', '');

  const { root, targetRole, entries, scoped } = await verifyReportPreconditions({
    workspace,
    role,
    roundPrefix: effectivePrefix,
    runId
  });

  const ctxRes = await readSafeWorkspaceFile(root, 'CONTEXT.md', { label: 'CONTEXT.md', decode: true });
  const roleRows = ctxRes.status === 'ok' ? readRoleTable(ctxRes.text).rows : [];
  const activeRoles = roleRows.filter(r => r.status === '在招');

  let openDecisions = [];
  try {
    const decRes = await listDecisions(root);
    openDecisions = (decRes.items ?? []).filter(item => ['open', 'snoozed', 'history_review'].includes(item.state));
  } catch {
    openDecisions = [];
  }

  const countBy = fn => scoped.filter(fn).length;
  const stats = {
    totalLedgerRows: entries.length,
    todayTouched: scoped.length,
    approved: countBy(i => i.status === '初筛通过'),
    greeted: countBy(i => i.status === '已打招呼' || i.status === '已回复'),
    pendingConfirm: countBy(i => i.status === '待确认'),
    rejected: countBy(i => i.stage === 'ended'),
    openDecisionsCount: openDecisions.length
  };

  const groupedByRole = new Map();
  for (const item of scoped) {
    const list = groupedByRole.get(item.canonicalRole) ?? [];
    list.push(item);
    groupedByRole.set(item.canonicalRole, list);
  }

  const lines = [
    `# 招聘日报 — ${dateStamp}`,
    '',
    '> 本日报由 `report.mjs generate` 直接从唯一事实源 `02-sourcing/dedup-ledger.csv` 与 `runtime/recruit-board/decisions/` 确定性生成，禁止手改数字。',
    '',
    '## 一、今日一句话总结',
    '',
    headline?.trim()
      ? headline.trim()
      : `今日围绕${targetRole ? `单岗「${targetRole.canonicalRole}」` : `${groupedByRole.size || activeRoles.length} 个岗位`}共处理 ${stats.todayTouched} 人：初筛通过 ${stats.approved}、已打招呼/已回复 ${stats.greeted}、待确认 ${stats.pendingConfirm}、初筛不合适/排除 ${stats.rejected}。`,
    '',
    '## 二、今日核心数字（台账自动统计）',
    '',
    '| 指标 | 数值 |',
    '|---|---|',
    `| 本日/本轮台账触达人数（轮次前缀 \`${effectivePrefix}\`） | ${stats.todayTouched} |`,
    `| 初筛通过（待沟通） | ${stats.approved} |`,
    `| 已打招呼 / 已回复 | ${stats.greeted} |`,
    `| 待确认（需人工拍板） | ${stats.pendingConfirm} |`,
    `| 初筛不合适 / 已排除 | ${stats.rejected} |`,
    `| 台账累计总行数 | ${stats.totalLedgerRows} |`,
    `| 跨轮未决事项（decisions/） | ${stats.openDecisionsCount} |`,
    '',
    '## 三、当前聚焦岗位',
    ''
  ];

  if (activeRoles.length === 0) {
    lines.push('- （当前无「在招」岗位）');
  } else {
    lines.push('| role_id | 岗位 | 优先级 | 状态 | 对内档案 |');
    lines.push('|---|---|---|---|---|');
    for (const r of activeRoles) {
      lines.push(`| ${escapeCell(r.roleId)} | ${escapeCell(r.name)} | ${escapeCell(r.priority)} | ${escapeCell(r.status)} | ${escapeCell(r.internalPath)} |`);
    }
  }

  lines.push('', '## 四、按岗人选明细（来源：dedup-ledger.csv）', '');
  if (groupedByRole.size === 0) {
    lines.push(`- （本轮次前缀 \`${effectivePrefix}\` 暂无新增或更新人选）`);
  } else {
    for (const [roleName, items] of groupedByRole.entries()) {
      lines.push(`### ${roleName}（${items.length} 人）`, '');
      lines.push('| 序号 | 姓名 | 现职/背景 | 评级 | 状态 | 来源轮次 | 备注 |');
      lines.push('|---|---|---|---|---|---|---|');
      for (const item of items) {
        lines.push(`| ${escapeCell(item.seq)} | ${escapeCell(item.name)} | ${escapeCell(item.bg)} | ${escapeCell(item.rating)} | ${escapeCell(item.status)} | ${escapeCell(item.round)} | ${escapeCell(item.note)} |`);
      }
      lines.push('');
    }
  }

  lines.push('## 五、跨轮待拍板事项（来源：runtime/recruit-board/decisions/）', '');
  if (openDecisions.length === 0) {
    lines.push('- （无未决事项）');
  } else {
    lines.push('| decisionId | 状态 | 范围 | 事项标题 |');
    lines.push('|---|---|---|---|');
    for (const dec of openDecisions) {
      lines.push(`| \`${dec.id}\` | ${escapeCell(dec.state)} | ${escapeCell(dec.identity?.scope ?? dec.context?.scope ?? 'workspace')} | ${escapeCell(dec.title)} |`);
    }
  }

  lines.push('', '## 六、渠道观察', '', channelNotes?.trim() ? channelNotes.trim() : '- （无额外渠道异常备注）', '');

  const markdown = lines.join('\n');
  const reportRelPath = `runtime/reports/${dateStamp}.md`;

  if (!dryRun) {
    const reportsDir = await ensureSafeDirectory(root, ['runtime', 'reports'], { create: true });
    await writeAtomicFile(path.join(reportsDir, `${dateStamp}.md`), Buffer.from(markdown, 'utf8'), {
      mode: 0o644,
      tempPrefix: '.daily-report'
    });

    if (runId) {
      const runRel = `runtime/recruit-board/runs/${runId}.json`;
      const runRes = await readSafeWorkspaceFile(root, runRel, { label: runRel, decode: true });
      if (runRes.status === 'ok') {
        const runData = JSON.parse(runRes.text);
        const runningStep = runData.steps?.find(s => s.status === 'running');
        if (runningStep && runningStep.id !== 'report') {
          await recordProgress({ workspace: root, id: runId, action: { type: 'complete', step: runningStep.id } });
        }
        const repStep = runData.steps?.find(s => s.id === 'report');
        if (repStep && repStep.status === 'pending') {
          await recordProgress({ workspace: root, id: runId, action: { type: 'step', step: 'report' } });
        }
        if (!repStep || repStep.status !== 'completed') {
          await recordProgress({ workspace: root, id: runId, action: { type: 'complete', step: 'report' } });
        }
      }
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    date: dateStamp,
    roundPrefix: effectivePrefix,
    reportPath: reportRelPath,
    stats,
    markdown
  };
}

function parseFlags(args, valueKeys, boolKeys) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg?.startsWith('--')) throw reportError('REPORT_INPUT_INVALID', `无效参数：${arg ?? ''}`, 400);
    const key = arg.slice(2);
    if (Object.hasOwn(flags, key)) throw reportError('REPORT_INPUT_INVALID', `重复参数：${arg}`, 400);
    if (boolKeys.includes(key)) {
      flags[key] = true;
      continue;
    }
    if (!valueKeys.includes(key)) throw reportError('REPORT_INPUT_INVALID', `未知参数：${arg}`, 400);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw reportError('REPORT_INPUT_INVALID', `参数 ${arg} 缺少取值`, 400);
    }
    flags[key] = value;
    i++;
  }
  return flags;
}

export async function reportCLI(argv) {
  const [command, ...rest] = argv;
  if (command !== 'generate') {
    throw reportError('REPORT_INPUT_INVALID', '用法：report.mjs generate --workspace <dir> [--date YYYY-MM-DD] [--role <role>] [--round-prefix YYYYMMDD] [--run <runId>] [--headline <摘要>] [--channel-notes <观察>] [--dry-run]', 400);
  }
  const flags = parseFlags(
    rest,
    ['workspace', 'date', 'role', 'round-prefix', 'run', 'headline', 'channel-notes'],
    ['dry-run']
  );
  if (!flags.workspace) throw reportError('REPORT_INPUT_INVALID', '必须显式指定 --workspace', 400);
  const res = await generateReport({
    workspace: flags.workspace,
    date: flags.date,
    role: flags.role,
    roundPrefix: flags['round-prefix'],
    runId: flags.run,
    headline: flags.headline,
    channelNotes: flags['channel-notes'],
    dryRun: Boolean(flags['dry-run'])
  });
  const { markdown: _markdown, ...summary } = res;
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const wsIdx = argv.indexOf('--workspace');
  const rawWs = wsIdx >= 0 ? argv[wsIdx + 1] : null;
  let resolvedRoot = null;
  if (rawWs) {
    try { resolvedRoot = await resolveWorkspace(rawWs); } catch { resolvedRoot = path.resolve(rawWs); }
  }
  try {
    const out = await reportCLI(argv);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } catch (error) {
    const code = error?.code ?? 'REPORT_ERROR';
    const message = sanitizeWorkspaceMessage(error?.message ?? '日报生成失败', resolvedRoot);
    process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
    process.exitCode = error?.exitCode ?? 1;
  }
}
