// ehire resume — Read-only FREE masked/desensitized online resume preview on ehire.51job.com.
// Physically isolated from any credit-consuming download or contact-unlock endpoint.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeResumeRow } from './core.js';
import {
  EHIRE_DEFAULT_ENDPOINTS,
  EHIRE_DOMAIN,
  assertNoCreditPrompt,
  captureSingleTabApi,
  requireNonEmptyArg,
} from './utils.js';

cli({
  site: 'ehire',
  name: 'resume',
  access: 'read',
  description: '前程无忧网才 B 端免费脱敏在线简历预览（物理隔离下载简历/查看联系方式扣点接口）',
  domain: EHIRE_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  args: [
    { name: 'candidateId', type: 'string', required: true, positional: true, help: '候选人/简历 ID（来自 inbox 或 search）' },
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

    const previewUrl = new URL(EHIRE_DEFAULT_ENDPOINTS.resumePage);
    previewUrl.searchParams.set('hidUserID', candidateId);

    const { captured } = await captureSingleTabApi(page, {
      pageUrl: previewUrl.toString(),
      interceptPattern: 'ResumeView',
      maxWaitSecs: 5,
      readOnlyResume: true,
    });

    let resumeRow = null;
    for (const payload of captured) {
      assertNoCreditPrompt(payload, 'ehire resume');
      resumeRow = normalizeResumeRow(payload, candidateId);
      if (resumeRow) break;
    }

    if (!resumeRow) {
      const domSnapshot = await page.evaluate(`() => {
        const dialogText = Array.from(document.querySelectorAll('[role="dialog"], .modal, .el-dialog, .ant-modal'))
          .map(el => el.textContent || '')
          .join(' ');
        const mainText = (document.querySelector('#divResume, .resume-detail, main') || document.body)?.innerText || '';
        return {
          dialogText,
          resumeId: ${JSON.stringify(candidateId)},
          candidateName: document.querySelector('.resume-name, #lblUserName, h1')?.textContent?.trim() || null,
          age: Number((document.querySelector('.age, [data-field="age"]')?.textContent || '').replace(/[^\\d]/g, '')) || null,
          workYear: document.querySelector('.work-year, [data-field="workYear"]')?.textContent?.trim() || null,
          topDegree: document.querySelector('.degree, [data-field="degree"]')?.textContent?.trim() || null,
          area: document.querySelector('.city, [data-field="city"]')?.textContent?.trim() || null,
          expectSalary: document.querySelector('.salary, [data-field="salary"]')?.textContent?.trim() || null,
          workExperience: (document.querySelector('.work-experience, #divWork')?.innerText || mainText.slice(0, 1500)).trim() || null,
          school: document.querySelector('.education, #divEdu')?.innerText?.trim() || null,
          keywords: document.querySelector('.skills, .tags')?.innerText?.trim() || null,
        };
      }`);
      if (domSnapshot?.dialogText) {
        assertNoCreditPrompt(domSnapshot.dialogText, 'ehire resume modal');
      }
      resumeRow = normalizeResumeRow(domSnapshot, candidateId);
    }

    if (!resumeRow) {
      throw new EmptyResultError(
        'ehire resume',
        `Free desensitized resume preview unavailable for candidateId "${candidateId}" on ehire.51job.com.`
      );
    }
    return [resumeRow];
  },
});
