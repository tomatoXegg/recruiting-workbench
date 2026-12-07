import {
  MAX_JD_FILE_BYTES,
  SUPPORTED_JD_EXTENSIONS,
  parseJdDocument,
  parseSalaryRangeK
} from '../../../skills/recruit-board/scripts/jd-parser.mjs';

export { MAX_JD_FILE_BYTES, SUPPORTED_JD_EXTENSIONS, parseSalaryRangeK };

export const MAX_BATCH_JD_FILES = 50;
export const VALID_CONFLICT_POLICIES = Object.freeze(['skip', 'overwrite', 'rename']);

export function normalizeRoleNameKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function mapMinDegree(rawEducation) {
  const text = String(rawEducation ?? '').trim();
  if (!text) return '不限';
  if (/博士/.test(text)) return '博士';
  if (/硕士|研究生/.test(text)) return '硕士';
  if (/统招本科|全日制本科/.test(text)) return '统招本科';
  if (/本科/.test(text)) return '本科';
  if (/大专|专科/.test(text)) return '大专';
  return '不限';
}

function mapExperienceRange(rawExperience, fallbackMinYears) {
  const text = String(rawExperience ?? '').trim();
  const range = /(\d+)\s*[-~～至到]\s*(\d+)\s*年/.exec(text);
  if (range) {
    const minY = Number(range[1]);
    const maxY = Number(range[2]);
    return {
      minYears: Number.isFinite(minY) ? minY : null,
      maxYears: Number.isFinite(maxY) && maxY >= minY ? maxY : null
    };
  }
  return {
    minYears: Number.isFinite(Number(fallbackMinYears)) && fallbackMinYears !== null ? Number(fallbackMinYears) : null,
    maxYears: null
  };
}

function mapPriority(rawPriority) {
  const val = String(rawPriority ?? '').trim().toLowerCase();
  if (val === 'urgent' || val === '最高' || val === '急岗' || val === '紧急' || val === 'p0' || val === 'p1') {
    return 'urgent';
  }
  if (val === 'low' || val === '低' || val === '停' || val === 'p3') {
    return 'low';
  }
  return 'normal';
}

function mapStatus(rawStatus) {
  const val = String(rawStatus ?? '').trim().toLowerCase();
  if (val === 'paused' || val === '暂停' || val === '已暂停' || val === '已关闭') {
    return 'paused';
  }
  return 'open';
}

function decodeFileBytes(file) {
  if (Buffer.isBuffer(file?.bytes)) return file.bytes;
  if (file?.bytes instanceof Uint8Array) return Buffer.from(file.bytes);
  if (typeof file?.contentBase64 === 'string') {
    return Buffer.from(file.contentBase64, 'base64');
  }
  if (typeof file?.text === 'string') {
    return Buffer.from(file.text, 'utf8');
  }
  return Buffer.alloc(0);
}

/**
 * Parses multiple uploaded JD files into structured role drafts with conflict & warning diagnostics.
 * @param {{ files: Array<{ name: string, contentBase64?: string, bytes?: Buffer | Uint8Array, text?: string }>, existingRoles?: Array<object> }} input
 */
