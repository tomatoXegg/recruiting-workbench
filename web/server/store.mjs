import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  VALID_CONFLICT_POLICIES,
  filterAndSortRoles,
  normalizeRoleNameKey
} from './parsers/jd-batch-importer.mjs';

export const DEFAULT_SETTINGS = {
  company: {
    name: '',
    intro: '',
    universalRules: [
      '严禁自动在招聘平台点击「不合适」，淘汰人选仅做本地标记。'
    ]
  },
  llm: {
    providerPreset: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-flash',
    temperature: 0.2
  },
  safety: {
    maxFetchPerRun: 20,
    greetDelayMinMs: 3200,
    greetDelayMaxMs: 5500,
    detailDelayMinMs: 2500,
    detailDelayMaxMs: 6500,
    liepinDailyResumeCap: 300,
    captureGreetShot: false
  }
};

export function resolveDataDir(explicitDir) {
  const raw = explicitDir || process.env.WORKBENCH_DATA_DIR || path.join(os.homedir(), '.recruiting-workbench');
  return path.resolve(raw);
}

async function atomicWriteJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const content = JSON.stringify(data, null, 2) + '\n';
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, filePath);
}

async function readJsonOrDefault(filePath, fallback) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return structuredClone(fallback);
    throw err;
  }
}

