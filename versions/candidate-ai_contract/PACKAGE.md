# AI_CONTRACT 独立可审核包（INTEGRATE_R1）

结论：**PASS_OFFLINE**；生产未部署。最终候选 = `REVIEW_AI_R1` 复审修复（`work/review-ai-r1`）6 个服务端文件。

## 最终部署差异（vs `inputs/platform-candidate/work/ai/server`）
- 4 replace：`server/greenhouse-access.mjs`、`server/greenhouse-contract.mjs`、`server/unified-greenhouse.mjs`、`server/workspace.mjs`
- 2 add：`server/ai-trace.mjs`、`server/greenhouse-prompt.mjs`
- 严格排除 tests/node_modules/outputs/config.py/settings.py/.env；`candidate/` 已按此清单复制 6 文件，`deploy_files.json` / `minimal_deploy.patch` 为最小差异。

## 修复发现（均 FIXED）
- AI_CONTRACT_R1：R1-01..06（补传/估算数据称实时、digest 当前读数、批量身份降级口径、identity.read 无超时、trace 分段/总耗时、缓存键碰撞）。
- REVIEW_AI_R1（另一授权模型 deepseek 复审）：REV-AI-01..08（ghContext 漏传可信字段、prompt 忽略 time_quality/estimated_at、normalizeSummary 丢 collection_invalid、指纹漏字段、alarms/photos/photoFile 无超时、回退成功误报 degraded/partial、elapsed 与 trace 不一致、失败轮次无 trace）。

## INTEGRATE 复跑（logs/）
- `node --test tests/unified-greenhouse.test.mjs tests/ai_contract_r1.test.mjs tests/review_ai_r1.test.mjs`：45 passed, 0 failed（`logs/ai_candidate_all_45_rerun.log`）；另引用审查 68 既有 server 测试通过副本与语法检查。

## NOT RUN / 边界
- 真实模型质量/上游、真实浏览器耗时、前端品牌（大字京阳智农/小字科技助农，智慧兴农）与跨棚对比默认关 UI、生产部署。658ms 仅模拟，不作真实耗时证据。
