import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runHardFilter } from '../web/server/engine/hard-filter.mjs';
import { evaluateCandidateWithLlm, extractRoleFromJd } from '../web/server/engine/llm-screener.mjs';
import { parseBossListOutput, fetchBossCandidates, cleanRoleKeyword, buildBossSearchFilterArgs, PlatformRiskError, verifyBossLogin, launchBossLogin } from '../web/server/connectors/boss.mjs';
import { parseLiepinJsonOutput, fetchLiepinCandidates } from '../web/server/connectors/liepin.mjs';
import { exportCandidatesToCsv } from '../web/server/exporter.mjs';
import { guessCandidateNameFromFilename, parseResumeBuffer } from '../web/server/parsers/resume-parser.mjs';

test('hard-filter: rejects age, degree, and minYears violations deterministically', () => {
  const role = {
    name: '前端工程师',
    hardRules: { city: '深圳', minDegree: '统招本科', minYears: 3, maxYears: 10, maxAge: 35 },
    mustKeywords: ['React'],
    excludeNotes: '不要外包'
  };

  const tooOld = runHardFilter(role, { name: '张三', age: 38, degree: '统招本科', years: 6, city: '深圳' });
  assert.equal(tooOld.passed, false);
  assert.match(tooOld.reasons[0], /38 岁/);

  const lowDegree = runHardFilter(role, { name: '李四', age: 27, degree: '大专', years: 4, city: '深圳' });
  assert.equal(lowDegree.passed, false);
  assert.match(lowDegree.reasons[0], /统招本科/);

  const missingInfo = runHardFilter(role, { name: '王五', degree: '本科', years: 5, city: '广州' });
  assert.equal(missingInfo.passed, true);
  assert.ok(missingInfo.warnings.some(w => w.includes('未标明年龄')));
  assert.ok(missingInfo.warnings.some(w => w.includes('统招全日制')));
  assert.ok(missingInfo.warnings.some(w => w.includes('目标城市')));
});

test('boss & liepin connectors: parse outputs and trip circuit breaker on risk signals', async () => {
  const bossOut = [
    '当前岗位：前端工程师',
    '- 1. 张三｜薪资:20-25K｜信息:29岁 / 5年 / 统招本科 / 在职｜期望:深圳 前端｜可打招呼',
    '- 2. 张三｜薪资:20-25K｜信息:29岁 / 5年 / 统招本科 / 在职｜期望:深圳 前端｜可打招呼',
    '- 3. 李四｜薪资:30-40K｜信息:32岁 / 7年 / 硕士 / 离职｜期望:杭州 架构｜已打招呼'
  ].join('\n');

  const parsedBoss = parseBossListOutput(bossOut, 'recommend');
  assert.equal(parsedBoss.length, 2); // 重复的张三应自动去重
  assert.equal(parsedBoss[0].name, '张三');
  assert.equal(parsedBoss[0].age, 29);
  assert.equal(parsedBoss[0].city, '深圳');
  assert.equal(parsedBoss[0].greetStatus, 'pending');
  assert.equal(parsedBoss[1].greetStatus, 'sent');

  // recommend 初始化超时时自动 reload 一次并成功重试
  const calls = [];
  const reloadRes = await fetchBossCandidates({
    role: { name: '前端' },
    execCli: async (args) => {
      calls.push(args[0]);
      if (calls.length === 1) {
        return { ok: false, stdout: '', stderr: 'recommend 初始化超时（Waiting failed: 18000ms exceeded）请显式执行 boss reload' };
      }
      if (args[0] === 'reload') return { ok: true, stdout: '主壳已刷新', stderr: '' };
      return { ok: true, stdout: bossOut, stderr: '' };
    }
  });
  assert.deepEqual(calls, ['recommend', 'reload', 'recommend']);
  assert.equal(reloadRes.candidates.length, 2);

  await assert.rejects(
    () => fetchBossCandidates({
      role: { name: '前端' },
      execCli: async () => ({ ok: false, stdout: '', stderr: '页面弹出安全验证验证码，请人工处理' })
    }),
    (err) => err instanceof PlatformRiskError && err.code === 'PLATFORM_RISK'
  );

  const liepinRaw = '正在跳转页面...\n[{"resume_id":"r_101","name":"赵六","age":30,"workYears":6,"degree":"本科","city":"深圳","company":"某科技","title":"高级前端"}]';
  assert.equal(parseLiepinJsonOutput(liepinRaw).length, 1);

  const lpRes = await fetchLiepinCandidates({
    role: { name: '前端' },
    execCli: async () => ({ ok: true, stdout: liepinRaw, stderr: '' })
  });
  assert.equal(lpRes.candidates.length, 1);
  assert.equal(lpRes.candidates[0].platformCandidateId, 'r_101');
  assert.equal(lpRes.candidates[0].age, 30);
});

