import { inflateRawSync, inflateSync } from 'node:zlib';
import path from 'node:path';
import { KNOWN_ROLE_STATUSES, ROLE_ID_PATTERN, ROLE_PRIORITIES } from '../model.mjs';
import { decodeTextWithMeta } from './workspace-io.mjs';

export const SUPPORTED_JD_EXTENSIONS = Object.freeze(['.docx', '.pdf', '.md', '.txt']);
export const MAX_JD_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES = 10 * 1024 * 1024;

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const KNOWN_CITIES = [
  '北京', '上海', '深圳', '广州', '杭州', '成都', '南京', '苏州', '武汉', '西安',
  '重庆', '天津', '厦门', '青岛', '合肥', '长沙', '郑州', '宁波', '无锡', '佛山',
  '东莞', '珠海', '大连', '沈阳', '济南', '福州', '昆明', '香港', '澳门', '台北',
  '新加坡', '东京', '硅谷', '旧金山', '西雅图', '伦敦', '远程', 'Remote', 'Hybrid', '混合办公'
];

const SKILL_DICTIONARY = [
  ['TypeScript', /\btypescript\b|\bts\b/i],
  ['JavaScript', /\bjavascript\b|\bjs\b/i],
  ['Node.js', /\bnode(?:\.js|js)?\b/i],
  ['Python', /\bpython\b/i],
  ['Go', /\bgolang\b|\bgo\s*语言\b|(?:^|[\s/、,，(（])go(?:$|[\s/、,，)）])/i],
  ['Rust', /\brust\b/i],
  ['Java', /\bjava\b(?!script)/i],
  ['C++', /(?:^|[\s/、,，(（])c\+\+(?:$|[\s/、,，)）])/i],
  ['C#', /(?:^|[\s/、,，(（])c#(?:$|[\s/、,，)）])/i],
  ['React', /\breact(?:\.js|js| native)?\b/i],
  ['Vue', /\bvue(?:\.js|js|3)?\b/i],
  ['Next.js', /\bnext(?:\.js|js)\b/i],
  ['Kubernetes', /\bkubernetes\b|\bk8s\b/i],
  ['Docker', /\bdocker\b/i],
  ['Linux', /\blinux\b/i],
  ['SQL', /\bsql\b|\bmysql\b|\bpostgresql\b|\bpostgres\b/i],
  ['Redis', /\bredis\b/i],
  ['Kafka', /\bkafka\b/i],
  ['LLM', /\bllm\b|大语言模型|大模型/i],
  ['Agent', /\bagent\b|智能体/i],
  ['RAG', /\brag\b/i],
  ['PyTorch', /\bpytorch\b/i],
  ['TensorFlow', /\btensorflow\b/i],
  ['CUDA', /\bcuda\b/i],
  ['Transformer', /\btransformer\b/i],
  ['Unreal', /\bunreal\b|\bue[45]\b|虚幻引擎/i],
  ['Unity', /\bunity(?:3d)?\b/i],
  ['Shader', /\bshader\b|\bhlsl\b|\bglsl\b/i],
  ['图形学', /图形学|\bopengl\b|\bvulkan\b|\bdirectx\b|\bwebgl\b|\bwebgpu\b/i],
  ['TA', /技术美术|\bta\b/i],
  ['FPGA', /\bfpga\b/i],
  ['Verilog', /\b(?:system)?verilog\b/i],
  ['ASIC', /\basic\b/i],
  ['嵌入式', /嵌入式|\barm\b|\brtos\b|\bfirmware\b/i],
  ['音视频', /音视频|\bwebrtc\b|\bffmpeg\b/i],
  ['自动驾驶', /自动驾驶|智驾|感知算法|规控/i],
  ['机器人', /机器人|\bros2?\b|具身智能/i],
  ['Figma', /\bfigma\b/i],
  ['AIGC', /\baigc\b|文生图|文生视频|多模态/i],
  ['数据分析', /数据分析|\bbi\b|\btableau\b|埋点/i],
  ['增长', /用户增长|增长黑客|拉新|留存|转化率/i],
  ['商业化', /商业化|变现|广告投放|roi/i],
  ['B端产品', /b\s*端|saas|企业服务|crm|erp/i],
  ['C端产品', /c\s*端|消费级|社区产品/i],
  ['架构设计', /分布式|高并发|微服务|系统架构|架构设计/i],
  ['自动化测试', /自动化测试|\bplaywright\b|\bselenium\b|性能测试|压测/i],
  ['DevOps', /\bdevops\b|\bci\/cd\b|\bterraform\b|\baws\b|\baliyun\b/i]
];

const PRIORITY_ALIASES = new Map([
  ['最高', '最高'],
  ['p0', '最高'],
  ['紧急', '急岗'],
  ['急岗', '急岗'],
  ['高', '急岗'],
  ['p1', '急岗'],
  ['常规', '常规'],
  ['中', '常规'],
  ['普通', '常规'],
  ['p2', '常规'],
  ['低', '低'],
  ['p3', '低'],
  ['停', '停']
]);

function parseFailure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    }
    return '';
  });
}

function findZipEocd(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIG) {
      const commentLength = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength <= buf.length) {
        return offset;
      }
    }
  }
  return -1;
}

