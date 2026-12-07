# 台账补录 + 日报

## 台账 `02-sourcing/dedup-ledger.csv`（唯一事实源）

去重键 = **姓名 + 应聘岗位**（对应看板 `candidateId = JSON.stringify([姓名, rawRole])`）。**所有查询与写入统一走确定性 CLI `skills/recruit-board/scripts/ledger.mjs`**，禁止手工拼接 CSV 行或直接在状态列写入原因文本：

1. **查看允许的标准状态**：
   ```bash
   node skills/recruit-board/scripts/ledger.mjs statuses --workspace "<workspace>"
   ```
2. **写前 / 打招呼前查重**：
   ```bash
   node skills/recruit-board/scripts/ledger.mjs lookup --workspace "<workspace>" --name "<姓名>" [--role "<role_id或岗位名>"]
   ```
   支持按 `role_id` 或岗位名检索，并自动跨 `_shared/recruit-board.config.json` 中的 `roleAliases` 查重。
3. **新增或更新台账行**（可先加 `--dry-run` 预演）：
   ```bash
   node skills/recruit-board/scripts/ledger.mjs upsert --workspace "<workspace>" --role "<role_id或岗位名>" --name "<姓名>" --status "<标准状态>" --bg "<现职/背景>" --rating "<评级>" --round "<轮次>" [--resume "<路径>"] [--note "<事实与原因>"] [--dry-run]
   ```
   - `upsert` 保留固定 9 列表头与原行 `rawRole`（维持既有 `candidateId` 与档案/事项关联稳定）。
   - 已进入终态阶段（`ended` / `joined`，如 `初筛不合适`、`已拒`、`已排除`、`入职`、`已入职`）的候选人默认受保护，直接覆盖会报错并退出（exit code `3`），除非用户明确要求覆盖并显式传入 `--force-update`。
   - 原行若已推进到更高阶段，不降级状态，只通过 `--note` 补充"今日重发/重触达"等事实。

列（表头固定 9 列，顺序不变）：

```
序号,姓名,应聘岗位,现职/背景,评级,状态,来源轮次,简历路径,备注
```

- **序号**：由 `ledger.mjs` 自动接末行递增。
- **姓名**：boss 人才库/猎聘搜索是打码名（`张**`），同岗多个同姓打码名加后缀区分（`张**(后端)`）避免键碰撞。
- **应聘岗位**：支持传入 `role_id` 或 CONTEXT「在招岗位与优先级」表里的岗位名；`upsert` 新增行时写入标准岗位名，更新旧行时保留原 `rawRole`。
- **评级**：⭐~⭐⭐⭐（命脉强 = ⭐⭐⭐）。
- **状态**：**只能填标准枚举值**，严禁把原因、日期或说明塞进状态格：
  `未初筛 / 待初筛 / 初筛通过 / 初筛不合适 / 观望 / 已打招呼 / 已回复 / 待确认 / 已约谈 / 面试中 / offer / 已发offer / 已接受offer / 入职 / 已入职 / 已拒 / 已排除`。
  打了招呼 = `已打招呼`；仅记录待用户确认 = `待确认`；命中硬规则 = `初筛不合适` 或 `已排除`（原因写进 `--note` / `备注`，**不自动点平台"不合适"**）。
- **来源轮次**：`YYYYMMDD` + 渠道入口，如 `20260709boss推荐` / `20260709boss搜索` / `20260709liepin` / `20260709ehire` / `20260709zhaopin-hr` / `2026070951job邮件` / `20260709智联邮件`。
- **简历路径**：下了简历才填工作区内的相对路径；没下留空。已核实属于候选人的外部文件或平台缓存截图，用 `recruit-board/scripts/materials.mjs` 的 `importCandidateMaterial` 复制归档到 `runtime/resumes/local/`，保留来源与 hash，再写归档路径并明确关联原人岗 ID；不留外部缓存路径，不把日志或沟通记录冒充原始简历。
- **备注**：技能摘要 + 关键判断 + 平台 ID 锚点（**猎聘写 `rid=<resume_id>`，51job 网才写 `eid=<candidateId>`，智联企业端写 `zpid=<candidateId>`**，对应 `--note` 参数）。

补录后可通过 `ledger.mjs lookup` 或 `actions.mjs workspace-overview` 核验条数与状态分布。

## 日报（强制由 `report.mjs` 从台账自动生成，禁止手算）

所有数字与按岗人选表统一由确定性脚本直接读取 `02-sourcing/dedup-ledger.csv` 与 `runtime/recruit-board/decisions/` 生成：

```bash
node skills/recruit-board/scripts/report.mjs generate \
  --workspace "<workspace>" \
  --date "YYYY-MM-DD" \
  [--role "<role_id或岗位名>"] \
  [--round-prefix "YYYYMMDD"] \
  [--run "<runId>"] \
  [--headline "<一句话总结>"] \
  [--channel-notes "<渠道观察>"]
```

- 前置硬门禁：若存在未闭环的 `未初筛`/`待初筛`，或 `run.results` 中有候选人未写入台账，脚本直接返回退出码 `2` 拦截。
- 生成路径：`runtime/reports/YYYY-MM-DD.md`；如已配置 `lark-cli`，再基于该文件推送飞书云文档。

## 关键词迭代闭环（强制由 `keywords.mjs` 一键回填）

每轮寻源结束必须执行一键回填，同时追加冷日志 `01-jd/_internal/logs/<slug>-sourcing-log.md` 并原地覆写 `01-jd/_internal/<slug>.md` 中的 `## 当前搜索词卡片`（≤ 15 行，且校验 `_internal` ≤ 20 KB）：

```bash
node skills/recruit-board/scripts/keywords.mjs backfill \
  --workspace "<workspace>" \
  --role "<role_id或岗位名>" \
  --round "R1" \
  --channel "boss+liepin" \  # 支持按需组合 ehire / zhaopin-hr（如 boss+liepin+ehire+zhaopin-hr）；禁止填 C 端名 51job / zhaopin
  --valid "<有效词1,有效词2>" \
  [--invalid "<无效词>"] \
  [--positive "<积极信号>"] \
  [--reject "<拒绝模式>"] \
  [--date "YYYY-MM-DD"] \
  [--run "<runId>"]
```
