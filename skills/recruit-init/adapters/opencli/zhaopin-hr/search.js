// zhaopin-hr search — Capture B-side talent search results via Strategy.INTERCEPT on rd6.zhaopin.com.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeSearchRows } from './core.js';
import {
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  interceptZhaopinXhr,
  normalizeLimit,
  normalizePositiveInteger,
  requireNonEmptyArg,
} from './utils.js';

cli({
  site: 'zhaopin-hr',
  name: 'search',
  access: 'read',
  description: '智联招聘企业 B 端人才搜索（rd6.zhaopin.com，Strategy.INTERCEPT 截获真实签名 XHR，只读）',
  domain: ZHAOPIN_HR_DOMAIN,
  strategy: Strategy.INTERCEPT,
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

    const searchUrl = new URL(ZHAOPIN_HR_DEFAULT_ENDPOINTS.searchPage);
    searchUrl.searchParams.set('keyword', keyword);
    searchUrl.searchParams.set('page', String(pageNum));
    if (cityFilter) searchUrl.searchParams.set('city', cityFilter);

    const { captured } = await interceptZhaopinXhr(page, {
      pageUrl: searchUrl.toString(),
      interceptPattern: 'search',
      maxWaitSecs: 8,
    });

    let rows = [];
    for (const payload of captured) {
      rows = normalizeSearchRows(payload, limit);
      if (rows.length > 0) break;
    }

    if (rows.length === 0) {
      const domPayload = await page.evaluate(`() => {
        const items = [];
        document.querySelectorAll('[data-resume-number], .talent-card, .resume-card').forEach(el => {
          const cid = el.getAttribute('data-resume-number') || el.getAttribute('data-id') || el.id || '';
          const nm = el.querySelector('.name, .user-name')?.textContent?.trim() || '';
          if (cid || nm) {
            items.push({
              resumeNumber: cid.trim() || null,
              userName: nm || null,
              age: Number((el.querySelector('.age')?.textContent || '').replace(/[^\\d]/g, '')) || null,
              workYears: el.querySelector('.work-years, .exp')?.textContent?.trim() || null,
              eduLevel: el.querySelector('.degree, .edu')?.textContent?.trim() || null,
              cityName: el.querySelector('.city')?.textContent?.trim() || null,
              jobTitle: el.querySelector('.job-title, .position')?.textContent?.trim() || null,
              companyName: el.querySelector('.company')?.textContent?.trim() || null,
              desiredSalary: el.querySelector('.salary')?.textContent?.trim() || null,
              activeTag: el.querySelector('.active-tag, .status')?.textContent?.trim() || null,
            });
          }
        });
        return { talents: items };
      }`);
      rows = normalizeSearchRows(domPayload, limit);
    }

    if (rows.length === 0) {
      throw new EmptyResultError(
        'zhaopin-hr search',
        `No candidates intercepted on rd6.zhaopin.com for keyword "${keyword}" (page ${pageNum}).`
      );
    }
    return rows.slice(0, limit);
  },
});
