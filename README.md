# DSH 智能提示词助手 0.3.0

适用于 DeepSeek Harness 0.2.2-rc.5。原生 DSH 插件，保留本地安装入口。增强结果和预测建议都只写入草稿。

## 使用

- **增强**　输入纯文本后点击「优化」。预览保留段落和编号，可查看原稿、编辑、复制、展开全文、重新生成或取消。「采用」写入编辑后的全文。只要草稿仍与采用后的内容相同，就可以用「撤销增强」恢复原稿。
- **预测**　上一轮结束或打开历史会话时，输入框可显示浅灰色下一条指令。输入一段文字后停顿约 700 毫秒，可显示接在光标后的续写。光标留在编辑器且建议可见时，Tab 采纳、Esc 取消。中文输入法候选组合期间跳过这两个处理。
- **设置**　点击输入框旁的齿轮。可独立关闭增强、自动预测和输入中续写。打开「输入框调试状态」可看到预测排队、等待、生成、失败和无结果等状态。在「调用统计」查看当前宿主的近期辅助调用。

## 配置

界面保存的设置优先于配置档的插件参数，保存在 `~/.dsh/state/dsh-prompt-assistant-local/settings.json`。同一 DSH 主目录的配置档下次启动时共享这份覆盖设置。设置保存影响当前插件宿主，另外已运行的宿主会在其重新加载后读取。

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| enhanceEnabled | true | 草稿增强 |
| autoSuggest / inlineSuggest | true / true | 自动下一条预测和输入中续写 |
| learnPreferences | false | 只保存接受、取消、采纳后编辑的类别计数。关闭后停止读取和写入习惯 |
| diagnostics | false | 显示输入框诊断状态 |
| historyChars / historyTokens | 12000 / 5000 | 限制历史上下文；Token 预算按保守字符上限估算，预测上限为 5500 字符 |
| maxDraftChars | 6000 | 输入草稿长度 |
| enhanceTokens / suggestTokens | 6000 / 512 | 输出上限。增强按草稿规模分配，在长度触顶时整条重试一次；续写使用更小预算 |
| timeoutMs | 45000 | 单个增强或预测请求的总时限，包含排队和增强重试 |
| enhanceProvider / enhanceModel | 空 | 默认使用当前会话或 DSH 默认模型 |
| suggestProvider / suggestModel | 空 | 优先用当前供应商目录中可识别的快速模型。填模型可固定 |
| enhanceReasoning / suggestReasoning | inherit / off | 使用模型声明的推理等级。预测默认选择关闭或最低可用等级 |
| settleMs / minIntervalMs | 400 / 1500 | 回合安定等待时间和同会话的调用间隔 |

个性化记录保存在 `preferences.json`，仅含固定类别和计数。诊断滚动日志为 `diag.jsonl`，新版记录阶段、字数、用量和错误代码。旧版曾留下输出片段。本次保留既有日志文件。

## 安装、升级和卸载

使用安装目录中的 DSH CLI。在源码目录执行以下命令安装链接版本。已安装的桌面配置直接沿用同一路径。升级后在桌面插件页重新启用插件，或等后台任务完成后退出并重新打开 DSH。以输入框齿轮能读取设置为宿主已提供新版接口的确认。

```powershell
dsh plugin --profile desktop add .
dsh plugin --profile desktop remove dsh-prompt-assistant-local
```

桌面配置档从本地源码目录创建安装链接。移除安装会解除配置档中的注册。源码和诊断目录可保留供回查。

## 实现与验收

- `index.js` 管理上下文、回合状态、模型路由、完成原因、请求取消及设置接口。
- `core.js` 隔离预测和增强的输出协议，负责预算、脱敏、原文片段检查。
- `client.js` 提供 DSH 原生输入框插槽、预览、设置和键盘操作。
- `local-state.js` 管理本地设置与选择性反馈统计。 `diag.js` 保存诊断元数据。
- `tests/*.test.js` 校验逻辑和协议。 `tests/live.mjs` 在专用配置档启动真实 DSH Web 宿主和浏览器，保存实际结果与截图。运行之前请通过 DSH_INSTALL 指定自己的 DSH 安装目录，并通过 DSH_PA_TEST_PROFILE 选择专用验收配置档。
