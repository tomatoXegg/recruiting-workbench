import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readRoleTable, updateFenceState } from '../model.mjs';
import { resolveWorkspace } from './reader.mjs';
import { recordProgress } from './progress.mjs';
import {
  ensureSafeDirectory,
  readSafeWorkspaceFile,
  sanitizeWorkspaceMessage,
  withWorkspaceLock,
  WORKSPACE_LOCK_FILES,
  writeAtomicFile
} from './workspace-io.mjs';

const MAX_INTERNAL_BYTES = 20 * 1024;
const CARD_HEADING_RE = /^##\s+(?:当前搜索词卡片|关键词迭代表|搜索词迭代表)\s*$/;
const FORBIDDEN_C_SIDE_CHANNEL_TOKENS = new Set(['51job', 'we.51job.com', 'zhaopin', 'sou.zhaopin.com']);

const kwError = (code, message, status = 400, exitCode = 1) =>
  Object.assign(new Error(message), { code, status, exitCode });

export function normalizeChannelSpec(raw) {
  const cleaned = sanitizeCell(raw);
  if (!cleaned) return 'boss+liepin';
  const parts = cleaned.split(/[+,，、/]+/).map(s => s.trim()).filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (FORBIDDEN_C_SIDE_CHANNEL_TOKENS.has(lower)) {
      throw kwError(
        'KEYWORDS_CHANNEL_FORBIDDEN',
        `禁止使用 C 端渠道名「${part}」：请改用 B 端渠道名 ehire（ehire.51job.com）或 zhaopin-hr（rd6.zhaopin.com）`,
        400,
        2
      );
    }
  }
  return cleaned;
}

function sanitizeCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replaceAll('|', '｜').trim();
}

function splitTokens(raw) {
  const str = String(raw ?? '').trim();
  if (!str || /^(?:[（(]?暂无[）)]?|无|—|-)$/.test(str)) return [];
  return [...new Set(str.split(/[、,，;；/｜|]+/).map(s => s.trim()).filter(Boolean))];
}

function formatTokens(tokens) {
  return tokens.length > 0 ? tokens.join('、') : '（暂无）';
}

function resolveSourcingLogPath(row) {
  const sourcePath = row.internalPath || row.jdPath;
  if (!sourcePath) return null;
  const base = path.posix.basename(sourcePath.replace(/\\/g, '/'));
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return stem ? `01-jd/_internal/logs/${stem}-sourcing-log.md` : null;
}

function buildCompactCard({ valid, invalid, positive, reject, date, round, logPath, eol }) {
  const lines = [
    '## 当前搜索词卡片',
    '',
    '> 热态搜索词卡（控制在 15 行以内，**由 `keywords.mjs backfill` 原地更新**）。',
    '',
    `- **当前有效词**：${formatTokens(valid)}`,
    `- **已证无效词**：${formatTokens(invalid)}`,
    `- **积极信号**：${formatTokens(positive)}`,
    `- **拒绝模式**：${formatTokens(reject)}`,
    `- **最近更新**：${date}（轮次：${round}）`,
    '',
    `> 逐轮寻源冷日志（日常不整份读入）：\`${logPath}\``
  ];
  return lines.join(eol);
}

