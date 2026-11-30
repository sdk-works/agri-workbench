# 温室与 AI 统一身份候选

配套温室仓库分支：`feat/unified-platform-20261130`。

`UNIFIED_PLATFORM_ENABLED=true` 时，本服务只接受温室平台的 Bearer 或 `jy_platform_session` Cookie。每次请求向 `UNIFIED_AUTH_BASE/api/v1/platform/principal` 核实账号与功能、公司、棚区、领域授权。原 AI 登录、setup 以及账号角色写入口关闭，旧 AI Cookie 不作为凭据。

用户映射为稳定的 `cloud:<温室用户ID>`，租户映射为 `company:<公司ID>`。同名账号不合并。旧用户、会话、资料、附件和审核历史需要明确的 ID 映射后迁移；本候选不会擅自迁移原生产数据。

UI 使用 `npm run build:embedded` 导出的 ES 库，在温室 React 平台的 Shadow DOM 中挂载。没有 iframe 或独立的侧栏、登录入口。联合构建命令在温室仓库 `scripts/build-unified-platform.mjs`。

温室数据请求携带实际用户凭据，由温室端再次校验范围。授权撤回后，相关历史问答不可读取或继续追问，排队模型请求会被取消；生成中的文字请求每两秒复查。已经交给模型的内容无法通过撤权撤回。

验证：`node --test server/unified-identity.test.mjs` 11 项通过。独立浏览器预览和实际本地模型问答已验证。既有全量回归仍有 6 个裁判流程基线失败，上午分支同样可复现；本候选还不能直接作为生产切换依据。

配套完整部署、权限口径、数据库与浏览器验证以及生产验收项见温室仓库 `docs/UNIFIED-PLATFORM-CANDIDATE.md`。统一模式默认关闭，保留原独立服务模式用于回滚。
