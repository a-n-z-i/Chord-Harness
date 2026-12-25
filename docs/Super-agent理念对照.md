# DeepSeek Super-agent 资料核验与 Chord 双工对照

核验日期：2026-12-24。本文区分「官方原文可核实」「社区转述」「Chord 自身实现」，不把后两者当官方原文。

## 1. 先纠正上一轮的说法

上一轮我只尝试了 GitHub API / Bing，网络失败后说没有取得资料；这个结论下得太早。复查时 `web_fetch` 可以访问 GitHub 原文，确认 **DeepSeek 确实在 `deepseek-ai` 组织下公开了 Super-agent 研究原型和设计文档**。用户说的 “super agent / supreme agent” 对应的是 **Super-agent**，不是另一个叫 Supreme Agent 的产品。

## 2. 一手来源（A 级，本次已抓取正文）

| 来源 | 可核实的事实 |
|---|---|
| [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) · [README](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/README.md) | 位于 DeepSeek 官方 GitHub 组织；描述为 “Towards a More Autonomous Agent System”；MIT；Copyright (c) 2026 DeepSeek Harness Team；创建于 2026-10-31。README 明确说它是 **research prototype for reference only, not an official DeepSeek product**，为公开做了适配，不等同内部版本或文章描述的全部设计。 |
| [官方 000 · Philosophy](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/000-philosophy.md) | 核心原则：占用尽量少的人类注意力，提供尽量多的价值；只在被请求或书面规则允许时行动，只在该人行动或能用上结果时说话。 |
| [官方 001 · Domain model](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/001-domain.md) | 流程是 Source → Trigger → Thread → Eval → Ticket/Mandate → Assignment → Executor → Channel。Thread 同时有多个 Ticket 不是错误；同一 Thread 可由多张独立工单承载。Actor 不是领域概念，核心是授权与执行事实。 |
| [官方 003 · Execution](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/003-execution.md) | 每张 Ticket 有自己的 Executor Session `worker-<ticket id>` 与独立目录；前台 shell 命令 5 秒后转后台作业，让 worker 能下一步接收新消息；一轮结束时若仍有 shell 作业或子代理在跑，Ticket 保持 working 并保留 worker slot，完成结果唤醒 Executor；人可以直接给 Executor Session 写消息，人的消息还有额外并发槽，不会被新工单挤占；Assignment 结束时回收子代理/作业。 |
| [官方 007 · Architecture](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/007-architecture.md) | 主 Session 是 Router，只保留较小的编排工具集；Executor 是隔离的 worker；有单一写者 Engine、SQLite 持久化、Effects 持久副作用队列、Outbox、重试/恢复、WorkerSlots；worker 可带 `standard` 预设的子代理，生命周期由 Executor 的 background 管理。 |

## 3. 文章与社区转述（单独标层）

