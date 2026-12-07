# ehire (51job 网才 B 端: ehire.51job.com) Site Memory

## Seed Notes (pending live Browser Bridge capture)

- **B-side only**: Strictly target `ehire.51job.com`. Never reuse OpenCLI's built-in C-side `51job` (`we.51job.com`).
- **Headful single-tab discipline**: All commands declare `browser: true` and `siteSession: 'persistent'`. Navigate in-place on a single tab to minimize Alibaba Cloud WAF (`nc_1_n1z` / `punish?x5secdata`) slider challenges.
- **Stop on WAF**: On any slider/captcha/login redirect, stop immediately and ask the user to resolve in headful Chrome. Never retry in a loop.
- **Zero credit consumption on read**: `resume` only inspects free masked/desensitized preview and blocks any download/contact/credit URL or modal.
- **Live recon checklist**:
  1. Confirm `opencli doctor` passes with Chrome Browser Bridge connected.
  2. Log in manually to `https://ehire.51job.com` in headful Chrome.
  3. Run `opencli browser analyze https://ehire.51job.com/Jobs/JobSearchPost.aspx --trace on --keep-tab true --window foreground`.
  4. Verify exact XHR URLs & field mappings, update `endpoints.json` (`verified_at`), then run `opencli browser verify ehire/<cmd> --write-fixture` for `joblist`, `inbox`, `search`, `resume`, `chatmsg`.
