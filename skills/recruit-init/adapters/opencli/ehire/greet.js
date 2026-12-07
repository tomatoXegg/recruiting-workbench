// ehire greet — Controlled outbound greeting on ehire.51job.com.
// Mandatory --dry-run preview support, hard circuit-breaker on any credit/points deduction modal,
// and explicit --confirm + --auth required before sending. Pair with `opencli ehire chatmsg` + `daily-gate.mjs commit-greet`.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  assertNoCreditPrompt,
  ensureEhireSession,
  navigateSingleTab,
  validateGreetArgs,
} from './utils.js';

cli({
  site: 'ehire',
  name: 'greet',
  access: 'write',
  description: '前程无忧网才 B 端受控打招呼（强制支持 --dry-run、扣点弹层硬熔断，发送后须用 chatmsg 回读核验）',
  domain: EHIRE_DOMAIN,
  strategy: Strategy.UI,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'candidateId', type: 'string', required: true, positional: true, help: '候选人/简历 ID' },
    { name: 'message', type: 'string', required: true, help: '打招呼首句（结合对内档案交互钩子）' },
    { name: 'job', type: 'string', default: '', help: '绑定职位 ID（可选）' },
    { name: 'dry-run', type: 'bool', default: false, help: '仅定位候选人并做扣点熔断预检，绝不点击发送' },
    { name: 'confirm', type: 'bool', default: false, help: '显式确认执行真实发送（未传 --dry-run 时必填）' },
    { name: 'auth', type: 'string', default: '', help: '本轮用户明确授权摘要（真实发送必填，对应 daily-gate.mjs precheck-greet --auth）' },
  ],
  columns: ['candidateId', 'jobId', 'name', 'mode', 'sent', 'creditGuard', 'sessionHint', 'note'],
  func: async (page, args) => {
    const validated = validateGreetArgs(args);
    await ensureEhireSession(page);

    const targetUrl = new URL(EHIRE_DEFAULT_ENDPOINTS.resumePage);
    targetUrl.searchParams.set('hidUserID', validated.candidateId);
    if (validated.jobId) targetUrl.searchParams.set('jobid', validated.jobId);

    const pageState = await navigateSingleTab(page, targetUrl.toString());
    assertNoCreditPrompt(pageState?.bodySnippet ?? '', 'ehire greet pre-check');

    const inspection = await page.evaluate(`() => {
      const dialogText = Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal'))
        .map(el => el.textContent || '')
        .join(' ');
      const targetName = document.querySelector('.resume-name, #lblUserName, h1')?.textContent?.trim() || null;
      const chatTrigger = document.querySelector('[data-action="chat"], [data-testid="ehire-greet-btn"], button.btn-chat, a.btn-chat');
      const triggerLabel = chatTrigger?.textContent?.trim() || null;
      return { dialogText, targetName, hasTrigger: Boolean(chatTrigger), triggerLabel };
    }`);

    assertNoCreditPrompt(`${inspection?.dialogText ?? ''}\n${inspection?.triggerLabel ?? ''}`, 'ehire greet trigger');

    if (validated.dryRun) {
      return [
        {
          candidateId: validated.candidateId,
          jobId: validated.jobId,
          name: inspection?.targetName ?? null,
          mode: 'dry_run',
          sent: false,
          creditGuard: 'passed',
          sessionHint: `opencli ehire chatmsg ${validated.candidateId}`,
          note: inspection?.hasTrigger
            ? 'Dry-run verified target page and credit guard; no message sent.'
            : 'Dry-run checked page and credit guard (UI trigger selector pending live capture); no message sent.',
        },
      ];
    }

    if (!inspection?.hasTrigger) {
      throw new CommandExecutionError(
        'EHIRE_GREET_TRIGGER_NOT_FOUND: Could not find free greet/chat trigger on ehire.51job.com. Complete live selector capture before sending.'
      );
    }

    // Open composer and immediately re-run credit deduction hard circuit-breaker before sending.
    const msgLiteral = JSON.stringify(validated.message);
    const composerState = await page.evaluate(`() => {
      const msgText = ${msgLiteral};
      const btn = document.querySelector('[data-action="chat"], [data-testid="ehire-greet-btn"], button.btn-chat, a.btn-chat');
      if (btn) btn.click();
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal'))
        .map(el => el.textContent || '')
        .join(' ');
      const input = document.querySelector('[data-testid="ehire-chat-input"], textarea.chat-input, [contenteditable="true"]');
      const sendBtn = document.querySelector('[data-testid="ehire-chat-send"], button.btn-send:not([disabled])');
      return {
        dialogs,
        hasInput: Boolean(input),
        hasSendBtn: Boolean(sendBtn),
        msgLength: msgText.length,
      };
    }`);

    assertNoCreditPrompt(composerState?.dialogs ?? '', 'ehire greet modal');

    if (!composerState?.hasInput || !composerState?.hasSendBtn) {
      throw new CommandExecutionError(
        'EHIRE_GREET_COMPOSER_UNAVAILABLE: Chat input or send button not ready after clicking greet trigger. Aborted without sending.'
      );
    }

    await page.evaluate(`() => {
      const msgText = ${msgLiteral};
      const input = document.querySelector('[data-testid="ehire-chat-input"], textarea.chat-input, [contenteditable="true"]');
      if (!input) return false;
      if ('value' in input) {
        input.value = msgText;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        input.textContent = msgText;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const sendBtn = document.querySelector('[data-testid="ehire-chat-send"], button.btn-send:not([disabled])');
      if (sendBtn) sendBtn.click();
      return true;
    }`);

    const postDialogs = await page.evaluate(`() =>
      Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal, .toast, .el-message'))
        .map(el => el.textContent || '')
        .join(' ')
    `);
    assertNoCreditPrompt(postDialogs ?? '', 'ehire greet post-send');

    return [
      {
        candidateId: validated.candidateId,
        jobId: validated.jobId,
        name: inspection?.targetName ?? null,
        mode: 'sent_unverified',
        sent: true,
        creditGuard: 'passed',
        sessionHint: `opencli ehire chatmsg ${validated.candidateId}`,
        note: 'Outbound click submitted. MUST run `opencli ehire chatmsg` to verify session before `daily-gate.mjs commit-greet`.',
      },
    ];
  },
});