export function previewBatchJdFiles({ files = [], existingRoles = [] } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw Object.assign(new Error('请至少选择 1 份岗位 JD 文件（支持 .docx / .pdf / .md / .txt）'), { status: 400 });
  }
  if (files.length > MAX_BATCH_JD_FILES) {
    throw Object.assign(new Error(`单次最多批量解析 ${MAX_BATCH_JD_FILES} 份 JD 文件`), { status: 400 });
  }

  const existingByKey = new Map();
  for (const role of existingRoles) {
    const key = normalizeRoleNameKey(role?.name);
    if (key && !existingByKey.has(key)) {
      existingByKey.set(key, { id: role.id, name: role.name });
    }
  }

  const seenBatchByKey = new Map();
  const items = [];
  let okCount = 0;
  let failedCount = 0;
  let conflictCount = 0;
  let warningCount = 0;

  for (let index = 0; index < files.length; index++) {
    const file = files[index] || {};
    const fileName = String(file.name || `jd-${index + 1}`).trim() || `jd-${index + 1}`;
    const bytes = decodeFileBytes(file);
    const parsed = parseJdDocument({ name: fileName, bytes });

    if (!parsed.ok) {
      failedCount += 1;
      items.push({
        index,
        ok: false,
        selected: false,
        fileName: parsed.fileName,
        format: parsed.format,
        code: parsed.code,
        error: parsed.error,
        warnings: [],
        conflict: {
          hasConflict: false,
          reason: null,
          existingRoleId: null,
          existingRoleName: null,
          duplicateOfFile: null
        },
        draft: null,
        extracted: null
      });
      continue;
    }

    okCount += 1;
    const f = parsed.fields;
    const { minYears, maxYears } = mapExperienceRange(f.experience, f.expMinYears);
    const skills = Array.isArray(f.skills) ? f.skills : [];
    const draft = {
      name: f.title,
      status: mapStatus(f.status),
      priority: mapPriority(f.priority),
      jdText: f.rawText,
      summary: f.summary,
      sourceFile: parsed.fileName,
      hardRules: {
        city: f.city,
        minDegree: mapMinDegree(f.education),
        minYears,
        maxYears,
        salaryRange: f.salary
      },
      coreSkills: skills,
      tags: skills,
      searchKeywords: skills.slice(0, 6),
      mustKeywords: skills.slice(0, 4)
    };

    const nameKey = normalizeRoleNameKey(draft.name);
    const existingHit = nameKey ? existingByKey.get(nameKey) || null : null;
    const batchDupFile = !existingHit && nameKey ? seenBatchByKey.get(nameKey) || null : null;
    if (nameKey && !seenBatchByKey.has(nameKey)) {
      seenBatchByKey.set(nameKey, parsed.fileName);
    }

    const warnings = [...(parsed.warnings || [])];
    const hasConflict = Boolean(existingHit || batchDupFile);
    if (existingHit) {
      warnings.push(`与现有岗位「${existingHit.name}」同名，导入时将按冲突策略处理`);
    } else if (batchDupFile) {
      warnings.push(`与本批文件「${batchDupFile}」解析出同名岗位，导入时将按冲突策略处理`);
    }

    if (hasConflict) conflictCount += 1;
    if (warnings.length > 0) warningCount += 1;

    items.push({
      index,
      ok: true,
      selected: true,
      fileName: parsed.fileName,
      format: parsed.format,
      code: null,
      error: null,
      warnings,
      conflict: {
        hasConflict,
        reason: existingHit ? 'existing' : (batchDupFile ? 'batch_duplicate' : null),
        existingRoleId: existingHit?.id || null,
        existingRoleName: existingHit?.name || null,
        duplicateOfFile: batchDupFile
      },
      draft,
      extracted: {
        educationRaw: f.education,
        experienceRaw: f.experience,
        salaryMinK: f.salaryMinK,
        salaryMaxK: f.salaryMaxK,
        reportTo: f.reportTo,
        responsibilities: f.responsibilities,
        requirements: f.requirements,
        plusPoints: f.plusPoints,
        summary: f.summary
      }
    });
  }

  return {
    total: items.length,
    okCount,
    failedCount,
    conflictCount,
    warningCount,
    items
  };
}

