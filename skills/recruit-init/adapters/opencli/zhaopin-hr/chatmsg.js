// zhaopin-hr chatmsg — Read back IM conversation messages via Strategy.INTERCEPT on rd6.zhaopin.com
// for daily-gate.mjs commit-greet --verified-session verification.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeChatMsgRows } from './core.js';
import {
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  interceptZhaopinXhr,
  normalizeLimit,
  requireNonEmptyArg,
} from './utils.js';

cli({
  site: 'zhaopin-hr',
  name: 'chatmsg',
  access: 'read',
  description: '回读智联招聘企业 B 端 IM 沟通记录（用于 daily-gate.mjs commit-greet --verified-session 核验）',
  domain: ZHAOPIN_HR_DOMAIN,
  strategy: Strategy.INTERCEPT,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'candidateId', type: 'string', required: true, positional: true, help: '候选人/简历编号或会话 ID' },
    { name: 'limit', type: 'int', default: 10, help: '回读最近消息条数 (max 50)' },
  ],
  columns: ['sessionId', 'candidateId', 'name', 'sender', 'text', 'sentAt', 'verified'],
  func: async (page, args) => {
    const candidateId = requireNonEmptyArg(args.candidateId, 'candidateId');
    const limit = normalizeLimit(args.limit, 10, 50, 'limit');

    const chatUrl = new URL(ZHAOPIN_HR_DEFAULT_ENDPOINTS.chatPage);
    chatUrl.searchParams.set('resumeNumber', candidateId);

    const { captured } = await interceptZhaopinXhr(page, {
      pageUrl: chatUrl.toString(),
      interceptPattern: 'message',
      maxWaitSecs: 8,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeChatMsgRows(payload, limit, candidateId);
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        const sessionEl = document.querySelector('[data-conversation-id], [data-session-id]');
        const activeSession = sessionEl?.getAttribute('data-conversation-id') || sessionEl?.getAttribute('data-session-id') || null;
        const peer = document.querySelector('.chat-header .name, .peer-name')?.textContent?.trim() || null;
        document.querySelectorAll('.im-message, .chat-msg, [data-msg-id]').forEach(el => {
          const msgContent = el.querySelector('.msg-content, .content')?.textContent?.trim() || el.textContent?.trim() || '';
          if (msgContent) {
            items.push({
              conversationId: activeSession,
              targetId: ${JSON.stringify(candidateId)},
              peerName: peer,
              direction: el.classList.contains('self') || el.classList.contains('is-me') ? 'hr' : 'candidate',
              msgContent,
              sendTime: el.querySelector('.time, .msg-time')?.textContent?.trim() || null,
            });
          }
        });
        return { msgList: items };
      }`);
      rows = normalizeChatMsgRows(domPayload, limit, candidateId);
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'zhaopin-hr chatmsg',
        `No IM messages intercepted for candidateId "${candidateId}" on rd6.zhaopin.com; greeting is NOT verified.`
      );
    }
    return rows.slice(0, limit);
  },
});
