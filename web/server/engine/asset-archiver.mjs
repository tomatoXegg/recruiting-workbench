import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 阶段四：简历原件校验、SHA-256 去重归档、identity.jsonl 维护与 index.jsonl 派生队列重建
 */

export function validateResumeBuffer(fileName, buffer) {
  const ext = path.extname(fileName || '').toLowerCase();
  if (!buffer || buffer.length === 0) {
    return { ok: false, error: '文件内容为空' };
  }
  if (ext === '.pdf') {
    const header = buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      return { ok: false, error: 'PDF 文件头校验失败（缺少 %PDF- 魔数，可能误存了网页错误页）' };
    }
  }
  if (ext === '.png') {
    const isPng = buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    if (!isPng) {
      return { ok: false, error: 'PNG 文件头校验失败' };
    }
  }
  return { ok: true, ext: ext || '.bin' };
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function archiveResumeBuffer({ store, candidate, fileName, buffer }) {
  await store.init();
  const check = validateResumeBuffer(fileName, buffer);
  if (!check.ok) throw new Error(check.error);

  const fileHash = sha256Hex(buffer);
  const hash8 = fileHash.slice(0, 8);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const plat = String(candidate.source || 'local').toLowerCase();
  const safeName = String(candidate.name || 'unknown').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 28) || 'unknown';
  const archiveName = `${stamp}_${plat}_${safeName}_${hash8}${check.ext}`;
  const destPath = path.join(store.resumesLocalDir, archiveName);

  await mkdir(store.resumesLocalDir, { recursive: true });
  await writeFile(destPath, buffer);

  const resumeAsset = {
    filePath: destPath,
    relativePath: path.relative(store.dataDir, destPath),
    fileHash,
    fileName: archiveName,
    ext: check.ext,
    collectedAt: new Date().toISOString()
  };

  await store.updateCandidate(candidate.id, {
    resumeAsset,
    filePath: destPath
  });

  await store.upsertIdentityRecord({
    candidateId: candidate.id,
    roleId: candidate.roleId,
    platform: plat,
    platformId: candidate.platformCandidateId || '',
    resumeId: candidate.platformMeta?.resumeId || '',
    imId: candidate.platformMeta?.imId || '',
    maskedName: candidate.name || '',
    fileHash,
    resumePath: resumeAsset.relativePath
  });

  await store.rebuildIndexQueue();
  return resumeAsset;
}

export async function archiveResumeFilePath({ store, candidate, sourcePath }) {
  const buf = await readFile(sourcePath);
  return archiveResumeBuffer({
    store,
    candidate,
    fileName: path.basename(sourcePath),
    buffer: buf
  });
}

export async function archiveTextResume({ store, candidate, textContent }) {
  const clean = String(textContent || '').trim();
  if (!clean) throw new Error('简历文本内容为空，无法归档');
  const buf = Buffer.from(clean, 'utf8');
  return archiveResumeBuffer({
    store,
    candidate,
    fileName: `${candidate.name || 'resume'}.txt`,
    buffer: buf
  });
}

function escapeCsvCell(val) {
  let s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * 导出与 Viy 9 列 dedup-ledger.csv 兼容的标准台账
 * 列：姓名 | 岗位 | 来源轮次 | 状态 | 沟通日期 | 简历路径 | 结论 | 备注 | 更新时间
 */
export function exportViyNineColumnCsv(candidates) {
  const header = ['姓名', '岗位', '来源轮次', '状态', '沟通日期', '简历路径', '结论', '备注', '更新时间'];
  const statusMap = (c) => {
    if (c.intentStatus === 'interested') return '有意愿';
    if (c.greetStatus === 'sent') return '已打招呼';
    if (c.greetStatus === 'verify_failed') return '待补打';
    if (c.decision === 'recommend') return '初筛通过';
    if (c.decision === 'maybe') return '待初筛';
    return '初筛不合适';
  };
  const lines = [header.map(escapeCsvCell).join(',')];
  for (const c of candidates || []) {
    const dateStr = String(c.createdAt || '').slice(0, 10);
    const sourceRound = `${dateStr || 'unknown'}-${c.source || 'local'}`;
    const resumePath = c.resumeAsset?.relativePath || c.filePath || '';
    const noteParts = [
      c.platformMeta?.resumeId ? `rid=${c.platformMeta.resumeId}` : '',
      c.oneLineSummary || '',
      c.missingEvidence?.length ? `缺证据:${c.missingEvidence.join(';')}` : '',
      c.manualNote || ''
    ].filter(Boolean).join(' | ');
    lines.push([
      c.name,
      c.roleName,
      sourceRound,
      statusMap(c),
      c.greetedAt ? String(c.greetedAt).slice(0, 10) : '',
      resumePath,
      c.decision === 'recommend' ? '推荐' : c.decision === 'maybe' ? '待核' : '排除',
      noteParts,
      c.updatedAt || ''
    ].map(escapeCsvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}
