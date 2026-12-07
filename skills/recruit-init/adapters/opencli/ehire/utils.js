// OpenCLI runtime helpers for ehire (51job B-side: ehire.51job.com).
import {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  EmptyResultError,
  TimeoutError,
} from '@jackwener/opencli/errors';
import {
  EHIRE_BASE_URL,
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  EHIRE_ROOT_DOMAIN,
  assertBEndUrl,
  assertReadOnlyResumeUrl,
  detectCreditPrompt,
  detectWafOrAuth,
  normalizeLimit as coreNormalizeLimit,
  normalizePositiveInteger as coreNormalizePositiveInteger,
  requireNonEmptyArg as coreRequireNonEmptyArg,
  validateGreetArgs as coreValidateGreetArgs,
} from './core.js';

export {
  EHIRE_BASE_URL,
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  detectCreditPrompt,
  detectWafOrAuth,
};

export function mapCoreError(err) {
  if (!err || typeof err !== 'object') {
    return new CommandExecutionError(String(err));
  }
  if (err.coreErrorKind === 'ARGUMENT') return new ArgumentError(err.message);
  if (err.coreErrorKind === 'AUTH') return new AuthRequiredError(EHIRE_DOMAIN, err.message);
  if (err.coreErrorKind === 'EMPTY') return new EmptyResultError('ehire', err.message);
  if (err.coreErrorKind === 'TIMEOUT') return new TimeoutError('ehire', err.seconds ?? 15);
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

export function assertNoWafOrAuth(input, contextLabel = 'ehire') {
  const hit = detectWafOrAuth(input);
  if (!hit.detected) return;
  if (hit.kind === 'waf') {
    throw new CommandExecutionError(
      `WAF_BLOCKED (${contextLabel}): Detected 51job Alibaba Cloud WAF / slider verification (${hit.pattern}). Stop immediately and complete verification manually in headful Chrome before retrying.`
    );
  }
  throw new AuthRequiredError(
    EHIRE_DOMAIN,
    `Not logged in to ${EHIRE_DOMAIN} (${contextLabel}). Please sign in manually in headful Chrome.`
  );
}

export function assertNoCreditPrompt(input, contextLabel = 'ehire') {
  const hit = detectCreditPrompt(input);
  if (hit.detected) {
    throw new CommandExecutionError(
      `CREDIT_DEDUCTION_BLOCKED (${contextLabel}): Aborted immediately after detecting credit/points prompt "${hit.matchedText}". Never consume resume download points or paid chat credits automatically.`
    );
  }
}

/**
 * Reuse the active tab in-place to minimize Alibaba Cloud WAF slider triggers on ehire.51job.com.
 * Never opens extra tabs.
 */
export async function navigateSingleTab(page, rawUrl, { readOnlyResume = false } = {}) {
  const safeUrl = guardUrl(rawUrl, { readOnlyResume });
  await page.goto(safeUrl);
  const state = await page.evaluate(`() => ({
    url: location.href,
    title: document.title || '',
    bodySnippet: (document.body?.innerText || '').slice(0, 1200)
  })`);
  if (state?.url) guardUrl(state.url, { readOnlyResume });
  assertNoWafOrAuth(`${state?.url ?? ''}\n${state?.title ?? ''}\n${state?.bodySnippet ?? ''}`, safeUrl);
  return state;
}

/** Dual-domain cookie jar check for ehire.51job.com + .51job.com (HttpOnly-safe via CDP). */
export async function ensureEhireSession(page) {
  const seen = new Map();
  for (const opts of [{ domain: EHIRE_DOMAIN }, { domain: EHIRE_ROOT_DOMAIN }]) {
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
      EHIRE_DOMAIN,
      `No session cookies found for ${EHIRE_DOMAIN}. Open headful Chrome and log into https://${EHIRE_DOMAIN} first.`
    );
  }
  return seen;
}

/** Capture XHR responses on ehire.51job.com when available, enforcing WAF + optional credit guards. */
export async function captureSingleTabApi(
  page,
  { pageUrl, interceptPattern, maxWaitSecs = 6, readOnlyResume = false, matcher = null } = {}
) {
  await ensureEhireSession(page);
  if (interceptPattern && typeof page.installInterceptor === 'function') {
    await page.installInterceptor(interceptPattern);
  }
  const pageState = await navigateSingleTab(page, pageUrl, { readOnlyResume });
  if (readOnlyResume) {
    assertNoCreditPrompt(pageState?.bodySnippet ?? '', 'ehire resume');
  }

  const captured = [];
  if (interceptPattern && typeof page.getInterceptedRequests === 'function') {
    const ticks = Math.max(1, Math.ceil(maxWaitSecs * 2));
    for (let i = 0; i < ticks; i++) {
      await page.wait(0.5);
      const batch = await page.getInterceptedRequests();
      if (Array.isArray(batch) && batch.length > 0) {
        for (const item of batch) {
          if (item?.url) guardUrl(item.url, { readOnlyResume });
          assertNoWafOrAuth(item, interceptPattern);
          if (readOnlyResume) assertNoCreditPrompt(item, 'ehire resume');
          captured.push(item);
        }
        if (!matcher || captured.some(matcher)) break;
      }
    }
  }
  return { pageState, captured };
}
