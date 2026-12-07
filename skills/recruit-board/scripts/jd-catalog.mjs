import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  KNOWN_ROLE_STATUSES,
  readCandidates,
  readConfig,
  readRoles,
  readRoleTable,
  ROLE_PRIORITIES
} from '../model.mjs';
import { resolveWorkspace } from './reader.mjs';
import { contextRevision, ROLE_STATUSES } from './roles.mjs';
import {
  readSafeWorkspaceFile,
  sanitizeWorkspaceMessage
} from './workspace-io.mjs';
import { extractJdFields, parseSalaryRangeK } from './jd-parser.mjs';

const PRIORITY_RANK = new Map([
  ['最高', 0],
  ['P0', 0],
  ['急岗', 1],
  ['P1', 1],
  ['常规', 2],
  ['P2', 2],
  ['低', 3],
  ['P3', 3],
  ['停', 4]
]);

const STATUS_RANK = new Map([
  ['在招', 0],
  ['待梳理', 1],
  ['待核', 2],
  ['暂停', 3],
  ['已下架', 4],
  ['已关闭', 5]
]);

function appError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function parseInternalMeta(text) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  const meta = { city: '', salary: '', experience: '', education: '' };
  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.replace(/[*`]/g, '').trim());
    if (cells.length < 2) continue;
    const key = cells[0];
    const val = cells[1];
    if (!val || /〔[^〕]+〕/.test(val) || /^—|-$/.test(val)) continue;
    if (/城市|地点/.test(key) && !meta.city) meta.city = val;
    else if (/薪资/.test(key) && !meta.salary) meta.salary = val;
    else if (/年限|年龄/.test(key) && !meta.experience) meta.experience = val;
    else if (/学历/.test(key) && !meta.education) meta.education = val;
  }
  return meta;
}

/**
 * Reads all roles from CONTEXT.md (single source of truth), enriches each with metadata
 * parsed live from its `01-jd/` and `01-jd/_internal/` files plus ledger candidate counts.
 * @param {string} workspace
 */
export async function readRoleCatalog(workspace) {
  const root = await resolveWorkspace(workspace);
  const contextRes = await readSafeWorkspaceFile(root, 'CONTEXT.md', { label: 'CONTEXT.md', decode: true });
  if (contextRes.status === 'missing') {
    throw appError('CONTEXT_MISSING', '工作区缺少 CONTEXT.md', 404);
  }
  if (contextRes.status === 'unsafe') {
    throw appError('UNSAFE_WORKSPACE_PATH', contextRes.message, 403);
  }
  if (contextRes.status !== 'ok') {
    throw appError(contextRes.code ?? 'CONTEXT_UNREADABLE', contextRes.message ?? '无法读取 CONTEXT.md', 422);
  }

  const table = readRoleTable(contextRes.text);
  const configuredRoles = readRoles(contextRes.text);
  const rev = contextRevision(contextRes.bytes);

  let config = { schemaVersion: 1, statusStages: {}, roleAliases: {} };
  const configRes = await readSafeWorkspaceFile(root, '_shared/recruit-board.config.json', {
    label: '_shared/recruit-board.config.json',
    decode: true
  });
  if (configRes.status === 'ok') {
    try { config = readConfig(configRes.text, configuredRoles); } catch { /* ignore invalid config */ }
  }

  const candidateStats = new Map();
  const ledgerRes = await readSafeWorkspaceFile(root, '02-sourcing/dedup-ledger.csv', {
    label: '02-sourcing/dedup-ledger.csv',
    decode: true
  });
  if (ledgerRes.status === 'ok') {
    try {
      const parsedLedger = readCandidates(ledgerRes.text, config);
      for (const candidate of parsedLedger.candidates) {
        const entry = candidateStats.get(candidate.role) ?? {
          total: 0,
          active: 0,
          interview: 0,
          offer: 0,
          joined: 0,
          stages: {}
        };
        entry.total++;
        if (candidate.stage !== 'ended' && candidate.stage !== 'joined') entry.active++;
        if (candidate.stage === 'interview') entry.interview++;
        if (candidate.stage === 'offer') entry.offer++;
        if (candidate.stage === 'joined') entry.joined++;
        entry.stages[candidate.stage] = (entry.stages[candidate.stage] ?? 0) + 1;
        candidateStats.set(candidate.role, entry);
      }
    } catch { /* keep zero counts on invalid ledger */ }
  }

  const roles = [];
  for (const row of table.rows) {
    let jdMeta = null;
    let jdExists = false;
    let jdSnippet = '';
    if (row.jdPath) {
      const jdRes = await readSafeWorkspaceFile(root, row.jdPath, { label: row.jdPath, decode: true });
      if (jdRes.status === 'ok') {
        jdExists = true;
        jdMeta = extractJdFields(jdRes.text, {
          filename: path.posix.basename(row.jdPath),
          defaultStatus: row.status ?? '待梳理',
          defaultPriority: row.priority ?? '常规'
        });
        jdSnippet = jdRes.text.replace(/\s+/g, ' ').trim().slice(0, 600);
      }
    }

    let internalMeta = { city: '', salary: '', experience: '', education: '' };
    let internalExists = false;
    if (row.internalPath) {
      const internalRes = await readSafeWorkspaceFile(root, row.internalPath, { label: row.internalPath, decode: true });
      if (internalRes.status === 'ok') {
        internalExists = true;
        internalMeta = parseInternalMeta(internalRes.text);
      }
    }

    const city = jdMeta?.city || internalMeta.city || '';
    const salary = jdMeta?.salary || internalMeta.salary || '';
    const { salaryMinK, salaryMaxK } = parseSalaryRangeK(salary);
    const experience = jdMeta?.experience || internalMeta.experience || '';
    const education = jdMeta?.education || internalMeta.education || '';
    const stats = candidateStats.get(row.name) ?? { total: 0, active: 0, interview: 0, offer: 0, joined: 0, stages: {} };

    roles.push({
      roleId: row.roleId,
      name: row.name,
      priority: row.priority,
      status: row.status,
      rawStatus: row.rawStatus,
      statusNote: row.statusNote,
      configured: true,
      jdPath: row.jdPath,
      internalPath: row.internalPath,
      jdExists,
      internalExists,
      lastChange: row.lastChange,
      city,
      salary,
      salaryMinK,
      salaryMaxK,
      experience,
      expMinYears: jdMeta?.expMinYears ?? null,
      education,
      reportTo: jdMeta?.reportTo ?? '',
      skills: jdMeta?.skills ?? [],
      summary: jdMeta?.summary ?? '',
      responsibilities: (jdMeta?.responsibilities ?? []).slice(0, 5),
      requirements: (jdMeta?.requirements ?? []).slice(0, 5),
      jdSnippet,
      candidateCount: stats.total,
      activeCandidateCount: stats.active,
      interviewCount: stats.interview,
      offerCount: stats.offer,
      joinedCount: stats.joined,
      stages: stats.stages
    });
  }

  // Include unconfigured roles seen only in ledger so the catalog matches board visibility
  const configuredNames = new Set(roles.map(r => r.name));
  for (const [roleName, stats] of candidateStats.entries()) {
    if (configuredNames.has(roleName)) continue;
    roles.push({
      roleId: null,
      name: roleName,
      priority: null,
      status: null,
      rawStatus: null,
      statusNote: null,
      configured: false,
      jdPath: null,
      internalPath: null,
      jdExists: false,
      internalExists: false,
      lastChange: null,
      city: '',
      salary: '',
      salaryMinK: null,
      salaryMaxK: null,
      experience: '',
      expMinYears: null,
      education: '',
      reportTo: '',
      skills: [],
      summary: '仅见于台账，尚未配置到 CONTEXT.md 岗位表',
      responsibilities: [],
      requirements: [],
      jdSnippet: '',
      candidateCount: stats.total,
      activeCandidateCount: stats.active,
      interviewCount: stats.interview,
      offerCount: stats.offer,
      joinedCount: stats.joined,
      stages: stats.stages
    });
  }

  const countBy = getter => {
    const counts = new Map();
    for (const item of roles) {
      const vals = getter(item);
      for (const v of Array.isArray(vals) ? vals : [vals]) {
        if (!v) continue;
        counts.set(v, (counts.get(v) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([value, count]) => ({ value, count }));
  };

  const facets = {
    totalRoles: roles.length,
    configuredRoles: roles.filter(r => r.configured).length,
    activeRoles: roles.filter(r => r.status === '在招').length,
    withJdRoles: roles.filter(r => r.jdExists).length,
    statuses: countBy(r => r.status || '未配置'),
    priorities: countBy(r => r.priority),
    cities: countBy(r => r.city ? r.city.split('/').map(s => s.trim()).filter(Boolean) : []),
    educations: countBy(r => r.education),
    skills: countBy(r => r.skills).slice(0, 30)
  };

  return {
    contextRevision: rev,
    allowedStatuses: [...ROLE_STATUSES],
    knownStatuses: [...KNOWN_ROLE_STATUSES],
    priorities: [...ROLE_PRIORITIES],
    facets,
    roles
  };
}

/**
 * Reads full external JD content and structured preview for a specific role.
 * @param {string} workspace
 * @param {string} roleQuery
 */
export async function readRoleJdDetail(workspace, roleQuery) {
  const query = typeof roleQuery === 'string' ? roleQuery.trim() : '';
  if (!query) throw appError('ROLE_INPUT_INVALID', '必须指定岗位名称或 role_id', 400);
  const root = await resolveWorkspace(workspace);
  const contextRes = await readSafeWorkspaceFile(root, 'CONTEXT.md', { label: 'CONTEXT.md', decode: true });
  if (contextRes.status !== 'ok') {
    throw appError(contextRes.code ?? 'CONTEXT_UNREADABLE', contextRes.message ?? '无法读取 CONTEXT.md', 422);
  }
  const table = readRoleTable(contextRes.text);
  const row = table.rows.find(r => r.roleId === query || r.name === query) ?? null;
  if (!row) throw appError('ROLE_NOT_FOUND', `未找到岗位：${query}`, 404);

  let jdText = null;
  let jdFields = null;
  let jdStatus = 'missing';
  if (row.jdPath) {
    const jdRes = await readSafeWorkspaceFile(root, row.jdPath, { label: row.jdPath, decode: true });
    if (jdRes.status === 'ok') {
      jdStatus = 'ok';
      jdText = jdRes.text;
      jdFields = extractJdFields(jdRes.text, {
        filename: path.posix.basename(row.jdPath),
        defaultStatus: row.status ?? '待梳理',
        defaultPriority: row.priority ?? '常规'
      });
    } else if (jdRes.status === 'unsafe') {
      throw appError('UNSAFE_WORKSPACE_PATH', jdRes.message, 403);
    } else if (jdRes.status !== 'missing') {
      jdStatus = 'error';
    }
  }

  return {
    role: {
      roleId: row.roleId,
      name: row.name,
      priority: row.priority,
      status: row.status,
      jdPath: row.jdPath,
      internalPath: row.internalPath,
      lastChange: row.lastChange
    },
    jdStatus,
    jdText,
    fields: jdFields ? {
      city: jdFields.city,
      salary: jdFields.salary,
      salaryMinK: jdFields.salaryMinK,
      salaryMaxK: jdFields.salaryMaxK,
      experience: jdFields.experience,
      education: jdFields.education,
      reportTo: jdFields.reportTo,
      skills: jdFields.skills,
      summary: jdFields.summary,
      responsibilities: jdFields.responsibilities,
      requirements: jdFields.requirements,
      plusPoints: jdFields.plusPoints
    } : null
  };
}

/**
 * Multi-dimensional filtering and sorting for role catalogs (isomorphic with frontend).
 * @param {Array<object>} items
 * @param {{ query?: string, status?: string, priority?: string, city?: string, education?: string, skill?: string, salaryMinK?: number | null, salaryMaxK?: number | null, onlyWithCandidates?: boolean, onlyWithJd?: boolean, sort?: string }} [filters]
 */
export function filterRoleCatalog(items, filters = {}) {
  const list = Array.isArray(items) ? items : [];
  const terms = String(filters.query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const status = String(filters.status ?? '').trim();
  const priority = String(filters.priority ?? '').trim();
  const city = String(filters.city ?? '').trim().toLowerCase();
  const education = String(filters.education ?? '').trim().toLowerCase();
  const skill = String(filters.skill ?? '').trim().toLowerCase();
  const salaryMinK = filters.salaryMinK != null && filters.salaryMinK !== '' && Number.isFinite(Number(filters.salaryMinK))
    ? Number(filters.salaryMinK)
    : null;
  const salaryMaxK = filters.salaryMaxK != null && filters.salaryMaxK !== '' && Number.isFinite(Number(filters.salaryMaxK))
    ? Number(filters.salaryMaxK)
    : null;
  const onlyWithCandidates = Boolean(filters.onlyWithCandidates);
  const onlyWithJd = Boolean(filters.onlyWithJd);
  const sort = String(filters.sort ?? 'default');

  const filtered = list.filter(item => {
    if (status && status !== 'all') {
      if (status === '未配置') {
        if (item.configured && item.status) return false;
      } else if (item.status !== status) {
        return false;
      }
    }
    if (priority && priority !== 'all' && item.priority !== priority) return false;
    if (city && city !== 'all' && !(item.city || '').toLowerCase().includes(city)) return false;
    if (education && education !== 'all' && !(item.education || '').toLowerCase().includes(education)) return false;
    if (skill && skill !== 'all') {
      const skills = (item.skills ?? []).map(s => s.toLowerCase());
      if (!skills.some(s => s === skill || s.includes(skill))) return false;
    }
    if (salaryMinK !== null) {
      const ceiling = item.salaryMaxK ?? item.salaryMinK;
      if (ceiling === null || ceiling < salaryMinK) return false;
    }
    if (salaryMaxK !== null) {
      const floor = item.salaryMinK ?? item.salaryMaxK;
      if (floor === null || floor > salaryMaxK) return false;
    }
    if (onlyWithCandidates && (item.candidateCount ?? 0) <= 0) return false;
    if (onlyWithJd && !item.jdExists) return false;

    if (terms.length > 0) {
      const haystack = [
        item.name,
        item.roleId,
        item.status,
        item.priority,
        item.city,
        item.salary,
        item.experience,
        item.education,
        ...(item.skills ?? []),
        item.summary,
        ...(item.responsibilities ?? []),
        ...(item.requirements ?? []),
        item.jdSnippet
      ].filter(Boolean).join(' ').toLowerCase();
      if (!terms.every(term => haystack.includes(term))) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (sort === 'candidates_desc') {
      return (b.candidateCount ?? 0) - (a.candidateCount ?? 0) || a.name.localeCompare(b.name, 'zh-CN');
    }
    if (sort === 'salary_desc') {
      const aMax = a.salaryMaxK ?? a.salaryMinK ?? -1;
      const bMax = b.salaryMaxK ?? b.salaryMinK ?? -1;
      return bMax - aMax || a.name.localeCompare(b.name, 'zh-CN');
    }
    if (sort === 'salary_asc') {
      const aMin = a.salaryMinK ?? a.salaryMaxK ?? Number.MAX_SAFE_INTEGER;
      const bMin = b.salaryMinK ?? b.salaryMaxK ?? Number.MAX_SAFE_INTEGER;
      return aMin - bMin || a.name.localeCompare(b.name, 'zh-CN');
    }
    if (sort === 'recent') {
      return String(b.lastChange ?? '').localeCompare(String(a.lastChange ?? '')) || a.name.localeCompare(b.name, 'zh-CN');
    }
    if (sort === 'name_asc') {
      return a.name.localeCompare(b.name, 'zh-CN');
    }
    // default: status rank -> priority rank -> candidateCount desc -> name
    const statusDiff = (STATUS_RANK.get(a.status) ?? 9) - (STATUS_RANK.get(b.status) ?? 9);
    if (statusDiff !== 0) return statusDiff;
    const prioDiff = (PRIORITY_RANK.get(a.priority) ?? 9) - (PRIORITY_RANK.get(b.priority) ?? 9);
    if (prioDiff !== 0) return prioDiff;
    const candDiff = (b.candidateCount ?? 0) - (a.candidateCount ?? 0);
    if (candDiff !== 0) return candDiff;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  return sorted;
}

/**
 * CLI entrypoint for jd-catalog.mjs.
 * Usage:
 *   jd-catalog.mjs list --workspace <dir> [--query "..."] [--status 在招] [--priority 最高] [--city 北京] [--skill Python] [--salary-min 25] [--sort candidates_desc]
 *   jd-catalog.mjs show --workspace <dir> --role <role_id_or_name>
 * @param {string[]} argv
 */
export async function jdCatalogCLI(argv) {
  const [command, ...rest] = argv;
  if (!['list', 'show'].includes(command)) {
    throw appError('JD_CATALOG_INPUT_INVALID', '用法：jd-catalog.mjs list|show --workspace <目录> [筛选参数]', 400);
  }
  const valueFlags = new Set(['workspace', 'role', 'query', 'status', 'priority', 'city', 'education', 'skill', 'salary-min', 'salary-max', 'sort']);
  const boolFlags = new Set(['only-with-candidates', 'only-with-jd']);
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg?.startsWith('--')) throw appError('JD_CATALOG_INPUT_INVALID', `无效参数：${arg ?? ''}`, 400);
    const key = arg.slice(2);
    if (boolFlags.has(key)) { flags[key] = true; continue; }
    if (!valueFlags.has(key) || Object.hasOwn(flags, key) || !rest[i + 1] || rest[i + 1].startsWith('--')) {
      throw appError('JD_CATALOG_INPUT_INVALID', `参数缺失、重复或无效：${arg}`, 400);
    }
    flags[key] = rest[++i];
  }
  if (!flags.workspace) throw appError('MISSING_WORKSPACE', '必须显式指定 --workspace', 400);
  if (command === 'show') {
    if (!flags.role) throw appError('ROLE_INPUT_INVALID', 'show 命令必须提供 --role', 400);
    return readRoleJdDetail(flags.workspace, flags.role);
  }
  const catalog = await readRoleCatalog(flags.workspace);
  const filtered = filterRoleCatalog(catalog.roles, {
    query: flags.query,
    status: flags.status,
    priority: flags.priority,
    city: flags.city,
    education: flags.education,
    skill: flags.skill,
    salaryMinK: flags['salary-min'],
    salaryMaxK: flags['salary-max'],
    onlyWithCandidates: flags['only-with-candidates'],
    onlyWithJd: flags['only-with-jd'],
    sort: flags.sort
  });
  return {
    ...catalog,
    totalMatched: filtered.length,
    roles: filtered
  };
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
    const output = await jdCatalogCLI(argv);
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'JD_CATALOG_ERROR';
    const message = sanitizeWorkspaceMessage(error?.message ?? '岗位目录读取失败', resolvedRoot);
    process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
    process.exitCode = 1;
  }
}
