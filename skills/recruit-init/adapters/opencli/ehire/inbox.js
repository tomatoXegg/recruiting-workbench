// ehire inbox — Read B-side incoming deliveries and unread candidate messages on ehire.51job.com.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeInboxRows } from './core.js';
import {
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  captureSingleTabApi,
  normalizeLimit,
} from './utils.js';

cli({
  site: 'ehire',
  name: 'inbox',
  access: 'read',
  description: '前程无忧网才 B 端收件箱 / 未读投递与消息（ehire.51job.com，只读）',
  domain: EHIRE_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'unread', type: 'bool', default: false, help: '仅返回未读记录' },
    { name: 'job', type: 'string', default: '', help: '按职位 ID 过滤（可选）' },
    { name: 'limit', type: 'int', default: 20, help: '返回条数 (max 100)' },
  ],
  columns: ['candidateId', 'name', 'jobId', 'jobName', 'unreadCount', 'lastMessage', 'updatedAt', 'source'],
  func: async (page, args) => {
    const limit = normalizeLimit(args.limit, 20, 100, 'limit');
    const unreadOnly = Boolean(args.unread);
    const jobFilter = String(args.job ?? '').trim();

    const targetUrl = jobFilter
      ? `${EHIRE_DEFAULT_ENDPOINTS.inboxPage}?jobid=${encodeURIComponent(jobFilter)}`
      : EHIRE_DEFAULT_ENDPOINTS.inboxPage;

    const { captured } = await captureSingleTabApi(page, {
      pageUrl: targetUrl,
      interceptPattern: 'Inbox',
      maxWaitSecs: 5,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeInboxRows(payload, { limit: 100, unreadOnly });
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        document.querySelectorAll('[data-resumeid], [data-userid], .inbox-item, tr[id*="trBaseInfo"]').forEach(el => {
          const cid = el.getAttribute('data-resumeid') || el.getAttribute('data-userid') || el.id || '';
          const nm = el.querySelector('.name, a[id*="aUserName"], [data-field="name"]')?.textContent?.trim() || '';
          if (cid || nm) {
            items.push({
              candidateId: cid.trim() || null,
              name: nm || null,
              jobId: el.getAttribute('data-jobid') || null,
              jobName: el.querySelector('.job-name, [data-field="jobName"]')?.textContent?.trim() || null,
              unreadCount: el.classList.contains('unread') ? 1 : (Number(el.querySelector('.unread-count, .badge')?.textContent?.trim() || 0) || 0),
              lastMessage: el.querySelector('.summary, .last-msg')?.textContent?.trim() || null,
              updatedAt: el.querySelector('.time, .apply-time')?.textContent?.trim() || null,
              source: 'inbox',
            });
          }
        });
        return { inbox: items };
      }`);
      rows = normalizeInboxRows(domPayload, { limit: 100, unreadOnly });
    }

    if (jobFilter) {
      rows = rows.filter(r => !r.jobId || r.jobId === jobFilter);
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'ehire inbox',
        unreadOnly ? 'No unread items found in ehire.51job.com inbox.' : 'No inbox items found in ehire.51job.com.'
      );
    }
    return rows.slice(0, limit);
  },
});
