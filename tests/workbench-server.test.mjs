import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createWorkbenchServer } from '../web/server/index.mjs';

async function waitForJobDone(baseUrl, jobId) {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${baseUrl}/api/jobs/${jobId}`);
    const { job } = await res.json();
    if (job.status !== 'running') return job;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('等待任务超时');
}

test('workbench server E2E: role CRUD, local upload screening, batch greet, and CSV export', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'workbench-e2e-'));
  const greetedNames = [];

  const { server } = await createWorkbenchServer({
    dataDir: tempDir,
    sleepFn: async () => {},
    platformOps: {
      pollIntervalMs: 20,
      boss: {
        checkInstalled: async () => ({ installed: true, version: '0.8.10' }),
        verifyLogin: async () => ({ loggedIn: true, loginState: 'logged_in', message: '已登录' }),
        launchLogin: () => ({ started: true, message: '已打开登录' }),
        install: async () => ({ ok: true })
      },
      liepin: {
        checkInstalled: async () => ({ installed: false }),
        verifyLogin: async () => ({ loggedIn: false }),
        launchLogin: () => ({ started: true, message: '已打开登录' }),
        install: async () => ({ ok: true })
      }
    },
    testLlmFn: async (cfg) => ({ ok: true, latencyMs: 12, model: cfg.model }),
    connectors: {
      fetchBossCandidates: async () => ({
        candidates: [
          {
            source: 'boss',
            sourceSubType: 'recommend',
            platformCandidateId: 'boss_rec_林峰',
            name: '林峰',
            age: 29,
            years: 5,
            degree: '统招本科',
            city: '深圳',
            currentTitle: '某科技 · 前端工程师',
            rawText: '5年 React TypeScript 经验',
            greetStatus: 'pending'
          },
          {
            source: 'boss',
            sourceSubType: 'recommend',
            platformCandidateId: 'boss_rec_老王',
            name: '老王',
            age: 42,
            years: 15,
            degree: '统招本科',
            city: '深圳',
            currentTitle: '某厂 · 资深架构',
            rawText: '15年经验',
            greetStatus: 'pending'
          }
        ]
      }),
      greetBossCandidate: async ({ candidate }) => {
        greetedNames.push(candidate.name);
        return { ok: true, skipped: false, message: '已发送' };
      },
      previewBossResume: async () => ({ ok: false, imagePath: '' }),
      fetchBossRecentChats: async () => ({
        platform: 'boss',
        items: greetedNames.map(n => ({ platform: 'boss', name: n, lastMessage: '已打招呼' }))
      })
    },
    evaluateLlm: async ({ candidate }) => ({
      decision: 'recommend',
      stars: 3,
      oneLineSummary: `${candidate.name} 匹配度高`,
      reasons: ['符合硬门槛', '核心技能匹配'],
      risks: [],
      extractedProfile: {}
    })
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Bootstrap & CSRF check
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.ok(boot.csrfToken);

    const noCsrf = await fetch(`${baseUrl}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '非法请求' })
    });
    assert.equal(noCsrf.status, 403);

    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': boot.csrfToken };

    // 2. Save settings with dummy API key so LLM stage activates
    const setRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        company: { name: '测试公司', intro: 'AI工具', universalRules: ['统招本科'] },
        llm: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test-12345678', model: 'deepseek-flash' }
      })
    });
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.settings.llm.hasApiKey, true);
    assert.equal(setJson.settings.llm.apiKey, ''); // 绝不回传明文 Key

    // 3. Create Role
    const roleRes = await fetch(`${baseUrl}/api/roles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '高级前端工程师',
        jdText: '负责 React 前端开发',
        hardRules: { city: '深圳', minDegree: '统招本科', minYears: 3, maxAge: 35 }
      })
    });
    assert.equal(roleRes.status, 201);
    const { role } = await roleRes.json();

    // 4. Platform Fetch Job (1 recommend, 1 hard-rejected by age 42 > 35)
    const fetchJobRes = await fetch(`${baseUrl}/api/jobs/fetch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ platform: 'boss', roleId: role.id, mode: 'recommend' })
    });
    assert.equal(fetchJobRes.status, 202);
    const { job: fetchJob } = await fetchJobRes.json();
    const doneFetch = await waitForJobDone(baseUrl, fetchJob.id);
    assert.equal(doneFetch.status, 'completed');
    assert.equal(doneFetch.stats.recommend, 1);
    assert.equal(doneFetch.stats.hardRejected, 1);

    // 5. Local Upload Job
    const uploadRes = await fetch(`${baseUrl}/api/jobs/upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        roleId: role.id,
        files: [{
          name: '李明_前端.txt',
          contentBase64: Buffer.from('年龄28岁，统招本科，4年工作经验，精通React。', 'utf8').toString('base64')
        }]
      })
    });
    assert.equal(uploadRes.status, 202);
    const { job: upJob } = await uploadRes.json();
    const doneUp = await waitForJobDone(baseUrl, upJob.id);
    assert.equal(doneUp.status, 'completed');
    assert.equal(doneUp.stats.recommend, 1);

    // 6. Verify Candidates & Batch Greet
    const candRes = await fetch(`${baseUrl}/api/candidates?roleId=${role.id}`);
    const { candidates } = await candRes.json();
    assert.equal(candidates.length, 3);
    const lin = candidates.find(c => c.name === '林峰');
    const localCand = candidates.find(c => c.name === '李明');
    assert.equal(lin.decision, 'recommend');

    const greetRes = await fetch(`${baseUrl}/api/jobs/greet`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ candidateIds: [lin.id, localCand.id] })
    });
    const { job: greetJob } = await greetRes.json();
    const doneGreet = await waitForJobDone(baseUrl, greetJob.id);
    assert.equal(doneGreet.status, 'completed');
    assert.equal(doneGreet.stats.sent, 1);
    assert.equal(doneGreet.stats.skipped, 1); // 本地上传自动跳过
    assert.deepEqual(greetedNames, ['林峰']);

    // 7. Export CSV (including greetStatus filter)
    const csvRes = await fetch(`${baseUrl}/api/candidates/export.csv?roleId=${role.id}&greetStatus=sent`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('林峰'));
    assert.ok(csvText.includes('已打招呼'));
    assert.ok(!csvText.includes('李明'));
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('v1.1 platform state machine & DeepSeek lock: auto-check, login auto-poll, and test-and-save', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'workbench-v11-'));
  let bossVerifyCount = 0;
  let bossPassiveCount = 0;
  let liepinInstalled = false;

  const { server } = await createWorkbenchServer({
    dataDir: tempDir,
    platformOps: {
      pollIntervalMs: 25,
      boss: {
        checkInstalled: async () => ({ installed: true }),
        verifyLogin: async () => {
          bossVerifyCount += 1;
          return bossVerifyCount >= 2
            ? { loggedIn: true, loginState: 'logged_in', message: '已登录' }
            : { loggedIn: false, loginState: 'need_login', message: '未登录' };
        },
        probePassive: async () => {
          bossPassiveCount += 1;
          return bossPassiveCount >= 2
            ? { running: true, status: 'logged_in', url: 'https://www.zhipin.com/web/chat/index' }
            : { running: true, status: 'on_login_page', url: 'https://www.zhipin.com/web/user/?ka=header-login' };
        },
        launchLogin: () => ({ started: true, alreadyLoggedIn: false, message: '请扫码' }),
        install: async () => ({ ok: true })
      },
      liepin: {
        checkInstalled: async () => ({ installed: liepinInstalled }),
        verifyLogin: async () => ({ loggedIn: false }),
        launchLogin: () => ({ started: true, message: '请扫码' }),
        install: async () => { liepinInstalled = true; return { ok: true }; }
      }
    },
    testLlmFn: async (cfg) => ({ ok: true, latencyMs: 10, model: cfg.model })
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 等待启动自动巡检收敛（BOSS + 猎聘并发自动巡检）
    await new Promise(r => setTimeout(r, 40));
    const boot = await (await fetch(`${baseUrl}/api/bootstrap`)).json();
    assert.equal(boot.platformStatus.boss.state, 'need_login');
    assert.equal(boot.platformStatus.liepin.state, 'not_installed');

    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': boot.csrfToken };

    // BOSS 点击扫码登录后先进入 logging_in，随后纯被动 /json/list 探测发现跳转 /web/chat/index 自动变为 logged_in
    const loginRes = await fetch(`${baseUrl}/api/platforms/boss/login`, { method: 'POST', headers });
    assert.equal(loginRes.status, 200);
    const duringScan = await (await fetch(`${baseUrl}/api/platforms/status`)).json();
    assert.equal(duringScan.platformStatus.boss.state, 'logging_in');

    await new Promise(r => setTimeout(r, 90));
    const afterPassive = await (await fetch(`${baseUrl}/api/platforms/status`)).json();
    assert.equal(afterPassive.platformStatus.boss.state, 'logged_in');

    // 猎聘点击一键安装后，自动复检变为 need_login
    const instRes = await fetch(`${baseUrl}/api/platforms/liepin/install`, { method: 'POST', headers });
    assert.equal(instRes.status, 202);
    await new Promise(r => setTimeout(r, 60));
    const afterInst = await (await fetch(`${baseUrl}/api/platforms/status`)).json();
    assert.equal(afterInst.platformStatus.liepin.state, 'need_login');

    // DeepSeek 拒绝非法模型名
    const badModel = await fetch(`${baseUrl}/api/settings/test-llm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gpt-4o', apiKey: 'sk-12345678' })
    });
    assert.equal(badModel.status, 400);

    // DeepSeek 合法模型测通并自动保存，hasApiKey 立即为 true
    const okModel = await fetch(`${baseUrl}/api/settings/test-llm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'deepseek-flash', apiKey: 'sk-deepseek-12345678' })
    });
    assert.equal(okModel.status, 200);
    const okJson = await okModel.json();
    assert.equal(okJson.settings.llm.hasApiKey, true);
    assert.equal(okJson.settings.llm.model, 'deepseek-flash');
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
