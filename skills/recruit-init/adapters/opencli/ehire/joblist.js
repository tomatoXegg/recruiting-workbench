// ehire joblist — List recruiter job postings on 51job B-side (ehire.51job.com).
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeJobRows } from './core.js';
import {
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  captureSingleTabApi,
  normalizeLimit,
} from './utils.js';

cli({
  site: 'ehire',
  name: 'joblist',
  access: 'read',
  description: '前程无忧网才 B 端在招职位列表（ehire.51job.com，复用单 Tab 防 WAF）',
  domain: EHIRE_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'status', type: 'string', default: 'active', help: '职位状态过滤：active / all' },
    { name: 'limit', type: 'int', default: 30, help: '返回条数 (max 100)' },
  ],
  columns: ['jobId', 'jobName', 'city', 'status', 'unreadCount', 'totalCount', 'updatedAt'],
  func: async (page, args) => {
    const limit = normalizeLimit(args.limit, 30, 100, 'limit');
    const statusFilter = String(args.status ?? 'active').toLowerCase();

    const { captured } = await captureSingleTabApi(page, {
      pageUrl: EHIRE_DEFAULT_ENDPOINTS.joblistPage,
      interceptPattern: 'Job',
      maxWaitSecs: 5,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeJobRows(payload, limit);
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        document.querySelectorAll('[data-jobid], tr[id*="job"], .job-item').forEach(el => {
          const id = el.getAttribute('data-jobid') || el.getAttribute('data-id') || el.id || '';
          const titleEl = el.querySelector('a, .job-name, [data-field="jobName"]');
          const title = titleEl ? titleEl.textContent.trim() : '';
          if (id || title) {
            items.push({
              jobId: id.trim() || null,
              jobName: title || null,
              city: el.querySelector('.city, [data-field="city"]')?.textContent?.trim() || null,
              status: el.querySelector('.status, [data-field="status"]')?.textContent?.trim() || 'active',
              unreadCount: Number(el.querySelector('.unread, .badge')?.textContent?.trim() || 0) || 0,
              totalCount: Number(el.querySelector('.total, .count')?.textContent?.trim() || 0) || 0,
              updatedAt: el.querySelector('.time, .date')?.textContent?.trim() || null,
            });
          }
        });
        return { jobs: items };
      }`);
      rows = normalizeJobRows(domPayload, limit);
    }

    if (statusFilter === 'active') {
      rows = rows.filter(r => !r.status || !/停|关|下线|closed|paused/i.test(r.status));
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'ehire joblist',
        'No B-side job postings captured from ehire.51job.com. Verify login state or run live recon to bind exact endpoint.'
      );
    }
    return rows.slice(0, limit);
  },
});
