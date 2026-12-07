// zhaopin-hr resume — Read-only FREE masked/desensitized online resume preview on rd6.zhaopin.com.
// Physically isolated from any credit-consuming download or contact-unlock endpoint.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeResumeRow } from './core.js';
import {
  ZHAOPIN_HR_DEFAULT_ENDPOINTS,
  ZHAOPIN_HR_DOMAIN,
  assertNoCreditPrompt,
  interceptZhaopinXhr,
  requireNonEmptyArg,
} from './utils.js';

cli({
  site: 'zhaopin-hr',
  name: 'resume',
  access: 'read',
  description: '智联招聘企业 B 端免费脱敏在线简历预览（Strategy.INTERCEPT，物理隔离扣点下载/查看联系方式接口）',
  domain: ZHAOPIN_HR_DOMAIN,
  strategy: Strategy.INTERCEPT,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'candidateId', type: 'string', required: true, positional: true, help: '候选人/简历编号（来自 inbox 或 search）' },
  ],
  columns: [
    'candidateId',
    'name',
    'age',
    'expYears',
    'degree',
    'city',
    'expectedSalary',
    'workSummary',
    'educationSummary',
    'skills',
    'desensitized',
    'creditConsumed',
  ],
  func: async (page, args) => {
    const candidateId = requireNonEmptyArg(args.candidateId, 'candidateId');

    const detailUrl = new URL(ZHAOPIN_HR_DEFAULT_ENDPOINTS.resumePage);
    detailUrl.searchParams.set('resumeNumber', candidateId);

    const { captured } = await interceptZhaopinXhr(page, {
      pageUrl: detailUrl.toString(),
      interceptPattern: 'resume',
      maxWaitSecs: 8,
      readOnlyResume: true,
    });

    let resumeRow = null;
    for (const payload of captured) {
      assertNoCreditPrompt(payload, 'zhaopin-hr resume');
      resumeRow = normalizeResumeRow(payload, candidateId);
      if (resumeRow) break;
    }

    if (!resumeRow) {
      const domSnapshot = await page.evaluate(`() => {
        const dialogText = Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal'))
          .map(el => el.textContent || '')
          .join(' ');
        const mainText = (document.querySelector('.resume-detail, .resume-content, main') || document.body)?.innerText || '';
        return {
          dialogText,
          resumeNumber: ${JSON.stringify(candidateId)},
          userName: document.querySelector('.resume-name, .user-name, h1')?.textContent?.trim() || null,
          age: Number((document.querySelector('.age')?.textContent || '').replace(/[^\\d]/g, '')) || null,
          workYears: document.querySelector('.work-years, .exp')?.textContent?.trim() || null,
          eduLevel: document.querySelector('.degree, .edu')?.textContent?.trim() || null,
          cityName: document.querySelector('.city')?.textContent?.trim() || null,
          desiredSalary: document.querySelector('.salary')?.textContent?.trim() || null,
          workDesc: (document.querySelector('.work-experience')?.innerText || mainText.slice(0, 1500)).trim() || null,
          school: document.querySelector('.education')?.innerText?.trim() || null,
          skillTags: document.querySelector('.skills, .tags')?.innerText?.trim() || null,
        };
      }`);
      if (domSnapshot?.dialogText) {
        assertNoCreditPrompt(domSnapshot.dialogText, 'zhaopin-hr resume modal');
      }
      resumeRow = normalizeResumeRow(domSnapshot, candidateId);
    }

    if (!resumeRow) {
      throw new EmptyResultError(
        'zhaopin-hr resume',
        `Free desensitized resume preview unavailable for candidateId "${candidateId}" on rd6.zhaopin.com.`
      );
    }
    return [resumeRow];
  },
});