function readZipEntries(buf) {
  const eocdOffset = findZipEocd(buf);
  if (eocdOffset < 0) {
    throw Object.assign(new Error('DOCX 文件结构损坏（未找到 ZIP 目录尾）'), { code: 'JD_DOCX_INVALID' });
  }
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  if (centralDirOffset + centralDirSize > buf.length) {
    throw Object.assign(new Error('DOCX 文件 ZIP 目录越界或已损坏'), { code: 'JD_DOCX_INVALID' });
  }

  const entries = new Map();
  let cursor = centralDirOffset;
  for (let i = 0; i < entryCount && cursor + 46 <= centralDirOffset + centralDirSize; i++) {
    if (buf.readUInt32LE(cursor) !== ZIP_CEN_SIG) break;
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) break;
    const entryName = buf.subarray(nameStart, nameEnd).toString('utf8');
    entries.set(entryName, {
      name: entryName,
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });
    cursor = nameEnd + extraLen + commentLen;
  }
  return entries;
}

function extractZipEntry(buf, entry) {
  if ((entry.flags & 0x01) !== 0) {
    throw Object.assign(new Error('DOCX 压缩包已加密，请解密后再导入'), { code: 'JD_DOCX_ENCRYPTED' });
  }
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
    throw Object.assign(new Error('DOCX 正文体积超过 10MB 安全上限'), { code: 'JD_FILE_TOO_LARGE' });
  }
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== ZIP_LOCAL_SIG) {
    throw Object.assign(new Error('DOCX 内部条目损坏'), { code: 'JD_DOCX_INVALID' });
  }
  const localNameLen = buf.readUInt16LE(offset + 26);
  const localExtraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw Object.assign(new Error('DOCX 内部条目截断'), { code: 'JD_DOCX_INVALID' });
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    const out = inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    return out;
  }
  throw Object.assign(new Error(`DOCX 使用了不支持的压缩算法（method=${entry.method}）`), { code: 'JD_DOCX_INVALID' });
}

function docxXmlToText(xml) {
  const withoutDeleted = xml.replace(/<w:del\b[\s\S]*?<\/w:del>/g, '');
  const lines = [];

  const extractParagraphText = paragraphXml => {
    const withMarkers = paragraphXml
      .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
      .replace(/<w:tab\b[^>]*\/>/g, '\t');
    const parts = [];
    for (const match of withMarkers.matchAll(/<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|\n|\t/g)) {
      if (match[0] === '\n' || match[0] === '\t') {
        parts.push(match[0]);
      } else {
        parts.push(decodeXmlEntities(match[1]));
      }
    }
    return parts.join('').replace(/[ \t]+/g, ' ').trim();
  };

  // Walk tables and top-level paragraphs in document order by tokenizing <w:tbl>...</w:tbl> and <w:p>...</w:p>
  let cursor = 0;
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(withoutDeleted);
  const body = bodyMatch ? bodyMatch[1] : withoutDeleted;
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  for (const match of body.matchAll(blockRe)) {
    cursor = match.index + match[0].length;
    const block = match[0];
    if (block.startsWith('<w:tbl')) {
      for (const rowMatch of block.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cellTexts = [];
        for (const cellMatch of rowMatch[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          const paras = [];
          for (const pMatch of cellMatch[1].matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
            const pText = extractParagraphText(pMatch[0]);
            if (pText) paras.push(pText);
          }
          cellTexts.push(paras.join(' / ').trim());
        }
        const nonEmpty = cellTexts.filter(Boolean);
        if (nonEmpty.length === 2) {
          lines.push(`${nonEmpty[0]}：${nonEmpty[1]}`);
        } else if (nonEmpty.length > 0) {
          lines.push(nonEmpty.join(' | '));
        }
      }
    } else {
      const pText = extractParagraphText(block);
      if (pText) lines.push(pText);
    }
  }
  void cursor;
  return lines.join('\n');
}

/**
 * Extracts text from a `.docx` buffer using native Node zlib.
 * @param {Buffer | Uint8Array} input
 */
export function extractTextFromDocx(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8) {
    return parseFailure('JD_DOCX_INVALID', 'DOCX 文件为空或内容不完整');
  }
  if (buf.subarray(0, 8).equals(OLE2_MAGIC)) {
    return parseFailure('JD_DOCX_ENCRYPTED', '检测到加密的 Office 文档或旧版 .doc 二进制格式，请解除密码或另存为未加密 .docx/.md 后导入');
  }
  if (buf.readUInt32LE(0) !== ZIP_LOCAL_SIG) {
    return parseFailure('JD_DOCX_INVALID', '文件不是有效的 DOCX（ZIP）格式');
  }
  try {
    const entries = readZipEntries(buf);
    if (entries.has('EncryptionInfo') || entries.has('EncryptedPackage')) {
      return parseFailure('JD_DOCX_ENCRYPTED', 'DOCX 文档已加密，请解密后重新导入');
    }
    const docEntry = entries.get('word/document.xml');
    if (!docEntry) {
      return parseFailure('JD_DOCX_INVALID', 'DOCX 缺少正文 word/document.xml，请确认文件完整');
    }
    const xmlBytes = extractZipEntry(buf, docEntry);
    const xml = decodeTextWithMeta(xmlBytes, { label: 'DOCX 正文', code: 'JD_DOCX_INVALID' }).text;
    const text = docxXmlToText(xml).trim();
    if (!text) {
      return parseFailure('JD_DOCX_EMPTY', 'DOCX 文档未包含可提取文本（可能全为图片）');
    }
    return { ok: true, text, warnings: [] };
  } catch (error) {
    return parseFailure(error.code ?? 'JD_DOCX_INVALID', error.message ?? 'DOCX 解析失败');
  }
}

