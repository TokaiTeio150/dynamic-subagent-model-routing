# 子代理模型动态跟随（Dynamic subagent models）

[![CI](https://github.com/TokaiTeio150/dynamic-subagent-model-routing/actions/workflows/ci.yml/badge.svg)](https://github.com/TokaiTeio150/dynamic-subagent-model-routing/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/dsh-dynamic-subagent-model-routing.svg)](https://www.npmjs.com/package/dsh-dynamic-subagent-model-routing)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

一个面向 **DeepSeek Harness（DSH）** 的开源 Host 插件。它不改 DSH 安装包，让子代理的显式可选模型和实际派发授权共同跟随当前模型目录，不再需要手工维护 `allowedModels`。已针对 **DSH 0.3.0-rc.3** 验证。

> 这是独立社区插件，不是 DeepSeek 官方插件。

## 行为

- 插件从已注册 LLM 提供方的 `llm.listModels()` 实时发现路由；模型新增后可以被显式选择，模型移除后失去显式授权。
- 收到 `llm/adapters-updated` 或 `llm/models-updated` 后立即撤回旧快照，再刷新目录。并发刷新会合并，过期读取不会覆盖较新的目录。
- 内置 `list_subagent_models` 工具和子代理派发校验都读取 `subagentModelSelection.allowedRoutes()`，因此展示与派发使用同一份路由快照。
- 某一提供方目录读取失败时，只撤回该提供方的路由并记录告警；提供方列表读取失败时暂不使用动态快照。刷新期间或快照不可用时，沿用 DSH 的“仅父会话当前路由”回退。
- 全局子代理模型选择开关关闭时，插件不会把模型开放给子代理：仍只允许父会话当前路由。子代理默认模型的选择逻辑不变。
- 同一底层服务上的多个活动插件实例共享一个包装器，最近安装的活动实例优先。卸载旧实例不影响新实例；全部卸载后恢复原方法。外部替换了服务方法时，不覆盖外部的新实现。
- 卸载或停用插件后恢复 DSH 原方法，手工白名单重新生效。

## 使用前提

1. 使用支持该插件声明范围的 DSH（当前验证版本为 `0.3.0-rc.3`）。
2. 在 DSH 中启用**子代理模型选择**总开关（`enabled`）。插件不会替你打开它。
3. 实际用于显式选模型的委派工具需已配置 `modelSelection: true`（例如内建 `subagent` / `subagent_fork` 对应工具实例）。若要模型能查看可选目录，至少一个注册发现工具的实例需配置 `modelDiscovery: true`。插件不会启用这些工具，也不会修改它们的配置。

满足前提后，**只要插件处于启用状态且总开关开启，手工 `allowedModels` 清单就不再是限制**：空清单也可以由实时目录接替（这是本插件唯一吞掉的设置错误）。重复路由、类型错误等其他设置错误仍会报出。

## 安装

需要 Node.js 运行时的 DSH Desktop；插件本身没有第三方依赖，也无需构建。

### 通过 npm（推荐）

插件已发布到公共 npm registry，包名为 [`dsh-dynamic-subagent-model-routing`](https://www.npmjs.com/package/dsh-dynamic-subagent-model-routing)：

```powershell
npm install dsh-dynamic-subagent-model-routing
```

也可以只下载 tarball 而不安装到当前项目：

```powershell
npm pack dsh-dynamic-subagent-model-routing
```

下载后解压生成的 `.tgz`，在 DSH 的 **插件 → 添加插件** 中选择解压出的 `package` 目录；也可以在插件管理器中直接使用 npm 包名安装。

### 从源码克隆

```powershell
git clone https://github.com/TokaiTeio150/dynamic-subagent-model-routing.git
```

然后在 DSH 的 **插件 → 添加插件**（Plugins → Add plugin）中选择包含 `package.json` 和 `cordis.patch.yml` 的仓库目录。也可以在 GitHub 点击 **Code → Download ZIP**，解压后选择解压目录。

### 从 Release 下载

在 [GitHub Releases](https://github.com/TokaiTeio150/dynamic-subagent-model-routing/releases/latest) 下载 `dsh-dynamic-subagent-model-routing-1.0.1.tgz`。它是 npm 打包的可移植插件包：

```powershell
tar -xzf dsh-dynamic-subagent-model-routing-1.0.1.tgz
```

解压后把得到的 `package` 目录交给 **插件 → 添加插件**。

### 安装后

建议新建一个会话，再让模型调用 `list_subagent_models` 检查目录，并尝试显式指定一个新增模型。已有会话若仍使用旧插件修订，以新会话验证结果为准。卸载或关闭插件后，原有手工白名单逻辑恢复。

## 边界与已知限制

- “可用模型”指 Host LLM 目录当前公开的路由：已注册提供方及其模型目录。不读取其他会话的临时选择，也不尝试绕过提供方鉴权或额度限制；最终调用仍由 DSH 和提供方校验。
- 动态更新依赖 DSH 目录事件，没有轮询，也不持久化路由。若某个自定义提供方改了目录却不发更新事件，快照不会自行察觉。
- 当前版本没有给目录读取设置超时：某个提供方的 `listModels()` 若一直不返回，所有健康提供方也会暂时只能使用父会话当前路由，直到读取结束或停用并重新启用插件。提供方明确报错时不受此限制，只会撤回失败提供方。
- 该版本没有原生“动态路由授权”注册接口；插件通过 Cordis 服务实例上的 `allowedRoutes()` 扩展，兼容范围从已检查的 `0.3.0-rc.3` 起。升级 DSH 后应重新运行集成检查。
- 仅提供元数据、图标和本说明；不添加新的设置面板。DSH 的详情页文档需要配图，这里使用插件管理器对 README 的默认回退。
- 这个版本在 Windows 安装版 DSH 上完成运行时验证；其他平台未验证。GitHub Actions 只运行不依赖 DSH 安装环境的单元回归。

## 开发与验证

需要 Node.js 24+。纯 Node 回归覆盖策略、并发、事件、代理与卸载，共 15 项：

```powershell
npm test
```

运行当前安装版 DSH 的 Cordis / LLM 运行时和真实工具集成检查（使用本地目录替身，不发送模型请求）：

```powershell
$env:DSH_NODE_EXECUTABLE = 'C:\Path\To\DeepSeek Harness.exe'
$env:DSH_INSTALL_DIR = 'C:\Path\To\DeepSeekHarness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
npm run test:integration
```

在 DSH 启动的终端里通常已经设置了这两个变量；在其他终端运行时请按本机安装位置填写。`test/run-integration.mjs` 会等待两个检查结束并汇总退出状态。第二个检查挂载真实的 DSH `tool-subagent` 实现，验证发现和派发在模型新增、移除后一致生效。实际模型请求、提供方凭据和界面截图不在自动化检查范围内。

## 参与贡献

欢迎提交 Issue 和 Pull Request。报告兼容问题时请注明 DSH 版本、操作系统、实际目录事件和被移除/新增的路由；请勿粘贴 API Key 或其他凭据。

## License

[MIT](LICENSE) © 2026 TokaiTeio150

---

## English

**Dynamic subagent models** is a small, community-maintained Host plugin for DeepSeek Harness. It keeps the models explicitly available to subagents in sync with DSH's live provider catalogs, using the same route snapshot for discovery and dispatch authorization. It is validated with DSH `0.3.0-rc.3` on Windows; this is not an official DeepSeek plugin.

Install from npm with `npm install dsh-dynamic-subagent-model-routing`, or clone this repository / unpack the release tarball and choose the directory containing `package.json` in **Plugins → Add plugin**. Enable subagent model selection and configure `modelSelection: true` on the delegation tools you want to select models with. The plugin itself has no third-party dependencies. Run `npm test` for the 15 unit checks; runtime integration commands and prerequisites are described above. Licensed under [MIT](LICENSE).
