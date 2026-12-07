import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  KNOWN_ROLE_STATUSES,
  readRoleTable,
  ROLE_ID_PATTERN,
  ROLE_PRIORITIES
} from '../model.mjs';
import { resolveWorkspace } from './reader.mjs';
import { contextRevision, upsertRole } from './roles.mjs';
import { generateRoleId } from './workspace.mjs';
import {
  ensureSafeDirectory,
  inspectRelativePath,
  readSafeWorkspaceFile,
  sanitizeWorkspaceMessage,
  withWorkspaceLock,
  WORKSPACE_LOCK_FILES,
  writeAtomicFile
} from './workspace-io.mjs';
import {
  MAX_JD_FILE_BYTES,
  parseJdDocument,
  parseSalaryRangeK,
  SUPPORTED_JD_EXTENSIONS
} from './jd-parser.mjs';

export const CONFLICT_STRATEGIES = Object.freeze(['skip', 'overwrite', 'rename']);
export const MAX_BATCH_FILES = 50;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f\u0085\p{Zl}\p{Zp}]/u;
const PLACEHOLDER_ROLE_RE = /^(?:[（(]?(?:待梳理|待填写|岗位名|role)[）)]?|<role>)$/i;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function appError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function cleanLine(value, max = 120) {
  return String(value ?? '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replaceAll('|', '｜')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function cleanArray(value, maxItems = 12, maxLen = 240) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const cleaned = cleanLine(item, maxLen);
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function resolveDateStamp(now) {
  const iso = typeof now === 'function' ? now() : (now ?? new Date().toISOString());
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(iso)) {
    return new Date().toISOString().slice(0, 10);
  }
  return iso.slice(0, 10);
}

/**
 * Generates a cross-platform safe filename slug for `01-jd/<slug>.md`.
 * @param {string} title
 * @param {string} roleId
 * @param {Set<string>} usedPaths
 */
export function buildSafeJdRelPath(title, roleId, usedPaths = new Set()) {
  let stem = String(title ?? '')
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/[.]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
    .replace(/-+$/, '');

  if (!stem || WINDOWS_RESERVED_RE.test(stem)) {
    stem = (roleId || 'role').toLowerCase();
  }

  let candidate = `01-jd/${stem}.md`;
  if (!usedPaths.has(candidate.toLowerCase())) {
    return candidate;
  }

  const suffix = (roleId || createHash('sha256').update(title || randomUUID()).digest('hex').slice(0, 6)).toLowerCase();
  candidate = `01-jd/${stem}-${suffix}.md`;
  if (!usedPaths.has(candidate.toLowerCase())) {
    return candidate;
  }

  for (let i = 2; i < 1000; i++) {
    candidate = `01-jd/${stem}-${i}.md`;
    if (!usedPaths.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  throw appError('JD_SLUG_EXHAUSTED', `无法为岗位「${title}」生成唯一的 JD 文件名`, 500);
}

/**
 * Picks a non-colliding display title when conflict strategy is `rename`.
 * @param {string} baseTitle
 * @param {Set<string>} usedNames
 */
function pickUniqueRoleName(baseTitle, usedNames) {
  const clean = cleanLine(baseTitle, 110) || '未命名岗位';
  if (!usedNames.has(clean)) return clean;
  for (let i = 2; i < 1000; i++) {
    const candidate = cleanLine(`${clean} (${i})`, 120);
    if (!usedNames.has(candidate)) return candidate;
  }
  throw appError('ROLE_NAME_EXHAUSTED', `无法为岗位「${clean}」生成不冲突的新名称`, 500);
}

/**
 * Renders a standard external JD markdown file aligned with recruit-grill & jd-catalog.
 * @param {object} item
 * @param {{ date: string }} meta
 */
export function renderStandardJdMarkdown(item, { date }) {
  const title = cleanLine(item.title, 120);
  const summary = cleanLine(item.summary, 180) || `${title} 岗位说明（批量导入建档，后续可通过 /recruit-grill 完善对内寻源标准）`;
  const city = cleanLine(item.city, 60) || '待补充';
  const salary = cleanLine(item.salary, 60) || '待补充';
  const experience = cleanLine(item.experience, 60) || '不限';
  const education = cleanLine(item.education, 40) || '不限';
  const reportTo = cleanLine(item.reportTo, 60) || '待补充';
  const skills = cleanArray(item.skills, 12, 32);
  const responsibilities = cleanArray(item.responsibilities, 12, 240);
  const requirements = cleanArray(item.requirements, 12, 240);
  const plusPoints = cleanArray(item.plusPoints, 10, 240);
  const fileName = cleanLine(item.fileName || 'batch-import', 120);

  const lines = [
    `# ${title}`,
    '',
    `> ${summary}`,
    '',
    '## 一、岗位概览',
    '',
    '| 维度 | 内容 |',
    '|---|---|',
    `| role_id | ${item.roleId ? `\`${item.roleId}\`` : '—'} |`,
    `| 工作地点 | ${city} |`,
    `| 薪资范围 | ${salary} |`,
    `| 年限要求 | ${experience} |`,
    `| 学历要求 | ${education} |`,
    `| 汇报对象 | ${reportTo} |`,
    `| 技能标签 | ${skills.length ? skills.join('、') : '待补充'} |`,
    `| 导入来源 | \`${fileName}\`（${date} 批量导入） |`,
    '',
    '## 二、岗位详情',
    ''
  ];

  lines.push('### 岗位职责', '');
  if (responsibilities.length) {
    for (const entry of responsibilities) lines.push(`- ${entry}`);
  } else {
    lines.push('- （待补充，详见下方原始 JD 摘录）');
  }
  lines.push('');

  lines.push('### 任职要求', '');
  if (requirements.length) {
    for (const entry of requirements) lines.push(`- ${entry}`);
  } else {
    lines.push('- （待补充，详见下方原始 JD 摘录）');
  }
  lines.push('');

  if (plusPoints.length) {
    lines.push('### 加分项', '');
    for (const entry of plusPoints) lines.push(`- ${entry}`);
    lines.push('');
  }

  const rawText = String(item.rawText ?? '').trim();
  if (rawText) {
    const truncated = rawText.length > 20000 ? `${rawText.slice(0, 20000)}\n\n（原文过长已截断）` : rawText;
    lines.push(
      '## 三、原始 JD 摘录',
      '',
      `> 以下内容提取自原始文件 \`${fileName}\`，供后续 \`/recruit-grill\` 梳理对内档案使用。`,
      '',
      truncated,
      ''
    );
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

async function readContextState(root) {
  const res = await readSafeWorkspaceFile(root, 'CONTEXT.md', { label: 'CONTEXT.md', decode: true });
  if (res.status === 'missing') {
    throw appError('CONTEXT_MISSING', '工作区缺少 CONTEXT.md，请先初始化招聘工作区', 404);
  }
  if (res.status === 'unsafe') {
    throw appError('UNSAFE_WORKSPACE_PATH', res.message, 403);
  }
  if (res.status !== 'ok') {
    throw appError(res.code ?? 'CONTEXT_UNREADABLE', res.message ?? '无法读取 CONTEXT.md', 422);
  }
  const table = readRoleTable(res.text);
  return {
    table,
    contextRevision: contextRevision(res.bytes),
    hasRoleIdCol: table.headers.includes('role_id')
  };
}

function validateStrategy(strategy) {
  const value = strategy ?? 'skip';
  if (!CONFLICT_STRATEGIES.includes(value)) {
    throw appError('JD_IMPORT_INPUT_INVALID', `冲突策略仅支持 ${CONFLICT_STRATEGIES.join(' / ')}`, 400);
  }
  return value;
}

function validateStatus(status, fallback = '待梳理') {
  const value = status ?? fallback;
  if (!KNOWN_ROLE_STATUSES.includes(value)) {
    throw appError('ROLE_STATUS_INVALID', `岗位状态仅支持 ${KNOWN_ROLE_STATUSES.join(' / ')}`, 400);
  }
  return value;
}

function validatePriority(priority, fallback = '常规') {
  const value = priority ?? fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > 40 || CONTROL_CHAR_RE.test(value) || value.includes('|')) {
    throw appError('ROLE_INPUT_INVALID', '优先级必须为合法单行文本', 400);
  }
  return value.trim();
}

/**
 * Parses and previews a batch of JD files against the current workspace CONTEXT.md (dry-run).
 * @param {{ workspace: string, files: Array<{ name: string, bytes: Buffer | Uint8Array }>, conflictStrategy?: string, defaultStatus?: string, defaultPriority?: string }} options
 */
export async function previewBatchJdImport({
  workspace,
  files,
  conflictStrategy = 'skip',
  defaultStatus = '待梳理',
  defaultPriority = '常规'
}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw appError('JD_IMPORT_EMPTY', '请至少选择 1 份 JD 文件', 400);
  }
  if (files.length > MAX_BATCH_FILES) {
    throw appError('JD_IMPORT_TOO_MANY_FILES', `单批最多支持导入 ${MAX_BATCH_FILES} 份 JD 文件`, 400);
  }

  const strategy = validateStrategy(conflictStrategy);
  const safeDefaultStatus = validateStatus(defaultStatus, '待梳理');
  const safeDefaultPriority = validatePriority(defaultPriority, '常规');
  const root = await resolveWorkspace(workspace);
  const { table, contextRevision: rev } = await readContextState(root);

  const existingByName = new Map(table.rows.map(row => [row.name, row]));
  const existingById = new Map(table.rows.filter(row => row.roleId).map(row => [row.roleId, row]));
  const usedIds = new Set(table.rows.map(row => row.roleId).filter(Boolean));
  const usedNames = new Set(table.rows.map(row => row.name));
  const usedPaths = new Set(table.rows.map(row => row.jdPath?.toLowerCase()).filter(Boolean));
  const batchSeenNames = new Set();

  const items = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const parsed = parseJdDocument(file, {
      defaultStatus: safeDefaultStatus,
      defaultPriority: safeDefaultPriority
    });

    if (!parsed.ok) {
      items.push({
        index,
        id: `jd-item-${index + 1}`,
        fileName: parsed.fileName,
        format: parsed.format,
        parseStatus: 'error',
        code: parsed.code,
        error: parsed.error,
        warnings: [],
        selected: false,
        plannedAction: 'error',
        conflict: null,
        fields: null
      });
      continue;
    }

    const fields = parsed.fields;
    let title = cleanLine(fields.title, 120);
    if (!title || PLACEHOLDER_ROLE_RE.test(title)) {
      title = `导入岗位 ${index + 1}`;
    }

    const existingMatch = existingByName.get(title)
      ?? (fields.explicitRoleId ? existingById.get(fields.explicitRoleId) : null)
      ?? null;
    const isBatchDuplicate = !existingMatch && batchSeenNames.has(title);

    let conflict = null;
    let plannedAction = 'create';
    let effectiveTitle = title;
    let roleId = null;
    let targetJdPath = null;
    let selected = true;

    if (existingMatch) {
      conflict = {
        type: 'existing_role',
        message: `工作区已存在同名岗位「${existingMatch.name}」（状态：${existingMatch.status ?? '未知'}）`,
        existingName: existingMatch.name,
        existingRoleId: existingMatch.roleId,
        existingStatus: existingMatch.status,
        existingJdPath: existingMatch.jdPath,
        existingInternalPath: existingMatch.internalPath
      };
      if (strategy === 'skip') {
        plannedAction = 'skip';
        selected = false;
        roleId = existingMatch.roleId;
        targetJdPath = existingMatch.jdPath;
      } else if (strategy === 'overwrite') {
        plannedAction = 'overwrite';
        effectiveTitle = existingMatch.name;
        roleId = existingMatch.roleId ?? generateRoleId(effectiveTitle, usedIds);
        usedIds.add(roleId);
        targetJdPath = existingMatch.jdPath || buildSafeJdRelPath(effectiveTitle, roleId, usedPaths);
        usedPaths.add(targetJdPath.toLowerCase());
      } else {
        plannedAction = 'rename';
        effectiveTitle = pickUniqueRoleName(title, usedNames);
        usedNames.add(effectiveTitle);
        roleId = generateRoleId(effectiveTitle, usedIds);
        usedIds.add(roleId);
        targetJdPath = buildSafeJdRelPath(effectiveTitle, roleId, usedPaths);
        usedPaths.add(targetJdPath.toLowerCase());
      }
    } else if (isBatchDuplicate) {
      conflict = {
        type: 'batch_duplicate',
        message: `当前导入批次中存在重复岗位名「${title}」`,
        existingName: title,
        existingRoleId: null,
        existingStatus: null,
        existingJdPath: null,
        existingInternalPath: null
      };
      if (strategy === 'skip') {
        plannedAction = 'skip';
        selected = false;
      } else if (strategy === 'overwrite') {
        plannedAction = 'overwrite';
        roleId = fields.explicitRoleId && !usedIds.has(fields.explicitRoleId)
          ? fields.explicitRoleId
          : generateRoleId(title, usedIds);
        usedIds.add(roleId);
        targetJdPath = buildSafeJdRelPath(title, roleId, usedPaths);
        usedPaths.add(targetJdPath.toLowerCase());
      } else {
        plannedAction = 'rename';
        effectiveTitle = pickUniqueRoleName(title, usedNames);
        usedNames.add(effectiveTitle);
        roleId = generateRoleId(effectiveTitle, usedIds);
        usedIds.add(roleId);
        targetJdPath = buildSafeJdRelPath(effectiveTitle, roleId, usedPaths);
        usedPaths.add(targetJdPath.toLowerCase());
      }
    } else {
      batchSeenNames.add(title);
      usedNames.add(title);
      roleId = fields.explicitRoleId && !usedIds.has(fields.explicitRoleId)
        ? fields.explicitRoleId
        : generateRoleId(title, usedIds);
      usedIds.add(roleId);
      targetJdPath = buildSafeJdRelPath(title, roleId, usedPaths);
      usedPaths.add(targetJdPath.toLowerCase());
    }

    items.push({
      index,
      id: `jd-item-${index + 1}`,
      fileName: parsed.fileName,
      format: parsed.format,
      parseStatus: parsed.warnings.length ? 'warning' : 'ok',
      code: null,
      error: null,
      warnings: parsed.warnings,
      selected,
      plannedAction,
      conflict,
      fields: {
        ...fields,
        title: effectiveTitle,
        originalTitle: title,
        roleId,
        targetJdPath
      }
    });
  }

  const summary = {
    total: items.length,
    ready: items.filter(i => i.parseStatus !== 'error').length,
    create: items.filter(i => i.plannedAction === 'create').length,
    overwrite: items.filter(i => i.plannedAction === 'overwrite').length,
    rename: items.filter(i => i.plannedAction === 'rename').length,
    skip: items.filter(i => i.plannedAction === 'skip').length,
    warning: items.filter(i => i.parseStatus === 'warning').length,
    error: items.filter(i => i.parseStatus === 'error').length
  };

  return {
    dryRun: true,
    contextRevision: rev,
    conflictStrategy: strategy,
    allowedStatuses: [...KNOWN_ROLE_STATUSES],
    priorities: [...ROLE_PRIORITIES],
    summary,
    items
  };
}

/**
 * Commits reviewed/previewed JD items into `01-jd/*.md` and `CONTEXT.md` (single source of truth).
 * @param {{ workspace: string, items: Array<object>, conflictStrategy?: string, reason?: string, now?: string | (() => string) }} options
 */
export async function commitBatchJdImport({
  workspace,
  items,
  conflictStrategy = 'skip',
  reason,
  now
}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw appError('JD_IMPORT_EMPTY', '没有可导入的岗位条目', 400);
  }
  if (items.length > MAX_BATCH_FILES) {
    throw appError('JD_IMPORT_TOO_MANY_FILES', `单批最多支持导入 ${MAX_BATCH_FILES} 份岗位`, 400);
  }

  const defaultStrategy = validateStrategy(conflictStrategy);
  const date = resolveDateStamp(now);
  const stamp = (typeof now === 'function' ? now() : (now ?? new Date().toISOString())).replace(/[:.]/g, '-');
  const root = await resolveWorkspace(workspace);
  const changeReason = cleanLine(reason || `批量导入 JD 建档`, 200);

  // Phase 1: Validate & write `01-jd/*.md` atomically under workspace context lock
  const preparedUpserts = [];
  const results = [];

  await withWorkspaceLock(root, WORKSPACE_LOCK_FILES.context, async lockDir => {
    const { table, hasRoleIdCol } = await readContextState(root);
    const existingByName = new Map(table.rows.map(row => [row.name, row]));
    const usedIds = new Set(table.rows.map(row => row.roleId).filter(Boolean));
    const usedNames = new Set(table.rows.map(row => row.name));
    const usedPaths = new Set(table.rows.map(row => row.jdPath?.toLowerCase()).filter(Boolean));

    await ensureSafeDirectory(root, ['01-jd'], { create: true });

    for (let index = 0; index < items.length; index++) {
      const raw = items[index];
      const fileName = cleanLine(raw?.fileName || `item-${index + 1}`, 120);
      if (raw?.parseStatus === 'error' || raw?.selected === false) {
        results.push({
          index,
          fileName,
          title: cleanLine(raw?.fields?.title ?? raw?.title ?? '', 120) || fileName,
          action: raw?.parseStatus === 'error' ? 'failed' : 'skipped',
          code: raw?.parseStatus === 'error' ? (raw?.code ?? 'JD_PARSE_ERROR') : 'USER_SKIPPED',
          message: raw?.parseStatus === 'error' ? (raw?.error ?? '解析失败已跳过') : '已跳过（未勾选）',
          roleId: null,
          jdPath: null
        });
        continue;
      }

      const src = raw?.fields ?? raw;
      const requestedTitle = cleanLine(src?.title, 120);
      if (!requestedTitle || PLACEHOLDER_ROLE_RE.test(requestedTitle)) {
        results.push({
          index,
          fileName,
          title: requestedTitle || fileName,
          action: 'failed',
          code: 'ROLE_INPUT_INVALID',
          message: '岗位名称为空或使用了占位符',
          roleId: null,
          jdPath: null
        });
        continue;
      }

      const itemStrategy = CONFLICT_STRATEGIES.includes(raw?.conflictAction)
        ? raw.conflictAction
        : defaultStrategy;

      let status;
      let priority;
      try {
        status = validateStatus(src?.status, '待梳理');
        priority = validatePriority(src?.priority, '常规');
      } catch (err) {
        results.push({
          index,
          fileName,
          title: requestedTitle,
          action: 'failed',
          code: err.code ?? 'ROLE_INPUT_INVALID',
          message: err.message,
          roleId: null,
          jdPath: null
        });
        continue;
      }

      const existing = existingByName.get(requestedTitle) ?? null;
      const inBatchUsed = !existing && usedNames.has(requestedTitle);
      let finalTitle = requestedTitle;
      let action = 'created';
      let roleId = null;
      let jdRelPath = null;
      let internalPath = undefined;

      if (existing || inBatchUsed) {
        if (itemStrategy === 'skip') {
          results.push({
            index,
            fileName,
            title: requestedTitle,
            action: 'skipped',
            code: 'ROLE_CONFLICT_SKIPPED',
            message: existing
              ? `工作区已存在同名岗位「${existing.name}」，按跳过策略保留原记录`
              : `同批次已导入「${requestedTitle}」，按跳过策略跳过重复项`,
            roleId: existing?.roleId ?? null,
            jdPath: existing?.jdPath ?? null
          });
          continue;
        }
        if (itemStrategy === 'rename') {
          finalTitle = pickUniqueRoleName(requestedTitle, usedNames);
          action = 'renamed';
          roleId = generateRoleId(finalTitle, usedIds);
          jdRelPath = buildSafeJdRelPath(finalTitle, roleId, usedPaths);
        } else {
          // overwrite
          action = 'updated';
          finalTitle = existing ? existing.name : requestedTitle;
          if (existing?.roleId) {
            roleId = existing.roleId;
          } else {
            const requestedId = typeof src?.roleId === 'string' && ROLE_ID_PATTERN.test(src.roleId) ? src.roleId : null;
            roleId = requestedId && !usedIds.has(requestedId) ? requestedId : generateRoleId(finalTitle, usedIds);
          }
          jdRelPath = existing?.jdPath || buildSafeJdRelPath(finalTitle, roleId, usedPaths);
          internalPath = existing?.internalPath ?? undefined;
        }
      } else {
        const requestedId = typeof src?.roleId === 'string' && ROLE_ID_PATTERN.test(src.roleId) ? src.roleId : null;
        roleId = requestedId && !usedIds.has(requestedId) ? requestedId : generateRoleId(finalTitle, usedIds);
        jdRelPath = buildSafeJdRelPath(finalTitle, roleId, usedPaths);
        if (raw?.plannedAction === 'rename' && src?.originalTitle && src.originalTitle !== finalTitle) {
          action = 'renamed';
        }
      }

      const inspected = await inspectRelativePath(root, jdRelPath);
      if (inspected.status === 'unsafe') {
        results.push({
          index,
          fileName,
          title: finalTitle,
          action: 'failed',
          code: inspected.code ?? 'UNSAFE_WORKSPACE_PATH',
          message: inspected.message,
          roleId,
          jdPath: jdRelPath
        });
        continue;
      }

      // Backup existing JD if overwriting
      let jdBackup = null;
      if (inspected.status === 'ok' && inspected.info.isFile()) {
        const prev = await readSafeWorkspaceFile(root, jdRelPath, { label: jdRelPath });
        if (prev.status === 'ok') {
          const backupFile = path.join(lockDir, `JD-${roleId}-${stamp}-${randomUUID().slice(0, 8)}.md`);
          await writeAtomicFile(backupFile, prev.bytes, { mode: 0o600, tempPrefix: '.jd-backup' });
          jdBackup = path.relative(root, backupFile).split(path.sep).join('/');
        }
      }

      const skills = Array.isArray(src?.skills)
        ? cleanArray(src.skills, 12, 32)
        : typeof src?.skills === 'string'
          ? cleanArray(src.skills.split(/[、,，;；/｜|\s]+/), 12, 32)
          : [];
      const salary = cleanLine(src?.salary, 60);
      const { salaryMinK, salaryMaxK } = parseSalaryRangeK(salary);

      const markdown = renderStandardJdMarkdown(
        {
          title: finalTitle,
          roleId,
          city: src?.city,
          salary,
          salaryMinK,
          salaryMaxK,
          experience: src?.experience,
          education: src?.education,
          reportTo: src?.reportTo,
          skills,
          summary: src?.summary,
          responsibilities: src?.responsibilities,
          requirements: src?.requirements,
          plusPoints: src?.plusPoints,
          rawText: src?.rawText,
          fileName
        },
        { date }
      );

      const parentParts = path.posix.dirname(jdRelPath).split('/').filter(Boolean);
      const parentDir = await ensureSafeDirectory(root, parentParts, { create: true });
      const targetFile = path.join(parentDir, path.posix.basename(jdRelPath));
      await writeAtomicFile(targetFile, Buffer.from(markdown, 'utf8'), {
        mode: 0o644,
        tempPrefix: `.${path.posix.basename(jdRelPath)}`
      });

      usedNames.add(finalTitle);
      if (roleId) usedIds.add(roleId);
      usedPaths.add(jdRelPath.toLowerCase());

      preparedUpserts.push({
        resultIndex: results.length,
        upsertArgs: {
          workspace: root,
          ...(hasRoleIdCol && roleId ? { roleId } : {}),
          name: finalTitle,
          priority,
          status,
          jdPath: jdRelPath,
          ...(internalPath !== undefined ? { internalPath } : {}),
          reason: `${changeReason}（${fileName}）`,
          now
        }
      });

      results.push({
        index,
        fileName,
        title: finalTitle,
        status,
        priority,
        action,
        code: null,
        message: action === 'created'
          ? `已新建岗位与 JD 文件`
          : action === 'renamed'
            ? `已重命名为「${finalTitle}」并建档`
            : `已覆盖更新 JD 与岗位记录`,
        roleId: hasRoleIdCol ? roleId : null,
        jdPath: jdRelPath,
        ...(jdBackup ? { jdBackup } : {})
      });
    }
  }, {
    lockedCode: 'ROLE_LOCKED',
    lockedMessage: '岗位配置正在写入或仍有未释放的锁，请确认后重试'
  });

  // Phase 2: Sync each written JD into CONTEXT.md via single-source-of-truth upsertRole()
  let latestRevision = null;
  for (const pending of preparedUpserts) {
    try {
      const outcome = await upsertRole(pending.upsertArgs);
      latestRevision = outcome.contextRevision;
      results[pending.resultIndex].contextAction = outcome.action;
    } catch (error) {
      results[pending.resultIndex].action = 'failed';
      results[pending.resultIndex].code = error.code ?? 'CONTEXT_UPSERT_FAILED';
      results[pending.resultIndex].message = sanitizeWorkspaceMessage(error.message, root);
    }
  }

  if (!latestRevision) {
    const state = await readContextState(root);
    latestRevision = state.contextRevision;
  }

  const summary = {
    total: results.length,
    created: results.filter(r => r.action === 'created').length,
    updated: results.filter(r => r.action === 'updated').length,
    renamed: results.filter(r => r.action === 'renamed').length,
    skipped: results.filter(r => r.action === 'skipped').length,
    failed: results.filter(r => r.action === 'failed').length
  };

  return {
    ok: summary.failed === 0,
    dryRun: false,
    conflictStrategy: defaultStrategy,
    contextRevision: latestRevision,
    summary,
    results
  };
}