function mergeSettings(saved) {
  const base = structuredClone(DEFAULT_SETTINGS);
  if (!saved || typeof saved !== 'object') return base;
  return {
    company: {
      name: String(saved.company?.name ?? base.company.name),
      intro: String(saved.company?.intro ?? base.company.intro),
      universalRules: Array.isArray(saved.company?.universalRules)
        ? saved.company.universalRules.map(s => String(s).trim()).filter(Boolean)
        : base.company.universalRules
    },
    llm: {
      providerPreset: String(saved.llm?.providerPreset ?? base.llm.providerPreset),
      baseUrl: String(saved.llm?.baseUrl ?? base.llm.baseUrl).trim(),
      apiKey: String(saved.llm?.apiKey ?? base.llm.apiKey).trim(),
      model: String(saved.llm?.model ?? base.llm.model).trim(),
      temperature: Number.isFinite(Number(saved.llm?.temperature))
        ? Number(saved.llm.temperature)
        : base.llm.temperature
    },
    safety: {
      maxFetchPerRun: clampInt(saved.safety?.maxFetchPerRun, 5, 50, base.safety.maxFetchPerRun),
      greetDelayMinMs: clampInt(saved.safety?.greetDelayMinMs, 3000, 15000, base.safety.greetDelayMinMs),
      greetDelayMaxMs: clampInt(saved.safety?.greetDelayMaxMs, 4000, 20000, base.safety.greetDelayMaxMs),
      detailDelayMinMs: clampInt(saved.safety?.detailDelayMinMs, 2000, 10000, base.safety.detailDelayMinMs),
      detailDelayMaxMs: clampInt(saved.safety?.detailDelayMaxMs, 4000, 15000, base.safety.detailDelayMaxMs),
      liepinDailyResumeCap: clampInt(saved.safety?.liepinDailyResumeCap, 10, 300, base.safety.liepinDailyResumeCap),
      captureGreetShot: Boolean(saved.safety?.captureGreetShot ?? base.safety.captureGreetShot)
    }
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeRoleInput(input, existing = null) {
  const now = new Date().toISOString();
  const hard = input.hardRules || {};
  const toNullableNum = (v, allowZero = true) => {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    if (!allowZero && n <= 0) return null;
    return n;
  };
  const toStringList = (v) => {
    if (Array.isArray(v)) return v.map(s => String(s).trim()).filter(Boolean);
    if (typeof v === 'string') {
      return v.split(/[\n,，、;；]+/).map(s => s.trim()).filter(Boolean);
    }
    return [];
  };
  const degreePolicyInput = hard.degreePolicy || existing?.hardRules?.degreePolicy || {};
  const allowedTiers = new Set(['不限', '一本及以上', '211及以上', '985']);
  const schoolTier = allowedTiers.has(degreePolicyInput.schoolTier) ? degreePolicyInput.schoolTier : '不限';
  const rawSearchKeywords = toStringList(input.searchKeywords !== undefined ? input.searchKeywords : existing?.searchKeywords);
  const kwGroupsInput = input.keywordGroups || existing?.keywordGroups || {};
  const keywordGroups = {
    ability: toStringList(kwGroupsInput.ability !== undefined ? kwGroupsInput.ability : rawSearchKeywords),
    tools: toStringList(kwGroupsInput.tools),
    product: toStringList(kwGroupsInput.product),
    jargon: toStringList(kwGroupsInput.jargon)
  };
  const mergedSearchKeywords = rawSearchKeywords.length > 0
    ? rawSearchKeywords
    : [...new Set([...keywordGroups.ability, ...keywordGroups.tools, ...keywordGroups.product, ...keywordGroups.jargon])].slice(0, 8);
  const coreSkills = toStringList(input.coreSkills !== undefined ? input.coreSkills : (existing?.coreSkills || input.mustKeywords || existing?.mustKeywords));
  const mustKeywords = toStringList(input.mustKeywords !== undefined ? input.mustKeywords : (existing?.mustKeywords || coreSkills));
  const tags = toStringList(input.tags !== undefined ? input.tags : (existing?.tags?.length ? existing.tags : coreSkills));
  const priority = ['urgent', 'normal', 'low'].includes(input.priority) ? input.priority : (existing?.priority || 'normal');

  return {
    id: existing?.id || `role_${randomUUID().slice(0, 8)}`,
    name: String(input.name ?? existing?.name ?? '').trim(),
    roleAliases: toStringList(input.roleAliases !== undefined ? input.roleAliases : existing?.roleAliases),
    priority,
    dailyTarget: clampInt(input.dailyTarget ?? existing?.dailyTarget, 5, 100, 20),
    status: ['open', 'paused'].includes(input.status) ? input.status : (existing?.status || 'open'),
    jdText: String(input.jdText ?? existing?.jdText ?? '').trim(),
    summary: String(input.summary !== undefined ? input.summary : (existing?.summary || '')).trim(),
    sourceFile: String(input.sourceFile !== undefined ? input.sourceFile : (existing?.sourceFile || '')).trim(),
    hardRules: {
      city: String(hard.city ?? existing?.hardRules?.city ?? '').trim(),
      minDegree: String(hard.minDegree ?? existing?.hardRules?.minDegree ?? '不限').trim() || '不限',
      degreePolicy: {
        allowNonFullTime: degreePolicyInput.allowNonFullTime !== undefined ? Boolean(degreePolicyInput.allowNonFullTime) : true,
        allowUpgradeFromCollege: degreePolicyInput.allowUpgradeFromCollege !== undefined ? Boolean(degreePolicyInput.allowUpgradeFromCollege) : true,
        schoolTier
      },
      minYears: toNullableNum(hard.minYears !== undefined ? hard.minYears : existing?.hardRules?.minYears, true),
      maxYears: toNullableNum(hard.maxYears !== undefined ? hard.maxYears : existing?.hardRules?.maxYears, false),
      maxAge: toNullableNum(hard.maxAge !== undefined ? hard.maxAge : existing?.hardRules?.maxAge, false),
      salaryRange: String(hard.salaryRange ?? existing?.hardRules?.salaryRange ?? '').trim(),
      maxGapMonths: toNullableNum(hard.maxGapMonths !== undefined ? hard.maxGapMonths : existing?.hardRules?.maxGapMonths, false)
    },
    coreSkills,
    tags,
    targetCompanies: toStringList(input.targetCompanies !== undefined ? input.targetCompanies : existing?.targetCompanies),
    keywordGroups,
    searchKeywords: mergedSearchKeywords,
    mustKeywords,
    excludeNotes: String(input.excludeNotes ?? existing?.excludeNotes ?? '').trim(),
    greetTemplate: String(
      input.greetTemplate !== undefined
        ? input.greetTemplate
        : (existing?.greetTemplate || '您好{姓名}，看到您的履历与我们在招的{岗位}方向比较匹配，方便发一份简历进一步沟通吗？')
    ).trim(),
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
}

export function buildCandidateDedupKey(roleId, candidate) {
  const platform = String(candidate.source || 'local').toLowerCase();
  if (candidate.platformCandidateId) {
    return `${roleId}::${platform}::id::${String(candidate.platformCandidateId).trim()}`;
  }
  const name = String(candidate.name || '').trim().toLowerCase();
  const title = String(candidate.currentTitle || candidate.currentCompany || '').trim().toLowerCase().slice(0, 32);
  return `${roleId}::${platform}::nt::${name}::${title}`;
}

export class WorkbenchStore {
  constructor(dataDir) {
    this.dataDir = resolveDataDir(dataDir);
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.rolesFile = path.join(this.dataDir, 'roles.json');
    this.candidatesFile = path.join(this.dataDir, 'candidates.json');
    this.inboxRunsFile = path.join(this.dataDir, 'inbox-runs.json');
    this.uploadsDir = path.join(this.dataDir, 'uploads');
    this.resumesLocalDir = path.join(this.dataDir, 'resumes', 'local');
    this.resumesPreviewDir = path.join(this.dataDir, 'resumes', 'previews');
    this.greetedShotsDir = path.join(this.dataDir, 'resumes', 'greeted-shots');
    this.sidecarsDir = path.join(this.dataDir, 'sidecars');
    this.identityFile = path.join(this.sidecarsDir, 'identity.jsonl');
    this.indexQueueFile = path.join(this.sidecarsDir, 'index.jsonl');
    this.pushLedgerFile = path.join(this.sidecarsDir, 'push-ledger.jsonl');
    this._writeChain = Promise.resolve();
  }

  _enqueue(fn) {
    const next = this._writeChain.then(fn, fn);
    this._writeChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.uploadsDir, { recursive: true });
    await mkdir(this.resumesLocalDir, { recursive: true });
    await mkdir(this.resumesPreviewDir, { recursive: true });
    await mkdir(this.greetedShotsDir, { recursive: true });
    await mkdir(this.sidecarsDir, { recursive: true });
    // 修复历史因 Number(null)===0 产生的 maxYears/maxAge 脏数据
    const data = await readJsonOrDefault(this.rolesFile, { roles: [] });
    if (Array.isArray(data.roles) && data.roles.length > 0) {
      let dirty = false;
      for (const r of data.roles) {
        if (r?.hardRules?.maxYears === 0) { r.hardRules.maxYears = null; dirty = true; }
        if (r?.hardRules?.maxAge === 0) { r.hardRules.maxAge = null; dirty = true; }
      }
      if (dirty) await atomicWriteJson(this.rolesFile, data);
    }
  }

  async getSettings() {
    const saved = await readJsonOrDefault(this.settingsFile, DEFAULT_SETTINGS);
    return mergeSettings(saved);
  }

  async saveSettings(patch) {
    return this._enqueue(async () => {
      const current = await this.getSettings();
      const next = mergeSettings({
        company: { ...current.company, ...(patch.company || {}) },
        llm: { ...current.llm, ...(patch.llm || {}) },
        safety: { ...current.safety, ...(patch.safety || {}) }
      });
      await atomicWriteJson(this.settingsFile, next);
      return next;
    });
  }

  async listRoles() {
    const data = await readJsonOrDefault(this.rolesFile, { roles: [] });
    const roles = Array.isArray(data.roles) ? data.roles : [];
    return roles.map(r => {
      if (!r?.hardRules) return r;
      const fixedMaxYears = r.hardRules.maxYears === 0 ? null : r.hardRules.maxYears;
      const fixedMaxAge = r.hardRules.maxAge === 0 ? null : r.hardRules.maxAge;
      if (fixedMaxYears !== r.hardRules.maxYears || fixedMaxAge !== r.hardRules.maxAge) {
        return { ...r, hardRules: { ...r.hardRules, maxYears: fixedMaxYears, maxAge: fixedMaxAge } };
      }
      return r;
    });
  }

  async getRole(roleId) {
    const roles = await this.listRoles();
    return roles.find(r => r.id === roleId) || null;
  }

  async createRole(input) {
    return this._enqueue(async () => {
      const roles = await this.listRoles();
      const role = normalizeRoleInput(input);
      if (!role.name) throw new Error('岗位名称不能为空');
      roles.unshift(role);
      await atomicWriteJson(this.rolesFile, { roles });
      return role;
    });
  }

  async updateRole(roleId, input) {
    return this._enqueue(async () => {
      const roles = await this.listRoles();
      const idx = roles.findIndex(r => r.id === roleId);
      if (idx === -1) throw new Error('未找到指定岗位');
      const updated = normalizeRoleInput(input, roles[idx]);
      if (!updated.name) throw new Error('岗位名称不能为空');
      roles[idx] = updated;
      await atomicWriteJson(this.rolesFile, { roles });
      return updated;
    });
  }

  async deleteRole(roleId) {
    return this._enqueue(async () => {
      const roles = await this.listRoles();
      const next = roles.filter(r => r.id !== roleId);
      if (next.length === roles.length) throw new Error('未找到指定岗位');
      await atomicWriteJson(this.rolesFile, { roles: next });
      return { deleted: roleId };
    });
  }

  async queryRoles(filter = {}) {
    const roles = await this.listRoles();
    return filterAndSortRoles(roles, filter);
  }

  async batchImportRoles(items, { defaultConflictPolicy = 'skip' } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw Object.assign(new Error('请至少勾选 1 个岗位进行批量导入'), { status: 400 });
    }
    const basePolicy = VALID_CONFLICT_POLICIES.includes(defaultConflictPolicy) ? defaultConflictPolicy : 'skip';

    return this._enqueue(async () => {
      const roles = await this.listRoles();
      const results = [];
      let created = 0;
      let overwritten = 0;
      let renamed = 0;
      let skipped = 0;
      let failed = 0;
      let dirty = false;

      const findExistingIndex = (name) => {
        const key = normalizeRoleNameKey(name);
        if (!key) return -1;
        return roles.findIndex(r => normalizeRoleNameKey(r.name) === key);
      };

      const generateUniqueName = (baseName) => {
        let suffix = 2;
        while (suffix < 500) {
          const candidate = `${baseName} (${suffix})`;
          if (findExistingIndex(candidate) === -1) return candidate;
          suffix += 1;
        }
        return `${baseName} (${randomBytes(2).toString('hex')})`;
      };

      for (let i = 0; i < items.length; i++) {
        const rawItem = items[i];
        const fileName = String(rawItem?.fileName || rawItem?.sourceFile || '').trim();
        const rawName = String(rawItem?.name || '').trim();
        if (!rawName) {
          failed += 1;
          results.push({
            index: i,
            fileName,
            name: '',
            status: 'failed',
            reason: '岗位名称不能为空'
          });
          continue;
        }

        const policy = VALID_CONFLICT_POLICIES.includes(rawItem?.conflictPolicy)
          ? rawItem.conflictPolicy
          : basePolicy;
        const existingIdx = findExistingIndex(rawName);

        if (existingIdx >= 0) {
          if (policy === 'skip') {
            skipped += 1;
            results.push({
              index: i,
              fileName,
              name: rawName,
              status: 'skipped',
              reason: `与现有岗位「${roles[existingIdx].name}」同名，已跳过`,
              existingRoleId: roles[existingIdx].id
            });
            continue;
          }

          if (policy === 'overwrite') {
            const updated = normalizeRoleInput(rawItem, roles[existingIdx]);
            roles[existingIdx] = updated;
            overwritten += 1;
            dirty = true;
            results.push({
              index: i,
              fileName,
              name: updated.name,
              status: 'overwritten',
              roleId: updated.id,
              role: updated
            });
            continue;
          }

          if (policy === 'rename') {
            const uniqueName = generateUniqueName(rawName);
            const createdRole = normalizeRoleInput({ ...rawItem, name: uniqueName });
            roles.unshift(createdRole);
            renamed += 1;
            dirty = true;
            results.push({
              index: i,
              fileName,
              originalName: rawName,
              name: createdRole.name,
              status: 'renamed',
              roleId: createdRole.id,
              role: createdRole
            });
            continue;
          }
        }

        const createdRole = normalizeRoleInput(rawItem);
        roles.unshift(createdRole);
        created += 1;
        dirty = true;
        results.push({
          index: i,
          fileName,
          name: createdRole.name,
          status: 'created',
          roleId: createdRole.id,
          role: createdRole
        });
      }

      if (dirty) {
        await atomicWriteJson(this.rolesFile, { roles });
      }

      return {
        summary: {
          total: items.length,
          created,
          overwritten,
          renamed,
          skipped,
          failed,
          importedCount: created + overwritten + renamed
        },
        results,
        roles
      };
    });
  }

  async listCandidates(filter = {}) {
    const data = await readJsonOrDefault(this.candidatesFile, { candidates: [] });
    let list = Array.isArray(data.candidates) ? data.candidates : [];
    if (filter.roleId) list = list.filter(c => c.roleId === filter.roleId);
    if (filter.decision) list = list.filter(c => c.decision === filter.decision);
    if (filter.source) list = list.filter(c => c.source === filter.source);
    if (filter.greetStatus) list = list.filter(c => c.greetStatus === filter.greetStatus);
    if (filter.assetStatus === 'collected') list = list.filter(c => Boolean(c.resumeAsset?.filePath || c.filePath));
    if (filter.assetStatus === 'missing') list = list.filter(c => !(c.resumeAsset?.filePath || c.filePath));
    if (filter.query) {
      const q = String(filter.query).trim().toLowerCase();
      if (q) {
        list = list.filter(c =>
          String(c.name || '').toLowerCase().includes(q) ||
          String(c.currentTitle || '').toLowerCase().includes(q) ||
          String(c.oneLineSummary || '').toLowerCase().includes(q) ||
          String(c.roleName || '').toLowerCase().includes(q)
        );
      }
    }
    return list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  async getCandidate(candidateId) {
    const all = await this.listCandidates();
    return all.find(c => c.id === candidateId) || null;
  }

  async upsertCandidate(record) {
    return this._enqueue(async () => {
      const data = await readJsonOrDefault(this.candidatesFile, { candidates: [] });
      const list = Array.isArray(data.candidates) ? data.candidates : [];
      const now = new Date().toISOString();
      const dedupKey = record.dedupKey || buildCandidateDedupKey(record.roleId, record);
      const existingIdx = list.findIndex(c => (record.id && c.id === record.id) || c.dedupKey === dedupKey);

      if (existingIdx >= 0) {
        const prev = list[existingIdx];
        const merged = {
          ...prev,
          ...record,
          id: prev.id,
          dedupKey,
          // 保护已确认送达的打招呼状态不被重拉覆盖；允许 verify_failed / failed 重新补打
          greetStatus: prev.greetStatus === 'sent' ? 'sent' : (record.greetStatus || prev.greetStatus || 'pending'),
          greetVerified: prev.greetStatus === 'sent' ? Boolean(prev.greetVerified ?? true) : Boolean(record.greetVerified ?? prev.greetVerified ?? false),
          greetedAt: prev.greetedAt || record.greetedAt || null,
          favoriteStatus: prev.favoriteStatus === 'favorited' ? 'favorited' : (record.favoriteStatus || prev.favoriteStatus || 'none'),
          resumeAsset: record.resumeAsset || prev.resumeAsset || null,
          createdAt: prev.createdAt || now,
          updatedAt: now
        };
        list[existingIdx] = merged;
        await atomicWriteJson(this.candidatesFile, { candidates: list });
        return { candidate: merged, deduplicated: true };
      }

      const created = {
        id: `cand_${randomUUID().slice(0, 10)}`,
        dedupKey,
        roleId: record.roleId,
        roleName: record.roleName || '',
        name: record.name || '未知候选人',
        source: record.source || 'local',
        sourceSubType: record.sourceSubType || '',
        platformCandidateId: record.platformCandidateId || '',
        platformMeta: record.platformMeta || {},
        age: record.age ?? null,
        degree: record.degree || '',
        years: record.years ?? null,
        city: record.city || '',
        salary: record.salary || '',
        currentTitle: record.currentTitle || '',
        rawText: record.rawText || '',
        filePath: record.filePath || '',
        decision: record.decision || 'maybe',
        stars: record.stars ?? 0,
        oneLineSummary: record.oneLineSummary || '',
        reasons: Array.isArray(record.reasons) ? record.reasons : [],
        risks: Array.isArray(record.risks) ? record.risks : [],
        hardFilterResult: record.hardFilterResult || null,
        screenLayer: record.screenLayer || 'L2_card',
        holdCategory: record.holdCategory || 'none',
        coreSkillsCheck: Array.isArray(record.coreSkillsCheck) ? record.coreSkillsCheck : [],
        missingEvidence: Array.isArray(record.missingEvidence) ? record.missingEvidence : [],
        followUpQuestion: record.followUpQuestion || '',
        targetCompanyHit: record.targetCompanyHit || '',
        inboxCategory: record.inboxCategory || '',
        intentStatus: record.intentStatus || 'none',
        favoriteStatus: record.favoriteStatus || 'none',
        favoritedAt: record.favoritedAt || null,
        greetStatus: record.greetStatus || 'pending',
        greetVerified: Boolean(record.greetVerified),
        greetedAt: record.greetedAt || null,
        greetNote: record.greetNote || '',
        resumeAsset: record.resumeAsset || null,
        manualNote: record.manualNote || '',
        createdAt: now,
        updatedAt: now
      };
      list.unshift(created);
      await atomicWriteJson(this.candidatesFile, { candidates: list });
      return { candidate: created, deduplicated: false };
    });
  }

  async updateCandidate(candidateId, patch) {
    return this._enqueue(async () => {
      const data = await readJsonOrDefault(this.candidatesFile, { candidates: [] });
      const list = Array.isArray(data.candidates) ? data.candidates : [];
      const idx = list.findIndex(c => c.id === candidateId);
      if (idx === -1) throw new Error('未找到指定候选人');
      const allowed = {};
      if (['recommend', 'maybe', 'reject'].includes(patch.decision)) allowed.decision = patch.decision;
      if (['pending', 'sent', 'verify_failed', 'failed', 'skipped'].includes(patch.greetStatus)) allowed.greetStatus = patch.greetStatus;
      if (typeof patch.greetVerified === 'boolean') allowed.greetVerified = patch.greetVerified;
      if (patch.greetedAt !== undefined) allowed.greetedAt = patch.greetedAt;
      if (patch.greetNote !== undefined) allowed.greetNote = String(patch.greetNote);
      if (['none', 'favorited', 'failed'].includes(patch.favoriteStatus)) allowed.favoriteStatus = patch.favoriteStatus;
      if (patch.favoritedAt !== undefined) allowed.favoritedAt = patch.favoritedAt;
      if (['none', 'interested', 'declined'].includes(patch.intentStatus)) allowed.intentStatus = patch.intentStatus;
      if (patch.resumeAsset !== undefined) allowed.resumeAsset = patch.resumeAsset;
      if (patch.filePath !== undefined) allowed.filePath = String(patch.filePath || '');
      if (patch.manualNote !== undefined) allowed.manualNote = String(patch.manualNote);
      list[idx] = { ...list[idx], ...allowed, updatedAt: new Date().toISOString() };
      await atomicWriteJson(this.candidatesFile, { candidates: list });
      return list[idx];
    });
  }

  async saveInboxRun(run) {
    return this._enqueue(async () => {
      const data = await readJsonOrDefault(this.inboxRunsFile, { runs: [] });
      const runs = Array.isArray(data.runs) ? data.runs : [];
      const record = {
        id: run.id || `inbox_${randomUUID().slice(0, 8)}`,
        ...run,
        createdAt: run.createdAt || new Date().toISOString()
      };
      runs.unshift(record);
      await atomicWriteJson(this.inboxRunsFile, { runs: runs.slice(0, 30) });
      return record;
    });
  }

  async listInboxRuns(limit = 10) {
    const data = await readJsonOrDefault(this.inboxRunsFile, { runs: [] });
    const runs = Array.isArray(data.runs) ? data.runs : [];
    return runs.slice(0, limit);
  }

  async _readJsonl(filePath) {
    try {
      const raw = await readFile(filePath, 'utf8');
      return raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async _atomicWriteJsonl(filePath, rows) {
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const body = rows.map(r => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
    await writeFile(tmpPath, body, 'utf8');
    await rename(tmpPath, filePath);
  }

  async upsertIdentityRecord(record) {
    return this._enqueue(async () => {
      const rows = await this._readJsonl(this.identityFile);
      const now = new Date().toISOString();
      const key = `${record.platform || 'local'}::${record.platformId || record.resumeId || record.candidateId || ''}`;
      const idx = rows.findIndex(r =>
        (record.candidateId && r.candidateId === record.candidateId) ||
        (key && `${r.platform || 'local'}::${r.platformId || r.resumeId || r.candidateId || ''}` === key)
      );
      const next = {
        ...(idx >= 0 ? rows[idx] : {}),
        ...record,
        updatedAt: now
      };
      if (idx >= 0) rows[idx] = next;
      else rows.push(next);
      await this._atomicWriteJsonl(this.identityFile, rows);
      return next;
    });
  }

  async listIdentityRecords() {
    return this._readJsonl(this.identityFile);
  }

  async listPushLedger() {
    return this._readJsonl(this.pushLedgerFile);
  }

  async rebuildIndexQueue() {
    return this._enqueue(async () => {
      const [candidates, identities, pushed] = await Promise.all([
        this.listCandidates(),
        this._readJsonl(this.identityFile),
        this._readJsonl(this.pushLedgerFile)
      ]);
      const idMap = new Map(identities.map(r => [r.candidateId, r]));
      const pushedSet = new Set(pushed.map(p => p.idempotencyKey).filter(Boolean));
      const queue = [];
      for (const c of candidates) {
        const assetPath = c.resumeAsset?.filePath || c.filePath || '';
        const assetHash = c.resumeAsset?.fileHash || '';
        const eligible = c.decision === 'recommend' || c.intentStatus === 'interested';
        if (!eligible || !assetPath) continue;
        const ident = idMap.get(c.id) || {};
        const idemKey = `${c.source || 'local'}::${assetHash || c.id}::${c.roleId || ''}`;
        queue.push({
          candidateId: c.id,
          roleId: c.roleId,
          roleName: c.roleName,
          name: c.name,
          platform: c.source || 'local',
          platformId: ident.platformId || c.platformCandidateId || '',
          resumeId: ident.resumeId || c.platformMeta?.resumeId || '',
          filePath: assetPath,
          fileHash: assetHash,
          idempotencyKey: idemKey,
          pushedToAts: pushedSet.has(idemKey),
          updatedAt: new Date().toISOString()
        });
      }
      await this._atomicWriteJsonl(this.indexQueueFile, queue);
      return queue;
    });
  }

  async savePreviewImage(candidateName, sourcePath) {
    await this.init();
    const safeName = String(candidateName || 'boss').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 32) || 'boss';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const buf = await readFile(sourcePath);
    const hash8 = createHash('sha256').update(buf).digest('hex').slice(0, 8);
    const destName = `${stamp}_boss_${safeName}_${hash8}.png`;
    const destPath = path.join(this.resumesPreviewDir, destName);
    await copyFile(sourcePath, destPath);
    return { filePath: destPath, fileHash: createHash('sha256').update(buf).digest('hex'), fileName: destName };
  }

  async computeNavCounts() {
    const [roles, candidates, inboxRuns, indexQueue] = await Promise.all([
      this.listRoles(),
      this.listCandidates(),
      this.listInboxRuns(1),
      this._readJsonl(this.indexQueueFile)
    ]);
    const latestRun = inboxRuns[0] || null;
    const step1Inbox = latestRun
      ? (latestRun.items || []).filter(i => i.category === 'delivery' || i.category === 'greet_reply').length
      : 0;
    const step2RolesOpen = roles.filter(r => r.status === 'open').length;
    const step3PendingGreet = candidates.filter(c => c.decision === 'recommend' && c.greetStatus === 'pending' && c.source !== 'local').length;
    const step3RetryGreet = candidates.filter(c => c.greetStatus === 'verify_failed' || c.greetStatus === 'failed').length;
    const step4NeedAsset = candidates.filter(c => (c.decision === 'recommend' || c.intentStatus === 'interested') && !(c.resumeAsset?.filePath || c.filePath)).length;
    const step4ReadyQueue = indexQueue.length;
    return {
      step1Inbox,
      step2RolesOpen,
      step3PendingGreet,
      step3RetryGreet,
      step4NeedAsset,
      step4ReadyQueue
    };
  }

  async computeStatsSummary({ window = 'today', roleId = '' } = {}) {
    const [roles, candidates, pushed] = await Promise.all([
      this.listRoles(),
      this.listCandidates(roleId ? { roleId } : {}),
      this._readJsonl(this.pushLedgerFile)
    ]);
    const now = Date.now();
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const weekCutoff = now - 7 * 24 * 60 * 60 * 1000;

    const inWindow = (iso) => {
      if (window === 'all') return true;
      const s = String(iso || '');
      if (window === 'today') return s.startsWith(todayPrefix);
      if (window === 'week') {
        const ts = Date.parse(s);
        return Number.isFinite(ts) && ts >= weekCutoff;
      }
      return true;
    };

    const filtered = candidates.filter(c => inWindow(c.createdAt || c.updatedAt));
    const pushedCountByRole = new Map();
    for (const p of pushed) {
      if (!inWindow(p.pushedAt || p.createdAt)) continue;
      pushedCountByRole.set(p.roleId, (pushedCountByRole.get(p.roleId) || 0) + 1);
    }

    const buildMetrics = (list, rId = null) => {
      const deliveries = list.filter(c => c.inboxCategory === 'delivery' || c.source === 'local').length;
      const passed = list.filter(c => c.decision === 'recommend').length;
      const rejected = list.filter(c => c.decision === 'reject').length;
      const greeted = list.filter(c => c.greetStatus === 'sent').length;
      const interested = list.filter(c => c.intentStatus === 'interested' || c.inboxCategory === 'greet_reply').length;
      const collected = list.filter(c => Boolean(c.resumeAsset?.filePath || c.filePath)).length;
      const pushedAts = rId ? (pushedCountByRole.get(rId) || 0) : Array.from(pushedCountByRole.values()).reduce((a, b) => a + b, 0);
      return { total: list.length, deliveries, passed, rejected, greeted, interested, collected, pushedAts };
    };

    const byRole = roles
      .filter(r => !roleId || r.id === roleId)
      .map(r => {
        const roleList = filtered.filter(c => c.roleId === r.id);
        const kwSet = new Set([
          ...(r.searchKeywords || []),
          ...(r.keywordGroups?.ability || []),
          ...(r.keywordGroups?.tools || []),
          ...(r.keywordGroups?.product || []),
          ...(r.keywordGroups?.jargon || [])
        ].filter(Boolean));
        const hardRulesSummary = [
          r.hardRules?.city,
          r.hardRules?.minDegree && r.hardRules.minDegree !== '不限' ? r.hardRules.minDegree : '',
          r.hardRules?.degreePolicy?.schoolTier && r.hardRules.degreePolicy.schoolTier !== '不限' ? r.hardRules.degreePolicy.schoolTier : '',
          r.hardRules?.maxAge ? `≤${r.hardRules.maxAge}岁` : '',
          r.hardRules?.salaryRange
        ].filter(Boolean).join(' · ');

        return {
          roleId: r.id,
          roleName: r.name,
          priority: r.priority || 'normal',
          dailyTarget: r.dailyTarget || 20,
          hardRulesSummary,
          ...buildMetrics(roleList, r.id),
          layers: {
            l1Hard: roleList.filter(c => c.screenLayer === 'L1_hard_filter').length,
            l2Card: roleList.filter(c => c.screenLayer === 'L2_card').length,
            l2Detail: roleList.filter(c => c.screenLayer === 'L2_detail_text' || c.screenLayer === 'L2_detail_vision').length,
            l3StrictReject: roleList.filter(c => c.decision === 'reject' && c.screenLayer !== 'L1_hard_filter').length
          },
          keywords: {
            totalConfigured: kwSet.size,
            targetCompanies: r.targetCompanies || [],
            targetHits: roleList.filter(c => Boolean(c.targetCompanyHit)).map(c => ({ name: c.name, company: c.targetCompanyHit }))
          },
          platforms: {
            boss: {
              total: roleList.filter(c => c.source === 'boss').length,
              passed: roleList.filter(c => c.source === 'boss' && c.decision === 'recommend').length,
              greeted: roleList.filter(c => c.source === 'boss' && c.greetStatus === 'sent').length
            },
            liepin: {
              total: roleList.filter(c => c.source === 'liepin').length,
              passed: roleList.filter(c => c.source === 'liepin' && c.decision === 'recommend').length,
              greeted: roleList.filter(c => c.source === 'liepin' && c.greetStatus === 'sent').length
            },
            local: {
              total: roleList.filter(c => c.source === 'local').length,
              passed: roleList.filter(c => c.source === 'local' && c.decision === 'recommend').length
            }
          }
        };
      });

    return {
      window,
      overall: buildMetrics(filtered),
      byRole
    };
  }

  async saveUploadedFile(originalName, buffer) {
    await this.init();
    const ext = path.extname(originalName || '').toLowerCase().replace(/[^.a-z0-9]/g, '');
    const safeBase = path.basename(originalName || 'resume', path.extname(originalName || ''))
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_')
      .slice(0, 48) || 'resume';
    const stamp = new Date().toISOString().slice(0, 10);
    const dir = path.join(this.uploadsDir, stamp);
    await mkdir(dir, { recursive: true });
    const fileName = `${safeBase}_${randomBytes(4).toString('hex')}${ext}`;
    const fullPath = path.join(dir, fileName);
    await writeFile(fullPath, buffer);
    return fullPath;
  }
}
