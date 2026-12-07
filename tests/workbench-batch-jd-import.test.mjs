import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createWorkbenchServer } from '../web/server/index.mjs';

function makeMinimalZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, compress = true } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const dataBuf = compress ? deflateRawSync(rawBuf) : rawBuf;
    const method = compress ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeDocxBuffer(paragraphs) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = paragraphs.map(p => `<w:p><w:r><w:t>${esc(p)}</w:t></w:r></w:p>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  return makeMinimalZip([{ name: 'word/document.xml', content: xml }]);
}

function makeTextPdfBuffer(lines) {
  const esc = s => String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamBody = ['BT', '/F1 12 Tf', ...lines.map((line, i) => `${i === 0 ? '' : '0 -16 Td '}(${esc(line)}) Tj`), 'ET'].join('\n');
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream\nendobj\n%%EOF\n`,
    'latin1'
  );
}

function makeEncryptedPdfBuffer() {
  return Buffer.from('%PDF-1.6\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n%%EOF\n', 'latin1');
}

function makeScannedPdfBuffer() {
  return Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Length 4 >>\nstream\n1234\nendstream\nendobj\n%%EOF\n', 'latin1');
}

function mockPlatformOps() {
  return {
    boss: {
      checkInstalled: async () => ({ installed: true }),
      verifyLogin: async () => ({ loggedIn: true })
    },
    liepin: {
      checkInstalled: async () => ({ installed: true }),
      verifyLogin: async () => ({ loggedIn: true })
    }
  };
}

