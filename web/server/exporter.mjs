const DECISION_LABELS = {
  recommend: '推荐',
  maybe: '待定',
  reject: '不符合'
};

const SOURCE_LABELS = {
  boss: 'BOSS直聘',
  liepin: '猎聘',
  local: '本地上传'
};

const GREET_LABELS = {
  pending: '未打招呼',
  sent: '已打招呼',
  failed: '发送失败',
  skipped: '已跳过'
};

function escapeCsvCell(value) {
  let str = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // 防止 Excel 公式注入（=, +, -, @, \t 开头）
  if (/^[=+\-@\t]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportCandidatesToCsv(candidates) {
  const headers = [
    '筛选日期',
    '岗位',
    '姓名',
    '来源渠道',
    '学历',
    '年限',
    '年龄',
    '城市',
    '现职/背景',
    '筛选结论',
    '星级',
    '一句话结论',
    '匹配理由',
    '风险提示',
    '打招呼状态',
    '人工备注'
  ];

  const rows = [headers.map(escapeCsvCell).join(',')];

  for (const c of candidates) {
    const dateStr = String(c.updatedAt || c.createdAt || '').slice(0, 10);
    const stars = c.stars ? '★'.repeat(Math.max(1, Math.min(3, Number(c.stars)))) : '';
    const line = [
      dateStr,
      c.roleName || '',
      c.name || '',
      SOURCE_LABELS[c.source] || c.source || '',
      c.degree || '',
      c.years != null ? `${c.years}年` : '',
      c.age != null ? `${c.age}岁` : '',
      c.city || '',
      c.currentTitle || '',
      DECISION_LABELS[c.decision] || c.decision || '',
      stars,
      c.oneLineSummary || '',
      Array.isArray(c.reasons) ? c.reasons.join('；') : '',
      Array.isArray(c.risks) ? c.risks.join('；') : '',
      GREET_LABELS[c.greetStatus] || c.greetStatus || '',
      c.manualNote || ''
    ];
    rows.push(line.map(escapeCsvCell).join(','));
  }

  // 带 UTF-8 BOM，确保 Windows/macOS Excel 双击直开中文不乱码
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}
