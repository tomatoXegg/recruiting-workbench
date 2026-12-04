const UNIVERSITIES_985 = new Set([
  '清华大学', '北京大学', '中国人民大学', '北京航空航天大学', '北京理工大学', '中国农业大学', '北京师范大学', '中央民族大学',
  '南开大学', '天津大学', '大连理工大学', '东北大学', '吉林大学', '哈尔滨工业大学', '复旦大学', '同济大学', '上海交通大学',
  '华东师范大学', '南京大学', '东南大学', '浙江大学', '中国科学技术大学', '厦门大学', '山东大学', '中国海洋大学', '武汉大学',
  '华中科技大学', '中南大学', '湖南大学', '国防科技大学', '中山大学', '华南理工大学', '四川大学', '电子科技大学', '重庆大学',
  '西安交通大学', '西北工业大学', '西北农林科技大学', '兰州大学'
]);

const UNIVERSITIES_211_EXTRA = new Set([
  '北京交通大学', '北京工业大学', '北京科技大学', '北京化工大学', '北京邮电大学', '北京林业大学', '北京中医药大学',
  '北京外国语大学', '中国传媒大学', '对外经济贸易大学', '中央财经大学', '中国政法大学', '华北电力大学', '中国石油大学',
  '中国矿业大学', '中国地质大学', '河北工业大学', '太原理工大学', '内蒙古大学', '辽宁大学', '大连海事大学', '延边大学',
  '东北师范大学', '哈尔滨工程大学', '东北农业大学', '东北林业大学', '华东理工大学', '东华大学', '上海财经大学', '上海大学',
  '苏州大学', '南京航空航天大学', '南京理工大学', '江南大学', '南京农业大学', '中国药科大学', '河海大学', '南京师范大学',
  '安徽大学', '合肥工业大学', '福州大学', '南昌大学', '郑州大学', '武汉理工大学', '华中农业大学', '华中师范大学', '中南财经政法大学',
  '湖南师范大学', '暨南大学', '华南师范大学', '广西大学', '海南大学', '西南交通大学', '西南财经大学', '四川农业大学', '西南大学',
  '贵州大学', '云南大学', '西北大学', '西安电子科技大学', '长安大学', '陕西师范大学', '青海大学', '宁夏大学', '新疆大学', '石河子大学',
  '南方科技大学', '深圳大学', '香港中文大学(深圳)'
]);

function extractUniversityName(text) {
  const m = String(text || '').match(/([\u4e00-\u9fa5]{2,14}(?:大学|学院))/);
  return m ? m[1] : '';
}

function parseSalaryRangeK(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*(\d+(?:\.\d+)?)\s*([KkWw万]?)/);
  if (!m) return null;
  let lo = Number(m[1]);
  let hi = Number(m[2]);
  const unit = m[3].toLowerCase();
  if (unit === 'w' || unit === '万') {
    lo *= 10;
    hi *= 10;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  return { minK: Math.min(lo, hi), maxK: Math.max(lo, hi) };
}

export function detectTargetCompanyHit(role, text) {
  const targets = Array.isArray(role?.targetCompanies) ? role.targetCompanies.filter(Boolean) : [];
  if (targets.length === 0) return '';
  const lower = String(text || '').toLowerCase();
  for (const company of targets) {
    if (lower.includes(String(company).toLowerCase())) return company;
  }
  return '';
}

const DEGREE_RANK = new Map([
  ['不限', 0],
  ['高中及以下', 1],
  ['高中', 1],
  ['中专', 1],
  ['大专', 2],
  ['专科', 2],
  ['本科', 3],
  ['统招本科', 4],
  ['硕士', 5],
  ['研究生', 5],
  ['博士', 6]
]);

export function parseDegreeRank(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/博士/.test(text)) return 6;
  if (/硕士|研究生|MBA|EMBA/i.test(text)) return 5;
  if (/统招本科|全日制本科|985|211|双一流/.test(text)) return 4;
  if (/非全日制|自考|成考|函授|专升本/.test(text) && /本科/.test(text)) return 3;
  if (/本科|学士/.test(text)) return 3.5; // 未明写是否统招的普通本科，默认不误杀统招本科硬门槛，交由阶段二复核
  if (/大专|专科/.test(text)) return 2;
  if (/高中|中专|职高|初中/.test(text)) return 1;
  return null;
}