test('workbench batch JD API: multi-format preview, conflict policies (skip/overwrite/rename), and multi-dimensional role filtering', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wb-batch-jd-'));
  const { server, store, csrfToken } = await createWorkbenchServer({
    dataDir: tmpDir,
    platformOps: mockPlatformOps()
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken };

  try {
    // Seed an existing role to trigger conflict detection
    const existingRes = await fetch(`${baseUrl}/api/roles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Rust 引擎工程师',
        status: 'open',
        priority: 'normal',
        jdText: '旧版 Rust JD',
        hardRules: { city: '北京', minDegree: '本科', salaryRange: '25-35K', minYears: 3 },
        coreSkills: ['Rust']
      })
    });
    assert.equal(existingRes.status, 201);
    const { role: existingRole } = await existingRes.json();

    // CSRF protection enforced on preview & commit
    const noCsrf = await fetch(`${baseUrl}/api/roles/batch-import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [] })
    });
    assert.equal(noCsrf.status, 403);

    // Prepare multi-format batch: .md (conflict with existing), .txt, .docx, .pdf, encrypted pdf, scanned pdf, unsupported ext
    const mdContent = [
      '# Rust 引擎工程师',
      '- 工作地点：上海',
      '- 薪资范围：40-60K',
      '- 学历要求：统招本科及以上',
      '- 工作经验：5-8年',
      '- 优先级：急岗',
      '## 岗位职责',
      '1. 负责高性能 Rust 分布式存储与网络引擎架构设计。',
      '## 任职要求',
      '1. 精通 Rust、C++、Linux 与 Kubernetes。'
    ].join('\n');

    const txtContent = [
      '岗位名称：AI Agent 算法工程师',
      '城市：深圳',
      '薪资：45-70K',
      '学历：硕士及以上',
      '经验：3年以上',
      '优先级：最高',
      '岗位职责：负责 LLM Agent 与 RAG 工程化落地。',
      '任职要求：精通 Python、PyTorch、LLM、Agent、RAG。'
    ].join('\n');

    const docxBuf = makeDocxBuffer([
      'FPGA 资深开发工程师',
      '工作地点：杭州',
      '薪资范围：30-48K',
      '学历要求：本科及以上',
      '工作经验：4年以上',
      '核心技能：FPGA、Verilog、嵌入式',
      '岗位职责：负责高速接口 FPGA 逻辑设计与时序收敛。'
    ]);

    const pdfBuf = makeTextPdfBuffer([
      'Title: Senior Frontend Engineer',
      'Location: Chengdu',
      'Salary: 22-32K',
      'Experience: 3+ years',
      'Skills: React, TypeScript, Node.js, Vue'
    ]);

    const previewRes = await fetch(`${baseUrl}/api/roles/batch-import/preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        files: [
          { name: 'rust-engine.md', contentBase64: Buffer.from(mdContent, 'utf8').toString('base64') },
          { name: 'ai-agent.txt', contentBase64: Buffer.from(txtContent, 'utf8').toString('base64') },
          { name: 'fpga-dev.docx', contentBase64: docxBuf.toString('base64') },
          { name: 'frontend.pdf', contentBase64: pdfBuf.toString('base64') },
          { name: 'locked.pdf', contentBase64: makeEncryptedPdfBuffer().toString('base64') },
          { name: 'scanned.pdf', contentBase64: makeScannedPdfBuffer().toString('base64') },
          { name: 'bad.xlsx', contentBase64: Buffer.from('binary').toString('base64') }
        ]
      })
    });
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();

    assert.equal(preview.total, 7);
    assert.equal(preview.okCount, 4);
    assert.equal(preview.failedCount, 3);
    assert.equal(preview.conflictCount, 1);

    const rustItem = preview.items.find(i => i.fileName === 'rust-engine.md');
    assert.equal(rustItem.ok, true);
    assert.equal(rustItem.draft.name, 'Rust 引擎工程师');
    assert.equal(rustItem.draft.hardRules.city, '上海');
    assert.equal(rustItem.draft.hardRules.salaryRange, '40-60K');
    assert.equal(rustItem.draft.hardRules.minDegree, '统招本科');
    assert.equal(rustItem.draft.hardRules.minYears, 5);
    assert.equal(rustItem.draft.hardRules.maxYears, 8);
    assert.equal(rustItem.draft.priority, 'urgent');
    assert.equal(rustItem.conflict.hasConflict, true);
    assert.equal(rustItem.conflict.reason, 'existing');
    assert.equal(rustItem.conflict.existingRoleId, existingRole.id);

    const aiItem = preview.items.find(i => i.fileName === 'ai-agent.txt');
    assert.equal(aiItem.ok, true);
    assert.equal(aiItem.draft.hardRules.city, '深圳');
    assert.equal(aiItem.draft.hardRules.minDegree, '硕士');
    assert.ok(aiItem.draft.coreSkills.includes('LLM'));

    const fpgaItem = preview.items.find(i => i.fileName === 'fpga-dev.docx');
    assert.equal(fpgaItem.ok, true);
    assert.equal(fpgaItem.draft.name, 'FPGA 资深开发工程师');
    assert.equal(fpgaItem.draft.hardRules.city, '杭州');
    assert.ok(fpgaItem.draft.coreSkills.includes('FPGA'));

    const pdfItem = preview.items.find(i => i.fileName === 'frontend.pdf');
    assert.equal(pdfItem.ok, true);
    assert.equal(pdfItem.draft.name, 'Senior Frontend Engineer');
    assert.equal(pdfItem.draft.hardRules.salaryRange, '22-32K');
    assert.ok(pdfItem.draft.coreSkills.includes('React'));

    assert.equal(preview.items.find(i => i.fileName === 'locked.pdf').code, 'JD_PDF_ENCRYPTED');
    assert.equal(preview.items.find(i => i.fileName === 'scanned.pdf').code, 'JD_PDF_SCANNED');
    assert.equal(preview.items.find(i => i.fileName === 'bad.xlsx').code, 'JD_UNSUPPORTED_FORMAT');

    // Commit 1: default policy = skip (skips Rust, creates AI + FPGA + Frontend, records 1 invalid empty-name failure)
    const commit1Res = await fetch(`${baseUrl}/api/roles/batch-import/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        conflictPolicy: 'skip',
        items: [
          rustItem.draft,
          aiItem.draft,
          { ...fpgaItem.draft, status: 'paused' },
          pdfItem.draft,
          { name: '   ', fileName: 'empty.txt' }
        ]
      })
    });
    assert.equal(commit1Res.status, 200);
    const commit1 = await commit1Res.json();
    assert.equal(commit1.summary.created, 3);
    assert.equal(commit1.summary.skipped, 1);
    assert.equal(commit1.summary.failed, 1);
    assert.equal(commit1.summary.importedCount, 3);
    assert.equal(commit1.roles.length, 4);

    // Commit 2: overwrite existing Rust role (preserving id & updating city/salary) + rename AI role
    const commit2Res = await fetch(`${baseUrl}/api/roles/batch-import/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        conflictPolicy: 'skip',
        items: [
          { ...rustItem.draft, conflictPolicy: 'overwrite' },
          { ...aiItem.draft, conflictPolicy: 'rename' }
        ]
      })
    });
    assert.equal(commit2Res.status, 200);
    const commit2 = await commit2Res.json();
    assert.equal(commit2.summary.overwritten, 1);
    assert.equal(commit2.summary.renamed, 1);
    const updatedRust = commit2.roles.find(r => r.id === existingRole.id);
    assert.equal(updatedRust.hardRules.city, '上海');
    assert.equal(updatedRust.hardRules.salaryRange, '40-60K');
    assert.ok(commit2.roles.some(r => r.name === 'AI Agent 算法工程师 (2)'));

    // Multi-dimensional GET /api/roles query & sort
    const q1 = await (await fetch(`${baseUrl}/api/roles?city=${encodeURIComponent('深圳')}&tag=LLM`)).json();
    assert.equal(q1.total, 5);
    assert.equal(q1.filteredTotal, 2);
    assert.ok(q1.roles.every(r => r.hardRules.city === '深圳'));
    assert.ok(q1.facets.cities.some(c => c.value === '上海'));
    assert.ok(q1.facets.tags.some(t => t.value === 'FPGA'));

    const qPaused = await (await fetch(`${baseUrl}/api/roles?status=paused`)).json();
    assert.equal(qPaused.filteredTotal, 1);
    assert.equal(qPaused.roles[0].name, 'FPGA 资深开发工程师');

    const qSalary = await (await fetch(`${baseUrl}/api/roles?salaryBand=50plus&sort=salary_desc`)).json();
    assert.equal(qSalary.filteredTotal, 3); // AI (70K), AI (2) (70K), Rust (60K)
    assert.equal(qSalary.roles[0].salaryMaxK, 70);
    assert.equal(qSalary.roles[2].salaryMaxK, 60);

    const qFullText = await (await fetch(`${baseUrl}/api/roles?q=${encodeURIComponent('杭州 时序收敛')}`)).json();
    assert.equal(qFullText.filteredTotal, 1);
    assert.equal(qFullText.roles[0].name, 'FPGA 资深开发工程师');

    // Single role detail endpoint GET /api/roles/:id
    await store.upsertCandidate({ roleId: updatedRust.id, roleName: updatedRust.name, name: '测试人选', decision: 'recommend' });
    const detailRes = await fetch(`${baseUrl}/api/roles/${encodeURIComponent(updatedRust.id)}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.role.id, updatedRust.id);
    assert.equal(detail.candidateStats.total, 1);
    assert.equal(detail.candidateStats.recommend, 1);
  } finally {
    await new Promise(r => server.close(r));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('workbench UI (JSDOM + live server): multi-role filtering, full JD preview, sourcing linkage, and batch JD import modal', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wb-batch-ui-'));
  const { server, store } = await createWorkbenchServer({
    dataDir: tmpDir,
    platformOps: mockPlatformOps()
  });

  await store.createRole({
    name: 'FPGA 高级工程师',
    status: 'open',
    priority: 'urgent',
    jdText: '负责 Xilinx FPGA 高速信号处理与 Verilog 开发，熟悉 PCIe 协议。',
    hardRules: { city: '深圳', minDegree: '本科', salaryRange: '35-55K', minYears: 4 },
    coreSkills: ['FPGA', 'Verilog', 'PCIe']
  });
  await store.createRole({
    name: '嵌入式固件工程师',
    status: 'paused',
    priority: 'normal',
    jdText: '负责 ARM Cortex-M RTOS 驱动开发与低功耗调优。',
    hardRules: { city: '杭州', minDegree: '本科', salaryRange: '20-32K', minYears: 3 },
    coreSkills: ['嵌入式', 'C++', 'RTOS']
  });
  await store.createRole({
    name: 'AI 大模型算法工程师',
    status: 'open',
    priority: 'urgent',
    jdText: '负责 LLM Agent 与 RAG 检索增强系统架构优化。',
    hardRules: { city: '北京', minDegree: '硕士', salaryRange: '50-80K', minYears: 3 },
    coreSkills: ['LLM', 'Agent', 'PyTorch']
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const [html, script] = await Promise.all([
    readFile(new URL('../web/public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/public/app.js', import.meta.url), 'utf8')
  ]);

  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', err => errors.push(err));
  const dom = new JSDOM(html, {
    url: `${baseUrl}/#roles`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole
  });
  const w = dom.window;
  w.fetch = (resource, init) => globalThis.fetch(new URL(String(resource), baseUrl), init);
  w.confirm = () => true;

  const settle = async (ms = 60) => {
    await new Promise(r => setTimeout(r, ms));
  };

  try {
    w.eval(`(() => {\n${script}\n})();`);
    await settle(120);

    const doc = w.document;
    // Landed on roles page via #roles hash
    assert.ok(doc.getElementById('page-roles').classList.contains('active'));
    assert.equal(doc.getElementById('nav-badge-roles').textContent, '3');
    assert.equal(doc.getElementById('roles-match-count').textContent, '命中 3 / 3 个岗位');
    assert.equal(doc.querySelectorAll('#roles-list .role-item').length, 3);

    // Filter by city = 深圳
    const citySel = doc.getElementById('roles-filter-city');
    citySel.value = '深圳';
    citySel.dispatchEvent(new w.Event('change', { bubbles: true }));
    await settle(80);
    assert.equal(doc.getElementById('roles-match-count').textContent, '命中 1 / 3 个岗位');
    assert.equal(doc.querySelectorAll('#roles-list .role-item').length, 1);
    assert.ok(doc.querySelector('#roles-list .role-item').textContent.includes('FPGA 高级工程师'));

    // Click filtered role -> overview shows full JD reader toggle & linkage to step2-sourcing
    doc.querySelector('#roles-list .role-item').click();
    assert.equal(doc.getElementById('overview-role-name').textContent, 'FPGA 高级工程师');
    assert.ok(doc.getElementById('role-jd-reader').classList.contains('hidden'));
    doc.getElementById('btn-toggle-jd-reader').click();
    assert.ok(!doc.getElementById('role-jd-reader').classList.contains('hidden'));
    assert.ok(doc.getElementById('role-jd-reader').textContent.includes('Xilinx FPGA'));

    // Jump to Step 2 sourcing and verify active role & quick role filter
    doc.getElementById('btn-role-goto-sourcing').click();
    await settle(80);
    assert.ok(doc.getElementById('page-step2-sourcing').classList.contains('active'));
    assert.ok(doc.getElementById('role-preset-strip').textContent.includes('深圳'));

    const srcSearch = doc.getElementById('sourcing-role-search');
    srcSearch.value = '北京';
    srcSearch.dispatchEvent(new w.Event('input', { bubbles: true }));
    assert.equal(doc.getElementById('sourcing-role-count').textContent, '显示 1 / 3 岗');

    // View full JD modal from Step 2
    doc.getElementById('btn-view-active-role-jd').click();
    assert.ok(!doc.getElementById('role-jd-modal').classList.contains('hidden'));
    assert.ok(doc.getElementById('role-jd-modal-body').textContent.includes('Xilinx FPGA'));

    // Reset roles filter and test Batch JD Import Modal end-to-end
    doc.querySelector('[data-page="roles"]').click();
    await settle(60);
    doc.getElementById('btn-roles-filter-reset').click();
    await settle(80);
    assert.equal(doc.querySelectorAll('#roles-list .role-item').length, 3);

    doc.getElementById('btn-open-batch-jd').click();
    assert.ok(!doc.getElementById('batch-jd-modal').classList.contains('hidden'));

    const makeFakeFile = (name, buf) => ({
      name,
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
    });

    const newMd = Buffer.from('# Go 后端架构师\n- 工作地点：上海\n- 薪资范围：40-60K\n- 技能：Go, Kubernetes, Redis\n## 岗位职责\n1. 负责核心微服务架构。\n', 'utf8');
    const conflictTxt = Buffer.from('岗位名称：FPGA 高级工程师\n城市：上海\n薪资：45-65K\n技能：FPGA, Verilog\n', 'utf8');
    const badPdf = makeEncryptedPdfBuffer();

    const dropEv = new w.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEv, 'dataTransfer', {
      value: {
        files: [
          makeFakeFile('go-backend.md', newMd),
          makeFakeFile('fpga-dup.txt', conflictTxt),
          makeFakeFile('encrypted.pdf', badPdf)
        ]
      }
    });
    doc.getElementById('batch-jd-dropzone').dispatchEvent(dropEv);
    await settle(150);

    // 3 preview cards rendered: 1 normal, 1 conflict, 1 error
    assert.equal(doc.querySelectorAll('.jd-preview-card').length, 3);
    assert.equal(doc.querySelectorAll('.jd-preview-card.is-error').length, 1);
    assert.equal(doc.querySelectorAll('.jd-preview-card.is-conflict').length, 1);
    assert.ok(doc.querySelector('.jd-preview-card.is-error').textContent.includes('JD_PDF_ENCRYPTED'));

    // Edit city on Go 后端架构师 inline and set global conflict policy to rename
    const goCard = Array.from(doc.querySelectorAll('.jd-preview-card')).find(c => c.textContent.includes('go-backend.md'));
    const cityInput = goCard.querySelector('.jd-edit-city');
    cityInput.value = '上海/远程';
    cityInput.dispatchEvent(new w.Event('input', { bubbles: true }));

    const policySel = doc.getElementById('batch-jd-conflict-policy');
    policySel.value = 'rename';
    policySel.dispatchEvent(new w.Event('change', { bubbles: true }));

    // Commit batch import
    const commitBtn = doc.getElementById('btn-batch-jd-commit');
    assert.equal(commitBtn.disabled, false);
    commitBtn.click();
    await settle(150);

    assert.ok(doc.getElementById('batch-jd-modal').classList.contains('hidden'));
    assert.equal(doc.getElementById('nav-badge-roles').textContent, '5');
    assert.equal(doc.getElementById('roles-match-count').textContent, '命中 5 / 5 个岗位');

    const allRoles = await store.listRoles();
    const goRole = allRoles.find(r => r.name === 'Go 后端架构师');
    assert.ok(goRole);
    assert.equal(goRole.hardRules.city, '上海/远程');
    assert.ok(allRoles.some(r => r.name === 'FPGA 高级工程师 (2)'));
    assert.deepEqual(errors, []);
  } finally {
    dom.window.close();
    await new Promise(r => server.close(r));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
