# OpenCLI B 端自定义 Adapter（`ehire` & `zhaopin-hr`）

本目录存放 **51job 网才 B 端（`ehire`，`ehire.51job.com`）** 与 **智联招聘企业 B 端（`zhaopin-hr`，`rd6.zhaopin.com`）** 的 OpenCLI 自定义 Adapter 源码与站点记忆种子。

## 硬性红线（代码级强制）

1. **严禁混用 C 端**：
   - `ehire` 仅允许访问 `ehire.51job.com`（代码拦截 `we.51job.com` / `search.51job.com` / `www.51job.com` 等 C 端域名；绝不复用 OpenCLI 内置 `51job`）。
   - `zhaopin-hr` 仅允许访问 `rd6.zhaopin.com` 及智联 B 端 API 域（代码拦截 `www.zhaopin.com` / `sou.zhaopin.com` 等 C 端域名）。
2. **严禁无头模式**：
   - 所有命令声明 `browser: true` + `siteSession: 'persistent'`，仅通过 OpenCLI Browser Bridge 复用本机真实有头 Chrome 登录态。
   - `ehire` 复用单 Tab 原地导航降阿里云 WAF 滑块触发率，命中 WAF / 滑块 / 登录页立刻熔断停手，不重试。
   - `zhaopin-hr` 优先使用 `Strategy.INTERCEPT` 截获真实浏览器发出的签名 XHR（`x-zp-*`），不伪造签名。
3. **扣点与外发物理隔离**：
   - `resume`（`access: 'read'`）仅查看免费脱敏在线简历，硬编码黑名单拦截 `download` / `unlock` / `contact` / `phone` / `deduct` / `pay` 等扣点路径及扣点弹层，固定返回 `desensitized: true, creditConsumed: 0`。
   - `greet`（`access: 'write'`）默认拦截真实发送，强制支持 `--dry-run`；真实发送必须同时传 `--confirm` 与 `--auth "<本轮用户授权原话>"`，并在打开弹层前后对扣点/充值/下载数/智联币提示执行硬熔断；发送后必须用 `chatmsg` 回读再过 `daily-gate.mjs commit-greet`。

## 命令契约（每站点 6 条）

| 命令 | `access` | 用途 | 备注 |
|---|---|---|---|
| `joblist` | `read` | 在招职位列表 | 获取 `jobId` |
| `inbox` | `read` | 未读投递与消息（`--unread`） | 只读 |
| `search` | `read` | B 端人才库搜索（`<keyword>`） | 只读，分页 + 限流 |
| `resume` | `read` | 免费脱敏在线简历预览（`<candidateId>`） | 物理隔离扣点接口 |
| `chatmsg` | `read` | 回读会话记录（`<candidateId>`） | 对接 `daily-gate.mjs commit-greet --verified-session` |
| `greet` | `write` | 受控打招呼（`<candidateId> --message ...`） | 必须先 `--dry-run`，扣点弹层硬熔断 |

## 安装同步到本机 `~/.opencli`

```bash
node skills/recruit-init/scripts/sync-opencli-adapters.mjs
# 仅检查不写入
node skills/recruit-init/scripts/sync-opencli-adapters.mjs --check
# 同步后核验命令发现
opencli list | grep -E "ehire|zhaopin-hr"
```

## 线上真机抓包与 QA 验收测试手册

当前 adapter 已完成完整契约、安全护栏与离线单测；真实站点的精确 API URL 与 DOM 选择器需在测试机有头 Chrome 登录对应企业 B 端后台后实测核验。以下是给测试同事的完整验收步骤：

### 1. 离线回归测试（无需登录账号）

```bash
# 1) 全量仓库护栏 + 单测 + Shell 回归（如环境 TMPDIR 经 /tmp 软链且时区非东八区，建议显式指定）
TZ=Asia/Shanghai TMPDIR="$(realpath "${TMPDIR:-/tmp}")" npm run check

# 2) 专项单测：B/C 端隔离、扣点硬熔断、--dry-run、daily-gate/keywords 四渠道校验
node --test tests/opencli-adapters.test.mjs
bash tests/install-dependencies.test.sh
```

