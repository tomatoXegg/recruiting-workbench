// Pure zero-dependency core logic and safety guards for ehire (51job B-side: ehire.51job.com).
// Never reuse C-side 51job (we.51job.com). Never invoke credit-consuming download/contact endpoints.

export const EHIRE_SITE = 'ehire';
export const EHIRE_DOMAIN = 'ehire.51job.com';
export const EHIRE_ROOT_DOMAIN = '.51job.com';
export const EHIRE_BASE_URL = 'https://ehire.51job.com';

export const FORBIDDEN_C_SIDE_HOSTS = new Set([
  'we.51job.com',
  'search.51job.com',
  'jobs.51job.com',
  'www.51job.com',
  'i.51job.com',
  'm.51job.com',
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
  /consume[-_]?point/i,
  /pay(?:ment)?/i,
  /order[-_]?create/i,
];

// Hard circuit-breaker: any credit/points deduction modal or prompt aborts immediately.
export const CREDIT_DEDUCTION_PATTERNS = [
  /扣除?\s*\d*\s*(?:个|份|点)?(?:点数|下载数|沟通点|职豆|简历下载|畅聊|权益)/,
  /消耗\s*\d*\s*(?:个|份|点)?(?:点数|下载数|沟通点|职豆|简历下载|畅聊|权益)/,
  /查看联系方式/,
  /下载(?:该)?简历/,
  /获取(?:手机号|联系方式|电话)/,
  /点数不足/,
  /下载数不足/,
  /余额不足/,
  /去充值/,
  /购买(?:点数|简历包|畅聊|套餐|权益)/,
  /确认(?:扣除|消耗|支付|付费)/,
  /免费额度已用完/,
];

// Alibaba Cloud WAF slider / security check / login redirect patterns.
export const WAF_OR_AUTH_PATTERNS = [
  /MainLogin/i,
  /login\.51job\.com/i,
  /请(?:先)?登录/,
  /登录已失效/,
  /重新登录/,
  /nc_1_n1z/i,
  /aliyun.*waf/i,
  /punish\?x5secdata/i,
  /baxia/i,
  /滑动验证/,
  /向右滑动/,
  /安全验证/,
  /行为验证/,
  /访问过于频繁/,
];

export const EHIRE_DEFAULT_ENDPOINTS = {
  joblistPage: `${EHIRE_BASE_URL}/Jobs/JobSearchPost.aspx`,
  inboxPage: `${EHIRE_BASE_URL}/InboxResume/InboxRecentEngine.aspx`,
  searchPage: `${EHIRE_BASE_URL}/Candidate/SearchResumeIndexNew.aspx`,
  resumePage: `${EHIRE_BASE_URL}/Candidate/ResumeView.aspx`,
  chatPage: `${EHIRE_BASE_URL}/Chat/Index`,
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

/** Strictly enforce ehire.51job.com B-side boundary and reject C-side 51job hosts. */
export function assertBEndUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl, EHIRE_BASE_URL);
  } catch {
    throw makeCoreError('ARGUMENT', `Invalid ehire URL: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (FORBIDDEN_C_SIDE_HOSTS.has(host)) {
    throw makeCoreError(
      'COMMAND_EXEC',
      `B_END_BOUNDARY_VIOLATION: C-side 51job host "${host}" is strictly forbidden; use ehire.51job.com only.`
    );
  }
  if (host !== EHIRE_DOMAIN && !host.endsWith(`.${EHIRE_DOMAIN}`)) {
    throw makeCoreError(
      'COMMAND_EXEC',
      `B_END_BOUNDARY_VIOLATION: Host "${host}" is outside ${EHIRE_DOMAIN}.`
    );
  }
  return parsed.toString();
}

/** Physically isolate read-only resume access from any download/contact/credit endpoint. */
export function assertReadOnlyResumeUrl(rawUrl) {
  const safeUrl = assertBEndUrl(rawUrl);
  for (const pattern of FORBIDDEN_CREDIT_URL_PATTERNS) {
    if (pattern.test(safeUrl)) {
      throw makeCoreError(
        'COMMAND_EXEC',
        `CREDIT_ENDPOINT_BLOCKED: Read-only ehire resume command refused forbidden endpoint "${safeUrl}" (matched ${pattern}).`
      );
    }
  }
  return safeUrl;
}

/** Detect Alibaba Cloud WAF slider, risk challenge, or unauthenticated login page. */
export function detectWafOrAuth(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  for (const pattern of WAF_OR_AUTH_PATTERNS) {
    if (pattern.test(text)) {
      const isWaf = /nc_1_n1z|aliyun|punish|baxia|滑动|安全验证|行为验证|过于频繁/i.test(pattern.source);
      return {
        detected: true,
        kind: isWaf ? 'waf' : 'auth',
        pattern: pattern.source,
      };
    }
  }
  return { detected: false, kind: null, pattern: null };
}

/** Hard circuit-breaker: detect any credit/points/download deduction modal or API hint. */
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

function extractList(payload, keys = ['items', 'list', 'rows', 'data', 'result', 'records']) {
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
  const rawItems = extractList(payload, ['jobs', 'jobList', 'items', 'list', 'rows', 'data']);
  return rawItems.slice(0, limit).map(entry => ({
    jobId: cleanStr(entry.jobId ?? entry.jobid ?? entry.id ?? entry.ctmid_jobid),
    jobName: cleanStr(entry.jobName ?? entry.jobname ?? entry.title ?? entry.name),
    city: cleanStr(entry.city ?? entry.workArea ?? entry.jobArea ?? entry.area),
    status: cleanStr(entry.status ?? entry.jobStatus ?? entry.state),
    unreadCount: cleanInt(entry.unreadCount ?? entry.unread ?? entry.newCount) ?? 0,
    totalCount: cleanInt(entry.totalCount ?? entry.applyCount ?? entry.resumeCount) ?? 0,
    updatedAt: cleanStr(entry.updatedAt ?? entry.updateTime ?? entry.refreshDate),
  })).filter(row => row.jobId !== null || row.jobName !== null);
}

export function normalizeInboxRows(payload, { limit, unreadOnly = false } = {}) {
  const rawItems = extractList(payload, ['inbox', 'resumes', 'deliveries', 'items', 'list', 'rows', 'data']);
  let mapped = rawItems.map(entry => ({
    candidateId: cleanStr(entry.candidateId ?? entry.resumeId ?? entry.userid ?? entry.id),
    name: cleanStr(entry.name ?? entry.candidateName ?? entry.userName),
    jobId: cleanStr(entry.jobId ?? entry.jobid),
    jobName: cleanStr(entry.jobName ?? entry.jobTitle ?? entry.position),
    unreadCount: cleanInt(entry.unreadCount ?? entry.unread) ?? (entry.isUnread ? 1 : 0),
    lastMessage: cleanStr(entry.lastMessage ?? entry.summary ?? entry.snippet),
    updatedAt: cleanStr(entry.updatedAt ?? entry.applyTime ?? entry.sendTime),
    source: cleanStr(entry.source ?? entry.channel) ?? 'inbox',
  })).filter(row => row.candidateId !== null || row.name !== null);
  if (unreadOnly) {
    mapped = mapped.filter(row => row.unreadCount > 0);
  }
  return mapped.slice(0, limit);
}

export function normalizeSearchRows(payload, limit) {
  const rawItems = extractList(payload, ['candidates', 'resumes', 'items', 'list', 'rows', 'data']);
  return rawItems.slice(0, limit).map((entry, idx) => ({
    rank: idx + 1,
    candidateId: cleanStr(entry.candidateId ?? entry.resumeId ?? entry.userid ?? entry.id),
    name: cleanStr(entry.name ?? entry.candidateName ?? entry.maskedName),
    age: cleanInt(entry.age),
    expYears: cleanStr(entry.expYears ?? entry.workYear ?? entry.experience),
    degree: cleanStr(entry.degree ?? entry.education),
    city: cleanStr(entry.city ?? entry.area ?? entry.location),
    currentTitle: cleanStr(entry.currentTitle ?? entry.lastJobTitle ?? entry.title),
    currentCompany: cleanStr(entry.currentCompany ?? entry.lastCompany ?? entry.company),
    salary: cleanStr(entry.salary ?? entry.expectSalary),
    activeStatus: cleanStr(entry.activeStatus ?? entry.activeTime ?? entry.jobStatus),
  })).filter(row => row.candidateId !== null || row.name !== null);
}

export function normalizeResumeRow(payload, fallbackId) {
  const src = payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : (payload && typeof payload === 'object' ? payload : null);
  if (!src) return null;
  const candidateId = cleanStr(src.candidateId ?? src.resumeId ?? src.userid ?? src.id ?? fallbackId);
  const name = cleanStr(src.name ?? src.candidateName ?? src.maskedName);
  const workSummary = cleanStr(src.workSummary ?? src.workExperience ?? src.experienceText);
  const educationSummary = cleanStr(src.educationSummary ?? src.education ?? src.school);
  if (!candidateId && !name && !workSummary) return null;
  return {
    candidateId,
    name,
    age: cleanInt(src.age),
    expYears: cleanStr(src.expYears ?? src.workYear ?? src.experience),
    degree: cleanStr(src.degree ?? src.topDegree),
    city: cleanStr(src.city ?? src.area ?? src.location),
    expectedSalary: cleanStr(src.expectedSalary ?? src.expectSalary ?? src.salary),
    workSummary,
    educationSummary,
    skills: cleanStr(Array.isArray(src.skills) ? src.skills.join(', ') : (src.skills ?? src.keywords)),
    desensitized: true,
    creditConsumed: 0,
  };
}

export function normalizeChatMsgRows(payload, limit, fallbackCandidateId = null) {
  const rawItems = extractList(payload, ['messages', 'chatList', 'items', 'list', 'rows', 'data']);
  return rawItems.slice(0, limit).map(entry => ({
    sessionId: cleanStr(entry.sessionId ?? entry.chatId ?? entry.conversationId),
    candidateId: cleanStr(entry.candidateId ?? entry.resumeId ?? entry.targetId ?? fallbackCandidateId),
    name: cleanStr(entry.name ?? entry.candidateName),
    sender: cleanStr(entry.sender ?? entry.direction ?? (entry.isSelf ? 'hr' : 'candidate')),
    text: cleanStr(entry.text ?? entry.content ?? entry.message),
    sentAt: cleanStr(entry.sentAt ?? entry.createTime ?? entry.time),
    verified: Boolean(entry.verified ?? (cleanStr(entry.text ?? entry.content ?? entry.message) !== null)),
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
      'Outbound ehire greet is blocked by default. Pass --dry-run to preview safely, or pass both --confirm and --auth "<current-round user authorization>" after daily-gate.mjs precheck-greet.'
    );
  }
  return { candidateId, jobId, message, dryRun, confirm, auth };
}
