// zhaopin-hr joblist — Capture B-side job postings via Strategy.INTERCEPT on rd6.zhaopin.com.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeJobRows } from './core.js';
import {
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  interceptZhaopinXhr,
  normalizeLimit,
} from './utils.js';

cli({
  site: 'zhaopin-hr',
  name: 'joblist',
  access: 'read',
  description: '智联招聘企业 B 端在招职位列表（rd6.zhaopin.com，Strategy.INTERCEPT 截获真实 XHR）',
  domain: ZHAOPIN_HR_DOMAIN,
  strategy: Strategy.INTERCEPT,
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

    const { captured } = await interceptZhaopinXhr(page, {
      pageUrl: ZHAOPIN_HR_DEFAULT_ENDPOINTS.joblistPage,
      interceptPattern: 'position',
      maxWaitSecs: 8,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeJobRows(payload, limit);
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        document.querySelectorAll('[data-job-number], [data-position-id], .position-item, .job-row').forEach(el => {
          const jid = el.getAttribute('data-job-number') || el.getAttribute('data-position-id') || el.id || '';
          const jtitle = el.querySelector('.job-title, .position-name, a')?.textContent?.trim() || '';
          if (jid || jtitle) {
            items.push({
              jobNumber: jid.trim() || null,
              positionName: jtitle || null,
              cityName: el.querySelector('.city, .work-city')?.textContent?.trim() || null,
              stateName: el.querySelector('.status, .state')?.textContent?.trim() || 'active',
              unReadCount: Number(el.querySelector('.unread, .badge')?.textContent?.trim() || 0) || 0,
              deliveryCount: Number(el.querySelector('.delivery-count, .total')?.textContent?.trim() || 0) || 0,
              updateTime: el.querySelector('.time, .update-time')?.textContent?.trim() || null,
            });
          }
        });
        return { positionList: items };
      }`);
      rows = normalizeJobRows(domPayload, limit);
    }

    if (statusFilter === 'active') {
      rows = rows.filter(r => !r.status || !/停|关|下线|closed|paused/i.test(r.status));
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'zhaopin-hr joblist',
        'No B-side job postings intercepted from rd6.zhaopin.com. Verify login state or refine intercept pattern after live recon.'
      );
    }
    return rows.slice(0, limit);
  },
});