function decodePdfUtf16Be(hexOrBytes) {
  const bytes = typeof hexOrBytes === 'string'
    ? Buffer.from(hexOrBytes.length % 2 === 0 ? hexOrBytes : `${hexOrBytes}0`, 'hex')
    : Buffer.from(hexOrBytes);
  let start = 0;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) start = 2;
  let out = '';
  for (let i = start; i + 1 < bytes.length; i += 2) {
    const codeUnit = (bytes[i] << 8) | bytes[i + 1];
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && i + 3 < bytes.length) {
      const low = (bytes[i + 2] << 8) | bytes[i + 3];
      if (low >= 0xdc00 && low <= 0xdfff) {
        out += String.fromCodePoint(((codeUnit - 0xd800) << 10) + (low - 0xdc00) + 0x10000);
        i += 2;
        continue;
      }
    }
    if (codeUnit !== 0) out += String.fromCharCode(codeUnit);
  }
  return out;
}

function parseToUnicodeCMap(cmapText, cmap) {
  for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const src = m[1].toUpperCase();
      const dst = m[2].length >= 4 ? decodePdfUtf16Be(m[2]) : String.fromCharCode(Number.parseInt(m[2], 16));
      if (dst) cmap.set(src, dst);
    }
  }
  for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const line of block[1].split(/\r?\n/)) {
      const arrMatch = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/.exec(line);
      if (arrMatch) {
        const start = Number.parseInt(arrMatch[1], 16);
        const width = arrMatch[1].length;
        const targets = [...arrMatch[3].matchAll(/<([0-9a-fA-F]+)>/g)].map(item => item[1]);
        for (let i = 0; i < targets.length && i < 2048; i++) {
          const key = (start + i).toString(16).toUpperCase().padStart(width, '0');
          const dst = targets[i].length >= 4 ? decodePdfUtf16Be(targets[i]) : String.fromCharCode(Number.parseInt(targets[i], 16));
          if (dst) cmap.set(key, dst);
        }
        continue;
      }
      const rangeMatch = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
      if (rangeMatch) {
        const start = Number.parseInt(rangeMatch[1], 16);
        const end = Number.parseInt(rangeMatch[2], 16);
        const width = rangeMatch[1].length;
        const base = Number.parseInt(rangeMatch[3], 16);
        const span = Math.min(end - start, 2048);
        for (let i = 0; i <= span; i++) {
          const key = (start + i).toString(16).toUpperCase().padStart(width, '0');
          const codePoint = base + i;
          if (codePoint > 0 && codePoint <= 0x10ffff) {
            cmap.set(key, String.fromCodePoint(codePoint));
          }
        }
      }
    }
  }
}

