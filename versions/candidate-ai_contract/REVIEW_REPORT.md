# REVIEW_AI_R1 独立审查报告（AI_CONTRACT_R1 diff + 原始测试日志）

结论：PASS_OFFLINE（审查发现 8 项真实缺陷，全部已修复并回归；但仅离线，真实模型/浏览器/生产上游与部署 NOT RUN）。

审查对象：`outputs/AI_CONTRACT_R1/`（diff、原始日志、RESULT）与 `work/ai-contract-r1/server/`（对照 `inputs/platform-candidate/work/ai/server/` 生产快照）。
审查模型：`deepseek-v4.1-flash`（与 AI_CONTRACT_R1 的 `hy4flash-free` 不同，满足“另一授权模型”）。
独立工作区：`work/review-ai-r1/`。原 `work/ai-contract-r1/` 与 inputs 均未改写；未部署。

## 先复跑原交付基线

- `outputs/REVIEW_AI_R1/baseline_existing31.log`：AI_CONTRACT_R1 的 16 既有 + 15 新增 = 31/31 PASS（独立复跑，证明上轮日志真实）。
- 注意：AI_CONTRACT_R1 的 31 条并未覆盖 `workspace.mjs` 真实调用路径（其中 phase 测试手工构造 ghContext 对象，`workspace.mjs` 只做 `node --check`）。
  本审查新增 `tests/review_ai_r1.test.mjs`，用内存 repo + 可控网关/identity 驱动真实 `createWorkspace().createTurn()` 生成并检查 `system_prompt` / `greenhouse_context`，并对 `createUnifiedGreenhouseReader` 真实函数做超时/降级/身份校验回归。
  同时用 `server/greenhouse-contract.test.mjs` 等 5 个可独立运行的既有 server 测试（68/68 PASS，`candidate_extra_server_tests.log`）做无回归确认。快照缺 `test-helpers.mjs`（被排除），其余依赖 fixture 的 server 测试 NOT RUN。

## 逐条发现（修复前基线 14 条新测试 13 失败 → 修复后 45/45 PASS）

