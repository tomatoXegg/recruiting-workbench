---
name: recruit-daily
description: >
  每日招聘流水线：把"查 boss+猎聘(+可选 51job 网才 ehire / 智联企业端 zhaopin-hr)未读 → 多通道主动寻源 → 硬规则初筛 → 打招呼 → 补台账 → 出日报"
  串成一条流水线。当用户说"处理今天的招聘"、"有没有未处理人选"、"帮我找找 X 岗的人"、
  "给合适的人打招呼"、"出今天的招聘日报"，或在招聘工作区做任何寻源/初筛/建档动作时使用。
---

# recruit-daily —— 每日招聘流水线

每日主力动作：把 Boss 直聘 + 猎聘（以及可选接入的 51job 网才 B 端 `opencli ehire` + 智联企业 B 端 `opencli zhaopin-hr`）的「查未读 → 主动寻源 → 初筛 → 打招呼 → 建档 → 出日报」串成一条流水线。

网页开工（默认）：确认用户招聘工作区后，按 [`../recruit-board/references/hosts.md`](../recruit-board/references/hosts.md) 统一接入；脚本可用时为 `daily` 先 start、保存 run id 并进入真实步骤，在耗时寻源前确认服务并打开或复用网页，同时交付本轮链接。步骤、降级和记录命令遵循 [`共享进度协议`](../recruit-board/references/progress.md)，按下方完成判据结束各步，跳步写理由，整轮无法继续而等待授权时记 `wait`。

在 unread / screen / greet 等实际步骤中每处理完一人就及时写 `result`，初筛未通过、失败或跳过也写理由，未核实发送不记成功。按 [`跨轮事项与重点`](../recruit-board/references/decisions.md) 开工先读未解决事项和待执行动作；主动任务标 `manual`，定时巡检标 `scheduled`。需要用户拍板时登记独立事项并把返回的 `decisionId` 关联收据；只暂停依赖该决定的动作，其余已授权工作继续。有价值的核实进展立即记 `highlight`；新事项和重点按共享契约写已核实的 `context`，人选使用 `scope:candidate` 与 `candidateId=JSON.stringify([姓名,原岗位])`，岗位／工作区问题分别标 scope，不凭自由文本猜关联。重点的 `details` 只记适用的核实细节，最多 8 项短文本；旧格式仍可读。收尾在结束 run 前写 `summary`，没有变化也明确记录，不能把未记录当成无变化。

普通巡检的执行范围以调度任务原指令为准：只读巡检不会因发现待执行动作获得外发权限。本轮持续打招呼授权不跨轮继承；续办前核对具体授权是否仍有效、动作是否已经完成。用户拍板后更新独立事项，并分别记录标准／台账同步和实际动作结果；不需要重开已经结束的 run。

**这是编排文档**：CLI 命令细节见 [`references/channels.md`](references/channels.md)，
台账与日报格式见 [`references/ledger-and-report.md`](references/ledger-and-report.md)，
日报卡片推送见 [`references/daily-card.md`](references/daily-card.md)。
本文档只管「顺序、判断、跨渠道协同、安全」。

## 铁律：单岗聚焦 + 渐进加载 + 硬脚本门禁（前步未过，后步禁行）

开工**先读**（都在工作区根下）：
- `CONTEXT.md` —— 极简总控开关（单岗聚焦：同一时间默认仅 1 个 `在招` 主攻岗，第七节待定清单必须为空）。
- `AGENTS.md` —— 分工与硬门禁红线。

针对今天聚焦的**唯一目标岗位**，必须先过开工门禁并拉取精简单岗上下文包（不加载任何无关岗位，也不读 `docs/CHANGELOG.md` 与冷日志）：

```bash
node skills/recruit-board/scripts/daily-gate.mjs check-step --workspace "<workspace>" --target-step sourcing --role "<role_id或岗位名>"
node skills/recruit-board/scripts/role-context.mjs --workspace "<workspace>" --role "<role_id或岗位名>" --mode brief --require-ready
```

若 `check-step` 或 `--require-ready` 报错（如 `MULTI_ACTIVE_ROLES`、`PENDING_DECISIONS_IN_CONTEXT`、`ROLE_TEMPLATE_UNFILLED`），**立即停手**，先用 `workspace.mjs focus` / `clean-context` 或单开 `/recruit-grill` 会话补齐标准，禁止硬跑或现场编词。

## 主流程（按需跳步）