function decodePdfLiteralString(rawBytes) {
  const bytes = [];
  for (let i = 0; i < rawBytes.length; i++) {
    const ch = rawBytes[i];
    if (ch === 0x5c && i + 1 < rawBytes.length) {
      const next = rawBytes[++i];
      if (next === 0x6e) bytes.push(0x0a);
      else if (next === 0x72) bytes.push(0x0d);
      else if (next === 0x74) bytes.push(0x09);
      else if (next === 0x62) bytes.push(0x08);
      else if (next === 0x66) bytes.push(0x0c);
      else if (next === 0x28 || next === 0x29 || next === 0x5c) bytes.push(next);
      else if (next === 0x0d) {
        if (rawBytes[i + 1] === 0x0a) i++;
      } else if (next === 0x0a) {
        // line continuation
      } else if (next >= 0x30 && next <= 0x37) {
        let oct = String.fromCharCode(next);
        for (let k = 0; k < 2 && i + 1 < rawBytes.length; k++) {
          const d = rawBytes[i + 1];
          if (d >= 0x30 && d <= 0x37) {
            oct += String.fromCharCode(d);
            i++;
          } else break;
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(next);
      }
    } else {
      bytes.push(ch);
    }
  }
  const out = Buffer.from(bytes);
  if (out.length >= 2 && out[0] === 0xfe && out[1] === 0xff) {
    return decodePdfUtf16Be(out);
  }
  try {
    return decodeTextWithMeta(out).text;
  } catch {
    return out.toString('latin1');
  }
}

function decodePdfHexString(hexRaw, cmap) {
  const clean = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';
  if (clean.startsWith('FEFF')) {
    return decodePdfUtf16Be(clean);
  }
  if (cmap.size > 0) {
    let mapped = '';
    let matchedCount = 0;
    let totalTokens = 0;
    const step = clean.length % 4 === 0 ? 4 : 2;
    for (let i = 0; i + step <= clean.length; i += step) {
      totalTokens++;
      const token = clean.slice(i, i + step);
      if (cmap.has(token)) {
        mapped += cmap.get(token);
        matchedCount++;
      } else if (step === 4 && cmap.has(token.slice(0, 2)) && cmap.has(token.slice(2, 4))) {
        mapped += cmap.get(token.slice(0, 2)) + cmap.get(token.slice(2, 4));
        matchedCount++;
      } else {
        const val = Number.parseInt(token, 16);
        if (val >= 0x20 && val <= 0x7e) mapped += String.fromCharCode(val);
      }
    }
    if (totalTokens > 0 && matchedCount > 0) return mapped;
  }
  if (clean.length >= 4 && clean.length % 4 === 0) {
    const utf16Candidate = decodePdfUtf16Be(clean);
    if (/[\u4e00-\u9fff]/.test(utf16Candidate)) return utf16Candidate;
  }
  const raw = Buffer.from(clean.length % 2 === 0 ? clean : `${clean}0`, 'hex');
  try {
    return decodeTextWithMeta(raw).text;
  } catch {
    return raw.toString('latin1');
  }
}

function extractTextFromPdfContentStream(contentBytes, cmap) {
  const lines = [];
  let currentLine = '';
  const flushLine = () => {
    const trimmed = currentLine.replace(/[ \t]+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    currentLine = '';
  };

  let inText = false;
  const tokens = [];
  let i = 0;
  const len = contentBytes.length;

  const isWs = b => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c || b === 0x00;
  const isDelim = b => isWs(b) || b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e || b === 0x5b || b === 0x5d || b === 0x2f || b === 0x25;

  while (i < len) {
    const b = contentBytes[i];
    if (isWs(b)) { i++; continue; }
    if (b === 0x25) {
      while (i < len && contentBytes[i] !== 0x0a && contentBytes[i] !== 0x0d) i++;
      continue;
    }
    if (b === 0x28) {
      // literal string
      i++;
      const start = i;
      let depth = 1;
      while (i < len && depth > 0) {
        if (contentBytes[i] === 0x5c) { i += 2; continue; }
        if (contentBytes[i] === 0x28) depth++;
        else if (contentBytes[i] === 0x29) depth--;
        if (depth > 0) i++;
      }
      const strBytes = contentBytes.subarray(start, i);
      if (i < len && contentBytes[i] === 0x29) i++;
      tokens.push({ type: 'str', value: decodePdfLiteralString(strBytes) });
      continue;
    }
    if (b === 0x3c) {
      if (i + 1 < len && contentBytes[i + 1] === 0x3c) {
        i += 2;
        tokens.push({ type: 'dict_start' });
        continue;
      }
      i++;
      const start = i;
      while (i < len && contentBytes[i] !== 0x3e) i++;
      const hex = contentBytes.subarray(start, i).toString('latin1');
      if (i < len && contentBytes[i] === 0x3e) i++;
      tokens.push({ type: 'hex', value: hex });
      continue;
    }
    if (b === 0x3e && i + 1 < len && contentBytes[i + 1] === 0x3e) {
      i += 2;
      tokens.push({ type: 'dict_end' });
      continue;
    }
    if (b === 0x5b) {
      i++;
      tokens.push({ type: 'arr_start' });
      continue;
    }
    if (b === 0x5d) {
      i++;
      tokens.push({ type: 'arr_end' });
      continue;
    }
    if (b === 0x2f) {
      i++;
      const start = i;
      while (i < len && !isDelim(contentBytes[i])) i++;
      tokens.push({ type: 'name', value: contentBytes.subarray(start, i).toString('latin1') });
      continue;
    }
    const start = i;
    while (i < len && !isDelim(contentBytes[i])) i++;
    const word = contentBytes.subarray(start, i).toString('latin1');
    if (word === 'BT') {
      inText = true;
      tokens.length = 0;
    } else if (word === 'ET') {
      flushLine();
      inText = false;
      tokens.length = 0;
    } else if (inText) {
      if (word === 'Tj' || word === "'" || word === '"') {
        if (word === "'" || word === '"') flushLine();
        const prev = tokens.at(-1);
        if (prev?.type === 'str') currentLine += prev.value;
        else if (prev?.type === 'hex') currentLine += decodePdfHexString(prev.value, cmap);
        tokens.length = 0;
      } else if (word === 'TJ') {
        let startIdx = -1;
        for (let k = tokens.length - 1; k >= 0; k--) {
          if (tokens[k].type === 'arr_start') { startIdx = k; break; }
        }
        if (startIdx >= 0) {
          for (let k = startIdx + 1; k < tokens.length; k++) {
            const tok = tokens[k];
            if (tok.type === 'str') currentLine += tok.value;
            else if (tok.type === 'hex') currentLine += decodePdfHexString(tok.value, cmap);
            else if (tok.type === 'num' && tok.value < -180 && currentLine && !currentLine.endsWith(' ')) {
              currentLine += ' ';
            }
          }
        }
        tokens.length = 0;
      } else if (word === 'T*') {
        flushLine();
        tokens.length = 0;
      } else if (word === 'Td' || word === 'TD') {
        const ty = tokens.at(-1);
        if (ty?.type === 'num' && Math.abs(ty.value) > 0.5) flushLine();
        tokens.length = 0;
      } else if (word === 'Tm') {
        if (currentLine.trim()) flushLine();
        tokens.length = 0;
      } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
        tokens.push({ type: 'num', value: Number(word) });
      } else {
        tokens.length = 0;
      }
    }
  }
  flushLine();
  return lines.join('\n');
}

function inflatePdfStream(raw) {
  try {
    return inflateSync(raw, { maxOutputLength: MAX_PDF_STREAM_BYTES });
  } catch {
    try {
      return inflateRawSync(raw, { maxOutputLength: MAX_PDF_STREAM_BYTES });
    } catch {
      return null;
    }
  }
}

/**
 * Extracts text from a `.pdf` buffer using pure Node.js (zero external binaries).
 * Detects encrypted and scanned/image-only PDFs with clear diagnostics.
 * @param {Buffer | Uint8Array} input
 */
export function extractTextFromPdf(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const headerSlice = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  if (!headerSlice.includes('%PDF-')) {
    return parseFailure('JD_PDF_INVALID', '文件头不是有效的 PDF（缺少 %PDF- 标识）');
  }
  const latin1 = buf.toString('latin1');
  if (/\/Encrypt\b/.test(latin1)) {
    return parseFailure('JD_PDF_ENCRYPTED', 'PDF 已加密或受权限保护，无法提取文本；请解密或转存为未加密 PDF/DOCX/MD 后导入');
  }

  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  const decodedStreams = [];
  const cmap = new Map();
  let imageObjectCount = 0;

  for (const match of latin1.matchAll(streamRegex)) {
    const dict = match[1];
    if (/\/Subtype\s*\/Image\b/.test(dict)) {
      imageObjectCount++;
      continue;
    }
    const streamStart = match.index + match[0].length;
    const endIdx = latin1.indexOf('endstream', streamStart);
    if (endIdx < 0) continue;
    let streamEnd = endIdx;
    while (streamEnd > streamStart && (buf[streamEnd - 1] === 0x0a || buf[streamEnd - 1] === 0x0d)) {
      streamEnd--;
    }
    const rawStream = buf.subarray(streamStart, streamEnd);
    let content = rawStream;
    if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(dict)) {
      const inflated = inflatePdfStream(rawStream);
      if (!inflated) continue;
      content = inflated;
    } else if (/\/Filter\s*\//.test(dict)) {
      continue;
    }

    const preview = content.subarray(0, Math.min(content.length, 4096)).toString('latin1');
    if (preview.includes('beginbfchar') || preview.includes('beginbfrange') || preview.includes('begincmap')) {
      parseToUnicodeCMap(content.toString('latin1'), cmap);
    } else if (preview.includes('BT') || preview.includes('Tj') || preview.includes('TJ')) {
      decodedStreams.push(content);
    }
  }

  const extractedParts = [];
  for (const stream of decodedStreams) {
    const text = extractTextFromPdfContentStream(stream, cmap).trim();
    if (text) extractedParts.push(text);
  }

  const joined = extractedParts.join('\n').trim();
  const readableChars = joined.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (readableChars.length < 8) {
    if (imageObjectCount > 0) {
      return parseFailure(
        'JD_PDF_SCANNED',
        '疑似扫描件或纯图片 PDF（未提取到有效文字）；请先 OCR 识别或另存为可复制文本/DOCX/Markdown 后导入'
      );
    }
    return parseFailure('JD_PDF_EMPTY', 'PDF 未包含可提取的正文文字（可能是特殊字体编码或空白文档）');
  }

  const warnings = [];
  if (imageObjectCount > 0 && readableChars.length < 40) {
    warnings.push('PDF 提取文字较少且包含图片，可能存在部分内容未识别，请在预览中核对补全');
  }
  return { ok: true, text: joined, warnings };
}

