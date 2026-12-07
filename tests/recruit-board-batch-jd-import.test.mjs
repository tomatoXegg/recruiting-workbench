import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tryLinkFile } from './helpers/symlink.mjs';
import { LEDGER_COLUMNS, readRoleTable } from '../skills/recruit-board/model.mjs';
import { extractJdRawText, parseJdDocument, parseSalaryRangeK } from '../skills/recruit-board/scripts/jd-parser.mjs';
import { commitBatchJdImport, previewBatchJdImport } from '../skills/recruit-board/scripts/jd-import.mjs';
import { filterRoleCatalog, readRoleCatalog, readRoleJdDetail } from '../skills/recruit-board/scripts/jd-catalog.mjs';
import { validateWorkspace } from '../skills/recruit-board/scripts/workspace.mjs';
import { createBoardServer } from '../skills/recruit-board/scripts/server.mjs';

const execute = promisify(execFile);
const jdImportScript = fileURLToPath(new URL('../skills/recruit-board/scripts/jd-import.mjs', import.meta.url));
const jdCatalogScript = fileURLToPath(new URL('../skills/recruit-board/scripts/jd-catalog.mjs', import.meta.url));

/** Builds a minimal valid ZIP archive (used to synthesize real .docx fixtures offline). */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, method = 8 } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const compressed = method === 8 ? deflateRawSync(raw) : raw;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildDocx(xmlBody) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${xmlBody}</w:body>
</w:document>`;
  return buildZip([
    { name: '[Content_Types].xml', data: '<Types/>', method: 0 },
    { name: 'word/document.xml', data: xml, method: 8 }
  ]);
}

/** Builds a real PDF containing a FlateDecode ToUnicode CMap + FlateDecode content stream with Chinese + ASCII text. */
function buildFlatePdfWithChinese(lines) {
  const uniqueChars = [...new Set(lines.join('').split(''))];
  const charToCode = new Map();
  const bfLines = [];
  uniqueChars.forEach((ch, idx) => {
    const cid = (idx + 1).toString(16).toUpperCase().padStart(4, '0');
    const unicodeHex = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
    charToCode.set(ch, cid);
    bfLines.push(`<${cid}> <${unicodeHex}>`);
  });

  const cmapRaw = `/CIDInit /ProcSet findresource begin
begincmap
${bfLines.length} beginbfchar
${bfLines.join('\n')}
endbfchar
endcmap`;
  const cmapCompressed = deflateSync(Buffer.from(cmapRaw, 'latin1'));

  const contentOps = ['BT', '/F1 12 Tf'];
  for (const line of lines) {
    const hex = [...line].map(ch => charToCode.get(ch)).join('');
    contentOps.push(`0 -16 Td <${hex}> Tj`);
  }
  contentOps.push('ET');
  const contentCompressed = deflateSync(Buffer.from(contentOps.join('\n'), 'latin1'));

  return Buffer.concat([
    Buffer.from('%PDF-1.7\n1 0 obj\n<< /Length ' + cmapCompressed.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    cmapCompressed,
    Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Length ' + contentCompressed.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    contentCompressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')
  ]);
}

async function createTempWorkspace(t, { rolesRows = [], ledgerRows = [] } = {}) {
  const baseTmp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(baseTmp, 'recruit-batch-jd-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(path.join(root, '01-jd', '_internal', 'logs'), { recursive: true });
  await mkdir(path.join(root, '02-sourcing'), { recursive: true });
  await mkdir(path.join(root, 'docs'), { recursive: true });

  const tableRows = rolesRows.length
    ? rolesRows
    : ['| ROLE-01 | （待梳理） | 常规 | 待梳理 | `01-jd/<role>.md` | `01-jd/_internal/<role>.md` | — |'];

  const contextMd = [
    '# CONTEXT.md —— 招聘工作区总控',
    '',
    '## 四、在招岗位与优先级',
    '',
    '| role_id | 岗位 | 优先级 | 状态 | 对外 JD | 对内档案 | 最近变更 |',
    '|---|---|---|---|---|---|---|',
    ...tableRows,
    '',
    '## 五、术语表',
    '',
    '| 术语 | 含义 |',
    '|---|---|',
    '| （待沉淀） | |',
    ''
  ].join('\n');

  await writeFile(path.join(root, 'CONTEXT.md'), contextMd, 'utf8');
  await writeFile(
    path.join(root, '02-sourcing', 'dedup-ledger.csv'),
    `${LEDGER_COLUMNS.join(',')}\n${ledgerRows.join('\n')}${ledgerRows.length ? '\n' : ''}`,
    'utf8'
  );
  await writeFile(path.join(root, 'docs', 'CHANGELOG.md'), '# CHANGELOG\n\n', 'utf8');

  return root;
}

function httpRequest(port, resource, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: resource,
      method,
      headers: { Host: `127.0.0.1:${port}`, ...headers }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('解析器完整支持 .md / .txt / .docx / .pdf 并准确抽取结构化字段与薪资区间', () => {
  const md = parseJdDocument({
    name: '2026-01-AI-Agent工程师-JD.md',
    bytes: Buffer.from(`# 高级 AI Agent 工程师
