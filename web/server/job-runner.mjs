import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { runHardFilter } from './engine/hard-filter.mjs';
import { evaluateCandidateWithLlm } from './engine/llm-screener.mjs';
import { fetchBossCandidates, greetBossCandidate } from './connectors/boss.mjs';
import { fetchLiepinCandidates, fetchLiepinResumeDetail, greetLiepinCandidate } from './connectors/liepin.mjs';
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
      fetchLiepinCandidates,
      fetchLiepinResumeDetail,
      greetLiepinCandidate,
      ...connectors
    };
    this.evaluateLlm = evaluateLlm;
    this.sleep = sleepFn;
    this.jobs = new Map();
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(100);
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
      stats: { recommend: 0, maybe: 0, reject: 0, hardRejected: 0, sent: 0, skipped: 0, failed: 0 },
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

  async _screenOneCandidate({ settings, role, candidate, useLlm }) {
    const hardResult = runHardFilter(role, candidate);

    if (!hardResult.passed) {
      const saved = await this.store.upsertCandidate({
        ...candidate,
        roleId: role.id,
        roleName: role.name,
        decision: 'reject',
        stars: 1,
        oneLineSummary: hardResult.reasons[0] || '未通过硬门槛',
        reasons: hardResult.reasons,
        risks: hardResult.warnings,
        hardFilterResult: hardResult
      });
      return { outcome: 'hard_reject', candidate: saved.candidate };
    }

    if (!useLlm) {
      const saved = await this.store.upsertCandidate({
        ...candidate,
        roleId: role.id,
        roleName: role.name,
        decision: hardResult.warnings.length > 0 ? 'maybe' : 'recommend',
        stars: hardResult.warnings.length > 0 ? 2 : 3,
        oneLineSummary: '已通过硬门槛初筛（未配置大模型 API，建议人工复核）',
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
      hardWarnings: hardResult.warnings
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
      stars: ai.stars,
      oneLineSummary: ai.oneLineSummary,
      reasons: ai.reasons,
      risks: ai.risks,
      hardFilterResult: hardResult
    });
    return { outcome: saved.candidate.decision, candidate: saved.candidate };
  }

  startPlatformFetchJob({ platform, roleId, mode = 'recommend', keyword = '', limit = 20 }) {
    const label = platform === 'boss' ? 'BOSS直聘' : '猎聘';
    const job = this._createJob('platform_fetch', `拉取并筛选 ${label} 人选`);

    (async () => {
      try {
        const [settings, role] = await Promise.all([
          this.store.getSettings(),
          this.store.getRole(roleId)
        ]);
        if (!role) throw new Error('请先选择一个有效岗位');
        const safeLimit = Math.min(limit || settings.safety.maxFetchPerRun, settings.safety.maxFetchPerRun);
        const useLlm = Boolean(settings.llm?.apiKey && settings.llm?.baseUrl && settings.llm?.model);

        this._emit(job, `正在从 ${label} 获取${mode === 'search' ? '搜索' : '推荐'}列表（上限 ${safeLimit} 人）...`);
        const fetched = platform === 'boss'
          ? await this.connectors.fetchBossCandidates({ role, mode, keyword, limit: safeLimit })
          : await this.connectors.fetchLiepinCandidates({ role, mode, keyword, limit: safeLimit });

        const list = fetched.candidates || [];
        job.total = list.length;
        this._emit(job, `已拉回 ${list.length} 位候选人，开始两段式初筛（硬门槛过滤 → ${useLlm ? 'AI 打分' : '规则评估'}）...`);

        for (let i = 0; i < list.length; i++) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            this._emit(job, `任务已手动停止（已完成 ${job.processed}/${job.total} 人）`);
            return;
          }
          const item = list[i];

          // 猎聘列表通过硬筛后，按安全抖动延迟补充简历详情
          if (platform === 'liepin') {
            const preCheck = runHardFilter(role, item);
            if (preCheck.passed && i > 0) {
              const wait = randomDelayMs(settings.safety.detailDelayMinMs, settings.safety.detailDelayMaxMs);
              await this.sleep(wait);
            }
            if (preCheck.passed && this.connectors.fetchLiepinResumeDetail) {
              const detail = await this.connectors.fetchLiepinResumeDetail({ candidate: item });
              if (detail) item.rawText = `${item.rawText}\n\n${detail}`;
            }
          }

          const { outcome } = await this._screenOneCandidate({ settings, role, candidate: item, useLlm });
          job.processed += 1;
          if (outcome === 'hard_reject') {
            job.stats.reject += 1;
            job.stats.hardRejected += 1;
          } else if (job.stats[outcome] !== undefined) {
            job.stats[outcome] += 1;
          }
          this._emit(job, `已完成 ${job.processed}/${job.total}：${item.name}`);
        }

        job.status = 'completed';
        this._emit(
          job,
          `初筛完成！共 ${job.total} 人：推荐 ${job.stats.recommend}、待定 ${job.stats.maybe}、不符合 ${job.stats.reject}（其中硬门槛直接淘汰 ${job.stats.hardRejected} 人）`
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
            useLlm: useLlm && Boolean(parsed.rawText)
          });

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
          `本地简历初筛完成！共 ${job.total} 份：推荐 ${job.stats.recommend}、待定 ${job.stats.maybe}、不符合 ${job.stats.reject}`
        );
      } catch (err) {
        job.status = 'failed';
        this._emit(job, `本地上传初筛失败：${err.message}`);
      }
    })();

    return job;
  }

  startBatchGreetJob({ candidateIds, message = '' }) {
    const job = this._createJob('batch_greet', `批量打招呼（${candidateIds.length} 人）`);

    (async () => {
      try {
        const settings = await this.store.getSettings();
        job.total = candidateIds.length;
        this._emit(job, `开始按安全频率逐个发送打招呼（共 ${candidateIds.length} 人）...`);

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
            this._emit(job, `跳过 ${cand.name}：此前已打过招呼`);
            continue;
          }

          const role = await this.store.getRole(cand.roleId);
          if (i > 0) {
            const wait = randomDelayMs(settings.safety.greetDelayMinMs, settings.safety.greetDelayMaxMs);
            await this.sleep(wait);
          }

          try {
            const result = cand.source === 'boss'
              ? await this.connectors.greetBossCandidate({ candidate: cand, role })
              : await this.connectors.greetLiepinCandidate({ candidate: cand, role, message });

            if (result.skipped) {
              job.stats.skipped += 1;
            } else {
              await this.store.updateCandidate(cand.id, {
                greetStatus: 'sent',
                greetedAt: new Date().toISOString(),
                greetNote: result.message || '已发送'
              });
              job.stats.sent += 1;
            }
            job.processed += 1;
            this._emit(job, `已完成 ${job.processed}/${job.total}：${cand.name}（${result.message}）`);
          } catch (err) {
            if (err?.code === 'PLATFORM_RISK') throw err;
            await this.store.updateCandidate(cand.id, {
              greetStatus: 'failed',
              greetNote: err.message
            });
            job.processed += 1;
            job.stats.failed += 1;
            this._emit(job, `${cand.name} 发送失败：${err.message}`);
          }
        }

        job.status = 'completed';
        this._emit(job, `批量打招呼完成：成功 ${job.stats.sent} 人，跳过 ${job.stats.skipped} 人，失败 ${job.stats.failed} 人`);
      } catch (err) {
        if (err?.code === 'PLATFORM_RISK') {
          job.status = 'risk_paused';
          this._emit(job, err.message);
        } else {
          job.status = 'failed';
          this._emit(job, `批量打招呼中止：${err.message}`);
        }
      }
    })();

    return job;
  }
}