function updateCardInInternalDoc(text, cardParams) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let startIdx = -1;
  let endIdx = lines.length;
  let fence = null;
  let migratedLegacyTable = false;

  for (let i = 0; i < lines.length; i++) {
    const nextFence = updateFenceState(lines[i], fence);
    if (fence || nextFence) {
      fence = nextFence;
      continue;
    }
    if (startIdx < 0) {
      if (CARD_HEADING_RE.test(lines[i].trim())) {
        startIdx = i;
        if (/迭代表/.test(lines[i])) migratedLegacyTable = true;
      }
    } else if (/^##\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const cardBlock = buildCompactCard({ ...cardParams, eol });
  let nextText;
  if (startIdx >= 0) {
    const before = lines.slice(0, startIdx).join(eol);
    const after = lines.slice(endIdx).join(eol);
    const prefix = before ? `${before.replace(/[\r\n]+$/, '')}${eol}${eol}` : '';
    const suffix = after ? `${eol}${eol}${after.replace(/^[\r\n]+/, '')}` : eol;
    nextText = `${prefix}${cardBlock}${suffix}`;
  } else {
    nextText = `${text.replace(/[\r\n]+$/, '')}${eol}${eol}${cardBlock}${eol}`;
  }

  return { nextText, migratedLegacyTable };
}

/**
 * Appends one sourcing-round row to the role's cold log and atomically updates the compact <=15-line
 * search-keyword card inside `01-jd/_internal/<slug>.md`.
 */
export async function backfillKeywords({
  workspace,
  role,
  round,
  channel = 'boss+liepin',
  valid,
  invalid = '',
  positive = '',
  reject = '',
  date,
  runId,
  dryRun = false
} = {}) {
  const root = await resolveWorkspace(workspace);
  const roleQuery = typeof role === 'string' ? role.trim() : '';
  if (!roleQuery) throw kwError('KEYWORDS_INPUT_INVALID', '必须指定 --role', 400);
  const roundStr = sanitizeCell(round);
  if (!roundStr) throw kwError('KEYWORDS_INPUT_INVALID', '必须指定 --round（如 R1）', 400);
  const validTokens = splitTokens(valid);
  if (validTokens.length === 0) {
    throw kwError('KEYWORDS_INPUT_INVALID', '必须提供至少一个有效搜索词（--valid）', 400);
  }
  const invalidTokens = splitTokens(invalid);
  const positiveTokens = splitTokens(positive);
  const rejectTokens = splitTokens(reject);
  const dateStamp = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
    ? date.trim()
    : new Date().toISOString().slice(0, 10);
  const channelStr = normalizeChannelSpec(channel);

  const execute = async () => {
    const ctxRes = await readSafeWorkspaceFile(root, 'CONTEXT.md', { label: 'CONTEXT.md', decode: true });
    if (ctxRes.status !== 'ok') {
      throw kwError('CONTEXT_UNREADABLE', ctxRes.message ?? '无法读取 CONTEXT.md', 404);
    }
    const roleTable = readRoleTable(ctxRes.text);
    const targetRow = roleTable.rows.find(row => row.roleId === roleQuery || row.name === roleQuery) ?? null;
    if (!targetRow) {
      throw kwError('ROLE_NOT_FOUND', `未找到岗位：${roleQuery}`, 404);
    }
    if (!targetRow.internalPath) {
      throw kwError('INTERNAL_PATH_MISSING', `岗位「${targetRow.name}」未配置对内档案路径`, 400);
    }
    const internalRes = await readSafeWorkspaceFile(root, targetRow.internalPath, {
      label: targetRow.internalPath,
      decode: true
    });
    if (internalRes.status !== 'ok') {
      throw kwError('INTERNAL_DOC_MISSING', `无法读取对内档案：${targetRow.internalPath}`, 404);
    }

    const logRelPath = resolveSourcingLogPath(targetRow);
    const { nextText: nextInternalText, migratedLegacyTable } = updateCardInInternalDoc(internalRes.text, {
      valid: validTokens,
      invalid: invalidTokens,
      positive: positiveTokens,
      reject: rejectTokens,
      date: dateStamp,
      round: roundStr,
      logPath: logRelPath
    });

    const nextInternalBytes = internalRes.encode(nextInternalText);
    if (nextInternalBytes.length > MAX_INTERNAL_BYTES) {
      throw kwError(
        'INTERNAL_OVERSIZED',
        `更新后的对内档案（${nextInternalBytes.length} 字节）超过 20 KB 上限，请先精简正文`,
        422
      );
    }

    const logRes = await readSafeWorkspaceFile(root, logRelPath, { label: logRelPath, decode: true });
    if (logRes.status === 'unsafe' || logRes.status === 'error') {
      throw kwError(logRes.code ?? 'LOG_UNSAFE', logRes.message ?? '寻源冷日志路径不安全', 422);
    }

    const logHeader = [
      `# ${targetRow.name} — 逐轮寻源冷日志`,
      '',
      '> 本文件为追加型冷日志，日常初筛不整份读入；热态有效词以对内档案 `## 当前搜索词卡片` 为准。',
      '',
      '| 日期 | 轮次 | 渠道 | 有效词 | 无效词 | 积极信号 | 拒绝模式 |',
      '|---|---|---|---|---|---|---|'
    ].join('\n');

    const logRow = `| ${dateStamp} | ${roundStr} | ${channelStr} | ${sanitizeCell(formatTokens(validTokens))} | ${sanitizeCell(formatTokens(invalidTokens))} | ${sanitizeCell(formatTokens(positiveTokens))} | ${sanitizeCell(formatTokens(rejectTokens))} |`;
    const baseLogText = logRes.status === 'ok' ? logRes.text.replace(/[\r\n]+$/, '') : logHeader;
    const nextLogText = `${baseLogText}\n${logRow}\n`;

    if (!dryRun) {
      const logsDir = await ensureSafeDirectory(root, ['01-jd', '_internal', 'logs'], { create: true });
      const logFile = path.join(logsDir, path.posix.basename(logRelPath));
      await writeAtomicFile(logFile, Buffer.from(nextLogText, 'utf8'), {
        mode: logRes.status === 'ok' ? (logRes.info.mode & 0o777) : 0o644,
        tempPrefix: '.sourcing-log'
      });
      await writeAtomicFile(internalRes.file, nextInternalBytes, {
        mode: internalRes.info.mode & 0o777,
        tempPrefix: '.jd-internal'
      });

      if (runId) {
        const runFile = `runtime/recruit-board/runs/${runId}.json`;
        const runRes = await readSafeWorkspaceFile(root, runFile, { label: runFile, decode: true });
        if (runRes.status === 'ok') {
          const runData = JSON.parse(runRes.text);
          const runningStep = runData.steps?.find(s => s.status === 'running');
          if (runningStep && runningStep.id !== 'keywords') {
            await recordProgress({ workspace: root, id: runId, action: { type: 'complete', step: runningStep.id } });
          }
          const kwStep = runData.steps?.find(s => s.id === 'keywords');
          if (kwStep && kwStep.status === 'pending') {
            await recordProgress({ workspace: root, id: runId, action: { type: 'step', step: 'keywords' } });
          }
          if (!kwStep || kwStep.status !== 'completed') {
            await recordProgress({ workspace: root, id: runId, action: { type: 'complete', step: 'keywords' } });
          }
        }
      }
    }

    return {
      ok: true,
      dryRun: Boolean(dryRun),
      roleId: targetRow.roleId,
      role: targetRow.name,
      date: dateStamp,
      round: roundStr,
      channel: channelStr,
      internalPath: targetRow.internalPath,
      internalBytes: nextInternalBytes.length,
      logPath: logRelPath,
      migratedLegacyTable,
      card: {
        validKeywords: validTokens,
        invalidKeywords: invalidTokens,
        positiveSignals: positiveTokens,
        rejectPatterns: rejectTokens,
        lastUpdated: `${dateStamp}（轮次：${roundStr}）`
      }
    };
  };

  if (dryRun) return execute();
  return withWorkspaceLock(root, WORKSPACE_LOCK_FILES.context, execute, {
    lockedCode: 'KEYWORDS_LOCKED',
    lockedMessage: '搜索词卡或日志正在写入，请稍后重试'
  });
}

function parseFlags(args, valueKeys, boolKeys) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg?.startsWith('--')) throw kwError('KEYWORDS_INPUT_INVALID', `无效参数：${arg ?? ''}`, 400);
    const key = arg.slice(2);
    if (Object.hasOwn(flags, key)) throw kwError('KEYWORDS_INPUT_INVALID', `重复参数：${arg}`, 400);
    if (boolKeys.includes(key)) {
      flags[key] = true;
      continue;
    }
    if (!valueKeys.includes(key)) throw kwError('KEYWORDS_INPUT_INVALID', `未知参数：${arg}`, 400);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw kwError('KEYWORDS_INPUT_INVALID', `参数 ${arg} 缺少取值`, 400);
    }
    flags[key] = value;
    i++;
  }
  return flags;
}