Boss 与猎聘的寻源、查未读和读简历必须通过 `boss` / `liepin` CLI 执行；已接入前程无忧网才 B 端 / 智联企业 B 端时，必须通过 OpenCLI 自定义 B 端 adapter（`opencli ehire` / `opencli zhaopin-hr`，严禁复用 C 端 `opencli 51job` 或无头模式）执行，不得降级为宿主自带浏览器工具（如 Cindy `user-browser`），原因与后台运行规则见 [`references/channels.md`](references/channels.md)。

1. **查未处理**：
   - `boss list --unread`（角标 > 0 才有）
   - `liepin chatlist --json`，过滤 `unread_count` 非 "0"。
   - （可选，已接入 OpenCLI B 端且 `opencli doctor` 通过时）：`opencli ehire inbox --unread --format json`、`opencli zhaopin-hr inbox --unread --format json`。
   - **当前聚焦岗位的未读**：按单岗硬条件表当场判定并走 `ledger.mjs upsert` 落台账（绝不自动点"不合适"）。
   - **其他未梳理岗位的未读**：不污染 `CONTEXT.md`，也不建散落 `inbox-*.md`，统一走 `ledger.mjs upsert --inbox --status 待确认` 暂存入台账。

2. **锁定今日单一聚焦岗位**：读 `roles.mjs list`，确保只有 1 个目标岗处于 `在招`（需切换时跑 `workspace.mjs focus --workspace "<workspace>" --role "<role_id>"`），并运行 `daily-gate.mjs check-step --target-step sourcing`。

3. **双通道 × 双入口寻源 + 当场初筛闭环（搜→筛→落台账同一口气）**：
   - 搜索词只取自 `role-context.mjs --mode brief --require-ready` 输出的 `## 当前搜索词卡片`，禁止现场编词。
   - **每拉一页立刻判定、立刻写台账**（`ledger.mjs upsert` 或 `batch-upsert`），禁止先全拉完再慢慢筛导致 15 分钟快照过期成死账。
   - 严禁留下悬空 `未初筛` / `待初筛` 过夜（否则 `report.mjs` 会硬拦截）。

4. **硬规则初筛**：严格套 `role-context.mjs --mode brief` 输出的**单岗硬条件表** + **命脉技能** + **排除信号**，结果先写入台账（`初筛通过` / `初筛不合适` / `待确认`）。

5. **打招呼（必须过硬门禁，严禁先打后筛或漏入账）**：
   - 打招呼前**必须先过硬门禁**：
     ```bash
     node skills/recruit-board/scripts/daily-gate.mjs precheck-greet --workspace "<workspace>" --role "<role_id>" --name "<姓名>" --auth "<本轮用户授权原话>" [--channel boss|liepin|ehire|zhaopin-hr] --run "<runId>"
     ```
     门禁会自动校验：① 已有本轮明确授权；② 候选人已在台账且状态为 `初筛通过`（未入账/已排除/已触达直接退出码 `2` 拦截）；③ 若传 `--channel`，自动拦截 C 端误用（`51job`/`zhaopin`）并返回 B 端安全策略与本岗 `交互钩子` 用于差异化话术。
   - **51job 网才（`ehire`）与智联企业端（`zhaopin-hr`）额外红线**：先跑 `opencli <ehire|zhaopin-hr> greet <candidateId> --message "<话术>" --dry-run` 验证定位与扣点熔断；真实发送必须显式带 `--confirm --auth "<本轮授权>"`，遇任何扣点/下载数/智联币弹层硬熔断并立即停手回报用户。
   - 平台发送并回读 `boss list` / `liepin chatmsg` / `opencli ehire chatmsg <candidateId>` / `opencli zhaopin-hr chatmsg <candidateId>` 核实会话建立后，**必须**调用原子提交命令同时推进台账与 `greet` 收据：
     ```bash
     node skills/recruit-board/scripts/daily-gate.mjs commit-greet --workspace "<workspace>" --role "<role_id>" --name "<姓名>" --verified-session "<平台会话回读证据>" [--channel boss|liepin|ehire|zhaopin-hr] --run "<runId>"
     ```

6. **核验台账闭环** `02-sourcing/dedup-ledger.csv`（唯一事实源）：
   - 严禁手拼或手改 CSV 行。通过 `ledger.mjs stats --workspace "<workspace>" --role "<role_id>" --round-prefix "YYYYMMDD"` 核对本轮人数，确保 `transientUnscreenedCount === 0`。

