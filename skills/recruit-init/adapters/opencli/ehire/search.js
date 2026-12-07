// ehire search — Search B-side talent pool on 51job (ehire.51job.com) using single-tab navigation.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeSearchRows } from './core.js';
import {
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  captureSingleTabApi,
  normalizeLimit,
  normalizePositiveInteger,
  requireNonEmptyArg,
} from './utils.js';

cli({
  site: 'ehire',
  name: 'search',
  access: 'read',
  description: '前程无忧网才 B 端人才库搜索（ehire.51job.com，复用单 Tab 防 WAF，只读）',
  domain: EHIRE_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'keyword', type: 'string', required: true, positional: true, help: '搜索关键词（取自单岗当前搜索词卡片）' },
    { name: 'city', type: 'string', default: '', help: '城市过滤（可选）' },
    { name: 'page', type: 'int', default: 1, help: '页码（正整数）' },
    { name: 'limit', type: 'int', default: 20, help: '返回条数 (max 50)' },
  ],
  columns: [
    'rank',
    'candidateId',
    'name',
    'age',
    'expYears',
    'degree',
    'city',
    'currentTitle',
    'currentCompany',
    'salary',
    'activeStatus',
  ],
  func: async (page, args) => {
    const keyword = requireNonEmptyArg(args.keyword, 'keyword');
    const pageNum = normalizePositiveInteger(args.page, 1, 'page');
    const limit = normalizeLimit(args.limit, 20, 50, 'limit');
    const cityFilter = String(args.city ?? '').trim();

    const searchUrl = new URL(EHIRE_DEFAULT_ENDPOINTS.searchPage);
    searchUrl.searchParams.set('keyword', keyword);
    searchUrl.searchParams.set('page', String(pageNum));
    if (cityFilter) searchUrl.searchParams.set('city', cityFilter);

    const { captured } = await captureSingleTabApi(page, {
      pageUrl: searchUrl.toString(),
      interceptPattern: 'SearchResume',
      maxWaitSecs: 6,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeSearchRows(payload, limit);
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        document.querySelectorAll('[data-resumeid], [data-userid], .candidate-card, tr[id*="trBaseInfo"]').forEach(el => {
          const cid = el.getAttribute('data-resumeid') || el.getAttribute('data-userid') || el.id || '';
          const nm = el.querySelector('.name, a[id*="aUserName"], [data-field="name"]')?.textContent?.trim() || '';
          if (cid || nm) {
            items.push({
              resumeId: cid.trim() || null,
              candidateName: nm || null,
              age: Number((el.querySelector('.age')?.textContent || '').replace(/[^\\d]/g, '')) || null,
              workYear: el.querySelector('.work-year, .exp')?.textContent?.trim() || null,
              education: el.querySelector('.degree, .edu')?.textContent?.trim() || null,
              area: el.querySelector('.city, .area')?.textContent?.trim() || null,
              lastJobTitle: el.querySelector('.job-title, .position')?.textContent?.trim() || null,
              lastCompany: el.querySelector('.company')?.textContent?.trim() || null,
              expectSalary: el.querySelector('.salary')?.textContent?.trim() || null,
              activeTime: el.querySelector('.active, .status')?.textContent?.trim() || null,
            });
          }
        });
        return { candidates: items };
      }`);
      rows = normalizeSearchRows(domPayload, limit);
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'ehire search',
        `No candidates returned from ehire.51job.com for keyword "${keyword}" (page ${pageNum}).`
      );
    }
    return rows.slice(0, limit);
  },
});