async function readLocalInputFile(filePath) {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') throw appError('JD_SOURCE_NOT_FOUND', `找不到源文件：${path.basename(filePath)}`, 404);
    if (error.code === 'ELOOP') throw appError('JD_SOURCE_UNSAFE', `跳过符号链接源文件：${path.basename(filePath)}`, 403);
    throw appError('JD_SOURCE_UNREADABLE', `无法打开源文件：${path.basename(filePath)}`, 422);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw appError('JD_SOURCE_NOT_FILE', `不是普通文件：${path.basename(filePath)}`, 400);
    }
    if (info.size > MAX_JD_FILE_BYTES) {
      throw appError('JD_FILE_TOO_LARGE', `源文件超过 ${(MAX_JD_FILE_BYTES / (1024 * 1024)).toFixed(0)}MB 上限：${path.basename(filePath)}`, 413);
    }
    const bytes = await handle.readFile();
    return { name: path.basename(filePath), bytes };
  } finally {
    await handle.close();
  }
}

async function collectFilesFromDir(dirPath, { recursive = false } = {}, acc = []) {
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (recursive) await collectFilesFromDir(full, { recursive }, acc);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!SUPPORTED_JD_EXTENSIONS.includes(ext)) continue;
    acc.push(full);
    if (acc.length >= MAX_BATCH_FILES) break;
  }
  return acc;
}

