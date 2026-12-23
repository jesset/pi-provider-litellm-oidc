# pi v1.5–v1.11 上游兼容性审计

- 审计日期：2026-12-23
- 项目基线：`b769750f4e30b55a57290f4c6664fe2400d29806`
- 项目版本：`pi-provider-litellm-oidc@0.13.1`
- 方法：固定 tag/commit 源码 + npm 实际发布物 + 隔离版本矩阵 + 真实 pi/omp 进程。CHANGELOG 仅用于定位，不作为行为结论的唯一依据。
- 可复核工具：[tools/](tools/) 下的脚本不进入 npm 发布物，不被生产入口引用，也不修改正式依赖或锁文件。

> **状态说明**：第 0–11 节保留 `b769750` 基线的审计发现，用于说明问题如何复现。当前工作树的修复、自动断言和最终证据见[第 12 节](#12-修复落地与最终验证)。

## 0. 结论摘要

1. **pi 核心适配尚未落后到“不兼容”**：项目实际使用的 legacy `registerProvider(name, ProviderConfig)`、OAuth 三回调、`refreshModels` 两阶段、header/cost hooks、thinkingLevelMap 和自定义 image/classifier 实现，在 1.4.0、1.5.0、1.5.1、1.5.2、1.6.0、1.6.1、1.7.0、1.8.0、1.9.0、1.9.1、1.10.0、1.11.0 上均完成构建、类型检查和运行实验。没有证实这些接口在区间内发生破坏性删除。
2. **omp 支持已明显落后，且不是 pi 1.x 能表达的版本关系**：omp 19.6.1 与 19.8.11 的真实实验及固定源码表明，`refreshModels`、`type`、`images`/`classifiers`、`thinkingLevelMap`/`forceAdaptiveThinking`、`message_end` 返回值不能按 pi 语义使用。设备登录、静态 chat、聊天请求和 refresh-token 轮换仍工作。
3. **pi 上另有两个已复现的隐性问题**：非 chat 自定义实现丢弃 `options.headers`，导致 customer header 缺失；持久化目录未使用 1.11.0 新增的 `source`，同 provider ID 切换网关时会接受旧来源目录。两者都有隔离原型，不需要迁移到 native Provider。
4. **内置 provider 保留名单已过期**：`qwen-token-plan-individual-cn`（1.5.1）和 `google-ai-ultra`（1.9.0）均被当前配置解析器接受，而完整 pi 1.11.0 `ModelRuntime` 已实际包含它们。这违反项目自己的冲突拒绝契约。
5. **可选能力不等于技术债**：`getDefaultModelId`、`rank`/`label`、设备码 UI 选项、`appendUsage` 等没有必须迁移的理由。`refreshModelsAuth` 应保持默认的 `"credential"`，因为本项目 `/model/info` 需要 OAuth access token。
6. **真实 Keycloak/LiteLLM 未执行**。本文的 OAuth 与网关实验均使用虚构凭据和 127.0.0.1 fixture；它们证明宿主契约，不证明真实服务部署可用。

## 1. 版本、包与运行时映射

### 1.1 坐标校准

| 对象 | 仓库 / 发布物 | 本次采用的关系 |
|---|---|---|
| pi CLI | `earendil-works/pi`；npm `@earendil-works/pi-coding-agent`；`bin.pi=dist/bundle/cli.js` | `pi --version` 与该 npm 包版本对应 |
| pi 类型与模型运行时 | npm `@earendil-works/pi-ai` | 区间内与 coding-agent 使用相同版本号；1.11.0 的 coding-agent 精确依赖 `pi-ai@1.11.0` |
| omp | `can1357/oh-my-pi`；单文件 Mach-O/Bun 可执行文件 | 独立版本坐标，绝不套用 pi 1.x |
| 本项目 | `jesset/pi-provider-litellm-oidc` | 被审计的扩展 |

npm 1.5.0 与 1.11.0 元数据均声明 Node `>=22.19.0`，没有提供可用于证明 tag 与 tarball provenance 的 `gitHead`。因此：**行为实验以 npm 安装结果为准备，源码行号以固定 tag 对应 commit 为准，不额外声称二者有密码学 provenance。**

### 1.2 区间内 npm/tag/commit

| 版本 | npm 发布时间（coding-agent，UTC） | 固定 commit |
|---|---|---|
| 1.4.0（项目基线） | 2026-10-21 22:48:58 | `4a080252f06caf63a525d7873c5d94d3c23887e0` |
| 1.5.0 | 2026-11-02 11:05:09 | `f9a26365568127461c47a07a37dcb42c140a3ac5` |
| 1.5.1 | 2026-11-09 23:45:13 | `dd30101cfc5b0609411dd80b6f93adbc14db14cf` |
| 1.5.2 | 2026-11-10 12:24:55 | `b4afdddf44e059c67ccf5097e5317d913521b470` |
| 1.6.0 | 2026-11-20 11:09:15 | `faac585884ae2c013a6b1400f3e9e77f10b34bac` |
| 1.6.1 | 2026-11-25 13:41:09 | `ef4a1cfcca62b77ad3558337ff3e1c7f6beeadfe` |
| 1.7.0 | 2026-11-27 16:58:41 | `fb0fe823539f6d04850f6e34748c01f01f212e1f` |
| 1.8.0 | 2026-12-03 12:40:45 | `867444aa64f64a5dd69efe74a620530fa5fd37ea` |
| 1.9.0 | 2026-12-09 21:09:27 | `1a6ac0bd5f435e21e35f1f9314ac24765664820d` |
| 1.9.1 | 2026-12-10 21:52:16 | `85d8aa1104042064da11f68c1f77cbd931dbb769` |
| 1.10.0 | 2026-12-11 22:25:19 | `23b38e60d3506a7fefc2b31db65e680f4d7a8350` |
| 1.11.0（审计时 latest） | 2026-12-21 22:22:18 | `968e93846beaa5c881d32ed95dd8b7be072e323f` |

omp 坐标：

| omp 版本 | 用途 | 固定 commit |
|---|---|---|
| 18.1.3 | 项目文档/注释中的历史参考 | `984a4f2dc9e50f6645b8fe04a91570876f8d3c83` |
| 19.6.1 | 本机真实进程实验 | `5ab17fa19e9128932c8cf8a923704e82870fd913` |
| 19.8.11 | 审计时最新 release；另完成独立目录的真实进程重放 | `6259f6795b7c0f28665ff973957047270044e850` |

### 1.3 本项目声明、锁定、测试与实际使用

- `package.json:46-64`：两个 pi 包 devDependencies 均为精确 `1.4.0`，peerDependencies 均为 `*` 且 optional。
- `package-lock.json:471-545`：实际锁定两个包及其同版内部依赖均为 1.4.0。
- 本仓库 `node_modules` 的 `npm ls --depth=0`：两个包均为 1.4.0。
- CI `.github/workflows/ci.yml:36-55`：仅对 1.4.0 运行 build/typecheck/test/docs/guard；没有上游版本矩阵。
- 本机初始实际命令：`pi 1.11.0`，`omp 19.6.1`；最终便携重放使用 `pi 1.11.0`、`omp 19.8.11`，两种 omp 版本均执行了原实现与原型实验。
- 顺序矩阵使用 Node v22.24.0、npm 10.9.9、Bun 1.5.0；真实全局 pi CLI 的 shebang 实验使用 Node v26.15.1。omp 19.6.1 是 302,610,736 字节的 arm64 Mach-O 文件。
- README 的“Pi ≥ 0.81.0”是历史说明，不是当前开发或实测基线；当前上游 Node 下限是 22.19.0。

## 2. 本项目真实依赖的上游集成面

| 集成面 | 项目调用点 | 既有测试的证据边界 |
|---|---|---|
| `registerProvider` / `ProviderConfig` | `extension/index.ts:29-55,67-70` | fakePi 只保存配置，不经过真实组合层 |
| OAuth login/refresh/getApiKey、设备码 | `extension/index.ts:11-27`；`extension/keycloak.ts:98-235` | mock fetch；没有证明宿主回调形状/锁 |
| `refreshModels` 两阶段与持久化 | `extension/index.ts:39-53`；`extension/models.ts:414-453` | 手工构造 context，不证明宿主调度 |
| header 与成本 hooks | `extension/index.ts:73-98`；`extension/cost.ts:83-122` | 手工 emit，不证明真实触发/替换语义 |
| thinking levels / compat | `extension/models.ts:73-390` | 只断言目录字段，不验证最终 wire |
| image/classifier | `extension/images.ts:77-207`；`extension/decisions.ts:151-219` | 直接调用实现，未覆盖框架 header 合并 |
| 内置 ID 冲突 | `extension/config.ts:55-79,384-397` | 静态名单，没有与真实注册表对账 |
| pi/omp 差异 | `extension/keycloak.ts:125-154` 等 | 文档主要引用旧 omp 实测，缺少当前版本测试 |

工具调用、MCP、TUI renderer、shell、内置模型内容更新等变化若不触及上述调用点，均不进入核心结论。

## 3. 与项目相关的上游演进时间线

| 版本 | 一手源码确认的变化 | 对本项目的意义 |
|---|---|---|
| 1.5.0 | `Usage.cost.totalFromProvider` 加入公开 Usage（[types.ts#L473-L485][pi-1-5-usage]） | 可选采用；当前总成本仍兼容，但来源标志未设置 |
| 1.5.1 | 新增 `qwen-token-plan-individual-cn`（[provider#L6-L12][pi-1-5-1-qwen]）；新增 `refreshModelsAuth`（[models.ts#L198-L204][pi-1-5-1-auth]） | 前者要求更新保留名单；后者保持默认 credential 即可 |
| 1.5.2 | 对项目公开集成面未发现新增/删除；区间差异可用固定 compare 复核（[1.5.1...1.5.2][pi-compare-1-5-2]） | 无需迁移 |
| 1.6.0 | 未发现项目所用 legacy Provider/OAuth 契约的破坏变化（[1.5.2...1.6.0][pi-compare-1-6-0]） | 无需迁移 |
| 1.6.1 | Anthropic 错误响应接入 `onErrorResponse`（[anthropic-messages.ts#L775][pi-1-6-1-response]）；公开注释明确错误与重试均触发（[types.ts#L942-L948][pi-1-6-1-hook]） | 成本 hook 事件增多；已做 500→200 实测，最终成本正确 |
| 1.7.0 | `ImagesOptions` 新增 `aspectRatio`/`size`（[types.ts#L380-L389][pi-1-7-images]）；Usage 新增 `imageOutput` | 当前实现未采用新图像选项；真实 LiteLLM 值映射未验证 |
| 1.8.0 | codemode 向 classify/generateImages 传当前 `sessionId`（[execute.ts#L875-L890][pi-1-8-session]）；公开 `pi.appendUsage`（[types.ts#L1807-L1811][pi-1-8-usage]） | sessionId 是可选新通道；appendUsage 不替代现有 message_end 成本路径 |
| 1.9.0 | 完整宿主增加 `google-ai-ultra`（[model-runtime.ts#L229-L233][pi-1-9-google]）；模型新增 `rank`/`label`，ProviderModelConfig 补齐共享字段 | 保留名单必须更新；rank/label 属可选展示能力 |
| 1.9.1 | 没有项目所用公开接口的新增/删除（[1.9.0...1.9.1][pi-compare-1-9-1]） | 无需迁移 |
| 1.10.0 | 主要是 codemode pending namespace 等工具能力；不触及本项目工具面（[1.9.1...1.10.0][pi-compare-1-10-0]） | 排除 |
| 1.11.0 | `ModelsStoreEntry.source`（[models-store.ts#L15-L19][pi-1-11-source]）、`getDefaultModelId` 与 provider API 清单（[provider-composer.ts#L769-L827][pi-1-11-provider]） | source 建议采用；默认模型与 API 清单均非强制 |

omp 不进入上述 minor 时间线。18.1.3 的公开类型已经使用 `fetchDynamicModels` 且 `message_end` 为通知型；19.8.11 仍保持该方向。项目问题属于长期验证缺口，而非最近一个月才出现的回归。

## 4. 公开 API 与行为契约差异表

| 接口 | 1.4.0 | 1.11.0 / 当前 omp | 项目状态 | 分类 |
|---|---|---|---|---|
| legacy `registerProvider(name, config)` | 支持 | pi 仍支持，且有 native overload（[types.ts#L1962-L1963][pi-1-11-register]） | 不变，无需迁移 | 尚未落后 |
| OAuth login/refresh/getApiKey | legacy 回调经 `adaptOAuth` 转 AuthInteraction | 适配器仍存在（[provider-composer.ts#L533-L550][pi-1-11-oauth]） | 全矩阵通过 | 尚未落后 |
| OAuth 预刷新与锁 | 框架管理 | 5 分钟窗口、锁内复查、轮换后先持久化（[resolve.ts#L102-L175][pi-1-11-refresh]） | 三次并发仅一次 token 请求 | 尚未落后 |
| `refreshModels` 两阶段 | 离线恢复后按需网络刷新 | 保持相同协议（[models.ts#L581-L639][pi-1-11-two-phase]） | 全矩阵通过 | 尚未落后 |
| `refreshModelsAuth` | 无 | 1.5.1 起可选 credential/configured | 必须继续 credential | 刻意保留的边界 |
| `ModelsStoreEntry.source` | 无 | 1.11.0 可选来源标识 | 当前完全忽略；有原型 | 存在可复现的隐性运行时问题 |
| `after_provider_response` | 成功路径为主 | 1.6.1 起明确包含错误与重试 | 实测兼容；需锁定事件序列 | 接口兼容，行为增强 |
| `message_end` | pi 支持 `{message}` 替换 | pi 仍支持；omp 是 notification-only | omp 成本替换失效 | 已证实不兼容（omp） |
| pi `thinkingLevelMap` + adaptive compat | 支持 | pi 全区间实测 adaptive max | pi 正常 | 尚未落后 |
| omp `thinking` | 18.1.3 已有独立声明 | 19.6.1/19.8.11 使用 mode/efforts/effortMap | 当前未采用；原型有效 | 已证实不兼容（omp），有可行迁移 |
| pi 动态目录 | `refreshModels` | 不变 | 正常 | 尚未落后 |
| omp 动态目录 | `fetchDynamicModels(apiKey)` | 19.6.1 原实现实测；19.8.11 复核源码与迁移原型 | 当前回调不被调用 | 已证实不兼容（omp） |
| pi 非 chat | `type` + images/classifiers | 1.11.0 仍可运行 | 主操作成功，header 有缺口 | 隐性运行时问题 |
| omp 非 chat | `kind:"image"` / `kind:"judge"` + runner API | 不使用 pi 的 type/classifiers | 当前未接入；适配原型可列目录 | 已证实不兼容（omp） |
| 图像 `aspectRatio`/`size` | 1.4 无 | 1.7.0 起 codemode 可传 | 当前忽略 | 接口兼容，但未采用新能力 |
| `totalFromProvider` | 1.4 无 | 1.5.0 起可区分 billed/estimate | 当前未设置 | 可选新能力，建议低风险补齐 |
| `getDefaultModelId` | 无 | 1.11.0 新增 | 未采用 | 可选；需产品决定默认模型策略 |
| `rank` / `label` | 无 | 1.9.0 起可用于排序/展示 | 未采用，严格配置也未开放 | 可选，不是债务 |

## 5. 逐项适配结果与实验证据

### 5.1 已证实不兼容

#### A. omp 动态目录与非 chat 集成面

- 当前项目只提供 `refreshModels`，omp 19.6.1 的公开 ProviderConfig 则提供 `fetchDynamicModels`（[omp types.ts#L2639-L2686][omp-19-6-provider]）。
- 原扩展执行 `omp models refresh` 时，fixture 的 `/model/info` 请求数为 **0**，只显示静态 chat。
- 隔离包装器把原 `refreshModels` 接到 `fetchDynamicModels`，并做 `type:"image"→kind:"image"/openai-images`、`type:"classifier"→kind:"judge"/typesafe` 后，真实发出一次带 Bearer 的 `/model/info`，输出 chat、image、judge 三条目录。
- 动态注册与调度实现位于 [omp model-registry.ts#L6127-L6184][omp-19-6-dynamic]。
- **边界**：这里只证明目录可见；omp 没有本项目文档所使用的 `models.getModelOfType`/`models.classify` 同名 codemode API，非 chat 实际调用未执行，不能宣称已端到端恢复。

#### B. omp 成本归因

- 原扩展在 omp 19.6.1 上收到 `x-litellm-response-cost: 0.4`，最终 assistant message 的 `cost.total` 仍为 0。
- 探针确认 `after_provider_response` 与 `message_end` 均触发，响应头完整。
- 独立探针返回 `{message:{...usage.cost.total:9.9}}` 后输出仍不变，排除项目解析函数单独出错。
- omp 固定类型明确写明 `message_end` 为 notification-only、detached snapshot（[omp types.ts#L1530-L1538][omp-19-6-message]）。
- `assistant_message` 只能改 content，不能作为 usage 替换接口。当前公开 hook 下没有已验证的 omp 成本修复路径。

#### C. omp thinking 语义

- 原扩展在 omp 19.6.1 选择 max，实际发送 `thinking:{type:"enabled",budget_tokens:32768}`，没有 `output_config.effort`。
- omp 的独立 `ThinkingConfig` 支持 `anthropic-adaptive`、`efforts`、`effortMap` 等（[omp catalog-types.ts#L141-L204][omp-19-6-thinking]）。
- 序列化分支根据 `model.thinking` 选择 adaptive 或 budget（[omp anthropic.ts#L4011-L4035][omp-19-6-wire]）。
- **结论**：不是简单“omp 不支持 adaptive”，而是项目尚未采用 omp 的能力声明。

### 5.2 存在可复现的隐性运行时问题

#### D. pi 非 chat customer header / 通用请求头丢失

在 1.4.0 到 1.11.0 的每个矩阵版本中，image/classifier 都能完成请求并携带 Bearer，但：

- 没有 customer header；
- 显式传给 `ModelRuntime.generateImages/classify` 的 `x-explicit-request-header` 也未出现在最终请求中。

原因有两层：pi 的 legacy `modifyModels` 只处理 chat（[provider-composer.ts#L751-L759][pi-1-11-modify]），而本项目自定义实现还没有合并 `options.headers`。

原型对比：

1. 只扩展 `refreshModels` 的目录投影并合并 headers：显式头恢复，customer 仍缺失，证明该路径不足。
2. 在两个自定义实现中直接从同一 `options.apiKey` 解出配置的 JWT claim，并做大小写不敏感、支持 null 删除的 header 合并：image 与 classifier 均出现 customer 和显式头；157 个既有测试、build、typecheck 全过。

#### E. 持久化目录来源未校验

- 当前 `storedModels` 对 `source:"https://old.example.invalid"` 的条目仍返回旧模型，复现输出为 `currentIgnoredSource:["old"]`。
- 原型在发布时写入 `trimTrailingSlash(gatewayBaseUrl)`，恢复时拒绝明确异来源，兼容无 source 的旧记录。
- 新增 3 个测试后共 160 个测试通过；真实宿主持久化结果含 `persistedSource:"http://127.0.0.1:<port>"`。

#### F. 新增内置 ID 未封禁

配置解析器实际输出：

```text
google-ai-ultra: ACCEPTED
qwen-token-plan-individual-cn: ACCEPTED
```

完整 pi 1.11.0 `ModelRuntime` 对二者均返回 true（44 个 provider）。注意：单独调用 `pi-ai.builtinProviders()` 只有 43 项且不包含 google-ai-ultra；coding-agent 在组合层额外注入它。审计必须以完整宿主为准。

### 5.3 已验证正常或仅需可选采用

- pi 1.4.0–1.11.0：所有矩阵步骤均 exit 0。
- 真实 pi 1.4.0 与 1.11.0 CLI：均返回 `ok`，带 session/customer header，最终成本 0.4，max 使用 adaptive + `output_config.effort=max`。
- omp 19.6.1 与 19.8.11：设备码通过 `onAuth` 回退展示，登录成功；19.6.1 的过期 token 真实会话先刷新再请求，导出结果含轮换后的 `rt-rotated-1`；19.8.11 在干净目录中再次完成设备登录和其余重放。
- omp 当前聊天请求：customer header 已存在，session header 不存在。旧 README 的“omp 无 customer”需要修正。
- `totalFromProvider`：真实 pi 1.11.0 初始 usage 有 `totalFromProvider:false`，本扩展最终替换后的 cost 没有该标志。这是可选语义增强，不影响本次 0.4 的正确性。

## 6. 实验矩阵

### 6.1 全版本顺序矩阵

环境：Node v22.24.0、npm 10.9.9、Bun 1.5.0；项目源固定为基线 commit。每版均保存 install 生成的 package.json/package-lock.json、`npm ls`、build/typecheck/test/CLI/host 日志。

| 版本 | install | npm ls 实际版本 | build | typecheck | bun test | CLI `--version` | 宿主契约 |
|---|---|---|---|---|---|---|---|
| 1.4.0 | 0 | 1.4.0/1.4.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.5.0 | 0 | 1.5.0/1.5.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.5.1 | 0 | 1.5.1/1.5.1 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.5.2 | 0 | 1.5.2/1.5.2 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.6.0 | 0 | 1.6.0/1.6.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.6.1 | 0 | 1.6.1/1.6.1 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.7.0 | 0 | 1.7.0/1.7.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.8.0 | 0 | 1.8.0/1.8.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.9.0 | 0 | 1.9.0/1.9.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.9.1 | 0 | 1.9.1/1.9.1 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.10.0 | 0 | 1.10.0/1.10.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |
| 1.11.0 | 0 | 1.11.0/1.11.0 | 0 | 0 | 157 pass，0 fail | 0 | 0 |

“宿主契约 exit 0”表示夹具完整执行，不表示每个观察字段都符合预期；非 chat 缺失字段是通过读取实际 HTTP 请求确认的。

每个版本的共同观察：

- 离线阶段网络请求数 0，恢复 `stored-chat`；
- 网络阶段获得并持久化 chat/image/classifier；
- 网络失败回落 stored，不空目录；
- thinking 菜单为 low/high/max，最终 max 为 adaptive；
- 设备码通知为 `type:"device_code"`，token 请求含 PKCE verifier；
- 三次并发认证仅一次 refresh，轮换 refresh token 被保存；
- invalid_grant 以 `ModelsError(code="oauth")` 传播，旧凭据保留；
- chat 的 header/cost 正常，非 chat 的显式头与 customer 头缺失。

### 6.2 专项实验

| 实验 | 命令/条件 | 实际观察 |
|---|---|---|
| 真实 pi 两端点 | 分别运行 1.4.0、1.11.0 CLI，隔离 HOME/agent，回环 Anthropic SSE | 两者 exit 0、header/cost/max 均正常 |
| 1.6.0/1.6.1 重试边界 | `AUDIT_FAIL_CHAT=1`，第一次 500 带成本 0.1，第二次 200 带 0.4 | 1.6.0 无 500 hook；1.6.1 依次触发 500、200；最终成功消息均 0.4 |
| omp 登录/刷新 | omp 19.6.1，真实 CLI + 本地 Keycloak fixture | 登录成功；过期后先 token 请求再聊天；轮换凭据持久化 |
| omp 成本探针 | 原扩展 + 独立 hook 探针；再做返回 9.9 的对照 | 两个 hook 均触发，输出始终原成本；返回值未被采用 |
| omp thinking 原型 | 附加 `thinking`，分别请求 max/medium/off | max→adaptive/max；medium 和 off 在 low/high/max 且 off:null 时均→adaptive/low |
| pi 双字段回归 | 同一包装器在 pi 1.11.0 上运行 | adaptive/max、header 和成本不回归 |
| omp 动态目录原型 | `fetchDynamicModels` + 字段映射 | 有效凭据下 `/model/info` 请求 1 次；chat/image/judge 均列出 |
| 非 chat header 原型 | 两阶段方案对照 | 仅目录投影不足；直接解析 JWT + 合并 options.headers 成功 |
| 目录来源原型 | 同来源/异来源/无 source + 真实宿主发布 | 160 tests pass；异来源拒绝，旧记录兼容，source 实际写入 |

排除的实验噪声：早期 CLI 未传 `--approve` 时 45 秒超时且未发模型请求；加入后两端点均成功，不列为不兼容。omp 动态原型一次因 fixture 凭据已过期而收到 undefined，随后通过真实刷新恢复；该次不作为迁移成功证据。

## 7. 原型比较与推荐方案

| 选择 | 实测技术代价 | 推荐 |
|---|---|---|
| pi 全面迁移 native Provider | 对当前 pi 调用没有必要；omp 不能使用同一对象模型，增加双分支 | **不推荐**。保留 legacy pi 主路径 |
| omp 继续只加运行时 typeof 探测 | `pi.on()` 可注册但 hook 语义不同；`refreshModels` 不触发；无法发现这些语义差异 | **不足够**。需要显式 omp 适配层和真实进程测试 |
| omp thinking 做独立 fork | 两套目录推导容易漂移 | **不推荐** |
| 同一模型同时输出 `thinkingLevelMap`/`compat` 与 omp `thinking` | 单文件包装原型即完成；pi 1.11 与 omp 19.6.1 均通过实际请求 | **推荐**。由同一网关档集生成两套声明 |
| 非 chat 继续扩展 modifyModels | 实测 customer 仍缺失 | **不推荐** |
| 非 chat 直接解析 `options.apiKey` + 合并 headers | 不需 native 迁移；pi 1.11 原型全过 | **推荐**，并补安全/优先级测试 |
| 旧目录缺 source 时直接丢弃 | 会让已有用户的离线目录立即失效 | 不推荐 |
| 缺 source 兼容一次、明确异来源拒绝，下一次成功刷新补写 | 3 个回归测试和真实发布路径通过 | **推荐** |
| 立即把 codemode `"1K"/"2K"` 映射到 LiteLLM 尺寸 | 尚未验证真实网关接受语义 | 暂缓；先由部署方确认映射 |

### 最小迁移步骤（按风险排序）

1. 更新内置 ID 保留名单，并以完整 `ModelRuntime` 的真实注册表做测试，不再只对照单一类型联合。
2. 修正文档中的 omp 能力矩阵：动态目录、非 chat、成本、thinking、customer/session 分开描述。
3. 合并非 chat header 修复：直接解析同一 access token、合并 `options.headers`、Authorization 最后覆盖；添加 header 大小写、null 删除、无 claim、opaque token 和持久化不含 headers 的回归测试。
4. 为目录条目写入并校验 source；接受历史缺失值，拒绝明确异来源。
5. 在共享推导层生成 omp `thinking`，保留 pi 原字段；加入 max/medium/off 的真实 wire 回归。
6. 若继续支持 omp，新增独立 omp adapter：`refreshModels → fetchDynamicModels`，`type → kind`，并使用 omp 内置 runner API。宿主负责 SQLite 缓存，不伪造 pi 的 publish 协议。
7. omp 成本先标为不支持；不要用 notification-only `message_end` 假装已修改。需要上游提供 usage 修改通道，或另行设计 omp 专用 usage 记录并重新实验。
8. 可选地为 `x-litellm-response-cost` 的最终 `cost.total` 设置 `totalFromProvider:true`。这不改变金额，只补来源语义。
9. 真实部署确认后，再决定图像 aspectRatio/size/sessionId 的映射。

## 8. 应补充的回归测试与 CI

1. **每 PR 最小矩阵**：当前基线 + 最新 pi（本次为 1.4.0/1.11.0），运行真实 `ModelRuntime`/`AgentSession`，不只 fakePi。
2. ** nightly 全矩阵**：运行本报告 12 个版本；保留每版 lockfile 与日志，任一命令失败时聚合为非零退出。
3. **hook 时序**：500→200，断言 1.6.0/1.6.1 的预期差异，以及错误/成功成本不串槽。
4. **OAuth**：设备码通知、PKCE、三次并发一次刷新、轮换保存、invalid_grant 保留旧凭据。
5. **目录**：allowNetwork=false 零网络；网络成功/失败；stored  sanitize；source 同/异/缺失；重复刷新不覆盖新目录。
6. **非 chat**：框架注入 apiKey、options.headers 合并、customer claim、实际 image/classifier 调用；目录可见不能代替调用成功。
7. **omp 独立 CI job**：设备登录、refresh rotation、当前已知不支持项的明确断言；若采用 adapter，再跑动态目录与 wire。
8. **provider ID 对账**：在完整 coding-agent `ModelRuntime` 上枚举，而不只检查 pi-ai 的类型或 `builtinProviders()`。

## 9. 未执行的验证与证据不足项

以下均未执行，不作成功或失败结论：

- 真实 Keycloak Device Flow、真实浏览器授权、真实 refresh-token 策略。
- 真实 LiteLLM `/model/info`、`/v1/messages`、SpendLogs、图像和 System One 端点。
- 真实服务上的五分钟后透明刷新、跨进程/跨主机刷新竞争与进程退出时刷新持久化。
- omp 非 chat 的实际生成/分类调用；本次只证明适配后的目录条目出现。
- omp 19.8.11 的交互式 TUI 操作；该版本已完成非交互真实进程与 wire 重放。
- LiteLLM 对 `"1K"/"2K"/"4K"`、`aspect_ratio`、message threads 的接受语义。
- 原生交互 TUI 的菜单截图/点击；thinking 结论来自真实进程的最终请求报文。
- 当前项目 npm 已发布 tarball 的安装冒烟；本次 CLI 加载的是基线源码构建的 dist。

## 10. 需要用户决定的产品与支持策略

1. **omp 支持范围**：仅“静态/动态 chat + OAuth”，还是也承诺 image/judge、成本和精确 thinking？已测代价：chat 目录适配为小型 wrapper；非 chat 还需 runner/调用层适配，且实际调用尚未验证。
2. **支持哪些历史版本**：保留 pi 1.4.0 兼容无需额外分支； omp 18.1.3 与 19.x 也应分开测试，不能用“omp ≥17”笼统承诺。
3. **是否接受部署契约变化**：默认模型策略、fallbackModels 是否开放 rank/label/omp thinking、图像尺寸映射都属于部署/产品选择。
4. **omp 成本优先级**：当前公开通知 hook 无法完成替换。需要决定是否投入 omp 专用 usage 通道或向上游提出 API，而不是继续承诺该功能。
5. **发布节奏**：建议先发布文档修正和低风险 pi 修复，再单独发布 omp adapter；具体拆版方式由你决定。

## 11. 干净环境独立复核

### 11.1 固定源码与 npm 坐标

```bash
gh api repos/earendil-works/pi/commits/v1.11.0 --jq .sha
gh api repos/can1357/oh-my-pi/commits/v19.6.1 --jq .sha
npm view @earendil-works/pi-coding-agent@1.11.0 version engines dist.tarball
npm view @earendil-works/pi-ai@1.11.0 version engines dist.tarball
```

### 11.2 全版本矩阵

脚本支持当前工作树，包括未提交修改和非忽略的新文件。每个版本使用独立源码目录，不覆盖正式依赖或锁文件：

```bash
TOOLS="$PWD/docs/audits/pi-v1.5-v1.11-compatibility-audit/tools"
WORK="/Volumes/RamDisk/pi-oidc-replay-$(date +%s)"
zsh "$TOOLS/run-matrix-sequential.zsh" "$PWD" "$WORK" "$TOOLS/host-contract.mjs"
```

输出：`summary.tsv`、`environment.txt`、`source-status.txt`、`results/<version>/`。脚本逐版本使用独立目录，最后聚合失败退出码。宿主脚本现在直接断言离线零网络、目录来源、chat 报文、成本、非 chat headers、设备登录和并发刷新，不再只记录待人工检查的字段。

### 11.3 1.6.0/1.6.1 重试对照

```bash
WORK="/Volumes/RamDisk/pi-oidc-retry-$(date +%s)"
AUDIT_FAIL_CHAT=1 zsh "$TOOLS/run-matrix-sequential.zsh" \
  "$PWD" "$WORK" "$TOOLS/host-contract.mjs" 1.6.0 1.6.1
```

检查两个 `results/<version>/host-contract.json` 的 `checks.hookEvents`：1.6.1 应先有 500、后有 200，且成功消息成本为 0.4。

### 11.4 真实 pi/omp 重放

准备：`npm run build`；本机已有 `pi`、`omp` 命令。选择一个新的隔离目录。生产修复验收必须设置 `AUDIT_PRODUCTION=1`，避免叠加任何原型包装器：

```bash
WORK="/Volumes/RamDisk/pi-oidc-runtime-$(date +%s)"
AUDIT_PRODUCTION=1 zsh "$TOOLS/replay-runtime.zsh" "$WORK" "$PWD/dist/index.js"
```

该脚本自行启动端口 0 的回环 fixture，并在退出时只停止自己启动的进程。输出包括 omp 登录、原成本、强制 message 替换对照、三个 thinking 边界、动态目录，以及 pi 原实现/双字段对照。生产模式最后调用 `verify-replay.mjs`，自动断言设备登录、omp 六条请求的 effort/customer/session 边界、动态目录仅含 chat、零 token 成本记录和 pi 两条对照请求。所有凭据均为虚构值。

### 11.5 复核注意事项

- 不要把 `typecheck=0` 写成运行时兼容。
- 不要把 mock/fakePi 结果写成真实网关验证。
- 不要把 `builtinProviders()` 单独当作完整 pi 注册表。
- 不要复用已有 omp profile；凭据过期会改变目录实验结果。
- 若报告合入后需重放原始基线，应先 checkout `b769750f4e30b55a57290f4c6664fe2400d29806`，并把报告工具复制到该工作区之外使用。

## 12. 修复落地与最终验证

### 12.1 当前工作树的行为

| 原问题 | 当前修复 | 证据边界 |
|---|---|---|
| omp 不调用 `refreshModels` | `extension/omp.ts` 增加 `fetchDynamicModels(apiKey)`；无凭据零网络，失败抛错以保留 omp 缓存 | 真实 omp 19.8.11 目录只显示 `audit-chat`；单测覆盖 Bearer、无凭据和失败路径 |
| omp 成本替换无效 | `message_end` 检测 `appendModelUsage`，写入零 token、`totalFromProvider:true` 的纯成本 `model_usage` | 真实会话记录总成本 0.4；assistant 快照不被修改 |
| omp max 错发 budget | 从同一 `thinkingLevelMap` 派生 `thinking.mode/efforts/effortMap/requiresEffort` | max 报文为 adaptive + `output_config.effort=max`；未声明的 medium 和禁用的 off 均 clamp 到 low |
| omp 非 chat 契约不同 | 动态目录明确只发布 chat，不把目录可见冒充调用支持 | image/judge 实际调用仍未实现、未验证 |
| pi 非 chat 缺 customer 和显式 headers | 在 image/classifier 最终出站边界合并 `options.headers`，从同一 `options.apiKey` 解 customer；当前 customer 与 Bearer 最后覆盖同名头 | pi 1.4.0/1.11.0 的真实 `ModelRuntime` 操作均断言通过；单测覆盖大小写、null 删除、伪造身份和 opaque token |
| 持久化目录忽略来源 | 发布规范化 `source`；明确异来源拒绝，历史缺失值兼容 | 同来源、异来源、无 source 单测及两个真实 pi 宿主均通过 |
| 内置 ID 名单过期 | 拒绝 `qwen-token-plan-individual-cn` 与 `google-ai-ultra` | 配置回归测试通过 |
| 成本来源未标记 | pi 替换消息和 omp 成本记录均写 `totalFromProvider:true` | 两个真实宿主的输出均包含该字段 |

架构决策见 [ADR 0004](../../adr/0004-dual-runtime-provider-adapter.md)。没有修改部署配置格式，没有执行 tag 或发布。后续 Dependabot 处理将两个 pi 开发基线升级为 1.11.0，并仅对 pi-coding-agent 的 `semver` 添加 `7.8.6` override；1.4.0 仍由兼容矩阵覆盖。

### 12.2 已执行验证

- 本地 build、typecheck、Bun 全量测试：**172 通过，0 失败，498 个断言**。
- Dependabot 修复后 `npm audit --audit-level=low` 为 **0 vulnerabilities**；目标依赖为 `undici 8.12.4`、`cross-spawn 7.1.2`、`minimatch 11.0.13`、`semver 7.8.6`、`ws 8.23.4`。
- 当前工作树的 pi 1.4.0/1.11.0 矩阵：install、npm-ls、build、typecheck、bun-test、cli-version、host-contract 各 7 步均为 exit 0。证据目录为 `/Volumes/RamDisk/pi-oidc-dependency-fix-matrix`。
- 不带原型包装器的正式 `dist/index.js` 在真实 pi 1.11.0 与 omp 19.8.11 进程中重放成功，`verify-replay.mjs` 的全部断言通过。证据目录为 `/Volumes/RamDisk/pi-oidc-dependency-fix-runtime`。
- `.github/workflows/ci.yml` 已加入 pi 两端点矩阵和钉死版本、SHA-256 的 omp Linux 重放作业。PR #5 的兼容修复提交已在 GitHub Actions 全部通过；追加的依赖修复提交也必须重新通过全部门禁后才可合并。

### 12.3 仍未执行或明确不支持

- 真实 Keycloak/LiteLLM、真实 SpendLogs、真实浏览器授权与五分钟后刷新仍须部署环境验收。回环 fixture 只证明宿主契约。
- omp 非 chat 调用仍不支持；omp session header 仍无可用通道；omp assistant message 的 usage 保持原值。
- omp 19.8.11 的交互式 TUI 点击未执行；验证来自非交互真实进程和最终报文。
- pi 1.5.0–1.10.0 的原始基线全矩阵已在第 0–11 节记录；当前修复工作树已重跑 1.4.0/1.11.0 两端点，未把这两个端点结果表述为修复后的十二版全量重跑。

## 参考来源定义

[pi-1-5-usage]: https://github.com/earendil-works/pi/blob/f9a26365568127461c47a07a37dcb42c140a3ac5/packages/ai/src/types.ts#L473-L485
[pi-1-5-1-qwen]: https://github.com/earendil-works/pi/blob/dd30101cfc5b0609411dd80b6f93adbc14db14cf/packages/ai/src/providers/qwen-token-plan-individual-cn.ts#L6-L12
[pi-1-5-1-auth]: https://github.com/earendil-works/pi/blob/dd30101cfc5b0609411dd80b6f93adbc14db14cf/packages/ai/src/models.ts#L198-L204
[pi-compare-1-5-2]: https://github.com/earendil-works/pi/compare/dd30101cfc5b0609411dd80b6f93adbc14db14cf...b4afdddf44e059c67ccf5097e5317d913521b470
[pi-compare-1-6-0]: https://github.com/earendil-works/pi/compare/b4afdddf44e059c67ccf5097e5317d913521b470...faac585884ae2c013a6b1400f3e9e77f10b34bac
[pi-1-6-1-response]: https://github.com/earendil-works/pi/blob/ef4a1cfcca62b77ad3558337ff3e1c7f6beeadfe/packages/ai/src/api/anthropic-messages.ts#L775
[pi-1-6-1-hook]: https://github.com/earendil-works/pi/blob/ef4a1cfcca62b77ad3558337ff3e1c7f6beeadfe/packages/coding-agent/src/core/extensions/types.ts#L942-L948
[pi-1-7-images]: https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/ai/src/types.ts#L380-L389
[pi-1-8-session]: https://github.com/earendil-works/pi/blob/867444aa64f64a5dd69efe74a620530fa5fd37ea/packages/coding-agent/src/extensions/codemode/execute.ts#L875-L890
[pi-1-8-usage]: https://github.com/earendil-works/pi/blob/867444aa64f64a5dd69efe74a620530fa5fd37ea/packages/coding-agent/src/core/extensions/types.ts#L1807-L1811
[pi-1-9-google]: https://github.com/earendil-works/pi/blob/1a6ac0bd5f435e21e35f1f9314ac24765664820d/packages/coding-agent/src/core/model-runtime.ts#L229-L233
[pi-compare-1-9-1]: https://github.com/earendil-works/pi/compare/1a6ac0bd5f435e21e35f1f9314ac24765664820d...85d8aa1104042064da11f68c1f77cbd931dbb769
[pi-compare-1-10-0]: https://github.com/earendil-works/pi/compare/85d8aa1104042064da11f68c1f77cbd931dbb769...23b38e60d3506a7fefc2b31db65e680f4d7a8350
[pi-1-11-source]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/ai/src/models-store.ts#L15-L19
[pi-1-11-provider]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/coding-agent/src/core/provider-composer.ts#L769-L827
[pi-1-11-register]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/coding-agent/src/core/extensions/types.ts#L1962-L1963
[pi-1-11-oauth]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/coding-agent/src/core/provider-composer.ts#L533-L550
[pi-1-11-refresh]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/ai/src/auth/resolve.ts#L102-L175
[pi-1-11-two-phase]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/ai/src/models.ts#L581-L639
[pi-1-11-modify]: https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/coding-agent/src/core/provider-composer.ts#L751-L759
[omp-19-6-provider]: https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/coding-agent/src/extensibility/extensions/types.ts#L2639-L2686
[omp-19-6-dynamic]: https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/coding-agent/src/config/model-registry.ts#L6127-L6184
[omp-19-6-message]: https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/coding-agent/src/extensibility/extensions/types.ts#L1530-L1538
[omp-19-6-thinking]: https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/catalog/src/types.ts#L141-L204
[omp-19-6-wire]: https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/ai/src/providers/anthropic.ts#L4011-L4035