7. **台账自动生成日报（禁止手算数字）**：
   - 先过门禁并直接由脚本从台账与 `decisions/` 生成 `runtime/reports/YYYY-MM-DD.md`：
     ```bash
     node skills/recruit-board/scripts/report.mjs generate --workspace "<workspace>" --date "YYYY-MM-DD" --role "<role_id>" --run "<runId>" --headline "<一句话总结>" --channel-notes "<渠道观察>"
     ```
   - 若存在未入账收据或未闭环待初筛，`report.mjs` 直接退出码 `2` 拦截。若需发飞书云文档，再基于生成的 `runtime/reports/YYYY-MM-DD.md` 上传。

8. **推日报卡片（可选补充）**：没 IM 通道 → 记 `skip --reason "无 IM 通道"`，别伪造推送。

9. **一键回填搜索词热卡与冷日志 + 收尾关单门禁**：
   - 跑完寻源后**必须**执行一键回填（同时追加冷日志并原地覆写 ≤15 行热卡，自动校验 `_internal` ≤ 20 KB；`--channel` 按实际跑过的渠道填 `boss+liepin`、`boss+liepin+ehire+zhaopin-hr`、`ehire`、`zhaopin-hr` 等，禁止填 C 端名 `51job`/`zhaopin`）：
     ```bash
     node skills/recruit-board/scripts/keywords.mjs backfill --workspace "<workspace>" --role "<role_id>" --round "<轮次如R1>" --channel "boss+liepin" --valid "<有效词>" --invalid "<无效词>" --positive "<积极信号>" --reject "<拒绝模式>" --date "YYYY-MM-DD" --run "<runId>"
     ```
   - 结束本轮 `complete` 前**必须通过收尾硬门禁**（校验日报存在、台账同步、词卡已回填）：
     ```bash
     node skills/recruit-board/scripts/daily-gate.mjs check-step --workspace "<workspace>" --target-step complete --role "<role_id>" --run "<runId>" --date "YYYY-MM-DD"
     ```

## 打招呼安全规则（对外不可逆，最重要）

- **默认逐个/批量打招呼前必须用户确认**（不群发）。用户在本轮**明确授权**"合适的直接打招呼"
  即视为本轮的持续授权，可直接打，但**逐一回报**打了谁；跨轮不自动延续，明天要重新授权。
- **boss 搜索池打招呼没有自动模式**（`--greet auto` 不存在）：只能 `boss search` 之后
  `boss greet --index <序号>` 一个一个点，**消耗开聊权益或畅聊卡且不可撤回**（两者并存，VIP 每日权益每次 30 点）。先 `--dry-run` 验证定位，
  再去掉它真打。既然是逐个点，就别指望工具替你筛——**命脉判断在打之前做完**，
  用命脉关键词 + `--degree/--exp-range/--status` 这些筛选参数把池子收窄，再逐个确认。
  ⚠️ **账号权益耗尽会是「静默失败」**（卡片只剩「联系Ta」，点了不报错也不建会话，CLI 却回显 ✅）。
  **boss-cli ≥0.8.3 自动切畅聊卡并重试**；**打完必须回 `boss list` 数新增会话**才算数。
  ⚠️ `boss search` 会残留上次岗位（实测退回「动捕导演」致池子全错、按序号打错人）——每次先看输出头是不是「不限职位」。
  细节见 [`references/channels.md`](references/channels.md)。
- **遇每日沟通额度上限**（付费弹层）：停下问用户，别自己决定花付费权益。
- **遇风控 / 账号异常 / 验证码**：立即停，不硬闯，报告用户。
- **商业敏感信息**（CONTEXT 里标注敏感的内容）**不写进对外话术和日报**；
  对外提及公司/产品名前跟用户核对口径。
- 打招呼是**按职位**的：同一人换岗可重复打；打前用 chatlist / 台账去重，
  别重复骚扰（尤其猎聘对已建会话会重发消息）。

## 什么时候不用本流程

- 新开岗位 / 改标准 → `skills/recruit-grill/SKILL.md`。
- 本地收到的简历（猎头/内推/直投），或飞书邮箱猎聘/BOSS 简历收取与评估 → `skills/resume-review/SKILL.md`。
- 某岗深度市场盘点 → `skills/market-talent-mapping/SKILL.md`。
- 约面试 / 改期 → `skills/interview-schedule/SKILL.md`（建日程前必经用户确认）。
- 发 offer、谈薪 → 完全等用户明确指令，逐案处理。
