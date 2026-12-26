# AI_CONTRACT 回退方案（详见 FIELD_EXECUTION_CARD.md）

- 恢复生产基线 `inputs/platform-candidate/work/ai/server` 的 4 个文件：`greenhouse-access.mjs`、`greenhouse-contract.mjs`、`unified-greenhouse.mjs`、`workspace.mjs`。
- 删除新增：`ai-trace.mjs`、`greenhouse-prompt.mjs`（workspace.mjs 的 import 必须一并回退）。
- 本包无 DB schema/迁移/配置变更；回退后重启 AI 服务并执行 `node --check` 6 文件及 smoke。未部署、未调用外部推理 API。