test('llm-screener: extracts JD fields and evaluates candidate against mock OpenAI server', async () => {
  let callCount = 0;
  const mockServer = http.createServer(async (req, res) => {
    callCount += 1;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = body.messages[1].content;

    const reply = prompt.includes('提取结构化字段')
      ? JSON.stringify({
          name: '高级前端工程师',
          city: '深圳',
          minDegree: '统招本科',
          minYears: 3,
          maxYears: 8,
          maxAge: 35,
          salaryRange: '20-30K',
          searchKeywords: ['React', 'TypeScript'],
          mustKeywords: ['React'],
          excludeNotes: '不要外包'
        })
      : JSON.stringify({
          decision: 'recommend',
          stars: 3,
          one_line_summary: '5年React核心经验，高度匹配',
          reasons: ['满足本科及年限要求', '有大型中后台React项目经验'],
          risks: [],
          extracted_profile: { age: 28, degree: '统招本科', years: 5, city: '深圳', current_company_or_title: '某科技 前端' }
        });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });

  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  const llmConfig = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key', model: 'mock-model' };

  try {
    const extracted = await extractRoleFromJd(llmConfig, '招聘高级前端工程师，深圳，统招本科，3-8年React经验，20-30K。');
    assert.equal(extracted.name, '高级前端工程师');
    assert.equal(extracted.hardRules.minDegree, '统招本科');
    assert.deepEqual(extracted.searchKeywords, ['React', 'TypeScript']);

    const evalRes = await evaluateCandidateWithLlm({
      llmConfig,
      company: { name: '测试公司', universalRules: ['统招本科'] },
      role: { name: '高级前端工程师', hardRules: extracted.hardRules, jdText: 'React' },
      candidate: { name: '张三', rawText: '5年React开发经验' }
    });
    assert.equal(evalRes.decision, 'recommend');
    assert.equal(evalRes.stars, 3);
    assert.equal(callCount, 2);
  } finally {
    mockServer.close();
  }
});

test('resume-parser & exporter: guesses Chinese names, parses text, and protects CSV formulas', async () => {
  assert.equal(guessCandidateNameFromFilename('【高级前端_深圳】陈小明_5年.pdf'), '陈小明');
  const parsed = await parseResumeBuffer('周杰伦_前端简历.txt', Buffer.from('年龄：29岁，统招本科，5年工作经验，熟悉React和Node.js', 'utf8'));
  assert.equal(parsed.name, '周杰伦');
  assert.equal(parsed.age, 29);
  assert.equal(parsed.years, 5);
  assert.equal(parsed.degree, '统招本科');

  const csv = exportCandidatesToCsv([{
    updatedAt: '2026-12-02T10:00:00Z',
    roleName: '前端',
    name: '=cmd|calc',
    source: 'boss',
    decision: 'recommend',
    stars: 3,
    oneLineSummary: '很匹配',
    reasons: ['原因1', '原因2'],
    risks: [],
    greetStatus: 'pending'
  }]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes("'=cmd|calc"));
});

test('boss passive CDP probe: recognizes /web/chat/* with zero CLI calls and avoids re-opening login page', async () => {
  let cliCalls = 0;
  const mockExec = async () => {
    cliCalls += 1;
    return { ok: false, stdout: '', stderr: 'should not be called' };
  };
  const mockProbeLoggedIn = async () => ({
    running: true,
    status: 'logged_in',
    url: 'https://www.zhipin.com/web/chat/user-center'
  });

  const verified = await verifyBossLogin(mockExec, mockProbeLoggedIn);
  assert.equal(verified.loggedIn, true);
  assert.equal(verified.loginState, 'logged_in');
  assert.equal(cliCalls, 0);

  const launched = await launchBossLogin(mockExec, mockProbeLoggedIn);
  assert.equal(launched.alreadyLoggedIn, true);
  assert.equal(cliCalls, 0);
});

