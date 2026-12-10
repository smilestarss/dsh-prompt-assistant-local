# DSH 智能提示词助手 0.3.0

适用于 DeepSeek Harness 0.2.2-rc.5。原生 DSH 插件，保留本地安装入口。增强结果和预测建议都只写入草稿。

**[下载 v0.3.0 插件 ZIP](https://github.com/smilestarss/dsh-prompt-assistant-local/releases/download/v0.3.0/dsh-prompt-assistant-local-v0.3.0.zip)** · [查看 v0.3.0 更新说明](https://github.com/smilestarss/dsh-prompt-assistant-local/releases/tag/v0.3.0)

## 安装

1. 下载上面的插件 ZIP，解压到准备长期保留的目录。
2. 在含有 `package.json` 的解压目录打开 PowerShell，用 DSH CLI 安装到桌面配置档。

   ```powershell
   dsh plugin --profile desktop add .
   ```

   如果 PowerShell 找不到 `dsh`，在同一解压目录里用 DSH 安装目录下的 `resources/runtime/cli/bin/dsh.cmd` 完整路径运行相同参数。
3. 在 DSH 桌面的「插件」页确认 `dsh-prompt-assistant-local` 已启用。若输入框旁还没有「优化」和齿轮，重新打开 DSH。
4. 在输入框输入草稿，点击「优化」检查预览。完成一轮对话后，输入框可显示下一条指令的灰字建议。

## 实测截图

### 增强预览

简单问题保留原来的问法。可在预览中查看原稿、编辑或复制结果，「采用」会把结果填回输入框。

![真实 DSH 界面中的增强预览，展示查看原稿、采用、取消、重新生成、复制和展开全文](docs/screenshots/enhancement-preview.png)

### 灰字预测

CSV 导入测试对话结束后，输入框自动显示与上一轮检查项相关的建议。按 Tab 采纳，按 Esc 取消。

![真实 DSH 界面在 CSV 导入检查回合结束后显示灰字预测与 Tab 和 Esc 提示](docs/screenshots/ghost-prediction.png)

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

## 升级和卸载

**升级**　更新已安装插件所指向的本地目录，再到 DSH 插件页停用并重新启用这项插件。也可等后台任务完成后退出并重新打开 DSH。

**卸载**　在 PowerShell 运行以下命令，解除桌面配置档中的插件注册。

```powershell
dsh plugin --profile desktop remove dsh-prompt-assistant-local
```

## 实现与验收

- `index.js` 管理上下文、回合状态、模型路由、完成原因、请求取消及设置接口。
- `core.js` 隔离预测和增强的输出协议，负责预算、脱敏、原文片段检查。
- `client.js` 提供 DSH 原生输入框插槽、预览、设置和键盘操作。
- `local-state.js` 管理本地设置与选择性反馈统计。 `diag.js` 保存诊断元数据。
- `tests/*.test.js` 校验逻辑和协议。 `tests/live.mjs` 在专用配置档启动真实 DSH Web 宿主和浏览器，保存实际结果与截图。运行之前请通过 DSH_INSTALL 指定自己的 DSH 安装目录，并通过 DSH_PA_TEST_PROFILE 选择专用验收配置档。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