/**
 * Extracts text from a `.md` or `.txt` buffer.
 * @param {Buffer | Uint8Array} input
 * @param {string} label
 */
export function extractTextFromPlain(input, label = '文本文件') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length === 0) {
    return parseFailure('JD_TEXT_EMPTY', `${label}内容为空`);
  }
  // Reject obvious binary files (NUL bytes without UTF-16 BOM)
  const hasUtf16Bom = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff);
  if (!hasUtf16Bom && buf.includes(0x00)) {
    return parseFailure('JD_ENCODING_INVALID', `${label}包含二进制字节，无法作为纯文本/Markdown 解析`);
  }
  try {
    const decoded = decodeTextWithMeta(buf, { label, code: 'JD_ENCODING_INVALID' });
    const text = decoded.text.trim();
    if (!text) return parseFailure('JD_TEXT_EMPTY', `${label}内容为空`);
    return { ok: true, text, warnings: [] };
  } catch (error) {
    return parseFailure(error.code ?? 'JD_ENCODING_INVALID', error.message ?? `${label}解码失败`);
  }
}

/**
 * Dispatches raw bytes to the proper extractor by file extension.
 * @param {{ name: string, bytes: Buffer | Uint8Array }} file
 */
export function extractJdRawText(file) {
  const name = String(file?.name ?? '').trim();
  const ext = path.extname(name).toLowerCase();
  const buf = Buffer.isBuffer(file?.bytes) ? file.bytes : Buffer.from(file?.bytes ?? []);
  if (!SUPPORTED_JD_EXTENSIONS.includes(ext)) {
    return parseFailure('JD_UNSUPPORTED_FORMAT', `不支持的文件格式「${ext || '无后缀'}」，仅支持 .docx、.pdf、.md、.txt`);
  }
  if (buf.length > MAX_JD_FILE_BYTES) {
    return parseFailure('JD_FILE_TOO_LARGE', `文件大小超过 ${(MAX_JD_FILE_BYTES / (1024 * 1024)).toFixed(0)}MB 上限`);
  }
  if (ext === '.docx') return extractTextFromDocx(buf);
  if (ext === '.pdf') return extractTextFromPdf(buf);
  return extractTextFromPlain(buf, name || 'JD 文件');
}

function cleanSingleLine(value, max = 120) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f\u0085\p{Zl}\p{Zp}]/gu, ' ')
    .replaceAll('|', '｜')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function cleanTitleFromFilename(filename) {
  const base = path.basename(String(filename ?? ''), path.extname(String(filename ?? '')));
  const cleaned = base
    .replace(/^(?:\d{4}[-_.]?\d{2}[-_.]?\d{2}[-_\s]*)/, '')
    .replace(/(?:[-_\s]*(?:jd|岗位描述|职位描述|招聘需求|对外|v\d+(?:\.\d+)?|\d{6,8}))+$/gi, '')
    .replace(/[_]+/g, ' ')
    .trim();
  return cleanSingleLine(cleaned || base || '未命名岗位', 120);
}

