import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveWorkspace } from './reader.mjs';
import { validateWorkspace } from './workspace.mjs';
import { buildRoleContext } from './role-context.mjs';
import { lookupCandidates, readLedgerEntries, upsertCandidate } from './ledger.mjs';
import { verifyReportPreconditions } from './report.mjs';
import { recordProgress } from './progress.mjs';
import { readSafeWorkspaceFile, sanitizeWorkspaceMessage } from './workspace-io.mjs';

const VALID_TARGET_STEPS = new Set(['sourcing', 'screen', 'greet', 'report', 'complete']);
export const SUPPORTED_CHANNELS = Object.freeze(['boss', 'liepin', 'ehire', 'zhaopin-hr']);
const FORBIDDEN_C_SIDE_CHANNELS = new Set(['51job', 'we.51job.com', 'zhaopin', 'sou.zhaopin.com']);

const CHANNEL_GREET_POLICIES = {
  boss: {
    channel: 'boss',
    verifyCommand: 'boss list',
    dryRunSupported: true,
    creditCircuitBreaker: false
  },
  liepin: {
    channel: 'liepin',
    verifyCommand: 'liepin chatmsg',
    dryRunSupported: false,
    creditCircuitBreaker: false
  },
  ehire: {
    channel: 'ehire',
    domain: 'ehire.51job.com',
    verifyCommand: 'opencli ehire chatmsg <candidateId>',
    dryRunCommand: 'opencli ehire greet <candidateId> --message "<话术>" --dry-run',
    dryRunSupported: true,
    creditCircuitBreaker: true,
    headfulOnly: true
  },
  'zhaopin-hr': {
    channel: 'zhaopin-hr',
    domain: 'rd6.zhaopin.com',
    verifyCommand: 'opencli zhaopin-hr chatmsg <candidateId>',
    dryRunCommand: 'opencli zhaopin-hr greet <candidateId> --message "<话术>" --dry-run',
    dryRunSupported: true,
    creditCircuitBreaker: true,
    headfulOnly: true
  }
};

const gateError = (code, message, status = 409, exitCode = 2, extra = {}) =>
  Object.assign(new Error(message), { code, status, exitCode, ...extra });

export function normalizeChannel(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const token = String(raw).trim().toLowerCase();
  if (FORBIDDEN_C_SIDE_CHANNELS.has(token)) {
    throw gateError(
      'CHANNEL_C_SIDE_FORBIDDEN',
      `禁止使用 C 端渠道名「${token}」：前程无忧与智联必须严格使用 B 端渠道 ehire（ehire.51job.com）或 zhaopin-hr（rd6.zhaopin.com）`,
      400,
      2
    );
  }
  if (!SUPPORTED_CHANNELS.includes(token)) {
    throw gateError(
      'CHANNEL_INVALID',
      `无效渠道「${token}」（支持：${SUPPORTED_CHANNELS.join(' | ')}）`,
      400,
      1
    );
  }
  return token;
}

/**
 * Hard state-machine precondition gate for daily recruiting steps.
 * Blocks progression with exit code 2 whenever mandatory prior artifacts or invariants are missing.
 */
