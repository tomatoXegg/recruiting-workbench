// ehire chatmsg — Read back conversation messages on ehire.51job.com for daily-gate.mjs commit-greet verification.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeChatMsgRows } from './core.js';
import {
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  captureSingleTabApi,
  normalizeLimit,
  requireNonEmptyArg,
} from './utils.js';

cli({
  site: 'ehire',
  name: 'chatmsg',
  access: 'read',
  description: '回读前程无忧网才 B 端候选人沟通记录（用于 daily-gate.mjs commit-greet --verified-session 核验）',
  domain: EHIRE_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'candidateId', type: 'string', required: true, positional: true, help: '候选人/会话 ID' },
    { name: 'limit', type: 'int', default: 10, help: '回读最近消息条数 (max 50)' },
  ],
  columns: ['sessionId', 'candidateId', 'name', 'sender', 'text', 'sentAt', 'verified'],
  func: async (page, args) => {
    const candidateId = requireNonEmptyArg(args.candidateId, 'candidateId');
    const limit = normalizeLimit(args.limit, 10, 50, 'limit');

    const chatUrl = new URL(EHIRE_DEFAULT_ENDPOINTS.chatPage);
    chatUrl.searchParams.set('candidateId', candidateId);

    const { captured } = await captureSingleTabApi(page, {
      pageUrl: chatUrl.toString(),
      interceptPattern: 'chat',
      maxWaitSecs: 5,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeChatMsgRows(payload, limit, candidateId);
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        const sessionEl = document.querySelector('[data-session-id], [data-chat-id]');
        const activeSession = sessionEl?.getAttribute('data-session-id') || sessionEl?.getAttribute('data-chat-id') || null;
        const peerName = document.querySelector('.chat-peer-name, .candidate-name')?.textContent?.trim() || null;
        document.querySelectorAll('.chat-msg, .message-item, [data-msg-id]').forEach(el => {
          const content = el.querySelector('.msg-text, .content')?.textContent?.trim() || el.textContent?.trim() || '';
          if (content) {
            items.push({
              conversationId: activeSession,
              targetId: ${JSON.stringify(candidateId)},
              candidateName: peerName,
              direction: el.classList.contains('self') || el.classList.contains('mine') ? 'hr' : 'candidate',
              content,
              createTime: el.querySelector('.time, .msg-time')?.textContent?.trim() || null,
            });
          }
        });
        return { messages: items };
      }`);
      rows = normalizeChatMsgRows(domPayload, limit, candidateId);
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'ehire chatmsg',
        `No chat messages found for candidateId "${candidateId}" on ehire.51job.com; greeting is NOT verified.`
      );
    }
    return rows.slice(0, limit);
  },
});
