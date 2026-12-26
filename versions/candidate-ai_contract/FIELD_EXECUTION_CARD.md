# REVIEW_AI_R1 部署与验证执行卡（需另行明确授权，本阶段不部署）

## 当前状态（先核对）

- 生产基线：`inputs/platform-candidate/work/ai/server/`（快照，排除 config.py/settings.py/.env/DB）。
- 候选：`work/review-ai-r1/server/`，仅 6 个文件差异：4 修改 + 2 新增（`ai-trace.mjs`、`greenhouse-prompt.mjs`）。
- 累计部署差异：`outputs/REVIEW_AI_R1/cumulative_deploy_diff.txt`；相对 AI_CONTRACT_R1 的复审增量：`review_minimal_diff.txt`。
- 未部署、未连接生产 DB/MQTT/设备、未调用外部推理 API、未改生产配置/账号。

## 上线前最小步骤（授权 staging，先备份）

1. 记录生产 6 文件当前 sha256，连同 `workspace.mjs` 的 import 依赖（新增 2 文件必须同时存在；回退也需同时移除 import）写入变更单。
2. 在隔离 staging 复制 6 文件（严格排除 `tests/`、`node_modules/`、`outputs/`），执行 `node --check` 6 文件。
3. 在 staging 用真实账号与真实上游验证：
   - 构造 `time_quality=0`（无 sampled_at、仅 received_at）以及 `collection_invalid=true` 两种真实棚摘要，确认 `/chat` 落库 turn 的 `greenhouse_context.time_quality/collection_invalid` 存在且 `system_prompt` 不含“温室实时数据/当作现场事实”。
   - 正常 fresh+time_quality=1 棚摘要保持实时措辞。
   - 含 estimated_at 的摘要 `digest` 不出现“当前读数：”且 prompt 不称实时事实。
   - 上游人为延迟（超过 `AI_GREENHOUSE_TIMEOUT_MS`）：`/greenhouses` 列表、`/alarms`、`/photos`、照片文件端点返回 504 而非挂死；批量单项失败+单棚回退成功时 `meta.degraded` 不含已恢复棚、fallback trace 为 ok。
   - 观察一单真实问答 turn 落库 `trace`（成功与模型全失败各一次），确认 `basis=server_stage_timings_not_browser`；`total_ms` 只作为服务端口径记录。
4. 真实浏览器耗时、前端品牌（大字“京阳智农”、小字“科技助农，智慧兴农”）、跨棚对比默认关：staging 前端页面人工核对并留截图/时间，不用 658ms 模拟值验收。
5. 以上全部通过后再提交上线审批；本夜不执行部署。

## 回退方案

- 从 inputs 生产快照恢复：`server/greenhouse-access.mjs`、`server/greenhouse-contract.mjs`、`server/unified-greenhouse.mjs`、`server/workspace.mjs`；
- 删除：`server/ai-trace.mjs`、`server/greenhouse-prompt.mjs`（与 workspace import 一并回退）；
- 本阶段无 DB schema/迁移/配置变更；回退后重启 AI 服务并复跑 `node --check` 与既有 smoke/接口。