- 官方 README 提到文章 *Exploring Super-agent Design: Towards a More Autonomous Agent System*（中文常译《Super-agent 设计探索：迈向更自主的 Agent 系统》），并声明文章有些方向是未来设计，原型未必实现。
- 社区实现 [vicfei/dsh-super-agent](https://github.com/vicfei/dsh-super-agent) 的 README 给出[微信公众号原文链接](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)，并将文章概念逐条列出：连续/高效/主动/持久、Router–Worker 分工、程序+模型两级过滤、订阅直通、内联与溢出/链式召回、推测执行、异步 ReAct 全双工、Watchdog 等。它是独立社区项目，不是官方文档。
- 社区 [Check-mj 的 §4.1 对照](https://raw.githubusercontent.com/Check-mj/dsh-superagent-windows/main/docs/013-full-duplex.md) 转述文章 §4.1：经典 ReAct 在同步 `run()` 阻塞；异步版让耗时调用立即返回 Started，完成后作为新事件投递回会话，并可主动终止过长的后台命令。该文档还实测上游 `@deepseek-ai/dsh-tool-subagent` 当时没有 background 参数（社区结论，本次未复跑）。
- 微信原文在本次环境触发验证码，**未直接读到正文**；§4.1 的 “Started / 新事件 / 主动终止” 措辞来自上述社区转述。官方 003 可直接交叉证实“前台转后台、结果唤醒、有人消息额外槽、结束时回收”的机制，但不能把社区转述的每个词都算成官方原文。

## 4. 与 Chord 当前实现（0.11.0）的对照

| 设计问题 | DeepSeek Super-agent（官方原型/文章方向） | Chord 0.10.0 当前实现 | 判定 |
|---|---|---|---|
| 分工靠提示词还是结构 | 结构分工：主 Session 路由，Ticket 绑定独立 Executor Session 和目录 | 追问到运行中的会话时，代码直接 `#makeBranch` + 不等待 `#runBranch`，不看相关性 | **同一原则，独立实现** |
| 长任务是否阻塞新输入 | 前台工具调用转后台，人仍可输入；人消息有额外槽 | 追问 RPC 立即返回；每条追问有自己的 LLM 请求、消息历史、中止控制器、流式状态 | **方向一致；“每个追问新开分支”是 Chord 的会话级做法，不是官方逐字机制** |
| 后台在途时任务状态 | 保持 working/占槽；完成作为事件唤醒 | `pendingComplete` + `maybeComplete`；主线答完后等所有分支结束才 completed | **同一原则，状态机更简化** |
| 取消/回收 | Assignment 结束停止子代理与作业并回收槽位 | cancel 中止主线与全部 `branchAborts` | **窄范围一致** |
| 追问归属 | 同一 Ticket 的 Thread 上追问交给拥有它的 Executor；超范围才 handback；主线通常只能 stop | 忙时每条追问新建短暂子 Agent；相关分支写 shared.md 再额外合并，不相关直接答 | **不同：Chord 是会话级并行回复，不是官方工单所有权模型** |
| 工具级后台作业 | shell 5 秒转后台，worker 可继续收消息；作业可被 kill，结果被收集唤醒 | 0.11.0 为每次工具调用建 `detail.jobs` 作业号、开始/完成/失败/超时/取消事件、30 秒超时、`job.cancel` 单作业取消；底层 fetch 真中止，部分 chrome API 仅协作式取消；所属 Agent 回合仍等待结果，没有转后台后立即继续思考 | **部分补齐** |
| 持久化与恢复 | SQLite、Effects 持久队列、Outbox、重启恢复 Assignment、保留未读输入 | 0.11.0 从 chrome.storage 快照恢复，保留消息/已完成分支/共享文件；中断分支逐条可重试，主线复用原 task id 恢复；模型 HTTP 流本身不续传，仍无官方级持久作业队列 | **部分补齐** |
| 授权与治理 | admission table、explicit/inferred、observe→auto、Mandate、人工审批、merge gate；宿主代码强制 | 扩展长期自动授权浏览器工具；没有上述准入/权限治理层 | **未实现；属于产品目标不同，不能声称完整采用** |

## 5. 结论

1. **DeepSeek Super-agent 确实存在，官方原型仓库与编号文档可访问。** 上一轮“没检索到”只能说明当时访问失败，不说明资料不存在。
2. **0.10.0 的修复不是照着这些原文设计出来的**：先有并发缺陷与现有分支机制，才做了“取消入队、所有追问都派生独立子 Agent”的最小修复。
3. **修复后的行为与 Super-agent 的若干核心原则同向**：结构分工而非劝模型自觉、耗时工作不阻塞接收人的新输入、在途工作保持运行态并在完成后异步收敛、可取消回收。因此它可称为「吸收了同方向理念的会话级简化实现」。
4. **不能称为 Super-agent 的完整实现或官方移植**：官方是多工单/持久 Executor 的原型，侧重授权与团队注意力；Chord 目前只做到对话双工调度与第一层可靠化（并发上限、写锁、作业回执/取消/超时、快照恢复与逐分支重试）。它没有复制授权治理、持久 Effects/Outbox 或“工具转后台后模型立即继续”的完整异步执行架构。