function parseTableKeyValues(lines) {
  const map = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.replace(/[*`]/g, '').trim());
    if (cells.length >= 2 && cells.every(c => !/^:?-{3,}:?$/.test(c))) {
      // Handle 2-column KV table (| 维度 | 内容 |)
      if (cells.length === 2 && cells[0] && cells[1]) {
        map.set(cells[0], cells[1]);
      }
      // Handle horizontal header + value table (| 汇报对象 | 工作地点 | 薪资 | \n |---|---|---| \n | CTO | 北京 | 30-50K |)
      if (i + 2 < lines.length && lines[i + 1].trim().startsWith('|')) {
        const sep = lines[i + 1].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        if (sep.length === cells.length && sep.every(c => /^:?-{3,}:?$/.test(c)) && lines[i + 2].trim().startsWith('|')) {
          const vals = lines[i + 2].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.replace(/[*`]/g, '').trim());
          if (vals.length === cells.length) {
            for (let c = 0; c < cells.length; c++) {
              if (cells[c] && vals[c] && !map.has(cells[c])) map.set(cells[c], vals[c]);
            }
          }
        }
      }
    }
  }
  return map;
}

function extractLabeledField(lines, kvMap, keyPatterns) {
  for (const [k, v] of kvMap.entries()) {
    if (keyPatterns.some(re => re.test(k)) && v && !/^[（(]?待(?:定|填|补充)|—|-$/.test(v)) {
      return cleanSingleLine(v, 120);
    }
  }
  for (const line of lines) {
    const cleaned = line.replace(/^\s*[-*•>]\s*/, '').replace(/\*\*/g, '').trim();
    const m = /^([^：:]{1,24})\s*[：:]\s*(.+)$/.exec(cleaned);
    if (!m) continue;
    const label = m[1].trim();
    const val = m[2].trim();
    if (keyPatterns.some(re => re.test(label)) && val && !/^[（(]?待(?:定|填|补充)|—|-$/.test(val)) {
      return cleanSingleLine(val, 120);
    }
  }
  return '';
}

/**
 * Parses salary range into normalized monthly K min/max for filtering and sorting.
 * @param {string} raw
 */
export function parseSalaryRangeK(raw) {
  const text = String(raw ?? '').trim();
  if (!text || /面议|open|negotiable/i.test(text)) {
    return { salaryMinK: null, salaryMaxK: null };
  }
  // Monthly K: e.g. 25-40K, 25k~40k·15薪, 25K-40K
  const kRange = /(\d+(?:\.\d+)?)\s*[kK千]?\s*[-~～至到—–]\s*(\d+(?:\.\d+)?)\s*[kK千]/i.exec(text);
  if (kRange) {
    const min = Math.round(Number(kRange[1]));
    const max = Math.round(Number(kRange[2]));
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min && max <= 500) {
      return { salaryMinK: min, salaryMaxK: max };
    }
  }
  // Annual W: e.g. 40-60W, 40万-60万/年 -> convert to monthly K (/12 * 10)
  const wRange = /(\d+(?:\.\d+)?)\s*[wW万]?\s*[-~～至到—–]\s*(\d+(?:\.\d+)?)\s*[wW万]/i.exec(text);
  if (wRange) {
    const minW = Number(wRange[1]);
    const maxW = Number(wRange[2]);
    const isMonthly = /月|\/m/i.test(text) && !/年|\/y/i.test(text);
    const factor = isMonthly ? 10 : 10 / 12;
    const min = Math.round(minW * factor);
    const max = Math.round(maxW * factor);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min && max <= 500) {
      return { salaryMinK: min, salaryMaxK: max };
    }
  }
  // Monthly RMB: e.g. 15000-25000
  const rmbRange = /(\d{4,6})\s*[-~～至到—–]\s*(\d{4,6})/.exec(text);
  if (rmbRange) {
    const min = Math.round(Number(rmbRange[1]) / 1000);
    const max = Math.round(Number(rmbRange[2]) / 1000);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min && max <= 500) {
      return { salaryMinK: min, salaryMaxK: max };
    }
  }
  // Single K value: e.g. 30K以上
  const singleK = /(\d+(?:\.\d+)?)\s*[kK千]/i.exec(text);
  if (singleK) {
    const val = Math.round(Number(singleK[1]));
    if (Number.isFinite(val) && val > 0 && val <= 500) {
      return { salaryMinK: val, salaryMaxK: val };
    }
  }
  return { salaryMinK: null, salaryMaxK: null };
}

function parseExperienceYears(raw) {
  const text = String(raw ?? '');
  const range = /(\d+)\s*[-~～至到]\s*(\d+)\s*年/.exec(text);
  if (range) return Number(range[1]);
  const plus = /(\d+)\s*(?:\+|年(?:以上|及以上|\+)|years?\+?)/i.exec(text);
  if (plus) return Number(plus[1]);
  if (/应届|不限|0年/.test(text)) return 0;
  return null;
}

function extractCity(lines, kvMap, fullText) {
  const labeled = extractLabeledField(lines, kvMap, [
    /^(?:工作地点|办公地点|工作城市|地点|城市|base|location|城市与坐班)$/i
  ]);
  if (labeled) {
    const matchedCities = KNOWN_CITIES.filter(city => new RegExp(city, 'i').test(labeled));
    if (matchedCities.length > 0) return matchedCities.slice(0, 3).join('/');
    return labeled.slice(0, 40);
  }
  const headText = lines.slice(0, 15).join(' ');
  const hit = KNOWN_CITIES.find(city => new RegExp(city, 'i').test(headText));
  if (hit) return hit;
  const bodyHit = KNOWN_CITIES.find(city => new RegExp(`(?:工作地点|坐标|base|坐班|位于)[^\\n]{0,12}${city}`, 'i').test(fullText));
  return bodyHit ?? '';
}