export async function checkDailyStep({
  workspace,
  targetStep,
  role,
  runId,
  date,
  roundPrefix,
  singleRoleOnly = true
} = {}) {
  if (!VALID_TARGET_STEPS.has(targetStep)) {
    throw gateError('GATE_INVALID_STEP', `无效目标步骤：${targetStep}（支持 sourcing|screen|greet|report|complete）`, 400, 1);
  }
  const root = await resolveWorkspace(workspace);
  const dateStamp = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
    ? date.trim()
    : new Date().toISOString().slice(0, 10);
  const effectivePrefix = roundPrefix ?? dateStamp.replaceAll('-', '');

  const checkWorkspaceAndRole = async () => {
    const val = await validateWorkspace(root, {
      singleRoleOnly,
      forbidPendingInContext: true
    });
    if (!val.ok) {
      const codes = val.errors.map(e => `${e.code}: ${e.message}`).join('；');
      throw gateError('GATE_WORKSPACE_INVALID', `工作区未通过硬校验，禁止进入 ${targetStep}：${codes}`, 409, 2, {
        errors: val.errors,
        remediation: '请先运行 workspace.mjs focus / clean-context / validate 修复全部错误'
      });
    }
    if (!role) {
      throw gateError('GATE_ROLE_REQUIRED', `进入 ${targetStep} 必须指定单一目标岗位（--role）`, 400, 2);
    }
    let ctx;
    try {
      ctx = await buildRoleContext({ workspace: root, role, brief: true, requireReady: true });
    } catch (error) {
      throw gateError(error.code ?? 'GATE_ROLE_NOT_READY', error.message, 409, 2, {
        remediation: '请先单开 /recruit-grill 会话补齐单岗硬条件表、命脉技能与搜索词卡片，并确保岗位状态为「在招」'
      });
    }
    return { val, ctx };
  };

  if (targetStep === 'sourcing' || targetStep === 'screen') {
    const { ctx } = await checkWorkspaceAndRole();
    return {
      ok: true,
      targetStep,
      role: ctx.role,
      bundleBytes: ctx.stats.bundleBytes,
      validKeywords: ctx.parsedInternal.searchCard.validKeywords
    };
  }

  if (targetStep === 'greet') {
    const { ctx } = await checkWorkspaceAndRole();
    const { entries } = await readLedgerEntries(root);
    const approved = entries.filter(
      item => item.canonicalRole === ctx.role.name && item.status === '初筛通过'
    );
    if (approved.length === 0) {
      throw gateError(
        'GATE_NO_APPROVED_CANDIDATES',
        `岗位「${ctx.role.name}」在台账中尚无「初筛通过」人选，禁止进入打招呼阶段`,
        409,
        2,
        { remediation: '请先完成初筛并通过 ledger.mjs upsert 写入「初筛通过」' }
      );
    }
    return {
      ok: true,
      targetStep,
      role: ctx.role,
      approvedCount: approved.length,
      approvedNames: approved.map(a => a.name)
    };
  }

  if (targetStep === 'report') {
    const verified = await verifyReportPreconditions({
      workspace: root,
      role,
      roundPrefix: effectivePrefix,
      runId
    });
    return {
      ok: true,
      targetStep,
      date: dateStamp,
      roundPrefix: effectivePrefix,
      scopedCount: verified.scoped.length
    };
  }

  // targetStep === 'complete'
  await verifyReportPreconditions({
    workspace: root,
    role,
    roundPrefix: effectivePrefix,
    runId
  });

  const reportRel = `runtime/reports/${dateStamp}.md`;
  const reportRes = await readSafeWorkspaceFile(root, reportRel, { label: reportRel, decode: true });
  if (reportRes.status !== 'ok') {
    throw gateError(
      'GATE_REPORT_MISSING',
      `缺少今日日报文件 ${reportRel}，禁止结束本轮任务`,
      409,
      2,
      { remediation: `请先运行 report.mjs generate --workspace <dir> --date ${dateStamp}` }
    );
  }

  if (role) {
    const ctx = await buildRoleContext({ workspace: root, role, brief: true, requireReady: false });
    let keywordsExplicitlySkipped = false;
    if (runId) {
      const runRel = `runtime/recruit-board/runs/${runId}.json`;
      const runRes = await readSafeWorkspaceFile(root, runRel, { label: runRel, decode: true });
      if (runRes.status === 'ok') {
        const runData = JSON.parse(runRes.text);
        const kwStep = runData.steps?.find(s => s.id === 'keywords');
        if (kwStep?.status === 'skipped' && kwStep.reason) {
          keywordsExplicitlySkipped = true;
        }
      }
    }
    if (!keywordsExplicitlySkipped) {
      const logRel = ctx.sourcingLog.path;
      const logRes = logRel
        ? await readSafeWorkspaceFile(root, logRel, { label: logRel, decode: true })
        : { status: 'missing' };
      if (logRes.status !== 'ok' || !logRes.text.includes(`| ${dateStamp} |`)) {
        throw gateError(
          'GATE_KEYWORDS_NOT_BACKFILLED',
          `岗位「${ctx.role.name}」尚未回填 ${dateStamp} 的寻源冷日志与搜索词卡片（${logRel ?? '未知日志路径'}），禁止结束本轮`,
          409,
          2,
          { remediation: `请先运行 keywords.mjs backfill --workspace <dir> --role ${ctx.role.roleId ?? ctx.role.name} --date ${dateStamp} --round <轮次> --valid <有效词>` }
        );
      }
    }
  }

  return {
    ok: true,
    targetStep: 'complete',
    date: dateStamp,
    reportPath: reportRel,
    readyToComplete: true
  };
}

/**
 * Hard pre-check before sending any outbound greeting to a candidate.
 * Refuses unless explicit current-run auth is present AND candidate is already in ledger with status「初筛通过」.
 */