export function parseNumberFromText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const str = String(value || '').trim();
  if (!str) return null;
  const m = str.match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function extractExcludeKeywords(excludeNotes) {
  const text = String(excludeNotes || '').trim();
  if (!text) return [];
  // 仅对明确写成「不要X / 排除X / 禁X」的短词做硬提示，避免把长句子误当关键词硬杀
  const hits = [];
  const parts = text.split(/[\n,，;；。]+/).map(s => s.trim()).filter(Boolean);
  for (const part of parts) {
    const m = part.match(/^(?:不要|排除|不招|拒绝|禁招|禁止)\s*([^\s，,。；;]{2,12})$/);
    if (m) hits.push(m[1]);
  }
  return hits;
}

/**
 * 阶段一：确定性硬门槛过滤
 * 返回 { passed: boolean, reasons: string[], warnings: string[] }
 * 原则：明确违反数字/学历硬门槛 -> 一票否决 (passed: false)；
 * 信息缺失不武断淘汰，记入 warnings 交给阶段二 AI 或人工核实。
 */
export function runHardFilter(role, candidate) {
  const hard = role?.hardRules || {};
  const reasons = [];
  const warnings = [];

  const age = parseNumberFromText(candidate.age);
  const years = parseNumberFromText(candidate.years);
  const degreeRank = parseDegreeRank(candidate.degree);
  const searchableText = [
    candidate.name,
    candidate.currentTitle,
    candidate.rawText,
    candidate.city,
    candidate.degree
  ].filter(Boolean).join('\n');

  // 1. 年龄上限
  if (hard.maxAge !== null && hard.maxAge !== undefined && hard.maxAge > 0) {
    if (age !== null) {
      if (age > hard.maxAge) {
        reasons.push(`年龄 ${age} 岁，超过岗位硬门槛上限（${hard.maxAge} 岁）`);
      }
    } else {
      warnings.push(`简历未标明年龄，需人工确认是否满足 ≤${hard.maxAge} 岁`);
    }
  }

  // 2. 学历底线 + 学历性质与院校等次表（G17）
  const requiredDegree = String(hard.minDegree || '不限').trim();
  const requiredRank = DEGREE_RANK.get(requiredDegree) ?? 0;
  const degreePolicy = hard.degreePolicy || {};
  const schoolName = extractUniversityName(searchableText);

  if (degreePolicy.allowNonFullTime === false && /非全日制|自考|成考|函授|网络教育|夜大/.test(searchableText)) {
    reasons.push('简历命中非统招/非全日制学历，不符合岗位「学历性质」硬要求');
  }
  if (degreePolicy.allowUpgradeFromCollege === false && /专升本/.test(searchableText)) {
    reasons.push('简历命中「专升本」，不符合岗位不接受专升本的硬要求');
  }
  if (degreePolicy.schoolTier && degreePolicy.schoolTier !== '不限') {
    const explicitly985 = /985/.test(searchableText) || (schoolName && UNIVERSITIES_985.has(schoolName));
    const explicitly211 = explicitly985 || /211|双一流/.test(searchableText) || (schoolName && UNIVERSITIES_211_EXTRA.has(schoolName));
    if (degreePolicy.schoolTier === '985') {
      if (schoolName && !explicitly985) {
        reasons.push(`毕业院校「${schoolName}」不在 985 名单内，不满足院校等次硬门槛`);
      } else if (!explicitly985) {
        warnings.push('列表未明示毕业院校，需在第二层详情核实是否满足 985');
      }
    } else if (degreePolicy.schoolTier === '211及以上') {
      if (schoolName && !explicitly211) {
        reasons.push(`毕业院校「${schoolName}」不在 985/211 名单内，不满足院校等次硬门槛`);
      } else if (!explicitly211) {
        warnings.push('列表未明示毕业院校，需在第二层详情核实是否满足 211 及以上');
      }
    }
  }

  if (requiredRank > 0) {
    if (degreeRank !== null) {
      if (requiredDegree === '统招本科') {
        if (degreeRank <= 3) {
          reasons.push(`学历为「${candidate.degree}」，不满足「统招本科」硬门槛`);
        } else if (degreeRank === 3.5) {
          warnings.push(`学历标注为「${candidate.degree}」，未注明是否统招全日制，请核实`);
        }
      } else if (degreeRank < requiredRank) {
        reasons.push(`学历为「${candidate.degree}」，低于岗位底线（${requiredDegree}）`);
      }
    } else {
      warnings.push(`简历未标明学历，需人工核实是否满足「${requiredDegree}」`);
    }
  }

  // 2.5 薪资带宽硬核对（期望下限超预算上限 25% 以上直接告警，超 45% 硬淘汰）
  const roleBudget = parseSalaryRangeK(hard.salaryRange);
  const candSalary = parseSalaryRangeK(candidate.salary);
  if (roleBudget && candSalary) {
    if (candSalary.minK > roleBudget.maxK * 1.45) {
      reasons.push(`期望薪资下限 ${candSalary.minK}K 远超岗位预算上限 ${roleBudget.maxK}K`);
    } else if (candSalary.minK > roleBudget.maxK * 1.15) {
      warnings.push(`期望薪资（${candidate.salary}）高于岗位预算（${hard.salaryRange}），需话术确认`);
    }
  }

  // 3. 工作年限
  if (hard.minYears !== null && hard.minYears !== undefined) {
    if (years !== null) {
      if (years < hard.minYears) {
        reasons.push(`工作年限 ${years} 年，低于最低要求（${hard.minYears} 年）`);
      }
    } else {
      warnings.push(`未提取到明确工作年限，请人工确认`);
    }
  }
  if (hard.maxYears !== null && hard.maxYears !== undefined && hard.maxYears > 0 && years !== null) {
    if (years > hard.maxYears) {
      reasons.push(`工作年限 ${years} 年，高于岗位上限（${hard.maxYears} 年）`);
    }
  }

  // 4. 目标城市（仅在候选人有明确城市且完全不匹配时给强提示/淘汰）
  if (hard.city && candidate.city) {
    const targetCities = hard.city.split(/[/、,，\s]+/).map(s => s.replace(/市$/, '').trim()).filter(Boolean);
    const candCity = String(candidate.city).replace(/市$/, '').trim();
    if (targetCities.length > 0 && candCity && !targetCities.some(c => candCity.includes(c) || c.includes(candCity))) {
      warnings.push(`候选人所在城市为「${candidate.city}」，与目标城市「${hard.city}」不一致，沟通需确认是否接受异地`);
    }
  }

  // 5. 明确必含关键词（BOSS 列表卡片摘要较短，未命中仅记入提示交由 DeepSeek 综合判断；仅本地长全文缺失全部必含词才硬淘汰）
  const mustKeywords = Array.isArray(role?.mustKeywords) ? role.mustKeywords.filter(Boolean) : [];
  if (mustKeywords.length > 0 && String(candidate.rawText || '').length >= 80) {
    const lower = searchableText.toLowerCase();
    const missing = mustKeywords.filter(kw => !lower.includes(kw.toLowerCase()));
    const isFullLocalResume = candidate.source === 'local' && String(candidate.rawText || '').length >= 300;
    if (isFullLocalResume && missing.length === mustKeywords.length) {
      reasons.push(`简历全文未出现任何必含关键词（${mustKeywords.join(' / ')}）`);
    } else if (missing.length > 0) {
      warnings.push(`摘要中未直接出现关键词：${missing.join('、')}`);
    }
  }

  // 6. 明确短排除词（仅作为风险预警或全文强命中提示）
  const excludeKws = extractExcludeKeywords(role?.excludeNotes);
  if (excludeKws.length > 0 && searchableText) {
    const lower = searchableText.toLowerCase();
    for (const kw of excludeKws) {
      if (lower.includes(kw.toLowerCase())) {
        warnings.push(`命中排除注意词「${kw}」，请重点复核`);
      }
    }
  }

  const targetCompanyHit = detectTargetCompanyHit(role, searchableText);

  return {
    passed: reasons.length === 0,
    reasons,
    warnings,
    schoolName,
    targetCompanyHit
  };
}
