import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

/**
 * 零外部依赖解析 DOCX (ZIP -> word/document.xml)
 */
function extractDocxText(buffer) {
  // 查找 ZIP End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('无效的 DOCX 压缩包结构');

  const cdEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  let pos = cdOffset;
  for (let i = 0; i < cdEntries; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const compressionMethod = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const fileNameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    const fileName = buffer.subarray(pos + 46, pos + 46 + fileNameLen).toString('utf8');

    if (fileName === 'word/document.xml') {
      const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
      const xmlBuf = compressionMethod === 0 ? compressed : inflateRawSync(compressed);
      const xml = xmlBuf.toString('utf8');
      return xml
        .replace(/<\/w:p>/g, '\n')
        .replace(/<w:tab\/>/g, '\t')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }
    pos += 46 + fileNameLen + extraLen + commentLen;
  }
  throw new Error('DOCX 文件中未找到 word/document.xml');
}

/**
 * 轻量 PDF 文本层提取（无需外部依赖；若为纯扫描图片 PDF 则返回空字符串并给出提示）
 */
function extractPdfTextFallback(buffer) {
  const latin = buffer.toString('latin1');
  const pieces = [];
  // 提取未压缩文本流中的括号字符串 (...) Tj / TJ
  const regex = /\(([^()\\]{2,200})\)\s*Tj/g;
  let m;
  while ((m = regex.exec(latin)) !== null) {
    const cleaned = m[1].replace(/[^\x20-\x7E\u4e00-\u9fa5]/g, ' ').trim();
    if (cleaned.length >= 2) pieces.push(cleaned);
    if (pieces.length > 1500) break;
  }
  return pieces.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * 从文件名猜测候选人姓名（兼容常见猎头/BOSS命名，如「【前端_深圳】张三_5年.pdf」「李四-产品经理.docx」）
 */
export function guessCandidateNameFromFilename(fileName) {
  const base = path.basename(fileName || '', path.extname(fileName || ''));
  const stripped = base
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/简历|个人简历|应聘|求职|BOSS直聘|猎聘|最新/g, ' ')
    .trim();

  const tokens = stripped.split(/[-_\s+]+/).map(s => s.trim()).filter(Boolean);
  for (const tok of tokens) {
    // 常见中文 2-4 字姓名
    if (/^[\u4e00-\u9fa5]{2,4}$/.test(tok)) return tok;
  }
  return tokens[0] || base || '未命名候选人';
}

export function extractBasicFieldsFromText(text) {
  const content = String(text || '');
  const result = { age: null, degree: '', years: null, city: '', currentTitle: '' };

  const ageMatch = content.match(/(?:年龄[：:\s]*)?(\d{2})\s*岁/);
  if (ageMatch) {
    const n = Number(ageMatch[1]);
    if (n >= 18 && n <= 65) result.age = n;
  }

  const yearsMatch = content.match(/(\d{1,2})\s*年(?:以上)?(?:工作经验|经验|相关经验)/);
  if (yearsMatch) {
    const n = Number(yearsMatch[1]);
    if (n >= 0 && n <= 45) result.years = n;
  }

  const degreeMatch = content.match(/(统招本科|全日制本科|博士|硕士|研究生|本科|大专|专科)/);
  if (degreeMatch) result.degree = degreeMatch[1];

  return result;
}

export async function parseResumeBuffer(fileName, buffer) {
  const ext = path.extname(fileName || '').toLowerCase();
  const guessedName = guessCandidateNameFromFilename(fileName);
  let text = '';
  let parseWarning = '';

  if (ext === '.txt' || ext === '.md') {
    text = buffer.toString('utf8').trim();
  } else if (ext === '.docx') {
    text = extractDocxText(buffer);
  } else if (ext === '.pdf') {
    text = extractPdfTextFallback(buffer);
    if (text.length < 40) {
      parseWarning = '该 PDF 为加密/压缩字体或扫描件，内置解析提取正文较少，建议另存为 DOCX/TXT 或人工打开原件复核';
    }
  } else if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    parseWarning = '图片格式简历已归档，请人工打开原图查看或转为文本/DOCX 后重新评估';
  } else {
    throw new Error(`暂不支持的文件格式：${ext || '未知'}（支持 .pdf / .docx / .txt / .md / .png / .jpg）`);
  }

  const basic = extractBasicFieldsFromText(text);
  return {
    name: guessedName,
    rawText: text,
    parseWarning,
    ...basic
  };
}
