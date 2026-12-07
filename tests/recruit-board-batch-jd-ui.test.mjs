import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import * as model from '../skills/recruit-board/model.mjs';
import { createSnapshotController } from '../skills/recruit-board/public/live.mjs';
import * as uiSdkCore from '../skills/recruit-board/public/vendor/ui-sdk-core/index.js';

const [html, script] = await Promise.all([
  readFile(new URL('../skills/recruit-board/public/index.html', import.meta.url), 'utf8'),
  readFile(new URL('../skills/recruit-board/public/app.js', import.meta.url), 'utf8')
]);

const key = 'b'.repeat(64);
const now = '2026-11-05T04:00:00.000Z';
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

async function setupBoardUi(t, { initialRoles, initialCatalog, onPreview, onCommit, jdDetails = {} }) {
  let snapshotRoles = [...initialRoles];
  let catalogRoles = [...initialCatalog];

  const makeSnapshot = () => {
    const roleTable = [
      '## 四、在招岗位与优先级',
      '',
      '| role_id | 岗位 | 优先级 | 状态 | 对外 JD | 对内档案 | 最近变更 |',
      '|---|---|---|---|---|---|---|',
      ...snapshotRoles.map(r => `| ${r.roleId} | ${r.name} | ${r.priority} | ${r.status} | \`${r.jdPath || '—'}\` | — | — |`)
    ].join('\n');
    const snap = model.buildSnapshot({
      workspace: '多岗位验收工作区',
      generatedAt: now,
      ledger: {
        status: 'ok',
        text: [
          model.LEDGER_COLUMNS.join(','),
          '1,张伟,高级 AI Agent 工程师,大厂,A,面试中,R1,,',
          '2,李敏,高级 AI Agent 工程师,创业公司,B,待初筛,R1,,',
          '3,王芳,资深前端工程师,互联网,A,已回复,R1,,'
        ].join('\n') + '\n',
        updatedAt: now
      },
      context: { status: 'ok', text: roleTable, updatedAt: now },
      runFiles: { status: 'ok', files: [] }
    });
    snap.workspaceKey = key;
    return snap;
  };

  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(html, {
    url: `http://localhost:4402/?workspace=${key}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole
  });
  const w = dom.window;
  const prevHtmlElement = globalThis.HTMLElement;
  globalThis.HTMLElement = w.HTMLElement;
  w.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.__model = model;
  w.__uiSdkCore = uiSdkCore;
  w.__controller = settings => createSnapshotController({ ...settings, setTimer: () => 1, clearTimer() {} });

  w.fetch = async (resource, init = {}) => {
    const url = new URL(resource, w.location.href);
    if (url.pathname === '/api/snapshot') return Response.json(makeSnapshot());
    if (url.pathname === '/api/workspace/overview') {
      return Response.json({
        status: 'ok', updatedAt: now, revision: '1',
        decisions: [], highlights: [], candidateActivity: [],
        counts: { open: 0, snoozed: 0, history: 0, followUp: 0 }, diagnostics: []
      });
    }
    if (url.pathname === '/api/session') return Response.json({ csrfToken: 'c'.repeat(64) });
    if (url.pathname === '/api/roles/catalog') {
      return Response.json({
        contextRevision: 'd'.repeat(64),
        allowedStatuses: ['在招', '已下架', '已关闭', '暂停', '待核'],
        knownStatuses: ['在招', '已下架', '已关闭', '暂停', '待核', '待梳理'],
        priorities: ['最高', '急岗', '常规', '低', '停'],
        facets: { totalRoles: catalogRoles.length },
        roles: catalogRoles
      });
    }
    if (url.pathname === '/api/roles/jd') {
      const role = url.searchParams.get('role');
      const detail = jdDetails[role];
      return detail
        ? Response.json(detail)
        : Response.json({ error: { code: 'ROLE_NOT_FOUND', message: '未找到岗位' } }, { status: 404 });
    }
    if (url.pathname === '/api/roles/batch-import/preview' && init.method === 'POST') {
      const payload = JSON.parse(init.body);
      return Response.json(onPreview(payload));
    }
    if (url.pathname === '/api/roles/batch-import/commit' && init.method === 'POST') {
      const payload = JSON.parse(init.body);
      const result = onCommit(payload, {
        addRole(role) {
          snapshotRoles = [...snapshotRoles, role];
          catalogRoles = [...catalogRoles, role];
        }
      });
      return Response.json(result);
    }
    throw new Error(`Unexpected fetch: ${url.pathname}`);
  };

  const executable = script
    .replace(/^import .* from '\/model\.mjs';\r?\n/, 'const { candidateStatus, candidateSubject, validateContext, ROLE_SCOPES, RUN_LABELS, searchCandidates, selectRoles, selectTask, STAGES, STEP_LABELS } = window.__model;\n')
    .replace(/^import .* from '\/live\.mjs';\r?\n/m, 'const createSnapshotController = window.__controller;\n')
    .replace(/^import \{([^}]+)\} from '\/vendor\/ui-sdk-core\/index\.js';\r?\n/m, 'const {$1} = window.__uiSdkCore;\n');
  w.eval(`(() => {${executable}\n})();`);
  t.after(() => {
    globalThis.HTMLElement = prevHtmlElement;
    w.dispatchEvent(new w.Event('pagehide'));
    w.close();
    assert.deepEqual(errors, []);
  });
  await settle();
  return {
    w,
    $: sel => w.document.querySelector(sel),
    all: sel => [...w.document.querySelectorAll(sel)]
  };
}

test('多岗位目录支持关键词/城市/薪资/技能筛选、排序、候选漏斗联动与 JD 抽屉查看', async t => {
  const initialRoles = [
    { roleId: 'AI-AGENT', name: '高级 AI Agent 工程师', priority: '最高', status: '在招', jdPath: '01-jd/ai-agent.md' },
    { roleId: 'FE-ARCH', name: '资深前端工程师', priority: '急岗', status: '在招', jdPath: '01-jd/fe.md' },
    { roleId: 'UE-TA', name: '技术美术 TA', priority: '常规', status: '待梳理', jdPath: '01-jd/ta.md' }
  ];
  const initialCatalog = [
    {
      ...initialRoles[0], configured: true, jdExists: true, city: '上海', salary: '35-55K', salaryMinK: 35, salaryMaxK: 55,
      experience: '3-5年', education: '本科及以上', skills: ['TypeScript', 'LLM', 'Agent'],
      summary: '负责多智能体编排引擎', jdSnippet: '多智能体编排与工具调用', candidateCount: 2, interviewCount: 1
    },
    {
      ...initialRoles[1], configured: true, jdExists: true, city: '杭州', salary: '25-40K', salaryMinK: 25, salaryMaxK: 40,
      experience: '5年以上', education: '本科及以上', skills: ['React', 'TypeScript'],
      summary: '负责 Web 工作台架构', jdSnippet: 'React 与性能优化', candidateCount: 1, interviewCount: 0
    },
    {
      ...initialRoles[2], configured: true, jdExists: true, city: '深圳', salary: '20-30K', salaryMinK: 20, salaryMaxK: 30,
      experience: '3年以上', education: '本科及以上', skills: ['Unreal', 'Shader'],
      summary: '负责 UE5 渲染管线', jdSnippet: 'HLSL 渲染管线', candidateCount: 0, interviewCount: 0
    }
  ];

  const p = await setupBoardUi(t, {
    initialRoles,
    initialCatalog,
    jdDetails: {
      'AI-AGENT': {
        role: initialRoles[0],
        jdStatus: 'ok',
        jdText: '# 高级 AI Agent 工程师\n\n负责多智能体编排核心研发。',
        fields: {
          city: '上海', salary: '35-55K', experience: '3-5年', education: '本科及以上',
          skills: ['TypeScript', 'LLM', 'Agent'],
          responsibilities: ['设计多 Agent 协作架构'],
          requirements: ['精通 TypeScript / Node.js']
        }
      }
    }
  });

  // Switch to roles view -> loads catalog
  p.$('[data-nav-target="roles"]').click();
  await settle();
  assert.equal(p.all('#role-catalog-list > li.role-catalog-card').length, 3);
  assert.equal(p.$('#catalog-count').textContent, '3 / 3');

  // Filter by JD snippet keyword
  p.$('#catalog-query').value = '渲染管线';
  p.$('#catalog-query').dispatchEvent(new p.w.Event('input', { bubbles: true }));
  assert.equal(p.all('#role-catalog-list > li.role-catalog-card').length, 1);
  assert.equal(p.$('#role-catalog-list > li').dataset.roleName, '技术美术 TA');

  // Reset filters
  p.$('#catalog-reset').click();
  assert.equal(p.all('#role-catalog-list > li.role-catalog-card').length, 3);

  // Filter by salary >= 35K & skill chip
  p.$('#catalog-salary').value = '35';
  p.$('#catalog-salary').dispatchEvent(new p.w.Event('change', { bubbles: true }));
  assert.equal(p.all('#role-catalog-list > li.role-catalog-card').length, 2);

  const agentChip = p.all('.catalog-skill-chip').find(btn => btn.dataset.skill === 'Agent');
  assert.ok(agentChip);
  agentChip.click();
  assert.equal(p.all('#role-catalog-list > li.role-catalog-card').length, 1);
  assert.equal(p.$('#role-catalog-list > li').dataset.roleName, '高级 AI Agent 工程师');

  // Click "看人选" -> syncs role dropdown & candidate stages
  p.$('[data-catalog-pick="高级 AI Agent 工程师"]').click();
  assert.equal(p.$('#role').value, '高级 AI Agent 工程师');
  assert.match(p.$('#role-note').textContent, /2 条候选记录/);

  // Click "看 JD" -> opens workspace drawer with full JD content
  p.$('[data-catalog-jd="高级 AI Agent 工程师"]').click();
  await settle();
  assert.equal(p.$('#drawer-role-jd').hidden, false);
  assert.match(p.$('#drawer-role-jd').textContent, /设计多 Agent 协作架构/);
  assert.match(p.$('#drawer-role-jd').textContent, /负责多智能体编排核心研发/);
});

test('批量导入 JD 弹窗支持文件上传预览、异常告警、字段微调、提交落盘与看板即时刷新', async t => {
  const initialRoles = [
    { roleId: 'FE-01', name: '资深前端工程师', priority: '常规', status: '在招', jdPath: '01-jd/fe.md' }
  ];
  const initialCatalog = [
    {
      ...initialRoles[0], configured: true, jdExists: true, city: '北京', salary: '25-35K', salaryMinK: 25, salaryMaxK: 35,
      skills: ['React'], summary: '前端研发', candidateCount: 1, interviewCount: 0
    }
  ];

  let committedPayload = null;
  const p = await setupBoardUi(t, {
    initialRoles,
    initialCatalog,
    onPreview: payload => {
      assert.equal(payload.files.length, 2);
      return {
        dryRun: true,
        contextRevision: 'd'.repeat(64),
        conflictStrategy: payload.conflictStrategy,
        allowedStatuses: ['待梳理', '在招', '暂停', '待核', '已下架', '已关闭'],
        priorities: ['最高', '急岗', '常规', '低', '停'],
        summary: { total: 2, ready: 1, create: 1, overwrite: 0, rename: 0, skip: 0, warning: 0, error: 1 },
        items: [
          {
            index: 0, id: 'jd-item-1', fileName: 'rust-engine.md', format: 'md',
            parseStatus: 'ok', code: null, error: null, warnings: [],
            selected: true, plannedAction: 'create', conflict: null,
            fields: {
              title: 'Rust 引擎工程师', roleId: 'RUST-ENG', status: '在招', priority: '最高',
              city: '北京', salary: '40-60K', salaryMinK: 40, salaryMaxK: 60,
              experience: '3-5年', education: '本科及以上', skills: ['Rust', 'Linux'],
              summary: '核心引擎开发', responsibilities: ['编写高性能服务'], requirements: ['精通 Rust']
            }
          },
          {
            index: 1, id: 'jd-item-2', fileName: 'encrypted.pdf', format: 'pdf',
            parseStatus: 'error', code: 'JD_PDF_ENCRYPTED', error: 'PDF 已加密，无法提取文本',
            warnings: [], selected: false, plannedAction: 'error', conflict: null, fields: null
          }
        ]
      };
    },
    onCommit: (payload, { addRole }) => {
      committedPayload = payload;
      const edited = payload.items[0].fields;
      addRole({
        roleId: edited.roleId, name: edited.title, priority: edited.priority, status: edited.status,
        configured: true, jdPath: '01-jd/rust-engine.md', jdExists: true,
        city: edited.city, salary: edited.salary, salaryMinK: 45, salaryMaxK: 65,
        skills: edited.skills, summary: edited.summary, candidateCount: 0, interviewCount: 0
      });
      return {
        ok: true,
        dryRun: false,
        message: '批量导入完成：新建 1 岗，失败 1 岗',
        summary: { total: 2, created: 1, updated: 0, renamed: 0, skipped: 0, failed: 1 },
        results: [
          { index: 0, fileName: 'rust-engine.md', title: edited.title, action: 'created', jdPath: '01-jd/rust-engine.md', message: '已新建岗位与 JD 文件' },
          { index: 1, fileName: 'encrypted.pdf', title: 'encrypted.pdf', action: 'failed', jdPath: null, message: 'PDF 已加密，无法提取文本' }
        ]
      };
    }
  });

  // Open roles view & batch import modal
  p.$('[data-nav-target="roles"]').click();
  await settle();
  p.$('#open-batch-jd-import').click();
  assert.equal(p.$('#batch-jd-modal').hasAttribute('open'), true);

  // Drop 2 files (.md + .pdf)
  const mdFile = new p.w.File(['# Rust 引擎工程师'], 'rust-engine.md', { type: 'text/markdown' });
  mdFile.arrayBuffer = async () => new TextEncoder().encode('# Rust 引擎工程师').buffer;
  const pdfFile = new p.w.File(['%PDF-1.7 /Encrypt'], 'encrypted.pdf', { type: 'application/pdf' });
  pdfFile.arrayBuffer = async () => new TextEncoder().encode('%PDF-1.7 /Encrypt').buffer;

  const dropEvent = new p.w.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(dropEvent, 'dataTransfer', { value: { files: [mdFile, pdfFile] } });
  p.$('#batch-jd-dropzone').dispatchEvent(dropEvent);

  assert.equal(p.all('#batch-jd-selected-files > li').length, 2);
  assert.equal(p.$('#batch-jd-parse-btn').disabled, false);

  // Parse & preview
  p.$('#batch-jd-parse-btn').click();
  await settle();
  assert.equal(p.$('#batch-jd-preview-area').hidden, false);
  assert.equal(p.all('#batch-jd-preview-list > li').length, 2);
  assert.match(p.$('#batch-jd-preview-list').textContent, /PDF 已加密/);

  // Tweak title & city in preview before committing
  const firstPreview = p.all('#batch-jd-preview-list > li')[0];
  const inputs = [...firstPreview.querySelectorAll('input[type="text"]')];
  inputs[0].value = 'Rust 分布式引擎专家';
  inputs[0].dispatchEvent(new p.w.Event('input', { bubbles: true }));
  inputs[1].value = '深圳';
  inputs[1].dispatchEvent(new p.w.Event('input', { bubbles: true }));

  // Commit import
  p.$('#batch-jd-commit-btn').click();
  await settle();

  assert.ok(committedPayload);
  assert.equal(committedPayload.items[0].fields.title, 'Rust 分布式引擎专家');
  assert.equal(committedPayload.items[0].fields.city, '深圳');
  assert.equal(p.$('#batch-jd-report-area').hidden, false);
  assert.match(p.$('#batch-jd-report-summary').textContent, /新建 1 岗/);

  // Close & verify catalog refreshed with new role
  p.$('#batch-jd-done-btn').click();
  await settle();
  assert.equal(p.$('#batch-jd-modal').hasAttribute('open'), false);
  assert.equal(p.all('#role-catalog-list > li.role-catalog-card').length, 2);
  assert.ok(p.all('#role-catalog-list > li.role-catalog-card').some(li => li.dataset.roleName === 'Rust 分布式引擎专家'));
});