function extractSalary(lines, kvMap, fullText) {
  const labeled = extractLabeledField(lines, kvMap, [
    /^(?:薪资|薪资范围|薪资带宽|月薪|年薪|薪酬|薪酬范围|待遇|salary|compensation)$/i
  ]);
  if (labeled) return labeled.slice(0, 60);
  const inlineMatch = /(\d+(?:\.\d+)?\s*[kKwW万千]?\s*[-~～至到—–]\s*\d+(?:\.\d+)?\s*[kKwW万千](?:\s*[·*×xX]\s*\d{2}薪|\/年|\/月)?)/i.exec(fullText);
  return inlineMatch ? cleanSingleLine(inlineMatch[1], 60) : '';
}

function extractExperience(lines, kvMap, fullText) {
  const labeled = extractLabeledField(lines, kvMap, [
    /^(?:经验|经验要求|工作经验|年限|年限要求|工作年限|年龄\/年限|experience)$/i
  ]);
  if (labeled) return labeled.slice(0, 60);
  const m = /(\d+\s*[-~～至到]\s*\d+\s*年(?:以上)?(?:相关)?(?:工作)?经验|\d+\s*年(?:以上|及以上|\+)(?:相关)?(?:工作)?经验|\d+\+\s*years?)/i.exec(fullText);
  return m ? cleanSingleLine(m[1], 60) : '';
}

function extractEducation(lines, kvMap, fullText) {
  const labeled = extractLabeledField(lines, kvMap, [
    /^(?:学历|学历要求|学历底线|教育背景|education)$/i
  ]);
  if (labeled) return labeled.slice(0, 40);
  const m = /(统招本科及以上|统招本科|全日制本科及以上|本科及以上|硕士及以上|博士及以上|大专及以上|本科|硕士|博士|大专)/.exec(fullText);
  return m ? m[1] : '';
}

function extractTitle(lines, kvMap, filename) {
  const labeled = extractLabeledField(lines, kvMap, [
    /^(?:岗位名称|职位名称|岗位|职位|招聘岗位|招聘职位|title|position|role)$/i
  ]);
  if (labeled && labeled.length <= 80) return cleanSingleLine(labeled, 120);

  for (const line of lines.slice(0, 12)) {
    const h1 = /^#{1,2}\s+(.+)$/.exec(line.trim());
    if (h1) {
      const candidate = h1[1].replace(/\s*[—–-]\s*(?:对外\s*)?JD.*$/i, '').replace(/\s*JD$/i, '').trim();
      if (candidate && candidate.length <= 80 && !/^(?:一|二|三|四|岗位职责|任职要求|职位描述)/.test(candidate)) {
        return cleanSingleLine(candidate, 120);
      }
    }
  }

  for (const line of lines.slice(0, 6)) {
    const trimmed = line.replace(/^\s*[-*•>]\s*/, '').trim();
    if (!trimmed || trimmed.startsWith('|') || trimmed.startsWith('#') || trimmed.includes('：') || trimmed.includes(':')) continue;
    if (trimmed.length >= 2 && trimmed.length <= 40 && !/^(?:公司简介|关于我们|招聘说明|工作职责|岗位职责)/.test(trimmed)) {
      const cleaned = trimmed.replace(/\s*[—–-]\s*(?:对外\s*)?JD.*$/i, '').replace(/\s*JD$/i, '').trim();
      if (cleaned.length >= 2) return cleanSingleLine(cleaned, 120);
    }
  }

  return cleanTitleFromFilename(filename);
}

function extractSectionItems(lines, headingRe) {
  const items = [];
  let inSection = false;
  const anySectionRe = /^(?:#{1,6}\s+|【|\*{2}|[一二三四五六七八九十\d]+[、.．]\s*)?(?:岗位职责|工作职责|主要职责|职位描述|职责描述|工作内容|任职要求|任职资格|岗位要求|职位要求|基本要求|能力要求|加分项|优先条件|优先考虑|福利待遇|薪资福利|工作地点|汇报对象|关于我们|团队介绍|公司介绍|Responsibilities|Requirements|Qualifications|Nice to have|Preferred)(?:\s*[（(][^）)]*[）)])?\s*[：:】*]*$/i;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const strippedHeading = trimmed.replace(/^#{1,6}\s+/, '').replace(/^[【\[]|[】\]]$/g, '').replace(/^\*\*|\*\*$/g, '').replace(/[：:]$/, '').trim();
    if (headingRe.test(strippedHeading) && trimmed.length <= 40) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^#{1,6}\s+/.test(trimmed) || (anySectionRe.test(trimmed) && !headingRe.test(strippedHeading))) {
        break;
      }
      if (trimmed.startsWith('|') || trimmed.startsWith('---')) continue;
      const itemText = trimmed
        .replace(/^(?:\d+[.、)）]|[-*•·▪︎●])\s*/, '')
        .replace(/\*\*/g, '')
        .trim();
      if (itemText.length >= 3) {
        items.push(cleanSingleLine(itemText, 240));
      }
      if (items.length >= 12) break;
    }
  }
  return items;
}

function extractSkills(lines, kvMap, fullText) {
  const skills = new Set();
  const explicit = extractLabeledField(lines, kvMap, [
    /^(?:技能|技能要求|技能标签|关键词|技术栈|核心技能|skills?|tags?)$/i
  ]);
  if (explicit) {
    for (const token of explicit.split(/[、,，;；/｜|\s]+/)) {
      const clean = token.trim();
      if (clean.length >= 2 && clean.length <= 24) skills.add(clean);
    }
  }
  for (const [label, regex] of SKILL_DICTIONARY) {
    if (regex.test(fullText)) skills.add(label);
    if (skills.size >= 12) break;
  }
  return [...skills].slice(0, 12);
}

