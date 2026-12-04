import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { runHardFilter } from './engine/hard-filter.mjs';
import { evaluateCandidateWithLlm } from './engine/llm-screener.mjs';
import { allocateLayer2DetailQuota, buildSearchKeywordPlan, evaluateStopCondition } from './engine/sourcing-planner.mjs';
import { classifyInboxItem, findBackfillCandidates, reconcileH2Badge } from './engine/inbox-processor.mjs';
import { archiveResumeBuffer, archiveResumeFilePath, archiveTextResume } from './engine/asset-archiver.mjs';
import {
  collectBossOnlineResume,
  favoriteBossCandidate,
  fetchBossCandidates,
  fetchBossRecentChats,
  fetchBossUnreadInbox,
  greetBossCandidate,
  previewBossResume,
  readBossChatHistory,
  requestBossAttachmentResume
} from './connectors/boss.mjs';
import {
  fetchLiepinCandidates,
  fetchLiepinRecentChats,
  fetchLiepinResumeDetail,
  fetchLiepinUnreadInbox,
  greetLiepinCandidate,
  readLiepinChatMsg,
  requestLiepinResume
} from './connectors/liepin.mjs';
import { parseResumeBuffer } from './parsers/resume-parser.mjs';

function randomDelayMs(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class JobRunner {
  constructor({ store, connectors = {}, evaluateLlm = evaluateCandidateWithLlm, sleepFn = sleep }) {
    this.store = store;
    this.connectors = {
      fetchBossCandidates,
      greetBossCandidate,
      fetchBossUnreadInbox,
      fetchBossRecentChats,
      readBossChatHistory,
      previewBossResume,
      collectBossOnlineResume,
      favoriteBossCandidate,
      requestBossAttachmentResume,
      fetchLiepinCandidates,
      fetchLiepinResumeDetail,
      greetLiepinCandidate,
      fetchLiepinUnreadInbox,
      fetchLiepinRecentChats,
      readLiepinChatMsg,
      requestLiepinResume,
      ...connectors
    };
    this.evaluateLlm = evaluateLlm;
    this.sleep = sleepFn;
    this.jobs = new Map();
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(100);
    this._liepinResumeDailyCount = { date: '', count: 0 };
  }

  _consumeLiepinResumeQuota(cap = 300) {
    const today = new Date().toISOString().slice(0, 10);
    if (this._liepinResumeDailyCount.date !== today) {
      this._liepinResumeDailyCount = { date: today, count: 0 };
    }
    if (this._liepinResumeDailyCount.count >= cap) return false;
    this._liepinResumeDailyCount.count += 1;
    return true;
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  listJobs() {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
  }

  subscribe(jobId, listener) {
    const channel = `job:${jobId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('未找到指定任务');
    if (job.status === 'running') {
      job.cancelRequested = true;
      this._emit(job, '已收到停止指令，将在当前步骤完成后安全中止...');
    }
    return job;
  }

  _createJob(type, title) {
    const job = {
      id: `job_${randomUUID().slice(0, 8)}`,
      type,
      title,
      status: 'running', // running | completed | cancelled | risk_paused | failed
      cancelRequested: false,
      total: 0,
      processed: 0,
      stats: { recommend: 0, maybe: 0, reject: 0, hardRejected: 0, sent: 0, verifyFailed: 0, skipped: 0, failed: 0, collected: 0, favorited: 0 },
      meta: {},
      message: '任务启动中...',
      logs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.jobs.set(job.id, job);
    return job;
  }

  _emit(job, logMessage = '') {
    job.updatedAt = new Date().toISOString();
    if (logMessage) {
      job.message = logMessage;
      job.logs.push({ time: job.updatedAt, text: logMessage });
      if (job.logs.length > 80) job.logs.shift();
    }
    this.emitter.emit(`job:${job.id}`, { ...job });
  }

  async _screenOneCandidate({ settings, role, candidate, useLlm, previewImagePath = '', screenLayer = 'L2_card' }) {
    const hardResult = runHardFilter(role, candidate);

    if (!hardResult.passed) {
      const saved = await this.store.upsertCandidate({
        ...candidate,
        roleId: role.id,
        roleName: role.name,
        decision: 'reject',
        holdCategory: 'none',
        stars: 1,
        screenLayer: 'L1_hard_filter',
        targetCompanyHit: hardResult.targetCompanyHit || '',
        oneLineSummary: hardResult.reasons[0] || '未通过第一层硬门槛',
        reasons: hardResult.reasons,
        risks: hardResult.warnings,
        missingEvidence: hardResult.reasons,
        hardFilterResult: hardResult
      });
      await this.store.upsertIdentityRecord({
        candidateId: saved.candidate.id,
        roleId: role.id,
        platform: saved.candidate.source,
        platformId: saved.candidate.platformCandidateId || '',
        resumeId: saved.candidate.platformMeta?.resumeId || '',
        imId: saved.candidate.platformMeta?.imId || '',
        maskedName: saved.candidate.name
      });
      return { outcome: 'hard_reject', candidate: saved.candidate };
    }

    if (!useLlm) {
      const saved = await this.store.upsertCandidate({
        ...candidate,
        roleId: role.id,
        roleName: role.name,
        decision: hardResult.warnings.length > 0 ? 'maybe' : 'recommend',
        holdCategory: hardResult.warnings.length > 0 ? 'missing_hard_field' : 'none',
        stars: hardResult.warnings.length > 0 ? 2 : 3,
        screenLayer,
        targetCompanyHit: hardResult.targetCompanyHit || '',
        oneLineSummary: '已通过硬门槛初筛（未配置 DeepSeek API，建议人工复核）',
        reasons: ['满足岗位基础硬门槛条件'],
        risks: hardResult.warnings,
        hardFilterResult: hardResult
      });
      return { outcome: saved.candidate.decision, candidate: saved.candidate };
    }

    const ai = await this.evaluateLlm({
      llmConfig: settings.llm,
      company: settings.company,
      role,
      candidate,
      hardWarnings: hardResult.warnings,
      previewImagePath,
      strictMode: true
    });

    const p = ai.extractedProfile || {};
    const saved = await this.store.upsertCandidate({
      ...candidate,
      roleId: role.id,
      roleName: role.name,
      age: candidate.age ?? p.age ?? null,
      degree: candidate.degree || p.degree || '',
      years: candidate.years ?? p.years ?? null,
      city: candidate.city || p.city || '',
      currentTitle: candidate.currentTitle || p.currentTitle || '',
      decision: ai.decision,
      holdCategory: ai.holdCategory || 'none',
      stars: ai.stars,
      screenLayer: previewImagePath ? 'L2_detail_vision' : screenLayer,
      coreSkillsCheck: ai.coreSkillsCheck || [],
      missingEvidence: ai.missingEvidence || [],
      followUpQuestion: ai.followUpQuestion || '',
      targetCompanyHit: hardResult.targetCompanyHit || '',
      oneLineSummary: ai.oneLineSummary,
      reasons: ai.reasons,
      risks: ai.risks,
      hardFilterResult: hardResult
    });

    await this.store.upsertIdentityRecord({
      candidateId: saved.candidate.id,
      roleId: role.id,
      platform: saved.candidate.source,
      platformId: saved.candidate.platformCandidateId || '',
      resumeId: saved.candidate.platformMeta?.resumeId || '',
      imId: saved.candidate.platformMeta?.imId || '',
      maskedName: saved.candidate.name
    });

    return { outcome: saved.candidate.decision, candidate: saved.candidate };
  }

  /**
   * 阶段一：全量未读收件扫描（H1 先落名单再点开 + 4类分类 + H2 角标验数）
   */
  startInboxSyncJob({ platforms = ['boss', 'liepin'], roleId = '' } = {}) {
    const activePlatforms = (Array.isArray(platforms) ? platforms : ['boss']).filter(p => p === 'boss' || p === 'liepin');
    const job = this._createJob('inbox_sync', `阶段一收件扫描（${activePlatforms.join(' + ')}）`);

    (async () => {
      try {
        const [roles, existingCandidates] = await Promise.all([
          this.store.listRoles(),
          this.store.listCandidates()
        ]);
        const defaultRole = (roleId ? roles.find(r => r.id === roleId) : null) || roles[0] || { id: 'unassigned', name: '待分配岗位' };

        const runSummary = {
          type: 'sync',
          platforms: {},
          items: [],
          counts: { delivery: 0, greet_reply: 0, read_no_reply: 0, other: 0 }
        };

        for (const plat of activePlatforms) {
          if (job.cancelRequested) break;
          const platLabel = plat === 'boss' ? 'BOSS直聘' : '猎聘';
          this._emit(job, `[H1] 正在全量枚举 ${platLabel} 未读会话与投递（先落名单再读详情）...`);

          let inboxData;
          try {
            inboxData = plat === 'boss'
              ? await this.connectors.fetchBossUnreadInbox()
              : await this.connectors.fetchLiepinUnreadInbox();
          } catch (err) {
            if (err?.code === 'PLATFORM_RISK') throw err;
            runSummary.platforms[plat] = { error: err.message, initialBadge: 0, enumeratedCount: 0, processedCount: 0, remainingUnread: 0, balanced: false };
            this._emit(job, `${platLabel} 收件跳过：${err.message}`);
            continue;
          }

          const snapshotItems = inboxData.items || [];
          const initialBadge = inboxData.badgeCount ?? snapshotItems.length;
          job.total += snapshotItems.length;
          this._emit(job, `[H1] ${platLabel} 已锁定 ${snapshotItems.length} 条未读/投递快照（角标 ${initialBadge}），开始逐条读取并分类...`);

          let processedForPlat = 0;
          for (let i = 0; i < snapshotItems.length; i++) {
            if (job.cancelRequested) {
              job.status = 'cancelled';
              this._emit(job, `收件扫描已手动停止（已完成 ${job.processed}/${job.total}）`);
              return;
            }
            const item = snapshotItems[i];
            const known = existingCandidates.find(c =>
              c.source === plat && (
                (item.resumeId && c.platformMeta?.resumeId === item.resumeId) ||
                (item.imId && c.platformMeta?.imId === item.imId) ||
                (item.name && c.name === item.name)
              )
            ) || null;

            let historyText = '';
            let resolvedResumeId = item.resumeId || '';
            try {
              if (plat === 'boss' && this.connectors.readBossChatHistory) {
                const h = await this.connectors.readBossChatHistory({ name: item.name, index: item.index, unread: true });
                historyText = h?.historyText || '';
              } else if (plat === 'liepin' && item.imId && this.connectors.readLiepinChatMsg) {
                const h = await this.connectors.readLiepinChatMsg({ imId: item.imId });
                historyText = h?.historyText || '';
                if (h?.resumeId) resolvedResumeId = h.resumeId;
              }
            } catch (err) {
              if (err?.code === 'PLATFORM_RISK') throw err;
            }

            const cls = classifyInboxItem(item, { knownCandidate: known, historyText });
            runSummary.counts[cls.category] = (runSummary.counts[cls.category] || 0) + 1;

            const matchedRole = roles.find(r =>
              item.jobTitle && (
                r.name.includes(item.jobTitle) ||
                item.jobTitle.includes(r.name) ||
                (r.roleAliases || []).some(a => item.jobTitle.includes(a))
              )
            ) || (known ? roles.find(r => r.id === known.roleId) : null) || defaultRole;

            const upserted = await this.store.upsertCandidate({
              ...(known || {}),
              roleId: matchedRole.id,
              roleName: matchedRole.name,
              name: item.name,
              source: plat,
              sourceSubType: item.entryType || 'inbox',
              platformCandidateId: resolvedResumeId || item.imId || `${plat}_inbox_${item.name}`,
              platformMeta: {
                ...(known?.platformMeta || {}),
                resumeId: resolvedResumeId || known?.platformMeta?.resumeId || '',
                imId: item.imId || known?.platformMeta?.imId || '',
                inboxJobTitle: item.jobTitle || ''
              },
              rawText: [known?.rawText || '', item.lastMessage ? `最新消息：${item.lastMessage}` : '', historyText].filter(Boolean).join('\n\n'),
              inboxCategory: cls.category,
              intentStatus: cls.intentStatus,
              decision: known?.decision || 'maybe',
              oneLineSummary: known?.oneLineSummary || cls.reason
            });

            runSummary.items.push({
              candidateId: upserted.candidate.id,
              platform: plat,
              name: item.name,
              roleId: matchedRole.id,
              roleName: matchedRole.name,
              jobTitle: item.jobTitle,
              lastMessage: item.lastMessage,
              lastTime: item.lastTime,
              category: cls.category,
              intentStatus: cls.intentStatus,
              reason: cls.reason,
              resumeId: resolvedResumeId
            });

            processedForPlat += 1;
            job.processed += 1;
            this._emit(job, `[收件 ${job.processed}/${job.total}] ${platLabel} · ${item.name} → ${cls.category}`);
          }

          // H2 验数：复查剩余未读数
          let remainingUnread = 0;
          try {
            const afterInbox = plat === 'boss'
              ? await this.connectors.fetchBossUnreadInbox()
              : await this.connectors.fetchLiepinUnreadInbox();
            remainingUnread = afterInbox.badgeCount ?? (afterInbox.items || []).length;
          } catch {
            remainingUnread = 0;
          }

          const h2 = reconcileH2Badge({
            initialBadge,
            enumeratedCount: snapshotItems.length,
            processedCount: processedForPlat,
            remainingUnread
          });
          runSummary.platforms[plat] = h2;
          this._emit(job, `[H2验数 · ${platLabel}] ${h2.warning}`);
        }

        const savedRun = await this.store.saveInboxRun(runSummary);
        job.meta.inboxRun = savedRun;
        job.status = 'completed';
        this._emit(
          job,
          `阶段一收件完成！共处理 ${job.processed} 条（主动投递 ${runSummary.counts.delivery}、招呼回复 ${runSummary.counts.greet_reply}、已读未回 ${runSummary.counts.read_no_reply}、杂项 ${runSummary.counts.other}）`
        );
      } catch (err) {
        if (err?.code === 'PLATFORM_RISK') {
          job.status = 'risk_paused';
          this._emit(job, err.message);
        } else {
          job.status = 'failed';
          this._emit(job, `收件扫描失败：${err.message}`);
        }
      }
    })();

    return job;
  }

  /**
   * 阶段一 H3：时间窗补偿回捞（比对平台全量近期会话 vs 本地台账，捞回漏网人选）
   */
  startInboxBackfillJob({ platform = 'boss', roleId = '' } = {}) {
    const label = platform === 'boss' ? 'BOSS直聘' : '猎聘';
    const job = this._createJob('inbox_backfill', `H3 补偿回捞（${label}）`);

    (async () => {
      try {
        const [roles, existingCandidates] = await Promise.all([
          this.store.listRoles(),
          this.store.listCandidates()
        ]);
        const defaultRole = (roleId ? roles.find(r => r.id === roleId) : null) || roles[0] || { id: 'unassigned', name: '待分配岗位' };

        this._emit(job, `正在拉取 ${label} 全量近期会话，与本地台账比对查漏...`);
        const recent = platform === 'boss'
          ? await this.connectors.fetchBossRecentChats()
          : await this.connectors.fetchLiepinRecentChats();

        const missing = findBackfillCandidates(recent.items || [], existingCandidates);
        job.total = missing.length;

        const recovered = [];
        for (const item of missing) {
          const saved = await this.store.upsertCandidate({
            roleId: defaultRole.id,
            roleName: defaultRole.name,
            name: item.name,
            source: platform,
            sourceSubType: 'backfill',
            platformCandidateId: item.resumeId || item.imId || `${platform}_bf_${item.name}`,
            platformMeta: { resumeId: item.resumeId || '', imId: item.imId || '', inboxJobTitle: item.jobTitle || '' },
            rawText: item.lastMessage ? `回捞最近消息：${item.lastMessage}` : '',
            inboxCategory: 'delivery',
            intentStatus: 'none',
            decision: 'maybe',
            oneLineSummary: 'H3 补偿回捞人选，请核查或送入初筛'
          });
          recovered.push({
            candidateId: saved.candidate.id,
            platform,
            name: item.name,
            roleId: defaultRole.id,
            roleName: defaultRole.name,
            lastMessage: item.lastMessage,
            category: 'delivery',
            reason: 'H3 补偿回捞'
          });
          job.processed += 1;
        }

        const savedRun = await this.store.saveInboxRun({
          type: 'backfill',
          platforms: { [platform]: { recoveredCount: recovered.length, scannedCount: (recent.items || []).length } },
          items: recovered,
          counts: { delivery: recovered.length, greet_reply: 0, read_no_reply: 0, other: 0 }
        });
        job.meta.inboxRun = savedRun;
        job.status = 'completed';
        this._emit(job, `H3 回捞完成：扫描 ${recent.items?.length || 0} 条会话，补捞 ${recovered.length} 位台账缺失人选`);
      } catch (err) {
        if (err?.code === 'PLATFORM_RISK') {
          job.status = 'risk_paused';
          this._emit(job, err.message);
        } else {
          job.status = 'failed';
          this._emit(job, `补偿回捞失败：${err.message}`);
        }
      }
    })();

    return job;
  }

  /**
   * 阶段二：主动寻源（四类词 + 停止条件）+ 三层初筛（硬门槛 → 详情/DeepSeek多模态看图 → 严判）
   */
  startPlatformFetchJob({
    platform,
    roleId,
    mode = 'recommend',
    keyword = '',
    keywordMode = 'single',
    limit = 20,
    enableLayer2Detail = true
  }) {
    const label = platform === 'boss' ? 'BOSS直聘' : '猎聘';
    const job = this._createJob('platform_fetch', `拉取并三层初筛 ${label} 人选`);

    (async () => {
      try {
        const [settings, role, existingCandidates] = await Promise.all([
          this.store.getSettings(),
          this.store.getRole(roleId),
          this.store.listCandidates({ roleId })
        ]);
        if (!role) throw new Error('请先选择一个有效岗位');
        const safeLimit = Math.min(limit || settings.safety.maxFetchPerRun, settings.safety.maxFetchPerRun);
        const useLlm = Boolean(settings.llm?.apiKey && settings.llm?.baseUrl && settings.llm?.model);
        const detailQuota = allocateLayer2DetailQuota(role, safeLimit);

        const existingKeys = new Set(existingCandidates.map(c => `${c.source}::${c.name}`));
        const collected = [];
        const seenInRun = new Set();

        if (mode === 'search') {
          const kwPlan = buildSearchKeywordPlan(role, { keywordMode, explicitKeyword: keyword });
          if (kwPlan.length === 0) throw new Error('请先配置岗位搜索词或填写关键词');
          let consecutiveZeroNew = 0;

          for (let kIdx = 0; kIdx < kwPlan.length; kIdx++) {
            if (job.cancelRequested) break;
            if (platform === 'liepin' && kIdx >= 15) {
              this._emit(job, '已达猎聘单批搜索上限（15 次），自动停止以防风控');
              break;
            }
            const { category, keyword: kw } = kwPlan[kIdx];
            if (kIdx > 0) {
              await this.sleep(randomDelayMs(settings.safety.detailDelayMinMs, settings.safety.detailDelayMaxMs));
            }
            this._emit(job, `正在从 ${label} 搜索 [${category}] 关键词「${kw}」...`);
            const fetched = platform === 'boss'
              ? await this.connectors.fetchBossCandidates({ role, mode: 'search', keyword: kw, limit: safeLimit })
              : await this.connectors.fetchLiepinCandidates({ role, mode: 'search', keyword: kw, limit: safeLimit });

            const batch = fetched.candidates || [];
            let batchNew = 0;
            for (const c of batch) {
              const runKey = `${c.platformCandidateId || c.name}`;
              if (seenInRun.has(runKey)) continue;
              seenInRun.add(runKey);
              collected.push(c);
              if (!existingKeys.has(`${c.source}::${c.name}`)) batchNew += 1;
              if (collected.length >= safeLimit) break;
            }

            const stopCheck = evaluateStopCondition({
              batchTotal: batch.length,
              batchNew,
              consecutiveZeroNew,
              collectedTotal: collected.length,
              limit: safeLimit
            });
            consecutiveZeroNew = stopCheck.consecutiveZeroNew ?? consecutiveZeroNew;
            if (stopCheck.stop) {
              this._emit(job, `寻源停止：${stopCheck.reason}`);
              break;
            }
          }
        } else {
          this._emit(job, `正在从 ${label} 获取推荐池列表（上限 ${safeLimit} 人）...`);
          const fetched = platform === 'boss'
            ? await this.connectors.fetchBossCandidates({ role, mode: 'recommend', keyword, limit: safeLimit })
            : await this.connectors.fetchLiepinCandidates({ role, mode: 'recommend', keyword, limit: safeLimit });
          for (const c of (fetched.candidates || []).slice(0, safeLimit)) {
            collected.push(c);
          }
        }

        job.total = collected.length;
        this._emit(job, `已拉回 ${collected.length} 位候选人，进入三层初筛（L1 硬门槛 → L2 详情/看图额度 ${detailQuota} → L3 严判）...`);

        let detailUsed = 0;
        let liepinResumeBatchCount = 0;

        for (let i = 0; i < collected.length; i++) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `任务已手动停止（已完成 ${job.processed}/${job.total} 人）`);
            return;
          }
          const item = collected[i];
          const preCheck = runHardFilter(role, item);
          let previewImagePath = '';
          let screenLayer = 'L2_card';

          // 第二层：仅对通过 L1 硬门槛且在配额内的人选拉取详情
          if (preCheck.passed && enableLayer2Detail && detailUsed < detailQuota) {
            if (platform === 'liepin' && this.connectors.fetchLiepinResumeDetail) {
              const allowed = this._consumeLiepinResumeQuota(settings.safety.liepinDailyResumeCap || 300);
              if (allowed) {
                if (liepinResumeBatchCount > 0) {
                  // 每 10 份插长停顿，其余 2-8s 随机抖动
                  const wait = liepinResumeBatchCount % 10 === 0
                    ? randomDelayMs(30000, 90000)
                    : randomDelayMs(Math.max(2000, settings.safety.detailDelayMinMs), Math.max(8000, settings.safety.detailDelayMaxMs));
                  await this.sleep(wait);
                }
                const detail = await this.connectors.fetchLiepinResumeDetail({ candidate: item });
                if (detail) {
                  item.rawText = `${item.rawText}\n\n${detail}`;
                  screenLayer = 'L2_detail_text';
                  detailUsed += 1;
                  liepinResumeBatchCount += 1;
                }
              } else {
                this._emit(job, '已达猎聘单日简历浏览上限保护，后续人选仅做列表评估');
              }
            } else if (platform === 'boss' && (mode === 'recommend' || (mode === 'search' && keywordMode === 'single')) && this.connectors.previewBossResume) {
              // BOSS 推荐池与单关键词搜索池支持按姓名/--index preview 抓 PNG，直喂 DeepSeek V4.1 多模态视觉读取
              if (detailUsed > 0) {
                await this.sleep(randomDelayMs(settings.safety.detailDelayMinMs, settings.safety.detailDelayMaxMs));
              }
              const prev = await this.connectors.previewBossResume({ candidate: item });
              if (prev?.ok && prev.imagePath) {
                try {
                  const archived = await this.store.savePreviewImage(item.name, prev.imagePath);
                  previewImagePath = archived.filePath;
                  item.resumeAsset = {
                    ...(item.resumeAsset || {}),
                    previewImagePath: archived.filePath,
                    filePath: item.resumeAsset?.filePath || archived.filePath,
                    fileHash: item.resumeAsset?.fileHash || archived.fileHash
                  };
                  screenLayer = 'L2_detail_vision';
                  detailUsed += 1;
                } catch {
                  previewImagePath = prev.imagePath;
                }
              } else if (prev?.message) {
                this._emit(job, `L2预览降级卡片（${item.name}）：${String(prev.message).slice(0, 70)}`);
              }
            }
          }

          const { outcome } = await this._screenOneCandidate({
            settings,
            role,
            candidate: item,
            useLlm,
            previewImagePath,
            screenLayer
          });
          job.processed += 1;
          if (outcome === 'hard_reject') {
            job.stats.reject += 1;
            job.stats.hardRejected += 1;
          } else if (job.stats[outcome] !== undefined) {
            job.stats[outcome] += 1;
          }
          this._emit(job, `已完成 ${job.processed}/${job.total}：${item.name}（${screenLayer === 'L2_detail_vision' ? '多模态图文深核' : screenLayer === 'L2_detail_text' ? '正文深核' : outcome === 'hard_reject' ? 'L1硬筛淘汰' : '卡片评估'}）`);
        }

        job.status = 'completed';
        this._emit(
          job,
          `三层初筛完成！共 ${job.total} 人：通过 ${job.stats.recommend}、待核 ${job.stats.maybe}、排除 ${job.stats.reject}（L1硬筛淘汰 ${job.stats.hardRejected} 人，L2深核 ${detailUsed} 人）`
        );
      } catch (err) {
        if (err?.code === 'PLATFORM_RISK') {
          job.status = 'risk_paused';
          this._emit(job, err.message);
        } else {
          job.status = 'failed';
          this._emit(job, `任务失败：${err.message}`);
        }
      }
    })();

    return job;
  }

  startLocalUploadJob({ roleId, files }) {
    const job = this._createJob('local_upload', `批量初筛 ${files.length} 份本地简历`);

    (async () => {
      try {
        const [settings, role] = await Promise.all([
          this.store.getSettings(),
          this.store.getRole(roleId)
        ]);
        if (!role) throw new Error('请先选择一个有效岗位');
        const useLlm = Boolean(settings.llm?.apiKey && settings.llm?.baseUrl && settings.llm?.model);

        job.total = files.length;
        this._emit(job, `开始解析并初筛 ${files.length} 份本地简历...`);

        for (const f of files) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `任务已手动停止（已完成 ${job.processed}/${job.total} 份）`);
            return;
          }

          const savedPath = await this.store.saveUploadedFile(f.name, f.buffer);
          const parsed = await parseResumeBuffer(f.name, f.buffer);
          const isImage = /\.(png|jpe?g|webp)$/i.test(f.name || '');
          const candidate = {
            source: 'local',
            sourceSubType: 'upload',
            platformCandidateId: '',
            name: parsed.name,
            age: parsed.age,
            degree: parsed.degree,
            years: parsed.years,
            city: parsed.city,
            currentTitle: parsed.currentTitle,
            rawText: parsed.rawText,
            filePath: savedPath
          };

          const { outcome, candidate: saved } = await this._screenOneCandidate({
            settings,
            role,
            candidate,
            useLlm: useLlm && (Boolean(parsed.rawText) || isImage),
            previewImagePath: isImage ? savedPath : '',
            screenLayer: isImage ? 'L2_detail_vision' : 'L2_detail_text'
          });

          // R08 联动阶段四：自动校验并归档到 resumes/local + identity.jsonl + index.jsonl
          try {
            await archiveResumeBuffer({ store: this.store, candidate: saved, fileName: f.name, buffer: f.buffer });
          } catch (archErr) {
            await this.store.updateCandidate(saved.id, { manualNote: `${parsed.parseWarning ? `${parsed.parseWarning}；` : ''}归档提示：${archErr.message}` });
          }

          if (parsed.parseWarning) {
            await this.store.updateCandidate(saved.id, {
              manualNote: parsed.parseWarning
            });
          }

          job.processed += 1;
          if (outcome === 'hard_reject') {
            job.stats.reject += 1;
            job.stats.hardRejected += 1;
          } else if (job.stats[outcome] !== undefined) {
            job.stats[outcome] += 1;
          }
          this._emit(job, `已完成 ${job.processed}/${job.total}：${saved.name}`);
        }

        job.status = 'completed';
        this._emit(
          job,
          `本地简历初筛完成！共 ${job.total} 份：通过 ${job.stats.recommend}、待核 ${job.stats.maybe}、排除 ${job.stats.reject}`
        );
      } catch (err) {
        job.status = 'failed';
        this._emit(job, `本地上传初筛失败：${err.message}`);
      }
    })();

    return job;
  }

  /**
   * 阶段三：批量打招呼（含猎聘发前 chatlist 去重 + BOSS 发前/发后 boss list 静默失败回查 D25/D26）
   */
  startBatchGreetJob({ candidateIds, message = '', verifyBossDelivery = true }) {
    const job = this._createJob('batch_greet', `批量打招呼（${candidateIds.length} 人）`);

    (async () => {
      try {
        const settings = await this.store.getSettings();
        job.total = candidateIds.length;
        this._emit(job, `开始按安全频率逐个发送打招呼（共 ${candidateIds.length} 人）...`);

        const candidates = [];
        for (const id of candidateIds) {
          const c = await this.store.getCandidate(id);
          if (c) candidates.push(c);
        }

        const hasBoss = candidates.some(c => c.source === 'boss' && c.greetStatus !== 'sent');
        const hasLiepin = candidates.some(c => c.source === 'liepin' && c.greetStatus !== 'sent');

        // D25：BOSS 发送前抓取会话列表基线
        let bossBeforeNames = null;
        if (hasBoss && verifyBossDelivery && this.connectors.fetchBossRecentChats) {
          try {
            const before = await this.connectors.fetchBossRecentChats();
            bossBeforeNames = new Set((before.items || []).map(x => `${x.name}::${x.lastMessage}`));
            this._emit(job, `[D25回查基线] 已记录发前 BOSS 会话数 ${bossBeforeNames.size}`);
          } catch {
            bossBeforeNames = null;
          }
        }

        // D23：猎聘发送前查 chatlist，防对已建会话重发消息
        let liepinExistingKeys = new Set();
        if (hasLiepin && this.connectors.fetchLiepinRecentChats) {
          try {
            const chats = await this.connectors.fetchLiepinRecentChats();
            for (const ch of chats.items || []) {
              if (ch.resumeId) liepinExistingKeys.add(ch.resumeId);
              if (ch.imId) liepinExistingKeys.add(ch.imId);
              if (ch.name) liepinExistingKeys.add(`name:${ch.name}`);
            }
          } catch {
            liepinExistingKeys = new Set();
          }
        }

        const bossSentPendingVerify = [];

        for (let i = 0; i < candidateIds.length; i++) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `已手动停止批量打招呼（已发送 ${job.stats.sent} 人）`);
            return;
          }

          const cand = await this.store.getCandidate(candidateIds[i]);
          if (!cand) {
            job.processed += 1;
            job.stats.skipped += 1;
            continue;
          }
          if (cand.source === 'local') {
            job.processed += 1;
            job.stats.skipped += 1;
            this._emit(job, `跳过 ${cand.name}：本地上传简历无法通过平台自动打招呼`);
            continue;
          }
          if (cand.greetStatus === 'sent') {
            job.processed += 1;
            job.stats.skipped += 1;
            this._emit(job, `跳过 ${cand.name}：此前已确认打过招呼`);
            continue;
          }
          if (cand.source === 'liepin') {
            const rid = cand.platformMeta?.resumeId || cand.platformCandidateId;
            const imId = cand.platformMeta?.imId;
            if ((rid && liepinExistingKeys.has(rid)) || (imId && liepinExistingKeys.has(imId)) || liepinExistingKeys.has(`name:${cand.name}`)) {
              await this.store.updateCandidate(cand.id, {
                greetStatus: 'sent',
                greetVerified: true,
                greetNote: '猎聘 chatlist 已有历史会话，已跳过防重发'
              });
              job.processed += 1;
              job.stats.skipped += 1;
              this._emit(job, `跳过 ${cand.name}：猎聘已有历史会话（防重发）`);
              continue;
            }
          }

          const role = await this.store.getRole(cand.roleId);
          if (i > 0) {
            const wait = randomDelayMs(settings.safety.greetDelayMinMs, settings.safety.greetDelayMaxMs);
            await this.sleep(wait);
          }

          const renderedMsg = String(message || role?.greetTemplate || '')
            .replace(/\{姓名\}/g, cand.name || '')
            .replace(/\{岗位\}/g, role?.name || '')
            .replace(/\{追问\}/g, cand.followUpQuestion || '');

          try {
            const result = cand.source === 'boss'
              ? await this.connectors.greetBossCandidate({ candidate: cand, role })
              : await this.connectors.greetLiepinCandidate({ candidate: cand, role, message: renderedMsg });

            if (result.skipped) {
              job.stats.skipped += 1;
            } else if (cand.source === 'boss' && bossBeforeNames !== null) {
              // 暂存待 D25 回查核销
              bossSentPendingVerify.push(cand);
              this._emit(job, `已向 ${cand.name} 提交 BOSS 打招呼，待批次结束回查会话确认`);
            } else {
              await this.store.updateCandidate(cand.id, {
                greetStatus: 'sent',
                greetVerified: true,
                greetedAt: new Date().toISOString(),
                greetNote: result.message || '已发送'
              });
              job.stats.sent += 1;
              this._emit(job, `已向 ${cand.name} 发送打招呼（${job.processed + 1}/${job.total}）`);
            }
          } catch (err) {
            if (err?.code === 'PLATFORM_RISK') throw err;
            await this.store.updateCandidate(cand.id, {
              greetStatus: 'verify_failed',
              greetVerified: false,
              greetNote: `发送失败（已进补打队列）：${err.message}`
            });
            job.stats.failed += 1;
            this._emit(job, `发送失败 ${cand.name}（已入补打队列）：${err.message}`);
          }
          job.processed += 1;
        }

        // D25：BOSS 批次结束后回查 boss list，防权益耗尽静默失败
        if (bossSentPendingVerify.length > 0 && bossBeforeNames !== null) {
          await this.sleep(1500);
          try {
            const after = await this.connectors.fetchBossRecentChats();
            const addedItems = (after.items || []).filter(x => !bossBeforeNames.has(`${x.name}::${x.lastMessage}`));
            const addedNameSet = new Set(addedItems.map(x => x.name));
            const addedSurnameSet = new Set(addedItems.map(x => String(x.name || '').slice(0, 1)));

            for (const cand of bossSentPendingVerify) {
              const isMasked = /先生|女士/.test(cand.name || '');
              const confirmed = addedNameSet.has(cand.name)
                || (isMasked && addedItems.length > 0 && addedSurnameSet.has(String(cand.name || '').slice(0, 1)));
              if (confirmed) {
                await this.store.updateCandidate(cand.id, {
                  greetStatus: 'sent',
                  greetVerified: true,
                  greetedAt: new Date().toISOString(),
                  greetNote: 'D25 回查 BOSS 新增会话确认送达'
                });
                job.stats.sent += 1;
              } else {
                await this.store.updateCandidate(cand.id, {
                  greetStatus: 'verify_failed',
                  greetVerified: false,
                  greetNote: '疑似静默失败（boss list 未检测到新增会话），已进入补打队列，请检查开聊权益/畅聊卡'
                });
                job.stats.verifyFailed += 1;
              }
            }
            this._emit(
              job,
              `[D25回查结果] BOSS 本批 ${bossSentPendingVerify.length} 人：确认新增会话 ${job.stats.sent} 人，疑似静默失败入补打队列 ${job.stats.verifyFailed} 人`
            );
          } catch (verifyErr) {
            // 若回查命令本身偶发异常，保守标记为已提交但未验证
            for (const cand of bossSentPendingVerify) {
              await this.store.updateCandidate(cand.id, {
                greetStatus: 'sent',
                greetVerified: false,
                greetedAt: new Date().toISOString(),
                greetNote: `已提交但回查异常（${verifyErr.message}），请人工核对`
              });
              job.stats.sent += 1;
            }
          }
        }

        job.status = 'completed';
        this._emit(
          job,
          `批量打招呼结束！确认送达 ${job.stats.sent}、待补打/静默失败 ${job.stats.verifyFailed + job.stats.failed}、跳过 ${job.stats.skipped}`
        );
      } catch (err) {
        if (err?.code === 'PLATFORM_RISK') {
          job.status = 'risk_paused';
          this._emit(job, err.message);
        } else {
          job.status = 'failed';
          this._emit(job, `批量打招呼失败：${err.message}`);
        }
      }
    })();

    return job;
  }

  /**
   * 阶段三可选：批量加入 BOSS 收藏牛人（不扣开聊权益）
   */
  startBatchFavoriteJob({ candidateIds }) {
    const job = this._createJob('batch_favorite', `批量加入 BOSS 收藏（${candidateIds.length} 人）`);

    (async () => {
      try {
        const settings = await this.store.getSettings();
        job.total = candidateIds.length;
        for (let i = 0; i < candidateIds.length; i++) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `已手动停止批量收藏（已收藏 ${job.stats.favorited} 人）`);
            return;
          }
          const cand = await this.store.getCandidate(candidateIds[i]);
          if (!cand || cand.source !== 'boss' || cand.favoriteStatus === 'favorited') {
            job.processed += 1;
            job.stats.skipped += 1;
            continue;
          }
          if (i > 0) {
            await this.sleep(randomDelayMs(settings.safety.detailDelayMinMs, settings.safety.greetDelayMaxMs));
          }
          try {
            await this.connectors.favoriteBossCandidate({ candidate: cand });
            await this.store.updateCandidate(cand.id, {
              favoriteStatus: 'favorited',
              favoritedAt: new Date().toISOString()
            });
            job.stats.favorited += 1;
            this._emit(job, `已收藏 ${cand.name}（${job.processed + 1}/${job.total}）`);
          } catch (err) {
            if (err?.code === 'PLATFORM_RISK') throw err;
            await this.store.updateCandidate(cand.id, { favoriteStatus: 'failed' });
            job.stats.failed += 1;
            this._emit(job, `收藏失败 ${cand.name}：${err.message}`);
          }
          job.processed += 1;
        }
        job.status = 'completed';
        this._emit(job, `批量收藏完成：成功 ${job.stats.favorited}、跳过 ${job.stats.skipped}、失败 ${job.stats.failed}`);
      } catch (err) {
        job.status = err?.code === 'PLATFORM_RISK' ? 'risk_paused' : 'failed';
        this._emit(job, err.message);
      }
    })();

    return job;
  }

  /**
   * 阶段四：批量取件落盘（BOSS 在线简历 PNG / 猎聘正文归档 → SHA-256 + identity.jsonl + index.jsonl）
   */
  startCollectResumesJob({ candidateIds }) {
    const job = this._createJob('collect_resumes', `阶段四取件落盘（${candidateIds.length} 人）`);

    (async () => {
      try {
        const settings = await this.store.getSettings();
        job.total = candidateIds.length;
        for (let i = 0; i < candidateIds.length; i++) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `已手动停止取件（已归档 ${job.stats.collected} 份）`);
            return;
          }
          const cand = await this.store.getCandidate(candidateIds[i]);
          if (!cand) {
            job.processed += 1;
            job.stats.skipped += 1;
            continue;
          }
          if (i > 0) {
            await this.sleep(randomDelayMs(settings.safety.detailDelayMinMs, settings.safety.detailDelayMaxMs));
          }

          try {
            if (cand.source === 'boss') {
              const res = await this.connectors.collectBossOnlineResume({ name: cand.name });
              if (res?.ok && res.imagePath) {
                await archiveResumeFilePath({ store: this.store, candidate: cand, sourcePath: res.imagePath });
                job.stats.collected += 1;
                this._emit(job, `已取件归档 ${cand.name}（BOSS 在线简历 PNG）`);
              } else {
                job.stats.failed += 1;
                this._emit(job, `取件未拿到文件 ${cand.name}：${res?.message || '请确认双方已建立会话或直接拖入 PDF'}`);
              }
            } else if (cand.source === 'liepin') {
              let fullText = cand.rawText || '';
              if (this.connectors.fetchLiepinResumeDetail && fullText.length < 300) {
                const detail = await this.connectors.fetchLiepinResumeDetail({ candidate: cand });
                if (detail) fullText = `${fullText}\n\n${detail}`;
              }
              await archiveTextResume({ store: this.store, candidate: cand, textContent: fullText });
              job.stats.collected += 1;
              this._emit(job, `已取件归档 ${cand.name}（猎聘简历正文）`);
            } else if (cand.filePath) {
              await archiveResumeFilePath({ store: this.store, candidate: cand, sourcePath: cand.filePath });
              job.stats.collected += 1;
            } else {
              job.stats.skipped += 1;
            }
          } catch (err) {
            if (err?.code === 'PLATFORM_RISK') throw err;
            job.stats.failed += 1;
            this._emit(job, `取件失败 ${cand.name}：${err.message}`);
          }
          job.processed += 1;
        }
        job.status = 'completed';
        this._emit(job, `阶段四取件落盘完成：归档 ${job.stats.collected} 份、失败 ${job.stats.failed}、跳过 ${job.stats.skipped}（已自动更新 identity.jsonl 与待推队列 index.jsonl）`);
      } catch (err) {
        job.status = err?.code === 'PLATFORM_RISK' ? 'risk_paused' : 'failed';
        this._emit(job, err.message);
      }
    })();

    return job;
  }

  /**
   * 阶段一收件人选送入三层初筛（对已有台账候选人执行硬门槛 + DeepSeek 严判）
   */
  startScreenExistingJob({ candidateIds, roleId = '' }) {
    const job = this._createJob('screen_existing', `收件人选三层初筛（${candidateIds.length} 人）`);

    (async () => {
      try {
        const [settings, roles] = await Promise.all([
          this.store.getSettings(),
          this.store.listRoles()
        ]);
        const useLlm = Boolean(settings.llm?.apiKey && settings.llm?.baseUrl && settings.llm?.model);
        job.total = candidateIds.length;
        this._emit(job, `开始对 ${candidateIds.length} 位收件人选执行三层初筛...`);

        for (let i = 0; i < candidateIds.length; i++) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `已手动停止初筛（已完成 ${job.processed}/${job.total}）`);
            return;
          }
          const cand = await this.store.getCandidate(candidateIds[i]);
          if (!cand) {
            job.processed += 1;
            job.stats.skipped += 1;
            continue;
          }
          const targetRole = roles.find(r => r.id === (roleId || cand.roleId)) || roles[0];
          if (!targetRole) {
            job.processed += 1;
            job.stats.skipped += 1;
            continue;
          }
          const previewImagePath = cand.resumeAsset?.previewImagePath || (cand.resumeAsset?.ext === '.png' ? cand.resumeAsset?.filePath : '') || '';
          const { outcome } = await this._screenOneCandidate({
            settings,
            role: targetRole,
            candidate: cand,
            useLlm,
            previewImagePath,
            screenLayer: previewImagePath ? 'L2_detail_vision' : 'L2_card'
          });
          job.processed += 1;
          if (outcome === 'hard_reject') {
            job.stats.reject += 1;
            job.stats.hardRejected += 1;
          } else if (job.stats[outcome] !== undefined) {
            job.stats[outcome] += 1;
          }
          this._emit(job, `已完成 ${job.processed}/${job.total}：${cand.name}`);
        }

        job.status = 'completed';
        this._emit(job, `收件初筛完成：通过 ${job.stats.recommend}、待核 ${job.stats.maybe}、排除 ${job.stats.reject}`);
      } catch (err) {
        job.status = 'failed';
        this._emit(job, `收件初筛失败：${err.message}`);
      }
    })();

    return job;
  }
}
