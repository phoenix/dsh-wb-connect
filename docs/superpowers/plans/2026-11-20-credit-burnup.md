# 积分燃尽趋势浮窗实施计划

> **For agentic workers:** 按任务顺序实施；数据层与投影采用 TDD，UI 人工评审。

**目标：** 在现有积分数上提供理想燃尽与实际每日趋势的轻量浮窗。

**架构：** 扩展现有账单契约，由 Host 在成功查询时保存当前周期每日采样并随状态返回；Client 使用原生 SVG 投影曲线。

**技术：** TypeScript、React、SVG、Vitest、现有原子 JSON 文件模式。

**设计：** `docs/superpowers/specs/2026-11-20-credit-burnup-design.md`

## 约束

- 只用 pnpm；UTF-8 无 BOM；最小侵入；不修改或纳入现有未跟踪文件。
- 不新增后台轮询或额外接口；无真实历史时明确提示。
- 数据层先写失败测试；UI 不写断言测试，采用人工评审。
- 完成时运行 `pnpm check` 并保留 `lib/` 构建产物。

## 任务

### 1. 周期字段与每日历史

**文件：** `src/upstream.ts`、`src/status-paths.ts`、`src/credit-history.ts`、`src/web-status.ts`、`src/index.ts`、`tests/upstream.spec.ts`、`tests/credit-history.spec.ts`、`tests/web-status.spec.ts`。

- [ ] 在 `upstream.spec.ts` 添加 `DeductionStartTime` 优先、`CycleStartTime` 回退、非法时间忽略的失败测试，并运行该文件确认失败。
- [ ] 扩展套餐与 Web 契约：增加稳定的 `ResourceId`、真实开始时间 `startTimeMs`、估算开始时间 `estimatedStartTimeMs`（仅真实值缺失且到期值有效时，按本地自然月回退）。
- [ ] 新增 `credit-history.spec.ts`：同日最后一次读取覆盖、不同日期追加点、新起止周期淘汰、账号隔离、重启读取、损坏文件与写入失败不影响查询。
- [ ] 实现 `WorkBuddyCreditHistoryStore.record(account, credits, now)` / `points(account)`，仅存套餐标识、周期、时间与余额；在成功状态查询中记录并返回当前周期历史。
- [ ] 运行相关测试确认通过。

### 2. 曲线投影与浮窗

**文件：** `src/client/credit-burnup.ts`、`src/client/WorkBuddyCreditBurnup.tsx`、`src/client/WorkBuddyProbeControl.tsx`、`src/client/locales.ts`、`tests/credit-burnup.spec.ts`。

- [ ] 先写投影测试：周期初始总额至到期归零、当前采样追加、日末余额与回升保留、总计排除无周期套餐、单点和无数据说明。
- [ ] 实现纯投影函数，横轴为当前周期、纵轴从零到可见最大值；理想线虚线、实际线实线。
- [ ] 实现原生 SVG 浮窗、总计/套餐切换、图例、摘要与可聚焦数据点；接入积分数按钮、外部点击与 Esc 关闭。
- [ ] 补齐中英文文案；运行投影测试、类型检查并人工检查窄窗口与主题色。

### 3. 整体验证

- [ ] 运行 `pnpm check`，确认类型、测试与构建全部通过。
- [ ] 检查 `git diff --ignore-cr-at-eol`，确认没有行尾伪差异或无关文件修改。
- [ ] 在实际 DSH 插件环境验证积分数入口、浮窗开关、真实历史与刷新；说明无法验证的部分。
