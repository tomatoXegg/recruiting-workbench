// OpenCLI runtime helpers for zhaopin-hr (Zhaopin B-side: rd6.zhaopin.com).
// Prefers Strategy.INTERCEPT so dynamic signature headers (x-zp-*) are generated authentically by headful Chrome.
import {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  EmptyResultError,
  TimeoutError,
} from '@jackwener/opencli/errors';
import {
  ZHAOPIN_HR_BASE_URL,
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  ZHAOPIN_HR_ROOT_DOMAIN,
  assertBEndUrl,
  assertReadOnlyResumeUrl,
  detectCreditPrompt,
  detectRiskOrAuth,
  normalizeLimit as coreNormalizeLimit,
  normalizePositiveInteger as coreNormalizePositiveInteger,
  requireNonEmptyArg as coreRequireNonEmptyArg,
  validateGreetArgs as coreValidateGreetArgs,
} from './core.js';

export {
  ZHAOPIN_HR_BASE_URL,
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  detectCreditPrompt,
  detectRiskOrAuth,
};

export function mapCoreError(err) {
  if (!err || typeof err !== 'object') {
    return new CommandExecutionError(String(err));
  }
  if (err.coreErrorKind === 'ARGUMENT') return new ArgumentError(err.message);
  if (err.coreErrorKind === 'AUTH') return new AuthRequiredError(ZHAOPIN_HR_DOMAIN, err.message);
  if (err.coreErrorKind === 'EMPTY') return new EmptyResultError('zhaopin-hr', err.message);
  if (err.coreErrorKind === 'TIMEOUT') return new TimeoutError('zhaopin-hr', err.seconds ?? 15);
  if (err.coreErrorKind === 'COMMAND_EXEC') return new CommandExecutionError(err.message);
  return err;
}

export function normalizeLimit(value, defaultValue, maxValue, label = 'limit') {
  try {
    return coreNormalizeLimit(value, defaultValue, maxValue, label);
  } catch (err) {
    throw mapCoreError(err);
  }
}

export function normalizePositiveInteger(value, defaultValue, label = 'value', opts = {}) {
  try {
    return coreNormalizePositiveInteger(value, defaultValue, label, opts);
  } catch (err) {
    throw mapCoreError(err);
  }
}

export function requireNonEmptyArg(value, label) {
  try {
    return coreRequireNonEmptyArg(value, label);
  } catch (err) {
    throw mapCoreError(err);
  }
}

export function validateGreetArgs(args) {
  try {
    return coreValidateGreetArgs(args);
  } catch (err) {
    throw mapCoreError(err);
  }
}

export function guardUrl(rawUrl, { readOnlyResume = false } = {}) {
  try {
    return readOnlyResume ? assertReadOnlyResumeUrl(rawUrl) : assertBEndUrl(rawUrl);
  } catch (err) {
    throw mapCoreError(err);
  }
}

export function assertNoRiskOrAuth(input, contextLabel = 'zhaopin-hr') {
  const hit = detectRiskOrAuth(input);
  if (!hit.detected) return;
  if (hit.kind === 'risk') {
    throw new CommandExecutionError(
      `RISK_BLOCKED (${contextLabel}): Detected Zhaopin risk/captcha challenge (${hit.pattern}). Stop immediately and resolve manually in headful Chrome.`
    );
  }
  throw new AuthRequiredError(
    ZHAOPIN_HR_DOMAIN,
    `Not logged in to ${ZHAOPIN_HR_DOMAIN} (${contextLabel}). Please sign in manually in headful Chrome.`
  );
}

export function assertNoCreditPrompt(input, contextLabel = 'zhaopin-hr') {
  const hit = detectCreditPrompt(input);
  if (hit.detected) {
    throw new CommandExecutionError(
      `CREDIT_DEDUCTION_BLOCKED (${contextLabel}): Aborted immediately after detecting credit/points prompt "${hit.matchedText}". Never consume resume download credits or Zhaopin coins automatically.`
    );
  }
}

export async function ensureZhaopinSession(page) {
  const seen = new Map();
  for (const opts of [{ domain: ZHAOPIN_HR_DOMAIN }, { domain: ZHAOPIN_HR_ROOT_DOMAIN }]) {
    try {
      const cookies = await page.getCookies(opts);
      for (const cookie of cookies || []) {
        if (cookie?.name && !seen.has(cookie.name)) seen.set(cookie.name, cookie.value);
      }
    } catch {
      // Try next domain scope
    }
  }
  if (seen.size === 0) {
    throw new AuthRequiredError(
      ZHAOPIN_HR_DOMAIN,
      `No session cookies found for ${ZHAOPIN_HR_DOMAIN}. Open headful Chrome and log into https://${ZHAOPIN_HR_DOMAIN} first.`
    );
  }
  return seen;
}

/**
 * Strategy.INTERCEPT helper: installs an XHR interceptor before navigation/trigger so dynamic
 * signature headers (`x-zp-*`) are produced authentically by the real browser runtime.
 */
export async function interceptZhaopinXhr(
  page,
  { pageUrl, interceptPattern, maxWaitSecs = 8, readOnlyResume = false, matcher = null } = {}
) {
  await ensureZhaopinSession(page);
  const safeUrl = guardUrl(pageUrl, { readOnlyResume });

  if (typeof page.installInterceptor === 'function') {
    await page.installInterceptor(interceptPattern);
  }

  await page.goto(safeUrl);
  const pageState = await page.evaluate(`() => ({
    url: location.href,
    title: document.title || '',
    bodySnippet: (document.body?.innerText || '').slice(0, 1200)
  })`);
  if (pageState?.url) guardUrl(pageState.url, { readOnlyResume });
  assertNoRiskOrAuth(`${pageState?.url ?? ''}\n${pageState?.title ?? ''}\n${pageState?.bodySnippet ?? ''}`, safeUrl);
  if (readOnlyResume) {
    assertNoCreditPrompt(pageState?.bodySnippet ?? '', 'zhaopin-hr resume');
  }

  const captured = [];
  if (typeof page.getInterceptedRequests === 'function') {
    const ticks = Math.max(1, Math.ceil(maxWaitSecs * 2));
    for (let i = 0; i < ticks; i++) {
      await page.wait(0.5);
      const batch = await page.getInterceptedRequests();
      if (Array.isArray(batch) && batch.length > 0) {
        for (const item of batch) {
          if (item?.url) guardUrl(item.url, { readOnlyResume });
          assertNoRiskOrAuth(item, interceptPattern);
          if (readOnlyResume) assertNoCreditPrompt(item, 'zhaopin-hr resume');
          captured.push(item);
        }
        if (!matcher || captured.some(matcher)) break;
      }
    }
  }
  return { pageState, captured };
}
