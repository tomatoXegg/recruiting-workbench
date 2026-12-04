/**
 * 阶段一收件处理器（H1 全量枚举先落名单、4 类自动分类、H2 角标验数、H3 时间窗补偿回捞）
 */

const DELIVERY_RE = /投递|简历附件|发来.*简历|申请了|投了|附件简历|求职申请/;
const POSITIVE_REPLY_RE = /感兴趣|可以聊|方便沟通|发您简历|简历发您|约.*面试|什么时候|加微信|微信/;
const NEGATIVE_REPLY_RE = /暂不考虑|已经入职|不合适|距离太远|薪资太低|谢谢.*不用/;
const SYSTEM_OTHER_RE = /系统通知|打招呼成功|已查看您的职位|平台提示/;

export function classifyInboxItem(item, { knownCandidate = null, historyText = '' } = {}) {
  const combined = `${item.lastMessage || ''}\n${historyText || ''}`;

  if (item.entryType === 'talent_delivery') {
    return {
      category: 'delivery',
      intentStatus: 'interested',
      reason: '猎聘投递箱主动投递'
    };
  }

  if (DELIVERY_RE.test(combined)) {
    return {
      category: 'delivery',
      intentStatus: 'interested',
      reason: '候选人主动投递或发送简历附件'
    };
  }

  if (knownCandidate && knownCandidate.greetStatus === 'sent') {
    if (NEGATIVE_REPLY_RE.test(combined)) {
      return {
        category: 'greet_reply',
        intentStatus: 'declined',
        reason: '我方打招呼后对方回复暂不考虑'
      };
    }
    if (POSITIVE_REPLY_RE.test(combined) || (item.unreadCount > 0 && String(item.lastMessage || '').length >= 4)) {
      return {
        category: 'greet_reply',
        intentStatus: 'interested',
        reason: '我方打招呼后对方新回复（疑似有意愿）'
      };
    }
  }

  if (/已读|未回复/.test(combined) && (item.unreadCount || 0) === 0) {
    return {
      category: 'read_no_reply',
      intentStatus: 'none',
      reason: '已读未回，可人工决定是否二次跟进'
    };
  }

  if (SYSTEM_OTHER_RE.test(combined)) {
    return {
      category: 'other',
      intentStatus: 'none',
      reason: '系统通知或寒暄消息'
    };
  }

  // 默认：未读且非已知打招呼对象，按主动投递/咨询优先处理，不漏人
  if ((item.unreadCount || 0) > 0) {
    return {
      category: knownCandidate ? 'greet_reply' : 'delivery',
      intentStatus: 'interested',
      reason: knownCandidate ? '已有台账候选人发来新消息' : '未读新会话，按主动投递/咨询进入评估'
    };
  }

  return {
    category: 'read_no_reply',
    intentStatus: 'none',
    reason: '近期会话无新未读'
  };
}

export function reconcileH2Badge({ initialBadge, enumeratedCount, processedCount, remainingUnread }) {
  const expected = Math.max(0, Number(initialBadge) || 0);
  const actual = (Number(processedCount) || 0) + (Number(remainingUnread) || 0);
  const delta = expected - actual;
  const truncated = expected > enumeratedCount;
  return {
    initialBadge: expected,
    enumeratedCount: Number(enumeratedCount) || 0,
    processedCount: Number(processedCount) || 0,
    remainingUnread: Number(remainingUnread) || 0,
    delta,
    balanced: delta === 0 && !truncated,
    warning: truncated
      ? `H1 枚举不全：平台角标 ${expected}，实际仅枚举到 ${enumeratedCount} 条，建议执行 H3 补偿回捞`
      : (delta !== 0
          ? `H2 验数存在差额：初始角标 ${expected} ≠ 已处理 ${processedCount} + 剩余 ${remainingUnread}（差额 ${delta}），请核查`
          : 'H2 验数一致：处理数 + 剩余未读 = 初始角标')
  };
}

export function findBackfillCandidates(recentItems, existingCandidates) {
  const knownNames = new Set();
  const knownIds = new Set();
  for (const c of existingCandidates || []) {
    if (c.platformCandidateId) knownIds.add(`${c.source}::${c.platformCandidateId}`);
    if (c.platformMeta?.resumeId) knownIds.add(`${c.source}::${c.platformMeta.resumeId}`);
    if (c.platformMeta?.imId) knownIds.add(`${c.source}::${c.platformMeta.imId}`);
    if (c.name) knownNames.add(`${c.source}::${String(c.name).trim().toLowerCase()}`);
  }

  const missing = [];
  for (const item of recentItems || []) {
    const plat = item.platform || 'boss';
    const byId = (item.resumeId && knownIds.has(`${plat}::${item.resumeId}`))
      || (item.imId && knownIds.has(`${plat}::${item.imId}`));
    const byName = item.name && knownNames.has(`${plat}::${String(item.name).trim().toLowerCase()}`);
    if (!byId && !byName) {
      missing.push(item);
    }
  }
  return missing;
}
