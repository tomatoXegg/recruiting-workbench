// zhaopin-hr greet — Controlled outbound greeting on rd6.zhaopin.com.
// Mandatory --dry-run preview support, hard circuit-breaker on any credit/points/Zhaopin-coin modal,
// and explicit --confirm + --auth required before sending. Pair with `opencli zhaopin-hr chatmsg` + `daily-gate.mjs commit-greet`.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  assertNoCreditPrompt,
  assertNoRiskOrAuth,
  ensureZhaopinSession,
  guardUrl,
  validateGreetArgs,
} from './utils.js';

cli({
  site: 'zhaopin-hr',
  name: 'greet',
  access: 'write',
  description: '智联招聘企业 B 端受控打招呼（强制支持 --dry-run、扣点/智联币弹层硬熔断，发送后须用 chatmsg 回读核验）',
  domain: ZHAOPIN_HR_DOMAIN,
  strategy: Strategy.UI,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'candidateId', type: 'string', required: true, positional: true, help: '候选人/简历编号' },
    { name: 'message', type: 'string', required: true, help: '打招呼首句（结合对内档案交互钩子）' },
    { name: 'job', type: 'string', default: '', help: '绑定职位 ID（可选）' },
    { name: 'dry-run', type: 'bool', default: false, help: '仅定位候选人并做扣点熔断预检，绝不点击发送' },
    { name: 'confirm', type: 'bool', default: false, help: '显式确认执行真实发送（未传 --dry-run 时必填）' },
    { name: 'auth', type: 'string', default: '', help: '本轮用户明确授权摘要（真实发送必填，对应 daily-gate.mjs precheck-greet --auth）' },
  ],
  columns: ['candidateId', 'jobId', 'name', 'mode', 'sent', 'creditGuard', 'sessionHint', 'note'],
  func: async (page, args) => {
    const validated = validateGreetArgs(args);
    await ensureZhaopinSession(page);

    const targetUrl = new URL(ZHAOPIN_HR_DEFAULT_ENDPOINTS.resumePage);
    targetUrl.searchParams.set('resumeNumber', validated.candidateId);
    if (validated.jobId) targetUrl.searchParams.set('jobNumber', validated.jobId);

    const safeUrl = guardUrl(targetUrl.toString());
    await page.goto(safeUrl);

    const pageState = await page.evaluate(`() => ({
      url: location.href,
      title: document.title || '',
      bodySnippet: (document.body?.innerText || '').slice(0, 1200)
    })`);
    if (pageState?.url) guardUrl(pageState.url);
    assertNoRiskOrAuth(`${pageState?.url ?? ''}\n${pageState?.title ?? ''}\n${pageState?.bodySnippet ?? ''}`, 'zhaopin-hr greet');
    assertNoCreditPrompt(pageState?.bodySnippet ?? '', 'zhaopin-hr greet pre-check');

    const inspection = await page.evaluate(`() => {
      const dialogText = Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal'))
        .map(el => el.textContent || '')
        .join(' ');
      const targetName = document.querySelector('.resume-name, .user-name, h1')?.textContent?.trim() || null;
      const chatTrigger = document.querySelector('[data-testid="zhaopin-greet-btn"], [data-action="greet"], button.btn-greet, button.btn-chat');
      const triggerLabel = chatTrigger?.textContent?.trim() || null;
      return { dialogText, targetName, hasTrigger: Boolean(chatTrigger), triggerLabel };
    }`);

    assertNoCreditPrompt(`${inspection?.dialogText ?? ''}\n${inspection?.triggerLabel ?? ''}`, 'zhaopin-hr greet trigger');

    if (validated.dryRun) {
      return [
        {
          candidateId: validated.candidateId,
          jobId: validated.jobId,
          name: inspection?.targetName ?? null,
          mode: 'dry_run',
          sent: false,
          creditGuard: 'passed',
          sessionHint: `opencli zhaopin-hr chatmsg ${validated.candidateId}`,
          note: inspection?.hasTrigger
            ? 'Dry-run verified target page and credit guard; no message sent.'
            : 'Dry-run checked page and credit guard (UI trigger selector pending live capture); no message sent.',
        },
      ];
    }

    if (!inspection?.hasTrigger) {
      throw new CommandExecutionError(
        'ZHAOPIN_GREET_TRIGGER_NOT_FOUND: Could not find free greet/chat trigger on rd6.zhaopin.com. Complete live selector capture before sending.'
      );
    }

    const msgLiteral = JSON.stringify(validated.message);
    const composerState = await page.evaluate(`() => {
      const msgText = ${msgLiteral};
      const btn = document.querySelector('[data-testid="zhaopin-greet-btn"], [data-action="greet"], button.btn-greet, button.btn-chat');
      if (btn) btn.click();
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal'))
        .map(el => el.textContent || '')
        .join(' ');
      const input = document.querySelector('[data-testid="zhaopin-chat-input"], textarea.im-input, [contenteditable="true"]');
      const sendBtn = document.querySelector('[data-testid="zhaopin-chat-send"], button.btn-send:not([disabled])');
      return {
        dialogs,
        hasInput: Boolean(input),
        hasSendBtn: Boolean(sendBtn),
        msgLength: msgText.length,
      };
    }`);

    assertNoCreditPrompt(composerState?.dialogs ?? '', 'zhaopin-hr greet modal');

    if (!composerState?.hasInput || !composerState?.hasSendBtn) {
      throw new CommandExecutionError(
        'ZHAOPIN_GREET_COMPOSER_UNAVAILABLE: IM input or send button not ready after clicking greet trigger. Aborted without sending.'
      );
    }

    await page.evaluate(`() => {
      const msgText = ${msgLiteral};
      const input = document.querySelector('[data-testid="zhaopin-chat-input"], textarea.im-input, [contenteditable="true"]');
      if (!input) return false;
      if ('value' in input) {
        input.value = msgText;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        input.textContent = msgText;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const sendBtn = document.querySelector('[data-testid="zhaopin-chat-send"], button.btn-send:not([disabled])');
      if (sendBtn) sendBtn.click();
      return true;
    }`);

    const postDialogs = await page.evaluate(`() =>
      Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal, .toast, .el-message'))
        .map(el => el.textContent || '')
        .join(' ')
    `);
    assertNoCreditPrompt(postDialogs ?? '', 'zhaopin-hr greet post-send');

    return [
      {
        candidateId: validated.candidateId,
        jobId: validated.jobId,
        name: inspection?.targetName ?? null,
        mode: 'sent_unverified',
        sent: true,
        creditGuard: 'passed',
        sessionHint: `opencli zhaopin-hr chatmsg ${validated.candidateId}`,
        note: 'Outbound click submitted. MUST run `opencli zhaopin-hr chatmsg` to verify session before `daily-gate.mjs commit-greet`.',
      },
    ];
  },
});