function extractPriority(lines, kvMap, defaultPriority = '常规') {
  const labeled = extractLabeledField(lines, kvMap, [/^(?:优先级|紧急程度|priority)$/i]);
  if (labeled) {
    const key = labeled.toLowerCase();
    if (PRIORITY_ALIASES.has(key)) return PRIORITY_ALIASES.get(key);
    if (ROLE_PRIORITIES.includes(labeled)) return labeled;
  }
  return ROLE_PRIORITIES.includes(defaultPriority) ? defaultPriority : '常规';
}

function extractStatus(lines, kvMap, defaultStatus = '待梳理') {
  const labeled = extractLabeledField(lines, kvMap, [/^(?:状态|招聘状态|岗位状态|status)$/i]);
  if (labeled && KNOWN_ROLE_STATUSES.includes(labeled)) return labeled;
  return KNOWN_ROLE_STATUSES.includes(defaultStatus) ? defaultStatus : '待梳理';
}

function extractExplicitRoleId(lines, kvMap) {
  const labeled = extractLabeledField(lines, kvMap, [/^(?:role_id|roleid|岗位编号|岗位id)$/i]);
  if (labeled) {
    const upper = labeled.toUpperCase();
    if (ROLE_ID_PATTERN.test(upper)) return upper;
  }
  return null;
}

/**
 * Extracts structured JD metadata from raw text/Markdown content.
 * @param {string} rawText
 * @param {{ filename?: string, defaultStatus?: string, defaultPriority?: string }} [options]
 */
export function extractJdFields(rawText, { filename = '', defaultStatus = '待梳理', defaultPriority = '常规' } = {}) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const lines = text.split('\n');
  const kvMap = parseTableKeyValues(lines);

  const title = extractTitle(lines, kvMap, filename);
  const explicitRoleId = extractExplicitRoleId(lines, kvMap);
  const city = extractCity(lines, kvMap, text);
  const salary = extractSalary(lines, kvMap, text);
  const { salaryMinK, salaryMaxK } = parseSalaryRangeK(salary);
  const experience = extractExperience(lines, kvMap, text);
  const expMinYears = parseExperienceYears(experience);
  const education = extractEducation(lines, kvMap, text);
  const reportTo = extractLabeledField(lines, kvMap, [/^(?:汇报对象|汇报线|直属上级|report\s*to)$/i]);
  const priority = extractPriority(lines, kvMap, defaultPriority);
  const status = extractStatus(lines, kvMap, defaultStatus);

  const responsibilities = extractSectionItems(
    lines,
    /^(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:岗位职责|工作职责|主要职责|职位描述|职责描述|工作内容|Responsibilities)$/i
  );
  const requirements = extractSectionItems(
    lines,
    /^(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:任职要求|任职资格|岗位要求|职位要求|基本要求|能力要求|Requirements|Qualifications)(?:\s*[（(][^）)]*[）)])?$/i
  );
  const plusPoints = extractSectionItems(
    lines,
    /^(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:加分项|优先条件|优先考虑|Nice to have|Preferred)$/i
  );
  const skills = extractSkills(lines, kvMap, text);

  const quoteSummary = lines
    .map(l => l.trim())
    .find(l => l.startsWith('>') && !/^>\s*(?:⚠️|📌|来源)/.test(l))
    ?.replace(/^>\s*(?:💡\s*)?/, '')
    .trim();
  const summary = cleanSingleLine(
    quoteSummary || responsibilities[0] || requirements[0] || lines.find(l => l.trim().length > 10 && !l.trim().startsWith('#') && !l.trim().startsWith('|')) || '',
    180
  );

  const warnings = [];
  if (!city) warnings.push('未识别到工作城市/地点，可在导入前补充');
  if (!salary) warnings.push('未识别到薪资范围，可在导入前补充');
  if (!responsibilities.length && !requirements.length) {
    warnings.push('未识别到标准「岗位职责/任职要求」分节，已保留原文摘录');
  }

  return {
    title,
    explicitRoleId,
    city,
    salary,
    salaryMinK,
    salaryMaxK,
    experience,
    expMinYears,
    education,
    reportTo,
    priority,
    status,
    responsibilities,
    requirements,
    plusPoints,
    skills,
    summary,
    rawText: text,
    warnings
  };
}

/**
 * Full parse pipeline for one JD file buffer.
 * @param {{ name: string, bytes: Buffer | Uint8Array }} file
 * @param {{ defaultStatus?: string, defaultPriority?: string }} [options]
 */
export function parseJdDocument(file, options = {}) {
  const name = String(file?.name ?? '').trim() || 'unnamed';
  const ext = path.extname(name).toLowerCase();
  const extracted = extractJdRawText(file);
  if (!extracted.ok) {
    return {
      ok: false,
      fileName: name,
      format: ext.replace(/^\./, '') || 'unknown',
      code: extracted.code,
      error: extracted.message,
      warnings: []
    };
  }
  const fields = extractJdFields(extracted.text, {
    filename: name,
    defaultStatus: options.defaultStatus,
    defaultPriority: options.defaultPriority
  });
  return {
    ok: true,
    fileName: name,
    format: ext.replace(/^\./, ''),
    fields,
    warnings: [...(extracted.warnings ?? []), ...fields.warnings]
  };
}
