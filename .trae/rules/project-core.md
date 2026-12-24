---
description: purelyprofit-server 后端规则入口：每次任务先读 CODEBUDDY.md，再按后端细则执行
alwaysApply: true
---

# purelyprofit-server · Trae 规则入口

## 适用范围（先判定任务归属）

- 本规则只对 `purelyprofit-server/` 内的任务生效。
- 任务落在 `purelyProfit` / `purelyClub` / `purelyPulse` 且不涉及后端改动时，按对应前端项目链路执行，**不读取** `/Users/f0rest/Documents/AgentMode/f0rest_backend_conventions.md` 全文，也不按后端规范编码。
- 前端任务仅在涉及接口对接、字段 / DTO / 返回结构 / 错误码 / 金额与时间戳口径时，才按需读后端规范的契约三节：第四节 Controller、第五节 DTO / Validation / Swagger、第十二节 异常处理。
- 前后端同时改动或双端验收（`page-check`）时两侧规范都读，先读改动主项目，以 `/Users/f0rest/Documents/AgentMode/backend-modes/mode-page-check.md` 为准。

## 第一步（每次后端任务强制）

1. 用文件读取工具读取本项目根 `CODEBUDDY.md`（`purelyprofit-server/CODEBUDDY.md`），确认项目身份、三条产品线视角与跨端区分。
2. 读取 `.codebuddy/rules/backend-core/RULE.mdc` 并按其完整执行（含 First-Step Protocol、按需模式、跨项目协作）。
3. 按该文件第一步读取 `/Users/f0rest/Documents/AgentMode/f0rest_backend_conventions.md`；未读取前禁止编码，路径失效或读取失败必须立即停下告知用户，禁止凭记忆或猜测继续。

## 质量门

- 代码生成后、交付前运行 `node scripts/check-f0rest-rules.mjs [文件]`，Exit Code 必须为 0，失败则原地重构并重跑。