> 负责多智能体编排与工具调用核心引擎研发

| 维度 | 内容 |
|---|---|
| 工作地点 | 上海 |
| 薪资范围 | 35-55K·15薪 |
| 年限要求 | 3-5年 |
| 学历要求 | 统招本科及以上 |
| 优先级 | P0 |

### 岗位职责
1. 设计与实现多 Agent 协作框架与工具执行引擎
2. 优化 LLM 推理延迟与上下文缓存机制

### 任职要求
- 精通 TypeScript / Node.js 或 Python
- 熟悉 RAG、Agent 工作流与分布式系统

### 加分项
- 有开源 AI 框架核心贡献
`, 'utf8')
  });
  assert.equal(md.ok, true);
  assert.equal(md.fields.title, '高级 AI Agent 工程师');
  assert.equal(md.fields.city, '上海');
  assert.equal(md.fields.salary, '35-55K·15薪');
  assert.equal(md.fields.salaryMinK, 35);
  assert.equal(md.fields.salaryMaxK, 55);
  assert.equal(md.fields.experience, '3-5年');
  assert.equal(md.fields.education, '统招本科及以上');
  assert.equal(md.fields.priority, '最高');
  assert.ok(md.fields.skills.includes('TypeScript'));
  assert.ok(md.fields.skills.includes('LLM'));
  assert.ok(md.fields.skills.includes('Agent'));
  assert.equal(md.fields.responsibilities.length, 2);
  assert.equal(md.fields.requirements.length, 2);
  assert.equal(md.fields.plusPoints.length, 1);

  // UTF-16LE BOM .txt
  const txtRaw = '岗位名称：资深前端架构师\n工作城市：杭州\n薪资：40-60W/年\n经验：5年以上\n学历：本科及以上\n岗位职责：\n- 负责 Web 工作台架构升级与 React/TypeScript 工程化\n任职要求：\n- 精通 React、TypeScript 与性能优化\n';
  const txtBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(txtRaw, 'utf16le')]);
  const txt = parseJdDocument({ name: 'frontend.txt', bytes: txtBuf });
  assert.equal(txt.ok, true);
  assert.equal(txt.fields.title, '资深前端架构师');
  assert.equal(txt.fields.city, '杭州');
  assert.deepEqual(parseSalaryRangeK('40-60W/年'), { salaryMinK: 33, salaryMaxK: 50 });
  assert.ok(txt.fields.skills.includes('React'));

  // Real .docx (ZIP + XML + table + entity unescaping)
  const docxBytes = buildDocx(`
    <w:p><w:r><w:t>虚幻引擎技术美术 TA</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>工作地点</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>深圳</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>薪资范围</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>25-40K</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>学历要求</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>本科及以上</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:p><w:r><w:t>岗位职责：</w:t></w:r></w:p>
    <w:p><w:r><w:t>1. 负责 Unreal &amp; Shader 渲染管线优化</w:t></w:r></w:p>
    <w:p><w:r><w:t>任职要求：</w:t></w:r></w:p>
    <w:p><w:r><w:t>1. 熟悉 UE5、HLSL 与 Python 工具链</w:t></w:r></w:p>
  `);
  const docx = parseJdDocument({ name: 'ue-ta.docx', bytes: docxBytes });
  assert.equal(docx.ok, true);
  assert.equal(docx.fields.title, '虚幻引擎技术美术 TA');
  assert.equal(docx.fields.city, '深圳');
  assert.equal(docx.fields.salary, '25-40K');
  assert.ok(docx.fields.skills.includes('Unreal'));
  assert.ok(docx.fields.skills.includes('Shader'));
  assert.ok(docx.fields.responsibilities[0].includes('Unreal & Shader'));

  // Real .pdf with FlateDecode + ToUnicode CMap Chinese text
  const pdfBytes = buildFlatePdfWithChinese([
    '岗位名称：高级后端研发工程师',
    '工作地点：北京',
    '薪资范围：30-45K',
    '学历要求：硕士及以上',
    '岗位职责：',
    '1. 负责 Go 和 Kubernetes 高并发微服务架构设计',
    '任职要求：',
    '1. 熟悉 Golang、Redis、Kafka 与分布式存储'
  ]);
  const pdf = parseJdDocument({ name: 'backend.pdf', bytes: pdfBytes });
  assert.equal(pdf.ok, true);
  assert.equal(pdf.fields.title, '高级后端研发工程师');
  assert.equal(pdf.fields.city, '北京');
  assert.equal(pdf.fields.salary, '30-45K');
  assert.equal(pdf.fields.education, '硕士及以上');
  assert.ok(pdf.fields.skills.includes('Go'));
  assert.ok(pdf.fields.skills.includes('Kubernetes'));
});

test('解析器对加密PDF、扫描件PDF、加密DOCX、损坏文件与不支持格式给出明确告警而不崩溃', () => {
  const encryptedPdf = extractJdRawText({
    name: 'secret.pdf',
    bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n%%EOF', 'latin1')
  });
  assert.equal(encryptedPdf.ok, false);
  assert.equal(encryptedPdf.code, 'JD_PDF_ENCRYPTED');

  const scannedPdf = extractJdRawText({
    name: 'scan.pdf',
    bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /XObject /Subtype /Image /Width 100 /Height 100 >>\nstream\n123456\nendstream\nendobj\n%%EOF', 'latin1')
  });
  assert.equal(scannedPdf.ok, false);
  assert.equal(scannedPdf.code, 'JD_PDF_SCANNED');

  const ole2EncryptedDocx = extractJdRawText({
    name: 'locked.docx',
    bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00])
  });
  assert.equal(ole2EncryptedDocx.ok, false);
  assert.equal(ole2EncryptedDocx.code, 'JD_DOCX_ENCRYPTED');

  const brokenDocx = extractJdRawText({
    name: 'broken.docx',
    bytes: Buffer.from('not-a-zip-content', 'utf8')
  });
  assert.equal(brokenDocx.ok, false);
  assert.equal(brokenDocx.code, 'JD_DOCX_INVALID');

  const binaryTxt = extractJdRawText({
    name: 'fake.txt',
    bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01])
  });
  assert.equal(binaryTxt.ok, false);
  assert.equal(binaryTxt.code, 'JD_ENCODING_INVALID');

  const unsupported = extractJdRawText({
    name: 'malware.exe',
    bytes: Buffer.from('MZ', 'utf8')
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'JD_UNSUPPORTED_FORMAT');
});

test('批量导入支持 dry-run 预览、skip/overwrite/rename 冲突策略、幂等落盘与工作区校验通过', async t => {
  const root = await createTempWorkspace(t, {
    rolesRows: [
      '| EXISTING-FE | 资深前端工程师 | 急岗 | 在招 | `01-jd/existing-fe.md` | `01-jd/_internal/existing-fe.md` | 2026-10-01 初始化 |'
    ]
  });
  await writeFile(path.join(root, '01-jd/existing-fe.md'), '# 资深前端工程师\n工作地点：北京\n薪资：25-35K\n', 'utf8');
  await writeFile(path.join(root, '01-jd/_internal/existing-fe.md'), '# 资深前端工程师 — 对内档案\n', 'utf8');

  const files = [
    {
      name: 'fe.md',
      bytes: Buffer.from('# 资深前端工程师\n工作地点：上海\n薪资：30-45K\n技能：React、TypeScript\n', 'utf8')
    },
    {
      name: 'ai.txt',
      bytes: Buffer.from('岗位名称：大模型算法工程师\n工作地点：北京\n薪资范围：40-70K\n学历要求：硕士及以上\n岗位职责：\n- 负责 LLM 微调与 PyTorch 分布式训练\n', 'utf8')
    },
    {
      name: 'bad.pdf',
      bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n%%EOF', 'latin1')
    }
  ];

  // 1. Dry-run preview with skip strategy
  const beforeContext = await readFile(path.join(root, 'CONTEXT.md'), 'utf8');
  const preview = await previewBatchJdImport({ workspace: root, files, conflictStrategy: 'skip' });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.summary.total, 3);
  assert.equal(preview.summary.create, 1);
  assert.equal(preview.summary.skip, 1);
  assert.equal(preview.summary.error, 1);
  assert.equal(await readFile(path.join(root, 'CONTEXT.md'), 'utf8'), beforeContext, 'dry-run must not mutate CONTEXT.md');

  // 2. Commit with skip strategy
  const firstCommit = await commitBatchJdImport({
    workspace: root,
    items: preview.items,
    conflictStrategy: 'skip',
    now: '2026-12-06T10:00:00.000Z'
  });
  assert.equal(firstCommit.summary.created, 1);
  assert.equal(firstCommit.summary.skipped, 1);
  assert.equal(firstCommit.summary.failed, 1);

  const tableAfterFirst = readRoleTable(await readFile(path.join(root, 'CONTEXT.md'), 'utf8'));
  assert.equal(tableAfterFirst.rows.length, 2);
  assert.ok(tableAfterFirst.rows.some(r => r.name === '大模型算法工程师' && r.status === '待梳理' && r.jdPath?.startsWith('01-jd/')));

  // 3. Idempotent re-import under skip strategy
  const secondPreview = await previewBatchJdImport({ workspace: root, files: files.slice(0, 2), conflictStrategy: 'skip' });
  const secondCommit = await commitBatchJdImport({ workspace: root, items: secondPreview.items, conflictStrategy: 'skip' });
  assert.equal(secondCommit.summary.created, 0);
  assert.equal(secondCommit.summary.skipped, 2);

  // 4. Overwrite strategy preserves existing role_id and internalPath
  const overwritePreview = await previewBatchJdImport({ workspace: root, files: [files[0]], conflictStrategy: 'overwrite' });
  const overwriteCommit = await commitBatchJdImport({
    workspace: root,
    items: overwritePreview.items,
    conflictStrategy: 'overwrite',
    now: '2026-12-06T11:00:00.000Z'
  });
  assert.equal(overwriteCommit.summary.updated, 1);
  const tableAfterOverwrite = readRoleTable(await readFile(path.join(root, 'CONTEXT.md'), 'utf8'));
  const feRow = tableAfterOverwrite.rows.find(r => r.name === '资深前端工程师');
  assert.equal(feRow.roleId, 'EXISTING-FE');
  assert.equal(feRow.internalPath, '01-jd/_internal/existing-fe.md');
  const feJd = await readFile(path.join(root, '01-jd/existing-fe.md'), 'utf8');
  assert.match(feJd, /上海/);

  // 5. Rename strategy creates a distinct non-colliding role
  const renamePreview = await previewBatchJdImport({ workspace: root, files: [files[0]], conflictStrategy: 'rename' });
  const renameCommit = await commitBatchJdImport({
    workspace: root,
    items: renamePreview.items,
    conflictStrategy: 'rename',
    now: '2026-12-06T12:00:00.000Z'
  });
  assert.equal(renameCommit.summary.renamed, 1);
  const tableAfterRename = readRoleTable(await readFile(path.join(root, 'CONTEXT.md'), 'utf8'));
  assert.ok(tableAfterRename.rows.some(r => r.name === '资深前端工程师 (2)'));

  // 6. Workspace validate must pass cleanly
  const validation = await validateWorkspace(root);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});

test('CLI 端到端批量读取文件夹建档，并通过 jd-catalog CLI 多维筛选与排序', async t => {
  const root = await createTempWorkspace(t, {
    ledgerRows: [
      '1,张三,资深 Go 研发工程师,某大厂,A,面试中,R1,,',
      '2,李四,资深 Go 研发工程师,某独角兽,B,待初筛,R1,,'
    ]
  });
  const baseTmp = await realpath(tmpdir());
  const dropDir = await mkdtemp(path.join(baseTmp, 'jd-drop-folder-'));
  t.after(() => rm(dropDir, { recursive: true, force: true }));
  await mkdir(path.join(dropDir, 'sub'), { recursive: true });

  await writeFile(
    path.join(dropDir, 'go-backend.md'),
    '# 资深 Go 研发工程师\n工作地点：北京\n薪资范围：35-55K\n学历：本科及以上\n技能：Go、Kubernetes、Redis\n',
    'utf8'
  );
  await writeFile(
    path.join(dropDir, 'sub', 'ta.docx'),
    buildDocx('<w:p><w:r><w:t>技术美术 TA</w:t></w:r></w:p><w:p><w:r><w:t>工作地点：深圳</w:t></w:r></w:p><w:p><w:r><w:t>薪资：20-32K</w:t></w:r></w:p><w:p><w:r><w:t>技能：Unreal、Shader</w:t></w:r></w:p>')
  );

  const previewOut = await execute(process.execPath, [
    jdImportScript, 'preview', '--workspace', root, '--dir', dropDir, '--recursive', '--status', '在招'
  ]);
  const previewJson = JSON.parse(previewOut.stdout);
  assert.equal(previewJson.summary.create, 2);

  const importOut = await execute(process.execPath, [
    jdImportScript, 'import', '--workspace', root, '--dir', dropDir, '--recursive', '--status', '在招'
  ]);
  const importJson = JSON.parse(importOut.stdout);
  assert.equal(importJson.summary.created, 2);

  const catalogOut = await execute(process.execPath, [
    jdCatalogScript, 'list', '--workspace', root, '--city', '北京', '--skill', 'Go', '--salary-min', '30', '--sort', 'candidates_desc'
  ]);
  const catalogJson = JSON.parse(catalogOut.stdout);
  assert.equal(catalogJson.totalMatched, 1);
  assert.equal(catalogJson.roles[0].name, '资深 Go 研发工程师');
  assert.equal(catalogJson.roles[0].candidateCount, 2);
  assert.equal(catalogJson.roles[0].interviewCount, 1);

  const showOut = await execute(process.execPath, [
    jdCatalogScript, 'show', '--workspace', root, '--role', '资深 Go 研发工程师'
  ]);
  const showJson = JSON.parse(showOut.stdout);
  assert.equal(showJson.jdStatus, 'ok');
  assert.match(showJson.jdText, /Kubernetes/);

  // In-process catalog & multi-dimensional filter checks
  const fullCatalog = await readRoleCatalog(root);
  assert.equal(fullCatalog.roles.length, 2);
  const salarySorted = filterRoleCatalog(fullCatalog.roles, { sort: 'salary_desc' });
  assert.equal(salarySorted[0].name, '资深 Go 研发工程师');
  assert.equal(salarySorted[1].name, '技术美术 TA');
});

test('HTTP 接口安全边界：CSRF/Origin/WorkspaceKey 保护、批量导入与 JD 详情防符号链接逃逸', async t => {
  const root = await createTempWorkspace(t);
  const baseTmp = await realpath(tmpdir());
  const outsideDir = await mkdtemp(path.join(baseTmp, 'jd-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const secretFile = path.join(outsideDir, 'secret.md');
  await writeFile(secretFile, '# TOP SECRET', 'utf8');

  const server = await createBoardServer({ workspace: root });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  const session = JSON.parse((await httpRequest(port, '/api/session')).body);
  const authHeaders = {
    'Content-Type': 'application/json',
    Origin: origin,
    'X-CSRF-Token': session.csrfToken
  };

  // Reject missing CSRF / cross-origin / bad content-type
  assert.equal((await httpRequest(port, '/api/roles/batch-import/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ files: [] })
  })).status, 403);
  assert.equal((await httpRequest(port, '/api/roles/batch-import/preview', {
    method: 'POST',
    headers: { ...authHeaders, Origin: 'https://evil.example' },
    body: JSON.stringify({ files: [] })
  })).status, 403);
  assert.equal((await httpRequest(port, '/api/roles/batch-import/preview', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/plain' },
    body: 'bad'
  })).status, 415);

  // Valid preview + commit via HTTP
  const mdBytes = Buffer.from('# 产品经理（AI 工具）\n工作地点：广州\n薪资：25-38K\n技能：B端产品、LLM\n', 'utf8');
  const previewRes = await httpRequest(port, '/api/roles/batch-import/preview', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      files: [{ name: 'pm.md', contentBase64: mdBytes.toString('base64') }],
      conflictStrategy: 'skip',
      defaultStatus: '在招',
      defaultPriority: '急岗'
    })
  });
  assert.equal(previewRes.status, 200);
  const previewBody = JSON.parse(previewRes.body);
  assert.equal(previewBody.summary.create, 1);

  const commitRes = await httpRequest(port, '/api/roles/batch-import/commit', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      items: previewBody.items,
      conflictStrategy: 'skip',
      reason: 'HTTP 集成测试导入'
    })
  });
  assert.equal(commitRes.status, 200);
  const commitBody = JSON.parse(commitRes.body);
  assert.equal(commitBody.summary.created, 1);

  // Verify catalog & JD detail endpoints immediately reflect imported role
  const catalogRes = await httpRequest(port, '/api/roles/catalog');
  assert.equal(catalogRes.status, 200);
  const catalogBody = JSON.parse(catalogRes.body);
  assert.equal(catalogBody.roles.length, 1);
  assert.equal(catalogBody.roles[0].city, '广州');
  assert.equal(catalogBody.roles[0].salaryMinK, 25);

  const jdRes = await httpRequest(port, `/api/roles/jd?role=${encodeURIComponent('产品经理（AI 工具）')}`);
  assert.equal(jdRes.status, 200);
  const jdBody = JSON.parse(jdRes.body);
  assert.equal(jdBody.jdStatus, 'ok');
  assert.match(jdBody.jdText, /广州/);

  // Symlink escape guard on JD detail reading
  const linked = await tryLinkFile(t, secretFile, path.join(root, '01-jd', 'escape.md'));
  if (linked) {
    const ctx = await readFile(path.join(root, 'CONTEXT.md'), 'utf8');
    await writeFile(
      path.join(root, 'CONTEXT.md'),
      ctx.replace(
        '\n## 五、术语表',
        '\n| ESC-01 | 越界测试岗 | 常规 | 待梳理 | `01-jd/escape.md` | — | — |\n\n## 五、术语表'
      ),
      'utf8'
    );
    await assert.rejects(
      () => readRoleJdDetail(root, 'ESC-01'),
      err => err.code === 'UNSAFE_WORKSPACE_PATH'
    );
  }
});
