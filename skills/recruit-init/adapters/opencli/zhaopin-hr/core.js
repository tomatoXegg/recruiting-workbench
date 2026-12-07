// Pure zero-dependency core logic and safety guards for zhaopin-hr (Zhaopin B-side: rd6.zhaopin.com).
// Uses Strategy.INTERCEPT to capture authentic signed XHR responses from headful Chrome.
// Never access C-side Zhaopin hosts. Never invoke credit-consuming download/contact-unlock endpoints.

export const ZHAOPIN_HR_SITE = 'zhaopin-hr';
export const ZHAOPIN_HR_DOMAIN = 'rd6.zhaopin.com';
export const ZHAOPIN_HR_ROOT_DOMAIN = '.zhaopin.com';
export const ZHAOPIN_HR_BASE_URL = 'https://rd6.zhaopin.com';

export const ALLOWED_ZHAOPIN_B_HOSTS = new Set([
  'rd6.zhaopin.com',
  'rd5.zhaopin.com',
  'rdapi.zhaopin.com',
  'fe-api.zhaopin.com',
  'im-api.zhaopin.com',
]);

export const FORBIDDEN_C_SIDE_HOSTS = new Set([
  'www.zhaopin.com',
  'sou.zhaopin.com',
  'i.zhaopin.com',
  'm.zhaopin.com',
  'jobs.zhaopin.com',
]);

// Physical isolation: read-only resume preview must never hit download/contact/credit endpoints.
export const FORBIDDEN_CREDIT_URL_PATTERNS = [
  /download/i,
  /buy[-_]?resume/i,
  /deduct/i,
  /unlock/i,
  /get[-_]?(?:phone|mobile|contact|tel)/i,
  /view[-_]?contact/i,
  /contact[-_]?info/i,
  /export[-_]?resume/i,
  /consume[-_]?(?:point|coin|bean|equity)/i,
  /pay(?:ment)?/i,
  /order[-_]?create/i,
];

// Hard circuit-breaker: any credit/points/equity deduction prompt aborts immediately.
export const CREDIT_DEDUCTION_PATTERNS = [
  /扣除?\s*\d*\s*(?:个|份|点)?(?:智联币|点数|下载数|沟通点|畅聊|简历下载|权益)/,
  /消耗\s*\d*\s*(?:个|份|点)?(?:智联币|点数|下载数|沟通点|畅聊|简历下载|权益)/,
  /查看联系方式/,
  /下载(?:该)?简历/,
  /获取(?:手机号|联系方式|电话)/,
  /智联币不足/,
  /点数不足/,
  /下载数不足/,
  /余额不足/,
  /去充值/,
  /购买(?:智联币|点数|简历包|畅聊|套餐|权益)/,
  /确认(?:扣除|消耗|支付|付费)/,
  /免费额度已用完/,
];

export const RISK_OR_AUTH_PATTERNS = [
  /passport\.zhaopin\.com/i,
  /rd6\.zhaopin\.com\/login/i,
  /请(?:先)?登录/,
  /登录已失效/,
  /重新登录/,
  /verify|captcha/i,
  /滑动验证/,
  /安全验证/,
  /行为验证/,
  /访问过于频繁/,
  /账号异常/,
];

export const ZHAOPIN_HR_DEFAULT_ENDPOINTS = {
  joblistPage: `${ZHAOPIN_HR_BASE_URL}/app/position/list`,
  inboxPage: `${ZHAOPIN_HR_BASE_URL}/app/im/index`,
  searchPage: `${ZHAOPIN_HR_BASE_URL}/app/search/index`,
  resumePage: `${ZHAOPIN_HR_BASE_URL}/resume/detail`,
  chatPage: `${ZHAOPIN_HR_BASE_URL}/app/im/index`,
};

function makeCoreError(kind, message, extra = {}) {
  const err = new Error(message);
  err.coreErrorKind = kind;
  Object.assign(err, extra);
  return err;
}

/** Validate a positive integer without silent clamping. */
export function normalizePositiveInteger(value, defaultValue, label = 'value', { min = 1 } = {}) {
  const raw = value === undefined || value === null || value === '' ? defaultValue : value;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw makeCoreError('ARGUMENT', `${label} must be a positive integer (got ${JSON.stringify(value)})`);
  }
  if (n < min) {
    throw makeCoreError('ARGUMENT', `${label} must be >= ${min} (got ${n})`);
  }
  return n;
}

/** Validate an integer limit with explicit ceiling and no silent clamping. */
export function normalizeLimit(value, defaultValue, maxValue, label = 'limit') {
  const n = normalizePositiveInteger(value, defaultValue, label);
  if (n > maxValue) {
    throw makeCoreError('ARGUMENT', `${label} must be <= ${maxValue} (got ${n})`);
  }
  return n;
}

export function requireNonEmptyArg(value, label) {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!str) {
    throw makeCoreError('ARGUMENT', `${label} is required and cannot be empty`);
  }
  return str;
}

