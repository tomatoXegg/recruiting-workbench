import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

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
    detailDelayMaxMs: 6500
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
      detailDelayMaxMs: clampInt(saved.safety?.detailDelayMaxMs, 4000, 15000, base.safety.detailDelayMaxMs)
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
  return {
    id: existing?.id || `role_${randomUUID().slice(0, 8)}`,
    name: String(input.name ?? existing?.name ?? '').trim(),
    status: ['open', 'paused'].includes(input.status) ? input.status : (existing?.status || 'open'),
    jdText: String(input.jdText ?? existing?.jdText ?? '').trim(),
    hardRules: {
      city: String(hard.city ?? existing?.hardRules?.city ?? '').trim(),
      minDegree: String(hard.minDegree ?? existing?.hardRules?.minDegree ?? '不限').trim() || '不限',
      minYears: toNullableNum(hard.minYears !== undefined ? hard.minYears : existing?.hardRules?.minYears, true),
      maxYears: toNullableNum(hard.maxYears !== undefined ? hard.maxYears : existing?.hardRules?.maxYears, false),
      maxAge: toNullableNum(hard.maxAge !== undefined ? hard.maxAge : existing?.hardRules?.maxAge, false),
      salaryRange: String(hard.salaryRange ?? existing?.hardRules?.salaryRange ?? '').trim()
    },
    searchKeywords: toStringList(input.searchKeywords !== undefined ? input.searchKeywords : existing?.searchKeywords),
    mustKeywords: toStringList(input.mustKeywords !== undefined ? input.mustKeywords : existing?.mustKeywords),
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
    this.uploadsDir = path.join(this.dataDir, 'uploads');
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

  async listCandidates(filter = {}) {
    const data = await readJsonOrDefault(this.candidatesFile, { candidates: [] });
    let list = Array.isArray(data.candidates) ? data.candidates : [];
    if (filter.roleId) list = list.filter(c => c.roleId === filter.roleId);
    if (filter.decision) list = list.filter(c => c.decision === filter.decision);
    if (filter.source) list = list.filter(c => c.source === filter.source);
    if (filter.greetStatus) list = list.filter(c => c.greetStatus === filter.greetStatus);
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
          // 保护已发送打招呼状态不被重拉覆盖
          greetStatus: prev.greetStatus === 'sent' ? 'sent' : (record.greetStatus || prev.greetStatus || 'pending'),
          greetedAt: prev.greetedAt || record.greetedAt || null,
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
        greetStatus: record.greetStatus || 'pending',
        greetedAt: record.greetedAt || null,
        greetNote: record.greetNote || '',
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
      if (['pending', 'sent', 'failed', 'skipped'].includes(patch.greetStatus)) allowed.greetStatus = patch.greetStatus;
      if (patch.greetedAt !== undefined) allowed.greetedAt = patch.greetedAt;
      if (patch.greetNote !== undefined) allowed.greetNote = String(patch.greetNote);
      if (patch.manualNote !== undefined) allowed.manualNote = String(patch.manualNote);
      list[idx] = { ...list[idx], ...allowed, updatedAt: new Date().toISOString() };
      await atomicWriteJson(this.candidatesFile, { candidates: list });
      return list[idx];
    });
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
