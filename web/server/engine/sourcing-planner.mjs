/**
 * 阶段二主动寻源调度器：
 * - 四类搜索词（能力词 / 工具词 / 产品词 / 同行黑话）展开
 * - 确定性停止条件判定（连续 2 轮无新增 / 重复率 >50% / 达到上限）
 * - 第二层详情/截图额度按岗位优先级分配
 */

export function buildSearchKeywordPlan(role, { keywordMode = 'single', explicitKeyword = '' } = {}) {
  if (keywordMode === 'single') {
    const kw = String(explicitKeyword || role?.searchKeywords?.[0] || role?.name || '').trim();
    return kw ? [{ category: 'single', keyword: kw }] : [];
  }

  const groups = role?.keywordGroups || {};
  const ordered = [
    ...(Array.isArray(groups.ability) ? groups.ability.map(k => ({ category: 'ability', keyword: k })) : []),
    ...(Array.isArray(groups.tools) ? groups.tools.map(k => ({ category: 'tools', keyword: k })) : []),
    ...(Array.isArray(groups.product) ? groups.product.map(k => ({ category: 'product', keyword: k })) : []),
    ...(Array.isArray(groups.jargon) ? groups.jargon.map(k => ({ category: 'jargon', keyword: k })) : [])
  ];

  const seen = new Set();
  const deduped = [];
  for (const entry of ordered) {
    const k = String(entry.keyword || '').trim();
    if (!k || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    deduped.push({ category: entry.category, keyword: k });
  }

  if (deduped.length === 0 && Array.isArray(role?.searchKeywords)) {
    for (const raw of role.searchKeywords) {
      const k = String(raw || '').trim();
      if (!k || seen.has(k.toLowerCase())) continue;
      seen.add(k.toLowerCase());
      deduped.push({ category: 'ability', keyword: k });
    }
  }

  return deduped.slice(0, 8);
}

export function allocateLayer2DetailQuota(role, requestedLimit = 20) {
  const priority = String(role?.priority || 'normal');
  const base = priority === 'urgent' ? 15 : priority === 'low' ? 5 : 8;
  return Math.min(base, Math.max(1, Number(requestedLimit) || base));
}

export function evaluateStopCondition({ batchTotal, batchNew, consecutiveZeroNew, collectedTotal, limit }) {
  if (collectedTotal >= limit) {
    return { stop: true, reason: `已达到本轮拉取上限（${limit} 人）` };
  }
  if (batchTotal === 0) {
    return { stop: true, reason: '当前关键词返回 0 条结果，停止继续翻页' };
  }
  const nextZero = batchNew === 0 ? consecutiveZeroNew + 1 : 0;
  if (nextZero >= 2) {
    return { stop: true, reason: '连续 2 批无新增候选人（D16 停止条件触发）' };
  }
  const dupRate = batchTotal > 0 ? (batchTotal - batchNew) / batchTotal : 0;
  if (batchTotal >= 4 && dupRate > 0.5) {
    return { stop: true, reason: `当前页台账重复率 ${Math.round(dupRate * 100)}%（>50%，D16 停止条件触发）` };
  }
  return { stop: false, reason: '', consecutiveZeroNew: nextZero };
}