function splitCityTokens(cityStr) {
  return String(cityStr ?? '')
    .split(/[/、,，;；|\s]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function collectRoleTags(role) {
  const seen = new Map();
  const add = (val) => {
    const clean = String(val ?? '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  for (const list of [role?.tags, role?.coreSkills, role?.searchKeywords, role?.mustKeywords]) {
    if (Array.isArray(list)) list.forEach(add);
  }
  return Array.from(seen.values());
}

function resolveSalaryBoundsFromPreset(salaryBand) {
  switch (String(salaryBand || '').trim()) {
    case 'under20': return { minK: null, maxK: 20 };
    case '20-35': return { minK: 20, maxK: 35 };
    case '35-50': return { minK: 35, maxK: 50 };
    case '50plus': return { minK: 50, maxK: null };
    default: return { minK: null, maxK: null };
  }
}

export function buildRoleFacets(roles) {
  const cityCounts = new Map();
  const tagCounts = new Map();
  const statuses = { open: 0, paused: 0 };
  const priorities = { urgent: 0, normal: 0, low: 0 };

  for (const role of roles) {
    const st = role?.status === 'paused' ? 'paused' : 'open';
    statuses[st] += 1;
    const pr = ['urgent', 'normal', 'low'].includes(role?.priority) ? role.priority : 'normal';
    priorities[pr] += 1;

    for (const city of splitCityTokens(role?.hardRules?.city)) {
      cityCounts.set(city, (cityCounts.get(city) || 0) + 1);
    }
    for (const tag of collectRoleTags(role)) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }

  const cities = Array.from(cityCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([value, count]) => ({ value, count }));

  const tags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 40)
    .map(([value, count]) => ({ value, count }));

  return { cities, tags, statuses, priorities };
}

/**
 * Multi-dimensional role search, filtering, and sorting for the workbench role catalog.
 * @param {Array<object>} allRoles
 * @param {{ q?: string, query?: string, status?: string, priority?: string, city?: string, tag?: string, skill?: string, salaryBand?: string, minSalaryK?: number | string | null, maxSalaryK?: number | string | null, sort?: string }} [params]
 */
export function filterAndSortRoles(allRoles, params = {}) {
  const roles = Array.isArray(allRoles) ? allRoles : [];
  const facets = buildRoleFacets(roles);

  const rawQuery = String(params.q ?? params.query ?? '').trim().toLowerCase();
  const queryTerms = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
  const status = String(params.status ?? '').trim();
  const priority = String(params.priority ?? '').trim();
  const city = String(params.city ?? '').trim().toLowerCase();
  const tag = String(params.tag ?? params.skill ?? '').trim().toLowerCase();
  const sort = String(params.sort ?? '').trim();

  const preset = resolveSalaryBoundsFromPreset(params.salaryBand);
  const parseBound = (raw, fallback) => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const minSalaryK = parseBound(params.minSalaryK, preset.minK);
  const maxSalaryK = parseBound(params.maxSalaryK, preset.maxK);

  const enriched = roles.map((role, originalIndex) => {
    const { salaryMinK, salaryMaxK } = parseSalaryRangeK(role?.hardRules?.salaryRange);
    return {
      role,
      originalIndex,
      salaryMinK,
      salaryMaxK,
      allTags: collectRoleTags(role)
    };
  });

  const filtered = enriched.filter(({ role, salaryMinK, salaryMaxK, allTags }) => {
    if (status && role.status !== status) return false;
    if (priority && role.priority !== priority) return false;

    if (city) {
      const roleCity = String(role?.hardRules?.city || '').toLowerCase();
      if (!roleCity.includes(city)) return false;
    }

    if (tag) {
      const tagHit = allTags.some(t => t.toLowerCase().includes(tag))
        || String(role?.name || '').toLowerCase().includes(tag)
        || String(role?.jdText || '').toLowerCase().includes(tag);
      if (!tagHit) return false;
    }

    if (minSalaryK !== null) {
      const upper = salaryMaxK ?? salaryMinK;
      if (upper === null || upper < minSalaryK) return false;
    }
    if (maxSalaryK !== null) {
      const lower = salaryMinK ?? salaryMaxK;
      if (lower === null || lower > maxSalaryK) return false;
    }

    if (queryTerms.length > 0) {
      const haystack = [
        role.name,
        ...(role.roleAliases || []),
        role.summary,
        role.jdText,
        role.excludeNotes,
        role.hardRules?.city,
        role.hardRules?.salaryRange,
        role.hardRules?.minDegree,
        ...allTags,
        ...(role.targetCompanies || []),
        ...(role.keywordGroups?.ability || []),
        ...(role.keywordGroups?.tools || []),
        ...(role.keywordGroups?.product || []),
        ...(role.keywordGroups?.jargon || [])
      ].filter(Boolean).join(' ').toLowerCase();
      if (!queryTerms.every(term => haystack.includes(term))) return false;
    }

    return true;
  });

  const priorityRank = { urgent: 0, normal: 1, low: 2 };
  if (sort === 'updated_desc') {
    filtered.sort((a, b) => String(b.role.updatedAt || '').localeCompare(String(a.role.updatedAt || '')) || a.originalIndex - b.originalIndex);
  } else if (sort === 'priority_desc') {
    filtered.sort((a, b) =>
      (priorityRank[a.role.priority] ?? 1) - (priorityRank[b.role.priority] ?? 1)
      || String(b.role.updatedAt || '').localeCompare(String(a.role.updatedAt || ''))
    );
  } else if (sort === 'salary_desc') {
    filtered.sort((a, b) => {
      const av = a.salaryMaxK ?? a.salaryMinK ?? -1;
      const bv = b.salaryMaxK ?? b.salaryMinK ?? -1;
      return bv - av || a.originalIndex - b.originalIndex;
    });
  } else if (sort === 'salary_asc') {
    filtered.sort((a, b) => {
      const av = a.salaryMinK ?? a.salaryMaxK ?? Number.POSITIVE_INFINITY;
      const bv = b.salaryMinK ?? b.salaryMaxK ?? Number.POSITIVE_INFINITY;
      return av - bv || a.originalIndex - b.originalIndex;
    });
  } else if (sort === 'name_asc') {
    filtered.sort((a, b) => String(a.role.name || '').localeCompare(String(b.role.name || ''), 'zh-CN'));
  }

  return {
    roles: filtered.map(({ role, salaryMinK, salaryMaxK }) => ({
      ...role,
      salaryMinK,
      salaryMaxK
    })),
    total: roles.length,
    filteredTotal: filtered.length,
    facets
  };
}