/** Strictly enforce Zhaopin B-side hosts (rd6.zhaopin.com / B-side APIs) and reject C-side hosts. */
export function assertBEndUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl, ZHAOPIN_HR_BASE_URL);
  } catch {
    throw makeCoreError('ARGUMENT', `Invalid zhaopin-hr URL: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (FORBIDDEN_C_SIDE_HOSTS.has(host)) {
    throw makeCoreError(
      'COMMAND_EXEC',
      `B_END_BOUNDARY_VIOLATION: C-side Zhaopin host "${host}" is strictly forbidden; use rd6.zhaopin.com only.`
    );
  }
  if (!ALLOWED_ZHAOPIN_B_HOSTS.has(host) && !host.endsWith('.rd6.zhaopin.com')) {
    throw makeCoreError(
      'COMMAND_EXEC',
      `B_END_BOUNDARY_VIOLATION: Host "${host}" is outside approved Zhaopin B-side domains.`
    );
  }
  return parsed.toString();
}

/** Physically isolate read-only resume preview from any download/contact/credit endpoint. */
export function assertReadOnlyResumeUrl(rawUrl) {
  const safeUrl = assertBEndUrl(rawUrl);
  for (const pattern of FORBIDDEN_CREDIT_URL_PATTERNS) {
    if (pattern.test(safeUrl)) {
      throw makeCoreError(
        'COMMAND_EXEC',
        `CREDIT_ENDPOINT_BLOCKED: Read-only zhaopin-hr resume command refused forbidden endpoint "${safeUrl}" (matched ${pattern}).`
      );
    }
  }
  return safeUrl;
}

/** Detect captcha/risk block or unauthenticated login redirect. */
export function detectRiskOrAuth(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  for (const pattern of RISK_OR_AUTH_PATTERNS) {
    if (pattern.test(text)) {
      const isRisk = /verify|captcha|滑动|安全验证|行为验证|过于频繁|账号异常/i.test(pattern.source);
      return {
        detected: true,
        kind: isRisk ? 'risk' : 'auth',
        pattern: pattern.source,
      };
    }
  }
  return { detected: false, kind: null, pattern: null };
}

/** Hard circuit-breaker: detect any credit/points/equity deduction prompt or modal. */
export function detectCreditPrompt(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  for (const pattern of CREDIT_DEDUCTION_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      return {
        detected: true,
        matchedText: match[0],
        pattern: pattern.source,
      };
    }
  }
  return { detected: false, matchedText: null, pattern: null };
}

function cleanStr(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).replace(/\s+/g, ' ').trim();
  return s ? s : null;
}

function cleanInt(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function extractList(payload, keys = ['list', 'items', 'rows', 'data', 'results', 'records']) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of keys) {
    const candidate = payload[key];
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const nestedKey of keys) {
        if (Array.isArray(candidate[nestedKey])) return candidate[nestedKey];
      }
    }
  }
  return [];
}

export function normalizeJobRows(payload, limit) {
  const rawItems = extractList(payload, ['jobList', 'positionList', 'list', 'items', 'data']);
  return rawItems.slice(0, limit).map(entry => ({
    jobId: cleanStr(entry.jobId ?? entry.jobNumber ?? entry.positionId ?? entry.id),
    jobName: cleanStr(entry.jobName ?? entry.jobTitle ?? entry.positionName ?? entry.name),
    city: cleanStr(entry.city ?? entry.cityName ?? entry.workCity),
    status: cleanStr(entry.status ?? entry.jobStatus ?? entry.stateName),
    unreadCount: cleanInt(entry.unreadCount ?? entry.unReadCount ?? entry.unread) ?? 0,
    totalCount: cleanInt(entry.totalCount ?? entry.resumeCount ?? entry.deliveryCount) ?? 0,
    updatedAt: cleanStr(entry.updatedAt ?? entry.updateTime ?? entry.publishTime),
  })).filter(row => row.jobId !== null || row.jobName !== null);
}

export function normalizeInboxRows(payload, { limit, unreadOnly = false } = {}) {
  const rawItems = extractList(payload, ['sessions', 'conversations', 'deliveryList', 'list', 'items', 'data']);
  let mapped = rawItems.map(entry => ({
    candidateId: cleanStr(entry.candidateId ?? entry.resumeNumber ?? entry.resumeId ?? entry.userId ?? entry.id),
    name: cleanStr(entry.name ?? entry.userName ?? entry.candidateName),
    jobId: cleanStr(entry.jobId ?? entry.jobNumber ?? entry.positionId),
    jobName: cleanStr(entry.jobName ?? entry.jobTitle ?? entry.positionName),
    unreadCount: cleanInt(entry.unreadCount ?? entry.unReadCount ?? entry.unread) ?? (entry.isUnread ? 1 : 0),
    lastMessage: cleanStr(entry.lastMessage ?? entry.lastMsgContent ?? entry.summary),
    updatedAt: cleanStr(entry.updatedAt ?? entry.lastMsgTime ?? entry.deliveryTime),
    source: cleanStr(entry.source ?? entry.channel) ?? 'im',
  })).filter(row => row.candidateId !== null || row.name !== null);
  if (unreadOnly) {
    mapped = mapped.filter(row => row.unreadCount > 0);
  }
  return mapped.slice(0, limit);
}

export function normalizeSearchRows(payload, limit) {
  const rawItems = extractList(payload, ['talents', 'resumeList', 'list', 'items', 'data']);
  return rawItems.slice(0, limit).map((entry, idx) => ({
    rank: idx + 1,
    candidateId: cleanStr(entry.candidateId ?? entry.resumeNumber ?? entry.resumeId ?? entry.id),
    name: cleanStr(entry.name ?? entry.userName ?? entry.maskedName),
    age: cleanInt(entry.age),
    expYears: cleanStr(entry.expYears ?? entry.workYears ?? entry.workLength),
    degree: cleanStr(entry.degree ?? entry.eduLevel ?? entry.education),
    city: cleanStr(entry.city ?? entry.cityName ?? entry.currentCity),
    currentTitle: cleanStr(entry.currentTitle ?? entry.lastJobTitle ?? entry.jobTitle),
    currentCompany: cleanStr(entry.currentCompany ?? entry.lastCompany ?? entry.companyName),
    salary: cleanStr(entry.salary ?? entry.desiredSalary ?? entry.expectSalary),
    activeStatus: cleanStr(entry.activeStatus ?? entry.activeTag ?? entry.careerStatus),
  })).filter(row => row.candidateId !== null || row.name !== null);
}

export function normalizeResumeRow(payload, fallbackId) {
  const src = payload?.data?.detail && typeof payload.data.detail === 'object'
    ? payload.data.detail
    : (payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? payload.data
      : (payload && typeof payload === 'object' ? payload : null));
  if (!src) return null;
  const candidateId = cleanStr(src.candidateId ?? src.resumeNumber ?? src.resumeId ?? src.id ?? fallbackId);
  const name = cleanStr(src.name ?? src.userName ?? src.maskedName);
  const workSummary = cleanStr(src.workSummary ?? src.workExperience ?? src.workDesc);
  const educationSummary = cleanStr(src.educationSummary ?? src.education ?? src.school);
  if (!candidateId && !name && !workSummary) return null;
  return {
    candidateId,
    name,
    age: cleanInt(src.age),
    expYears: cleanStr(src.expYears ?? src.workYears ?? src.workLength),
    degree: cleanStr(src.degree ?? src.eduLevel),
    city: cleanStr(src.city ?? src.cityName ?? src.currentCity),
    expectedSalary: cleanStr(src.expectedSalary ?? src.desiredSalary ?? src.salary),
    workSummary,
    educationSummary,
    skills: cleanStr(Array.isArray(src.skills) ? src.skills.join(', ') : (src.skills ?? src.skillTags)),
    desensitized: true,
    creditConsumed: 0,
  };
}

export function normalizeChatMsgRows(payload, limit, fallbackCandidateId = null) {
  const rawItems = extractList(payload, ['messages', 'msgList', 'records', 'list', 'items', 'data']);
  return rawItems.slice(0, limit).map(entry => ({
    sessionId: cleanStr(entry.sessionId ?? entry.conversationId ?? entry.chatId),
    candidateId: cleanStr(entry.candidateId ?? entry.resumeNumber ?? entry.targetId ?? fallbackCandidateId),
    name: cleanStr(entry.name ?? entry.candidateName ?? entry.peerName),
    sender: cleanStr(entry.sender ?? entry.direction ?? (entry.isSelf ? 'hr' : 'candidate')),
    text: cleanStr(entry.text ?? entry.content ?? entry.msgContent),
    sentAt: cleanStr(entry.sentAt ?? entry.sendTime ?? entry.createTime),
    verified: Boolean(entry.verified ?? (cleanStr(entry.text ?? entry.content ?? entry.msgContent) !== null)),
  })).filter(row => row.text !== null || row.sessionId !== null);
}

/** Validate greet command safety preconditions (dry-run vs explicit confirm + auth). */
export function validateGreetArgs(args) {
  const candidateId = requireNonEmptyArg(args.candidateId, 'candidateId');
  const jobId = cleanStr(args.job ?? args.jobId);
  const message = requireNonEmptyArg(args.message, 'message');
  const dryRun = Boolean(args['dry-run']);
  const confirm = Boolean(args.confirm);
  const auth = cleanStr(args.auth);

  if (!dryRun && (!confirm || !auth)) {
    throw makeCoreError(
      'ARGUMENT',
      'Outbound zhaopin-hr greet is blocked by default. Pass --dry-run to preview safely, or pass both --confirm and --auth "<current-round user authorization>" after daily-gate.mjs precheck-greet.'
    );
  }
  return { candidateId, jobId, message, dryRun, confirm, auth };
}