export async function precheckGreet({ workspace, role, name, auth, channel, runId } = {}) {
  const root = await resolveWorkspace(workspace);
  const candidateName = typeof name === 'string' ? name.trim() : '';
  const roleQuery = typeof role === 'string' ? role.trim() : '';
  const authText = typeof auth === 'string' ? auth.trim() : '';
  const normalizedChannel = normalizeChannel(channel);

  if (!roleQuery || !candidateName) {
    throw gateError('GREET_INPUT_INVALID', '必须提供 --role 与 --name', 400, 1);
  }
  if (!authText) {
    throw gateError(
      'GREET_AUTH_MISSING',
      '缺少本轮用户打招呼明确授权摘要（--auth），禁止未经授权向候选人打招呼',
      403,
      2,
      { remediation: '请先获取用户本轮明确授权，并将授权原话摘要传入 --auth' }
    );
  }

  const lookup = await lookupCandidates({ workspace: root, name: candidateName, role: roleQuery });
  const exact = lookup.matches.filter(m => m.name === candidateName);
  if (exact.length === 0) {
    throw gateError(
      'GREET_NOT_IN_LEDGER',
      `候选人「${candidateName}」尚未写入台账，严禁先打招呼后初筛！请先完成初筛并用 ledger.mjs upsert 写入「初筛通过」`,
      409,
      2
    );
  }
  const candidate = exact[0];
  if (candidate.terminal) {
    throw gateError(
      'GREET_TERMINAL_BLOCKED',
      `候选人「${candidateName}」在台账中已处于终态「${candidate.status}」，严禁打招呼`,
      409,
      2
    );
  }
  if (candidate.stage === 'talking' || candidate.stage === 'interview' || candidate.stage === 'offer') {
    throw gateError(
      'GREET_ALREADY_CONTACTED',
      `候选人「${candidateName}」当前状态为「${candidate.status}」（已触达），禁止重复打招呼`,
      409,
      2
    );
  }
  if (candidate.status !== '初筛通过') {
    throw gateError(
      'GREET_STATUS_NOT_APPROVED',
      `候选人「${candidateName}」当前台账状态为「${candidate.status}」，只有状态为「初筛通过」才允许打招呼`,
      409,
      2
    );
  }

  const ctx = await buildRoleContext({ workspace: root, role: roleQuery, brief: true, requireReady: false });

  return {
    ok: true,
    allowed: true,
    runId: runId ?? null,
    auth: authText,
    ...(normalizedChannel ? { channel: normalizedChannel, channelPolicy: CHANNEL_GREET_POLICIES[normalizedChannel] } : {}),
    candidate: {
      name: candidate.name,
      roleId: candidate.roleId,
      canonicalRole: candidate.canonicalRole,
      status: candidate.status,
      rating: candidate.rating,
      bg: candidate.bg
    },
    hooks: ctx.parsedInternal.hooks || '（对内档案未配置「交互钩子」，请结合候选人背景撰写差异化首句）'
  };
}

/**
 * Atomically commits a verified outbound greeting to both `dedup-ledger.csv` and the active run's `greet` receipt.
 * Requires `--verified-session` evidence from `boss list` / `liepin chatmsg` / `opencli ehire chatmsg` / `opencli zhaopin-hr chatmsg`
 * to prevent silent-failure false positives.
 */
export async function commitGreet({ workspace, role, name, verifiedSession, channel, round, runId } = {}) {
  const root = await resolveWorkspace(workspace);
  const candidateName = typeof name === 'string' ? name.trim() : '';
  const roleQuery = typeof role === 'string' ? role.trim() : '';
  const evidence = typeof verifiedSession === 'string' ? verifiedSession.trim() : '';
  const normalizedChannel = normalizeChannel(channel);

  if (!roleQuery || !candidateName) {
    throw gateError('GREET_INPUT_INVALID', '必须提供 --role 与 --name', 400, 1);
  }
  if (!evidence) {
    throw gateError(
      'GREET_UNVERIFIED',
      '缺少平台会话回读核验证据（--verified-session），CLI 显示成功不算数，必须回读 boss list / liepin chatmsg / opencli ehire chatmsg / opencli zhaopin-hr chatmsg 后再提交',
      409,
      2
    );
  }

  const lookup = await lookupCandidates({ workspace: root, name: candidateName, role: roleQuery });
  const exact = lookup.matches.filter(m => m.name === candidateName);
  if (exact.length === 0) {
    throw gateError('GREET_NOT_IN_LEDGER', `候选人「${candidateName}」不在台账中，无法提交已打招呼`, 409, 2);
  }
  const candidate = exact[0];
  if (candidate.status !== '初筛通过' && candidate.status !== '已打招呼') {
    throw gateError(
      'GREET_STATUS_NOT_APPROVED',
      `候选人「${candidateName}」当前台账状态为「${candidate.status}」，仅允许从「初筛通过」推进至「已打招呼」`,
      409,
      2
    );
  }

  const updated = await upsertCandidate({
    workspace: root,
    role: roleQuery,
    name: candidateName,
    status: '已打招呼',
    round: round ?? candidate.round,
    note: normalizedChannel ? `已核验会话（${normalizedChannel}）：${evidence}` : `已核验会话：${evidence}`
  });

  let runRecorded = false;
  if (runId) {
    const runRel = `runtime/recruit-board/runs/${runId}.json`;
    const runRes = await readSafeWorkspaceFile(root, runRel, { label: runRel, decode: true });
    if (runRes.status === 'ok') {
      const runData = JSON.parse(runRes.text);
      const runningStep = runData.steps?.find(s => s.status === 'running');
      if (runningStep && runningStep.id !== 'greet') {
        await recordProgress({ workspace: root, id: runId, action: { type: 'complete', step: runningStep.id } });
      }
      const greetStep = runData.steps?.find(s => s.id === 'greet');
      if (greetStep && greetStep.status === 'pending') {
        await recordProgress({ workspace: root, id: runId, action: { type: 'step', step: 'greet' } });
      }
      await recordProgress({
        workspace: root,
        id: runId,
        action: {
          type: 'result',
          result: {
            id: `greet-${candidate.seq}-${Date.now()}`,
            stepId: 'greet',
            candidateId: JSON.stringify([candidate.name, candidate.rawRole]),
            action: '打招呼并回读会话核验',
            outcome: '已打招呼',
            attention: 'none',
            nextAction: '等待候选人回复'
          }
        }
      });
      runRecorded = true;
    }
  }

  return {
    ok: true,
    name: updated.name,
    roleId: updated.roleId,
    canonicalRole: updated.canonicalRole,
    previousStatus: updated.previousStatus,
    status: updated.status,
    ...(normalizedChannel ? { channel: normalizedChannel } : {}),
    verifiedSession: evidence,
    runRecorded
  };
}