export async function keywordsCLI(argv) {
  const [command, ...rest] = argv;
  if (command !== 'backfill') {
    throw kwError('KEYWORDS_INPUT_INVALID', '用法：keywords.mjs backfill --workspace <dir> --role <role> --round <R1> --valid <词1,词2> [--invalid ...] [--positive ...] [--reject ...] [--channel ...] [--date YYYY-MM-DD] [--run <runId>] [--dry-run]', 400);
  }
  const flags = parseFlags(
    rest,
    ['workspace', 'role', 'round', 'channel', 'valid', 'invalid', 'positive', 'reject', 'date', 'run'],
    ['dry-run']
  );
  if (!flags.workspace) throw kwError('KEYWORDS_INPUT_INVALID', '必须显式指定 --workspace', 400);
  return backfillKeywords({
    workspace: flags.workspace,
    role: flags.role,
    round: flags.round,
    channel: flags.channel,
    valid: flags.valid,
    invalid: flags.invalid,
    positive: flags.positive,
    reject: flags.reject,
    date: flags.date,
    runId: flags.run,
    dryRun: Boolean(flags['dry-run'])
  });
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
    const out = await keywordsCLI(argv);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } catch (error) {
    const code = error?.code ?? 'KEYWORDS_ERROR';
    const message = sanitizeWorkspaceMessage(error?.message ?? '搜索词回填失败', resolvedRoot);
    process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
    process.exitCode = error?.exitCode ?? 1;
  }
}