### 2. 测试机安装与同步 OpenCLI Adapter

```bash
# 安装或升级 OpenCLI
npm install -g @jackwener/opencli
# 将本仓库 ehire / zhaopin-hr adapter 与 sites 种子同步到 ~/.opencli/
node skills/recruit-init/scripts/sync-opencli-adapters.mjs
# 检查是否加载成功（应出现 ehire/* 与 zhaopin-hr/* 共 12 条命令）
opencli list | grep -E "ehire|zhaopin-hr"
opencli ehire -h
opencli zhaopin-hr -h
```

然后在测试机真实有头 Chrome 中：
1. 安装并启用 OpenCLI `Browser Bridge` Chrome 扩展，终端执行 `opencli doctor` 确认 `[OK] Daemon` 与 `[OK] Extension` 全绿。
2. 在同一 Chrome 窗口手动登录企业 B 端后台（若遇阿里云 WAF 滑块或短信验证请人工完成）：
   - 51job 网才 B 端：`https://ehire.51job.com`
   - 智联招聘企业 B 端：`https://rd6.zhaopin.com`

### 3. 真机只读冒烟测试（零扣点、安全）

先只测以下 **只读命令**，确认不消耗任何简历下载点/畅聊权益：

```bash
# 51job 网才 B 端（ehire）
opencli ehire joblist -f json
opencli ehire inbox --unread -f json
opencli ehire search "Java" --limit 5 -f json
opencli ehire resume "<candidateId>" -f json     # 核验返回 desensitized: true, creditConsumed: 0
opencli ehire chatmsg "<candidateId>" -f json

# 智联企业 B 端（zhaopin-hr）
opencli zhaopin-hr joblist -f json
opencli zhaopin-hr inbox --unread -f json
opencli zhaopin-hr search "Java" --limit 5 -f json
opencli zhaopin-hr resume "<candidateId>" -f json # 核验返回 desensitized: true, creditConsumed: 0
opencli zhaopin-hr chatmsg "<candidateId>" -f json
```

### 4. 受控写操作安全测试（先 `--dry-run`，勿直接真发）

```bash
# 仅预览，不发送、不扣点
opencli ehire greet "<candidateId>" --message "你好，看到你的经历很匹配" --dry-run -f json
opencli zhaopin-hr greet "<candidateId>" --message "你好，看到你的经历很匹配" --dry-run -f json

# 负向校验：不带 --dry-run 且不带 --confirm/--auth 时必须被代码直接拦截报错
opencli ehire greet "<candidateId>" --message "test" -f json
```

### 5. 若真实站点的页面路由或 XHR 接口路径有差异

两个 adapter 均会读取 `~/.opencli/sites/<site>/endpoints.json` 覆盖默认路径（且 `sync-opencli-adapters.mjs` 不会覆盖测试机已调好的 `sites/` 文件）：

1. 用 OpenCLI 侦察当前账号的真实页面与 XHR：
   ```bash
   opencli browser analyze https://ehire.51job.com/Jobs/JobSearchPost.aspx --trace on --keep-tab true --window foreground
   opencli browser analyze https://rd6.zhaopin.com/app/position/list --trace on --keep-tab true --window foreground
   ```
2. 将抓到的真实页面路径或接口 URL 填入 `~/.opencli/sites/ehire/endpoints.json` 或 `~/.opencli/sites/zhaopin-hr/endpoints.json` 复测。
3. 验证通过后，可运行 `opencli browser verify --write-fixture` 并将确认后的脱敏接口路径/字段差异反馈回本 PR，供开发同步更新默认种子。

### 6. Phase 0 邮箱被动投递测试（可选）

在 51job 网才 / 智联企业端后台开启“新投递简历抄送/转发至飞书邮箱”，收到测试简历邮件后，按 `skills/resume-review/SKILL.md` 中的 `+triage --query "51job"` / `"zhaopinmail"` / `"zhaopin"` 核验能否正确识别发件域白名单、过滤营销 EDM 并落盘评估。