test('boss-cli 0.8.10 multi-line recommend & search parser, cleanRoleKeyword fallback, and maxYears null/0 safety', async () => {
  assert.equal(cleanRoleKeyword('硬件测试工程师(J10313)'), '硬件测试工程师');
  assert.equal(cleanRoleKeyword('FPGA工程师（深圳岗）'), 'FPGA工程师');

  const recommendOut = [
    '当前岗位：硬件测试工程师',
    '',
    '推荐列表（按来源分组）：共 2 人。',
    '',
    '常规推荐（2）',
    '  - 1. 张三 | 看过｜薪资:20-25K｜信息:29岁 / 5年 / 本科 / 在职｜期望:深圳·硬件测试｜经历:工作: 2021-至今 某仪器公司 · 硬件测试｜可打招呼',
    '    优势: 熟悉示波器、PCIe、DDR一致性测试',
    '  - 2. 李四｜薪资:25-30K｜信息:31岁 / 7年 / 硕士 / 离职｜期望:深圳·硬件测试｜已打招呼',
    '    优势: 擅长SI/PI高速信号仿真',
    '',
    '打招呼产生的推荐（0）',
    '  - 暂无'
  ].join('\n');

  const recParsed = parseBossListOutput(recommendOut, 'recommend');
  assert.equal(recParsed.length, 2);
  assert.equal(recParsed[0].name, '张三');
  assert.equal(recParsed[0].platformMeta.bossJob, '硬件测试工程师');
  assert.match(recParsed[0].rawText, /示波器.*PCIe/);
  assert.equal(recParsed[1].greetStatus, 'sent');

  const searchOut = [
    '常规搜索结果（关键词：FPGA；当前岗位：不限职位）',
    '共 1 人',
    '',
    '1. 王先生｜今日活跃｜30岁·6年·统招本科｜标签:985',
    '   摘要: 6年Xilinx FPGA开发经验',
    '   亮点: Verilog / Vivado / 高速串行',
    '   期望: 深圳 · FPGA工程师 · 25-35K',
    '   经历: 2020-至今 某雷达研究所 · FPGA工程师'
  ].join('\n');

  const searchParsed = parseBossListOutput(searchOut, 'search');
  assert.equal(searchParsed.length, 1);
  assert.equal(searchParsed[0].name, '王先生');
  assert.equal(searchParsed[0].city, '深圳');
  assert.match(searchParsed[0].rawText, /Xilinx FPGA/);
  assert.match(searchParsed[0].rawText, /雷达研究所/);

  // recommend 未找到带括号的岗位时，自动清理括号并回退到无参 recommend
  const argHistory = [];
  const fallbackRes = await fetchBossCandidates({
    role: { name: '硬件测试工程师(J10313)' },
    mode: 'recommend',
    execCli: async (args) => {
      argHistory.push(args);
      if (args.length > 1) return { ok: false, stdout: '', stderr: '未找到匹配岗位“硬件测试工程师”。' };
      return { ok: true, stdout: recommendOut, stderr: '' };
    }
  });
  assert.deepEqual(argHistory, [['recommend', '硬件测试工程师'], ['recommend']]);
  assert.equal(fallbackRes.candidates.length, 2);

  // maxYears === 0 不应误杀任何候选人，且 boss 卡片缺 mustKeywords 只记 warning 不硬淘汰
  const safeFilter = runHardFilter(
    { name: '硬件测试', hardRules: { minDegree: '本科', minYears: 1, maxYears: 0, maxAge: 50 }, mustKeywords: ['PCIe'] },
    { source: 'boss', name: '张三', age: 29, degree: '本科', years: 5, rawText: '熟悉电子仪器硬件调试与系统集成测试，沟通能力强，有大企业产品研发测试经验，负责电源完整性测试、原理图评审与测试文档编写，工作认真负责，团队协作能力优秀。'.repeat(2) }
  );
  assert.equal(safeFilter.passed, true);
  assert.ok(safeFilter.warnings.some(w => w.includes('PCIe')));

  // boss search 硬门槛参数映射（遵守 boss-cli 0.8.10 合法区间，maxAge > 46 自动跳过不报错）
  assert.deepEqual(
    buildBossSearchFilterArgs({ city: '深圳/东莞', minDegree: '统招本科', minYears: 3, maxYears: 8, maxAge: 35 }),
    ['--city', '深圳', '--degree-range', '本科-博士', '--school', '统招本科', '--exp-range', '3-8', '--age-range', '18-35']
  );
  assert.deepEqual(
    buildBossSearchFilterArgs({ city: '', minDegree: '本科', minYears: 1, maxYears: null, maxAge: 50 }),
    ['--degree-range', '本科-博士', '--exp-range', '1-10+']
  );
});
