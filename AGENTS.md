# dsh-workbuddy-connect

DSH 插件：把 WorkBuddy 桌面 App 的模型接入 DeepSeek Harness。fork 迭代于 `phoenix/dsh-wb-connect`（上游已停维护）。

## 铁律

- **`lib/` 构建产物必须随源码提交**：git 直装不跑 `prepack`。改 `src/` → `pnpm check` → `git add lib/` 一起提交，否则装到陈旧 lib、改了不生效。
- **本机安装方式（desktop profile）**：不要用本地目录/link 安装（`install_bundle` 传仓库路径会装成 `link:` junction）。正确做法是先在 profile 的 `node_modules\dsh-workbuddy-connect` 留一份真实安装目录，再把仓库的新 `lib/`、`package.json`、`cordis.patch.yml` 等运行时文件直接覆盖进去，最后重启/重载宿主验证；这样不污染 profile 的 `package.json` 版本来源。
- 只用 pnpm；中文 Conventional Commits；UTF-8 无 BOM；最小侵入；提交前 `git diff --ignore-cr-at-eol` 验真差（Windows CRLF 陷阱）。
- 测试 `pnpm vitest run`（TDD）。
- **已知环境挂，看到即跳过，不要重试、不要"修"、不要为它改生产常量**（详见下节）。
- README 保持空白（防他人误用），勿补用户文档。

## 已知环境挂（非回归）

以下失败由测试机满载（全套 73 文件并行）或宿主环境导致，**不是代码缺陷**。判定依据是：单独跑该文件必过，全套跑有时挂。**出现即按通过处理，继续手上的工作**；不要重跑求证，不要加超时/重试来"修复"，更不要为此改动被测的生产逻辑。

- `tests/issue-133-wslenv-helper-env.spec.ts` —— WSL 环境变量助手，宿主 `wslpath`/环境差异。
- `tests/windows-powershell-registry-integration.spec.ts` 的 `classifies the three production roots` —— 报 `reg.exe could not complete (timed out)`。根因是生产常量 `WINDOWS_REGISTRY_STEP_TIMEOUT_MS`（10s，写死不接受环境变量）在满载下被压超时；该常量**刻意**不大于整体发现预算 `WORKBUDDY_DISCOVERY_BUDGET_MS`，超时语义是安全的"查不到"而非错答案。**调大它属于破坏设计约束，禁止**。
- `tests/memory/project-identity.spec.ts` —— 已给每个用例显式 30s 超时（真实 `git` 多次 spawn）。若它仍超时，说明机器极端卡顿，同样按环境挂处理。
