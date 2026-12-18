---
name: dsh-execute
description: Delegate implementation to DeepSeek Harness in the background or wait for delivery in the current chat when requested.
---

# DSH 执行桥

用户交办时直接调用一次 `dsh_task_submit`，传已知的绝对 `cwd`、稳定幂等键和自包含的目标。模型、档位与权限沿用用户配置。提交回执未知时，用相同参数和原幂等键恢复原提交。

- 默认 `delivery=background`，立即返回任务编号。支持 MCP Apps 的客户端自动显示任务卡，卡片自行刷新。其他客户端回报编号和 **DSH → Codex → 任务 → 按编号打开**。用户问进度时用 `dsh_task_get` 按原编号查询，需要完整记录时传 `detail=full`。
- 用户明确要求在当前对话等结果时传 `delivery=wait`，由本次工具调用等候至完成、需要处理或等待结束。`handoff.next=deliver-result` 时按记录交付，明确执行结果、验证状态和审查结论。等待超时或中断时回报原编号和工作台入口。
- `WAITING_INPUT` 时呈现原问题，用 `dsh_task_answer` 和最新的 `runId`、`requestId` 提交用户答案。审批在 DSH 原生会话处理。使用 `dsh_task_reconcile` 核对不确定状态，按用户要求用 `dsh_task_cancel` 取消或在任务终结后用 `dsh_task_retry` 修复。用 `dsh_status` 核对连接、版本和模型策略。

小任务可直接交办。有关键实现取舍时附 `plan` 与可观察的 `acceptance`。视觉任务可用 `qualityProfile=visual` 并选填 `visualBrief`，把明确的风格、构图、主体、动作或细节处理写进执行计划。验收点描述成品可见的结果。用户要求跳过测试时，把限制传给 DSH，省略 `verificationProfile` 和 `review`。
