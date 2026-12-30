# omp-lmfpd

在 OMP、Tern 或原版 Pi 中输入 `/lmfpd`，选择一个渠道，单独检测或批量比较模型指纹。扩展复用宿主的模型列表、接口地址和 API Key，调用本机的 [lmfpd CLI](https://lm.ikale.io/docs/en/cli)，不会切换当前会话的模型。

**结果表示模型回复与参考库中哪些模型最相似，不能证明上游模型的真实身份。**

## 安装

需要 Git、Bun（提供 `bunx`）和 Node.js 22+。先在 OMP 或 Pi 中配置至少一个使用 API Key 的渠道。以下命令使用 PowerShell，在同一个窗口中执行。

```powershell
git clone https://github.com/handsomezhuzhu/omp-lmfpd.git
cd omp-lmfpd
bunx lmfpd@latest --help
bunx --no-install lmfpd@latest --help
```

第一条 `bunx` 命令下载或更新 CLI，第二条确认缓存可用。扩展检测时使用 `--no-install`，不会临时安装依赖。

### OMP（含 Tern 内置 OMP）

```powershell
New-Item -ItemType Directory -Force "$HOME/.omp/agent/extensions" | Out-Null
Copy-Item ./omp/lmfpd.ts "$HOME/.omp/agent/extensions/lmfpd.ts"
```

新开 OMP 会话，或在现有会话中执行 `/reload keep`，再输入 `/lmfpd`。使用命名配置时，请改用 `~/.omp/profiles/<名称>/agent/extensions/`。

### Tern 命令面板（可选）

先安装上面的 OMP 扩展，再执行：

```powershell
tern plugin install ./tern
```

按 `Ctrl+Shift+P` 搜索 **lmfpd 模型指纹检测**。面板入口运行 `omp --no-session --offline --lmfpd`，在独立标签页打开渠道选择器，不影响原会话。要测原会话正在使用的模型，请直接在原会话执行 `/lmfpd current`。

### 原版 Pi

```powershell
New-Item -ItemType Directory -Force "$HOME/.pi/agent/extensions" | Out-Null
Copy-Item ./pi/lmfpd.ts "$HOME/.pi/agent/extensions/lmfpd.ts"
```

执行 `/reload` 或重启 Pi。原版 Pi 与 OMP 的扩展接口不同，请勿混用两个同名文件。

## 使用

| 命令 | 用途 |
| --- | --- |
| `/lmfpd` | 选择渠道，再勾选一个或多个模型 |
| `/lmfpd current` | 检测当前会话的模型 |
| `/lmfpd my-provider` | 打开指定渠道的模型列表 |
| `/lmfpd my-provider model-a` | 检测一个模型 |
| `/lmfpd my-provider model-a vendor/model-b` | 依次检测多个模型，ID 也可用逗号分隔 |
| `/lmfpd help` | 查看命令帮助 |

在 OMP 和 Tern 中，模型列表每页最多显示 6 个。点击模型或按回车切换勾选，用「下一页」「上一页」浏览，也可以选「搜索模型 ID」按关键词查找（不区分大小写）。翻页和清除搜索不会丢失已选模型。选「继续检测」进入采样模式选择，按 Esc 取消。

将 `my-provider` 和示例模型 ID 替换为宿主中实际可用的名称。选择采样模式后才开始请求，**可能产生费用**。批量检测按模型顺序执行，同一模型的样本可并发请求，不自动重试。按 `Esc` 可停止当前检测并跳过后续模型；已发出的请求仍可能计费。

| 模式 | 每个模型的请求数 | 结果 |
| --- | ---: | --- |
| 快速 | 1 | 最多三名候选，不显示置信度 |
| 标准 | 3 | 最多三名候选；三个样本均有效且检测器已校准时显示首位置信度 |

OMP 和 Tern 显示当前模型、协议、耗时和各样本状态。每个样本结束时更新数字数量、首字延迟和生成速度（以 CLI 实际返回为准），不是逐 token 刷新。`已达上限` 表示收到了足够的数字，属于有效样本。原版 Pi 显示模型级进度和最终排名。

## 兼容性与隐私

- 支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Gemini 标准 API Key 接口。暂不支持 OAuth 或依赖额外自定义请求头的渠道。
- 扩展通过子进程环境变量向本机 lmfpd 传递密钥，不把密钥放在命令行参数里。请仅运行可信的 CLI 版本。
- 检测使用 CLI 生成的采样提示，不发送当前聊天记录。OMP 将报告写到独立的临时目录，读取完成或取消后清理。`--offline` 不会阻止向所选渠道发送检测请求。

## 排查与更新

- **找不到 `/lmfpd`**：检查装的是 OMP 还是原版 Pi，以及当前配置目录。Tern 面板插件只是启动器，不能代替 OMP 扩展。
- **CLI 启动失败**：在同一终端运行 `bunx --no-install lmfpd@latest --help`。如果缓存缺失，先运行 `bunx lmfpd@latest --help`。
- **未评分**：检查渠道返回的 HTTP 错误、限流、模型 ID 和接口协议。请求成功但回复不符合采样要求时，也可能无法排名。
- **更新**：在仓库中执行 `git pull --ff-only`，重新执行对应的复制命令并重载扩展。若还需要更新 Tern 启动器，执行 `tern plugin install ./tern --force`。