/**
 * CLI entrypoint for batch JD import.
 * Usage:
 *   jd-import.mjs preview --workspace <dir> [--dir <folder>] [--file <path>]... [--files <p1,p2>] [--recursive] [--conflict skip|overwrite|rename] [--status 待梳理] [--priority 常规]
 *   jd-import.mjs import  --workspace <dir> [--dir <folder>] [--file <path>]... [--files <p1,p2>] [--recursive] [--dry-run] [--conflict skip|overwrite|rename] [--status 待梳理] [--priority 常规] [--reason "..."]
 * @param {string[]} argv
 */
export async function jdImportCLI(argv) {
  const [command, ...rest] = argv;
  if (!['preview', 'import'].includes(command)) {
    throw appError('JD_IMPORT_INPUT_INVALID', '用法：jd-import.mjs preview|import --workspace <目录> [--dir <文件夹>] [--file <文件>]... [--conflict skip|overwrite|rename] [--dry-run]', 400);
  }

  const flags = { files: [] };
  const valueFlags = new Set(['workspace', 'dir', 'file', 'files', 'conflict', 'status', 'priority', 'reason']);
  const boolFlags = new Set(['dry-run', 'recursive']);

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg?.startsWith('--')) throw appError('JD_IMPORT_INPUT_INVALID', `无效参数：${arg ?? ''}`, 400);
    const key = arg.slice(2);
    if (boolFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    if (!valueFlags.has(key) || !rest[i + 1] || rest[i + 1].startsWith('--')) {
      throw appError('JD_IMPORT_INPUT_INVALID', `参数缺失或无效：${arg}`, 400);
    }
    const val = rest[++i];
    if (key === 'file') {
      flags.files.push(val);
    } else if (key === 'files') {
      for (const part of val.split(',').map(s => s.trim()).filter(Boolean)) {
        flags.files.push(part);
      }
    } else {
      if (Object.hasOwn(flags, key)) throw appError('JD_IMPORT_INPUT_INVALID', `重复参数：--${key}`, 400);
      flags[key] = val;
    }
  }

  if (!flags.workspace) throw appError('MISSING_WORKSPACE', '必须显式指定 --workspace', 400);

  const filePaths = [];
  if (flags.dir) {
    const dirResolved = path.resolve(flags.dir);
    const fromDir = await collectFilesFromDir(dirResolved, { recursive: Boolean(flags.recursive) });
    filePaths.push(...fromDir);
  }
  for (const filePath of flags.files) {
    filePaths.push(path.resolve(filePath));
  }

  const uniquePaths = [...new Set(filePaths)];
  if (!uniquePaths.length) {
    throw appError('JD_IMPORT_EMPTY', '未找到可导入的 JD 文件（支持 .docx/.pdf/.md/.txt）', 400);
  }

  const loadedFiles = [];
  const loadErrors = [];
  for (const full of uniquePaths) {
    try {
      loadedFiles.push(await readLocalInputFile(full));
    } catch (error) {
      loadErrors.push({
        name: path.basename(full),
        bytes: Buffer.alloc(0),
        loadError: error.message
      });
    }
  }

  const preview = await previewBatchJdImport({
    workspace: flags.workspace,
    files: [
      ...loadedFiles,
      ...loadErrors.map(e => ({ name: e.name, bytes: e.bytes }))
    ],
    conflictStrategy: flags.conflict ?? 'skip',
    defaultStatus: flags.status ?? '待梳理',
    defaultPriority: flags.priority ?? '常规'
  });

  if (command === 'preview' || flags['dry-run']) {
    return preview;
  }

  return commitBatchJdImport({
    workspace: flags.workspace,
    items: preview.items,
    conflictStrategy: flags.conflict ?? 'skip',
    reason: flags.reason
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
    const output = await jdImportCLI(argv);
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'JD_IMPORT_ERROR';
    const message = sanitizeWorkspaceMessage(error?.message ?? '批量导入 JD 失败', resolvedRoot);
    process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
    process.exitCode = 1;
  }
}
