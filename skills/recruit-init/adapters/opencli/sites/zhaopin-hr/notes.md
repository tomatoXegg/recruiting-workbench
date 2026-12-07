# zhaopin-hr (智联招聘企业 B 端: rd6.zhaopin.com) Site Memory

## Seed Notes (pending live Browser Bridge capture)

- **B-side only**: Strictly target `rd6.zhaopin.com` (and approved B-side API subdomains). Never touch C-side `www.zhaopin.com` / `sou.zhaopin.com`.
- **Strategy.INTERCEPT first**: Zhaopin B-side APIs attach dynamic JS signatures (`x-zp-*` headers). Never attempt to forge signatures from Node; install XHR interceptor and capture authentic browser responses via headful Chrome Browser Bridge.
- **Zero credit consumption on read**: `resume` only inspects free masked/desensitized preview and physically blocks any download/contact/Zhaopin-coin deduction URL or modal.
- **Live recon checklist**:
  1. Confirm `opencli doctor` passes with Chrome Browser Bridge connected.
  2. Log in manually to `https://rd6.zhaopin.com` in headful Chrome.
  3. Run `opencli browser analyze https://rd6.zhaopin.com/app/position/list --trace on --keep-tab true --window foreground`.
  4. Record exact intercepted XHR path patterns & field mappings in `endpoints.json` (`verified_at`), then run `opencli browser verify zhaopin-hr/<cmd> --write-fixture` for `joblist`, `inbox`, `search`, `resume`, `chatmsg`.
