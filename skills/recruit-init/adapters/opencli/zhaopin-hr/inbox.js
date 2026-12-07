// zhaopin-hr inbox — Capture B-side IM sessions & incoming deliveries via Strategy.INTERCEPT on rd6.zhaopin.com.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeInboxRows } from './core.js';
import {
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  interceptZhaopinXhr,
  normalizeLimit,
} from './utils.js';

cli({
  site: 'zhaopin-hr',
  name: 'inbox',
  access: 'read',
  description: '智联招聘企业 B 端未读沟通与投递列表（rd6.zhaopin.com，Strategy.INTERCEPT，只读）',
  domain: ZHAOPIN_HR_DOMAIN,
  strategy: Strategy.INTERCEPT,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'unread', type: 'bool', default: false, help: '仅返回未读会话/投递' },
    { name: 'job', type: 'string', default: '', help: '按职位 ID 过滤（可选）' },
    { name: 'limit', type: 'int', default: 20, help: '返回条数 (max 100)' },
  ],
  columns: ['candidateId', 'name', 'jobId', 'jobName', 'unreadCount', 'lastMessage', 'updatedAt', 'source'],
  func: async (page, args) => {
    const limit = normalizeLimit(args.limit, 20, 100, 'limit');
    const unreadOnly = Boolean(args.unread);
    const jobFilter = String(args.job ?? '').trim();

    const { captured } = await interceptZhaopinXhr(page, {
      pageUrl: ZHAOPIN_HR_DEFAULT_ENDPOINTS.inboxPage,
      interceptPattern: 'session',
      maxWaitSecs: 8,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeInboxRows(payload, { limit: 100, unreadOnly });
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        document.querySelectorAll('[data-resume-number], [data-session-id], .session-item, .im-item').forEach(el => {
          const cid = el.getAttribute('data-resume-number') || el.getAttribute('data-candidate-id') || el.id || '';
          const nm = el.querySelector('.name, .user-name')?.textContent?.trim() || '';
          if (cid || nm) {
            items.push({
              resumeNumber: cid.trim() || null,
              userName: nm || null,
              jobNumber: el.getAttribute('data-job-number') || null,
              positionName: el.querySelector('.job-name, .position-name')?.textContent?.trim() || null,
              unReadCount: Number(el.querySelector('.unread-badge, .badge')?.textContent?.trim() || 0) || (el.classList.contains('unread') ? 1 : 0),
              lastMsgContent: el.querySelector('.last-msg, .summary')?.textContent?.trim() || null,
              lastMsgTime: el.querySelector('.time, .msg-time')?.textContent?.trim() || null,
              channel: 'im',
            });
          }
        });
        return { sessions: items };
      }`);
      rows = normalizeInboxRows(domPayload, { limit: 100, unreadOnly });
    }

    if (jobFilter) {
      rows = rows.filter(r => !r.jobId || r.jobId === jobFilter);
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'zhaopin-hr inbox',
        unreadOnly ? 'No unread IM sessions found on rd6.zhaopin.com.' : 'No IM sessions or deliveries found on rd6.zhaopin.com.'
      );
    }
    return rows.slice(0, limit);
  },
});
