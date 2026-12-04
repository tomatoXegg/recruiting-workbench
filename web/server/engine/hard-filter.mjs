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

  // 2. 学历底线
  const requiredDegree = String(hard.minDegree || '不限').trim();
  const requiredRank = DEGREE_RANK.get(requiredDegree) ?? 0;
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

  return {
    passed: reasons.length === 0,
    reasons,
    warnings
  };
}
