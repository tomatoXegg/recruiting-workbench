import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

import { runHardFilter } from '../web/server/engine/hard-filter.mjs';
import { evaluateCandidateWithLlm } from '../web/server/engine/llm-screener.mjs';
import { buildSearchKeywordPlan, evaluateStopCondition } from '../web/server/engine/sourcing-planner.mjs';
import { classifyInboxItem, findBackfillCandidates, reconcileH2Badge } from '../web/server/engine/inbox-processor.mjs';
import { archiveResumeBuffer, exportViyNineColumnCsv, validateResumeBuffer } from '../web/server/engine/asset-archiver.mjs';
import { extractSavedPngPath, parseBossChatListOutput } from '../web/server/connectors/boss.mjs';
import { fetchLiepinUnreadInbox } from '../web/server/connectors/liepin.mjs';
import { WorkbenchStore } from '../web/server/store.mjs';
import { createWorkbenchServer } from '../web/server/index.mjs';

async function waitForJobDone(baseUrl, jobId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/jobs/${jobId}`);
    const data = await res.json();
    if (data.job && data.job.status !== 'running') return data.job;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`Job ${jobId} timed out`);
}

test('M1: hard-filter 学历性质/院校等次/薪资带宽与目标公司命中', () => {
  const role = {
    name: '硬件测试工程师',
    hardRules: {
      city: '深圳',
      minDegree: '统招本科',
      degreePolicy: { allowNonFullTime: false, allowUpgradeFromCollege: false, schoolTier: '211及以上' },
      minYears: 3,
      maxAge: 35,
      salaryRange: '15-25K'
    },
    targetCompanies: ['华为', '大疆']
  };

  // 非全日制直接淘汰
  const r1 = runHardFilter(role, { name: '张三', age: 28, years: 4, degree: '自考本科', rawText: '自考本科 硬件测试' });
  assert.equal(r1.passed, false);
  assert.ok(r1.reasons.some(x => x.includes('非统招')));

  // 专升本直接淘汰
  const r2 = runHardFilter(role, { name: '李四', age: 28, years: 4, degree: '本科', rawText: '专升本 某学院 硬件测试' });
  assert.equal(r2.passed, false);
  assert.ok(r2.reasons.some(x => x.includes('专升本')));

  // 非 211 院校直接淘汰
  const r3 = runHardFilter(role, { name: '王五', age: 29, years: 5, degree: '统招本科', rawText: '毕业于某普通学院 电子信息工程' });
  assert.equal(r3.passed, false);
  assert.ok(r3.reasons.some(x => x.includes('985/211')));

  // 985 + 目标公司 + 合理薪资通过
  const r4 = runHardFilter(role, { name: '赵六', age: 30, years: 5, degree: '统招本科', salary: '22-26K', rawText: '华中科技大学 华为 硬件测试工程师' });
  assert.equal(r4.passed, true);
  assert.equal(r4.targetCompanyHit, '华为');
});

test('M1: DeepSeek 4.1 多模态图文传参 + 证据不足强制判死(reject)', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wb-vision-'));
  const fakePng = path.join(tmpDir, 'resume.png');
  // 合法 PNG 魔数头
  await writeFile(fakePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4]));

  let capturedBody = null;
  const mockLlm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // 故意返回 maybe + hold_category=none，验证代码层强制判死为 reject
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            decision: 'maybe',
            hold_category: 'none',
            stars: 2,
            core_skills_check: [{ skill: '示波器实操', status: 'missing', evidence: '' }],
            missing_evidence: ['未见示波器与 DVT 测试闭环经验'],
            one_line_summary: '缺少核心测试证据',
            reasons: ['简历中未体现核心技能'],
            risks: [],
            follow_up_question: '',
            extracted_profile: { age: 28, degree: '本科' }
          })
        }
      }]
    }));
  });
  await new Promise(r => mockLlm.listen(0, '127.0.0.1', r));
  const port = mockLlm.address().port;

  try {
    const result = await evaluateCandidateWithLlm({
      llmConfig: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', model: 'deepseek-flash' },
      company: { name: '测试公司' },
      role: { name: '硬件测试工程师', coreSkills: ['示波器实操'] },
      candidate: { name: '陈七', rawText: '有电子行业经历' },
      previewImagePath: fakePng,
      strictMode: true
    });

    // 验证多模态 payload：user message 含 text + image_url data:image/png;base64,...
    const userMsg = capturedBody.messages.find(m => m.role === 'user');
    assert.ok(Array.isArray(userMsg.content));
    assert.equal(userMsg.content[1].type, 'image_url');
    assert.ok(userMsg.content[1].image_url.url.startsWith('data:image/png;base64,'));

    // 验证 D21 判死纪律：hold_category=none 的 maybe 自动降级为 reject
    assert.equal(result.decision, 'reject');
    assert.equal(result.stars, 1);
    assert.equal(result.missingEvidence[0], '未见示波器与 DVT 测试闭环经验');
  } finally {
    await new Promise(r => mockLlm.close(r));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('M1: 四类搜索词展开与 D16 停止条件', () => {
  const plan = buildSearchKeywordPlan({
    keywordGroups: {
      ability: ['硬件测试'],
      tools: ['示波器', '硬件测试'],
      product: ['PCBA'],
      jargon: ['DVT']
    }
  }, { keywordMode: 'four_groups' });
  assert.deepEqual(plan.map(p => p.keyword), ['硬件测试', '示波器', 'PCBA', 'DVT']);

  const stopDup = evaluateStopCondition({ batchTotal: 10, batchNew: 4, consecutiveZeroNew: 0, collectedTotal: 10, limit: 20 });
  assert.equal(stopDup.stop, true);
  assert.ok(stopDup.reason.includes('重复率'));

  const stopZero = evaluateStopCondition({ batchTotal: 5, batchNew: 0, consecutiveZeroNew: 1, collectedTotal: 5, limit: 20 });
  assert.equal(stopZero.stop, true);
});

test('M2: BOSS/猎聘收件解析、4类分类、H2验数与H3回捞', async () => {
  const parsedBoss = parseBossChatListOutput('沟通列表共 40 人，其中 2 人有未读消息。\n1. 张三｜硬件测试工程师(J10313)｜未读:1｜时间:10:20｜消息:您好，已投递附件简历\n2. 李四｜硬件测试工程师(J10313)｜未读:1｜时间:10:25｜消息:方便聊一下薪资吗');
  assert.equal(parsedBoss.badgeCount, 2);
  assert.equal(parsedBoss.items.length, 2);
  assert.equal(parsedBoss.items[0].jobTitle, '硬件测试工程师(J10313)');
  assert.equal(parsedBoss.items[0].lastTime, '10:20');

  const c1 = classifyInboxItem(parsedBoss.items[0]);
  assert.equal(c1.category, 'delivery');
  const c2 = classifyInboxItem(parsedBoss.items[1], { knownCandidate: { greetStatus: 'sent' } });
  assert.equal(c2.category, 'greet_reply');
  assert.equal(c2.intentStatus, 'interested');

  const h2Ok = reconcileH2Badge({ initialBadge: 5, enumeratedCount: 5, processedCount: 5, remainingUnread: 0 });
  assert.equal(h2Ok.balanced, true);
  const h2Diff = reconcileH2Badge({ initialBadge: 5, enumeratedCount: 3, processedCount: 3, remainingUnread: 0 });
  assert.equal(h2Diff.balanced, false);
  assert.ok(h2Diff.warning.includes('H1'));

  const backfill = findBackfillCandidates(
    [{ platform: 'boss', name: '张三' }, { platform: 'boss', name: '漏网之鱼' }],
    [{ source: 'boss', name: '张三' }]
  );
  assert.equal(backfill.length, 1);
  assert.equal(backfill[0].name, '漏网之鱼');

  // Mock 猎聘未读 + talent 投递箱合并去重
  const lpInbox = await fetchLiepinUnreadInbox({
    execCli: async (args) => {
      if (args[0] === 'chatlist') {
        return { ok: true, stdout: '正在跳转...\n[{"im_id":"im1","resume_id":"r1","name":"王猎聘","unread_count":2,"lastMessage":"有兴趣"}]', stderr: '' };
      }
      if (args[0] === 'talent') {
        return { ok: true, stdout: '[{"resume_id":"r2","name":"赵投递","jobTitle":"硬件测试"}]', stderr: '' };
      }
      return { ok: true, stdout: '[]', stderr: '' };
    }
  });
  assert.equal(lpInbox.items.length, 2);
  assert.equal(lpInbox.talentDeliveryCount, 1);
  assert.equal(lpInbox.unreadChatCount, 1);
});

test('M3 & M4: 端到端 Mock 链路（收件同步 + 打招呼静默失败回查 + 收藏 + %PDF-校验归档 + 6指标统计）', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wb-s14-'));
  let bossListCalls = 0;

  const { server, store, csrfToken } = await createWorkbenchServer({
    dataDir: tmpDir,
    sleepFn: async () => {},
    platformOps: {
      boss: {
        checkInstalled: async () => ({ installed: true }),
        verifyLogin: async () => ({ loggedIn: true })
      },
      liepin: {
        checkInstalled: async () => ({ installed: true }),
        verifyLogin: async () => ({ loggedIn: true })
      }
    },
    connectors: {
      fetchBossUnreadInbox: async () => ({
        platform: 'boss',
        badgeCount: 1,
        items: [{ platform: 'boss', index: 1, name: '投递甲', unreadCount: 1, jobTitle: '硬件测试', lastMessage: '您好，投递附件简历' }]
      }),
      readBossChatHistory: async () => ({ ok: true, historyText: '投递甲: 发来一份附件简历' }),
      fetchLiepinUnreadInbox: async () => ({
        platform: 'liepin',
        badgeCount: 1,
        items: [{ platform: 'liepin', index: 1, resumeId: 'lp_r99', name: '猎聘乙', unreadCount: 1, jobTitle: '硬件测试', lastMessage: '主动投递简历', entryType: 'talent_delivery' }]
      }),
      fetchBossRecentChats: async () => {
        bossListCalls += 1;
        // 发前 0 条；发后只新增「确认甲」，「静默乙」未新增 → 模拟静默失败
        if (bossListCalls === 1) return { platform: 'boss', items: [] };
        return { platform: 'boss', items: [{ platform: 'boss', name: '确认甲', lastMessage: '您好' }] };
      },
      greetBossCandidate: async () => ({ ok: true, skipped: false, message: 'CLI返回成功' }),
      favoriteBossCandidate: async () => ({ ok: true, message: '已收藏' }),
      fetchLiepinResumeDetail: async () => '完整猎聘简历正文：熟悉示波器、PCBA DVT/PVT 测试闭环，5年经验。'
    }
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const postHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken };

  try {
    // 1. 建岗位
    const roleRes = await fetch(`${baseUrl}/api/roles`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ name: '硬件测试工程师', priority: 'urgent', coreSkills: ['示波器'] })
    });
    const { role } = await roleRes.json();

    // 2. 阶段一：BOSS + 猎聘双通道收件同步
    const inboxRes = await fetch(`${baseUrl}/api/jobs/inbox-sync`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ platforms: ['boss', 'liepin'], roleId: role.id })
    });
    const { job: inboxJob } = await inboxRes.json();
    const inboxDone = await waitForJobDone(baseUrl, inboxJob.id);
    assert.equal(inboxDone.status, 'completed');
    assert.equal(inboxDone.processed, 2);

    // 3. 阶段三：准备 2 位 BOSS 候选人测试 D25 静默失败回查
    const cOk = (await store.upsertCandidate({ roleId: role.id, roleName: role.name, name: '确认甲', source: 'boss', decision: 'recommend' })).candidate;
    const cSilent = (await store.upsertCandidate({ roleId: role.id, roleName: role.name, name: '静默乙', source: 'boss', decision: 'recommend' })).candidate;

    const greetRes = await fetch(`${baseUrl}/api/jobs/greet`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ candidateIds: [cOk.id, cSilent.id], verifyBossDelivery: true })
    });
    const { job: greetJob } = await greetRes.json();
    const greetDone = await waitForJobDone(baseUrl, greetJob.id);
    assert.equal(greetDone.status, 'completed');
    assert.equal(greetDone.stats.sent, 1);
    assert.equal(greetDone.stats.verifyFailed, 1);

    const refreshedOk = await store.getCandidate(cOk.id);
    const refreshedSilent = await store.getCandidate(cSilent.id);
    assert.equal(refreshedOk.greetStatus, 'sent');
    assert.equal(refreshedOk.greetVerified, true);
    assert.equal(refreshedSilent.greetStatus, 'verify_failed');

    // 4. 阶段三可选：批量加入 BOSS 收藏
    const favRes = await fetch(`${baseUrl}/api/jobs/favorite`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ candidateIds: [cOk.id] })
    });
    const favDone = await waitForJobDone(baseUrl, (await favRes.json()).job.id);
    assert.equal(favDone.stats.favorited, 1);
    assert.equal((await store.getCandidate(cOk.id)).favoriteStatus, 'favorited');

    // 5. 阶段四：%PDF- 魔数校验 + 归档 + identity.jsonl + index.jsonl
    assert.equal(validateResumeBuffer('bad.pdf', Buffer.from('<html>login</html>')).ok, false);
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
    const asset = await archiveResumeBuffer({ store, candidate: refreshedOk, fileName: '确认甲.pdf', buffer: validPdf });
    assert.ok(asset.fileHash.length === 64);

    const identities = await store.listIdentityRecords();
    assert.ok(identities.some(i => i.candidateId === cOk.id && i.fileHash === asset.fileHash));
    const idxRaw = await readFile(store.indexQueueFile, 'utf8');
    assert.ok(idxRaw.includes(cOk.id));

    // 6. 6 指标统计与 Viy 9 列导出
    const statsRes = await fetch(`${baseUrl}/api/stats/summary?window=all`);
    const stats = await statsRes.json();
    assert.ok(stats.overall.passed >= 2);
    assert.equal(stats.overall.greeted, 1);
    assert.ok(stats.overall.collected >= 1);

    const viyCsv = exportViyNineColumnCsv([await store.getCandidate(cOk.id)]);
    assert.ok(viyCsv.includes('姓名,岗位,来源轮次,状态,沟通日期,简历路径,结论,备注,更新时间'));
    assert.ok(viyCsv.includes('确认甲'));

    // 7. V2.1 新增：extractSavedPngPath 含空格与 # 编号、nav-counts、index-queue、screen-existing、每岗四问
    const pngPath = extractSavedPngPath('当前岗位：当前推荐列表\n目标：#1 许朗明\n简历预览截图：/Users/test/.boss-cli/screenshots/preview-#1 许朗明-170000.png\n');
    assert.equal(pngPath, '/Users/test/.boss-cli/screenshots/preview-#1 许朗明-170000.png');

    const navRes = await (await fetch(`${baseUrl}/api/nav-counts`)).json();
    assert.ok(typeof navRes.navCounts.step1Inbox === 'number');
    assert.equal(navRes.navCounts.step3RetryGreet, 1);

    const queueRes = await (await fetch(`${baseUrl}/api/index-queue`)).json();
    assert.ok(Array.isArray(queueRes.queue));
    assert.ok(queueRes.queue.some(q => q.candidateId === cOk.id));

    const todayStats = await (await fetch(`${baseUrl}/api/stats/summary?window=today`)).json();
    assert.equal(todayStats.window, 'today');
    assert.ok(todayStats.byRole[0].layers);
    assert.ok(todayStats.byRole[0].keywords);
    assert.ok(todayStats.byRole[0].platforms);

    const screenRes = await fetch(`${baseUrl}/api/jobs/screen-existing`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ candidateIds: [cOk.id], roleId: role.id })
    });
    assert.equal(screenRes.status, 202);
    const screenDone = await waitForJobDone(baseUrl, (await screenRes.json()).job.id);
    assert.equal(screenDone.status, 'completed');
  } finally {
    await new Promise(r => server.close(r));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