| ID | 严重度 | 状态 | 缺陷 | 证据与修复 |
|---|---|---|---|---|
| REV-AI-01 | HIGH | FIXED | `workspace.mjs` 构造 `ghContext` 时漏传 `time_quality`、`collection_invalid`、`estimated_at`；真实 prompt 对 `time_quality=0` 且 `data_status=fresh`（无采样时间、仅接收时间）的实际轮次输出 `【用户本次关联了温室实时数据】…当作现场事实`，与同段 digest 的“时间依据：不可信/历史/存疑读数”自相矛盾。 | 基线 `baseline_review_tests.log` REV-AI-01a/b/c 打印完整真实 system_prompt；修复：`workspace.mjs` ghContext 保留三字段，`greenhouse-context` 分级判断生效。 |
| REV-AI-02 | HIGH | FIXED | `isTrustedRealtimeContext` 用 `time_quality !== 0`，缺字段（undefined）被判可信；且不检查 `estimated_at`。原 AI_CONTRACT_R1 的 R1-01c 测试 `greenhouseRealtimeRule({data_status:"fresh"})` 省略 time_quality 反而把该缺陷放行。 | 基线 REV-AI-02a：缺失 time_quality 返回 true。修复：fail-closed（必须显式数值>0、非估算、非采集无效）；并将副本 R1-01c 夹具补 `time_quality:1`，另加缺失字段反例测试。 |
| REV-AI-03 | MEDIUM | FIXED | `toPromptDigest` 的 `notRealtime` 未包含 `s.estimated_at`：fresh+time_quality=1+estimated_at 时前一行写“含估算时间…不得当作实时事实”，下一行仍输出“当前读数：”。 | 基线 REV-AI-02b 打印矛盾 digest；修复：estimated_at 纳入 `notRealtime`，time_quality=0 时也单独列出估算时间。 |
| REV-AI-04 | MEDIUM | FIXED | `normalizeSummary` 不保留 `collection_invalid`（仅 unified 层额外补），`greenhouse-readonly` 路径丢失采集无效依据。 | 基线 REV-AI-03a undefined；修复：normalizeSummary 保留布尔字段，unified 侧同步强制布尔。 |
| REV-AI-05 | MEDIUM | FIXED | `summaryFingerprint` 指纹不含 estimated_at/time_quality/collection_invalid；预览后若可信状态变化而读数/时间不变，`version_changed=false`，用户确认的“实时”与提交时“无效/估算”无版本提示。 | 基线 REV-AI-03b 三态指纹相同；修复：可信依据纳入指纹输入（仍用 \u0000 分隔）。 |
| REV-AI-06 | HIGH | FIXED | `unified-greenhouse.mjs` 的 超时只覆盖 list/batch/summary/series；`alarms()`、`photos()`、`photoFile()` 仍直接 `identity.read` 无超时，上游挂起可永久挂死端点。 | 基线 REV-AI-04a/b/c 触发 `__HANG__`；修复：统一 `readTimed` 包装全部 identity.read（含 binary 选项）。 |
| REV-AI-07 | MEDIUM | FIXED | 批量单项失败但单棚回退成功时，`meta.degraded` 仍列出已恢复棚、`fallback_summary` 因全局 degraded 非空标 partial；batch 有 rejected/单项失败时 batch 段仍标 ok；`elapsed_ms` 与 `trace.total_ms` 两次取时会抖动。 | 基线 REV-AI-05 输出 `degraded:["gh-2"]` + fallback partial；修复：degraded 仅统计最终仍无摘要的棚，fallback/batch 状态按实际错误，elapsed 与 trace.total 同一时间值。 |
| REV-AI-08 | MEDIUM | FIXED | `workspace.mjs` 仅候选成功完成与 judge 路径写 `current.trace`；模型全失败/单路失败轮次无 trace（tick 异常分支同样缺失）。 | 基线 REV-AI-06b：真实 `ws.tick("generate")` 失败后 `saved.trace` undefined；修复：runGeneration 终态事务与 tick 异常分支统一 `aggregateTurnTrace(t)`。 |

## 未列为缺陷的审查确认

- `greenhouse-access.mjs` 授权缓存键修复（JSON 数组键）在 2 租户/同 ID/撤销场景通过既有 R1-06 测试与独立复跑，无回退。
- `aggregateTurnTrace` 的 `model_ms` 取候选最大耗时、`total_ms` 取服务端墙钟（含排队/裁判等待），是非浏览器口径；`basis=server_stage_timings_not_browser` 保留。未将其冒充浏览器耗时。
- `unified-greenhouse` 批量身份校验（未请求棚丢弃、外层/内层 greenhouse_id 不一致拒绝且单棚回退再校验）保持原保护，未放宽。

## 修复后验证

- `candidate_all_45.log`：# tests 45 / pass 45 / fail 0（既有 16 + AI_CONTRACT_R1 15（含 1 条夹具修正）+ 审查新增 14）。
- `candidate_extra_server_tests.log`：# tests 68 / pass 68 / fail 0。
- `syntax_check.log`：6/6 文件 node --check OK。
- 基线：`baseline_review_tests.log` 14 条中 13 失败（唯一通过的是 aggregateTurnTrace 纯函数边界，不代表 workspace 失败路径已覆盖；失败路径由 REV-AI-06b 单独复现）。
- `baseline_existing31.log`：AI_CONTRACT_R1 原 31/31 PASS。

## 残余 / NOT RUN

- 真实模型回答质量、真实上游批量接口/超时/缓存撤销回放、真实浏览器端到端耗时、前端品牌字与“跨棚对比默认关”UI：NOT RUN（快照无前端源码，未调用外部推理 API）。
- 生产部署、生产配置/账号/DB：未做（`production_changes_authorized=false`）。
- `test-helpers.mjs` 被快照排除，依赖它的 server 既有测试（assets/concurrency/domain-scope/routing/voice 等）NOT RUN。
- 覆盖率说明：本轮测试上游/模型为替身，只证明函数契约与真实 prompt 组装路径，不证明真实模型服从系统提示词。