function parseFlags(args, valueKeys, boolKeys = []) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg?.startsWith('--')) throw gateError('GATE_INPUT_INVALID', `无效参数：${arg ?? ''}`, 400, 1);
    const key = arg.slice(2);
    if (Object.hasOwn(flags, key)) throw gateError('GATE_INPUT_INVALID', `重复参数：${arg}`, 400, 1);
    if (boolKeys.includes(key)) {
      flags[key] = true;
      continue;
    }
    if (!valueKeys.includes(key)) throw gateError('GATE_INPUT_INVALID', `未知参数：${arg}`, 400, 1);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw gateError('GATE_INPUT_INVALID', `参数 ${arg} 缺少取值`, 400, 1);
    }
    flags[key] = value;
    i++;
  }
  return flags;
}

export async function dailyGateCLI(argv) {
  const [command, ...rest] = argv;
  if (command === 'check-step') {
    const flags = parseFlags(
      rest,
      ['workspace', 'target-step', 'role', 'run', 'date', 'round-prefix'],
      ['allow-multi-role']
    );
    if (!flags.workspace) throw gateError('GATE_INPUT_INVALID', '必须显式指定 --workspace', 400, 1);
    if (!flags['target-step']) throw gateError('GATE_INPUT_INVALID', '必须显式指定 --target-step', 400, 1);
    return checkDailyStep({
      workspace: flags.workspace,
      targetStep: flags['target-step'],
      role: flags.role,
      runId: flags.run,
      date: flags.date,
      roundPrefix: flags['round-prefix'],
      singleRoleOnly: !flags['allow-multi-role']
    });
  }
  if (command === 'precheck-greet') {
    const flags = parseFlags(rest, ['workspace', 'role', 'name', 'auth', 'channel', 'run']);
    if (!flags.workspace) throw gateError('GATE_INPUT_INVALID', '必须显式指定 --workspace', 400, 1);
    return precheckGreet({
      workspace: flags.workspace,
      role: flags.role,
      name: flags.name,
      auth: flags.auth,
      channel: flags.channel,
      runId: flags.run
    });
  }
  if (command === 'commit-greet') {
    const flags = parseFlags(rest, ['workspace', 'role', 'name', 'verified-session', 'channel', 'round', 'run']);
    if (!flags.workspace) throw gateError('GATE_INPUT_INVALID', '必须显式指定 --workspace', 400, 1);
    return commitGreet({
      workspace: flags.workspace,
      role: flags.role,
      name: flags.name,
      verifiedSession: flags['verified-session'],
      channel: flags.channel,
      round: flags.round,
      runId: flags.run
    });
  }
  throw gateError(
    'GATE_INPUT_INVALID',
    '用法：daily-gate.mjs check-step|precheck-greet|commit-greet --workspace <dir> [参数]',
    400,
    1
  );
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
    const out = await dailyGateCLI(argv);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } catch (error) {
    const code = error?.code ?? 'GATE_ERROR';
    const message = sanitizeWorkspaceMessage(error?.message ?? '流程门禁校验失败', resolvedRoot);
    const payload = {
      ok: false,
      error: {
        code,
        message,
        ...(error?.remediation ? { remediation: error.remediation } : {})
      }
    };
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = error?.exitCode ?? 1;
  }
}
