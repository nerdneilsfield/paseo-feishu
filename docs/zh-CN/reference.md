[English](../en/reference.md) | **简体中文**

# 参考

飞书（Feishu）和 Lark 是同一个产品的两个名字，本文统称“飞书”；环境变量等代码里出现的名字沿用 `feishu`。

本文列出 paseo-feishu 的配置、聊天命令、通知规则、状态文件和已知限制。安装与首次使用见 [setup.md](./setup.md)。

## 配置

插件只从环境变量读取配置，没有配置文件或插件设置项。daemon 在启动时继承启动环境；插件启动时从 daemon 继承环境，并读取一次配置。之后在终端 `export` 或修改 shell 配置文件，都不会更新已运行 daemon 的环境。`paseo plugin reload paseo-feishu` 和 `paseo reload` 不会导入终端的新环境变量。修改变量后，需要让 daemon 从更新后的启动环境重新启动；重启会中断运行中的任务，请在任务结束后操作。

修改 `PASEO_FEISHU_OWNER_OPEN_ID` 后，用新启动日志 `startup.config.loaded` 的 `ownerId` 末 6 位核对实际生效值。`sender_not_allowed` 表示消息已经到达 SDK，但发送者与插件实际读取的授权用户不一致；即使终端里变量正确，daemon 仍可能持有旧值。注意 **`open_id` 按飞书应用严格区分**（同一个用户在同机运行的不同飞书应用下 `open_id` 不同）。

| 变量 | 必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `PASEO_FEISHU_APP_ID` | 是 | 无 | 飞书应用的 App ID，以 `cli_` 开头 |
| `PASEO_FEISHU_APP_SECRET` | 是 | 无 | 飞书应用的 App Secret |
| `PASEO_FEISHU_OWNER_OPEN_ID` | 是 | 无 | 唯一被授权的飞书用户在本应用下的 `open_id`，以 `ou_` 开头（按应用区分） |
| `FEISHU_DOMAIN` | 否 | `feishu` | `feishu` 或留空：国内飞书（`https://open.feishu.cn`）；`lark`：国际版 Lark（`https://open.larksuite.com`）；其他值按完整 URL 使用（私有部署）。`feishu`、`lark` 不区分大小写 |
| `PASEO_URL` | 否 | `ws://127.0.0.1:6767/ws` | daemon 的 WebSocket 地址 |
| `PASEO_PASSWORD` | 否 | 无 | daemon 的明文密码。daemon 未设置密码时不需要 |
| `STATE_FILE` | 否 | `$PASEO_HOME/plugins-data/paseo-feishu/state.json` | 状态文件路径 |
| `PASEO_HOME` | 否 | `~/.paseo` | 仅用于推导 `STATE_FILE` 的默认路径 |

这三个飞书变量已从 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_OWNER_OPEN_ID` 改名为 `PASEO_FEISHU_*` 前缀，不保留旧名兼容。若启动时检测到某个旧名非空且对应新名未设置，插件会直接报错并指明对应新名后保持空载；其余变量名不变。必需变量缺失任何一个（含空字符串）时，插件同样向日志写出缺失的变量名并保持空载：不连接 Paseo，不连接飞书，`paseo plugin ls` 仍显示 `running`。

`PASEO_URL` 只支持 TCP 的 WebSocket 地址。unix socket 不受支持。`paseo-plugin.json` 要求目标 Paseo daemon 版本 **`>= 0.8.0`**（该版本起服务端提供持久化 `MessageReceipts` 磁盘回执去重）；在途消息重启幂等重放依赖此能力，插件不做额外协议探测，请勿将 `PASEO_URL` 指向低于 `0.8.0` 的旧版 daemon。

## 聊天命令

下表以外的文本都不是命令。已绑定会话时，它们作为提示词发给该 agent。

| 输入 | 作用 |
| --- | --- |
| `/sessions` | 发送会话选择卡 |
| `/overview` | 一张状态卡：Paseo daemon、宿主机、以及所有会话。只读，不改变绑定 |
| `/status` | 显示当前绑定会话的标题、短目录和真实状态 |
| `/behavior` | 查看 agent 忙时新消息怎么处理；`/behavior queue\|steer\|interrupt` 切换 |
| `/queue` | 查看排队中的消息；`/queue clear` 清空 |
| `/shell <命令>` | 在宿主机上跑一条命令，结果以卡片回传 |
| `/shell` | 列出最近 5 条任务及状态 |
| `/shell log <id>` | 看某条任务的当前输出 |
| `/shell kill <id>` | 校验目标 PID 身份后结束整个进程组（本进程直启未退出走进程跟踪；重启恢复仅在 Linux 下核对 `/proc/<pid>/environ` 中的 `PASEO_FEISHU_JOB`） |
| `/help` | 打开本地导航，未绑定或 Paseo 离线时也可用 |
| `/history` | 显示最近十条用户/助手摘录，重置翻页位置 |
| `/history more` | 显示更早摘录；须先执行 `/history` |

命令大小写敏感，前后空白会被忽略。`/sessions`、`/status` 须是整条消息；首词精确为 `/help`、`/history`、`/behavior`、`/queue` 或 `/shell` 时始终在本地处理，非法参数返回用法。`/shell` 后面到行尾都是命令，按空格切词会把引号和管道切碎，所以原样取用。`/helpful`、其他 provider 命令（如 `/compact`）及普通中文消息沿用原转发规则。

历史读取 SDK projected 页，过滤 reasoning 和工具记录。单次最多扫描五页、每页五十条，按序列展示最多十条消息；未展示摘录暂存在内存。每条摘录最多 1000 字符、卡片文字最多 12000 字符，截断会明确提示回 Paseo 查看全文。发卡成功后才推进位置，读取或发送失败保留位置；切换、重载或游标失效会重置。读取错误、缺口和空历史分别说明。原生菜单配置见 [设置指南](./setup.md#可选配置机器人菜单)。

## 消息处理规则

插件对每条收到的消息按下列顺序判断，命中第一条即停止。

| 条件 | 行为 |
| --- | --- |
| 发送者不是 `PASEO_FEISHU_OWNER_OPEN_ID`，或不是私聊，或发送者是机器人 | 丢弃，不回复 |
| 不是文本消息 | 丢弃，不回复 |
| 消息是上表本地命令（含 `/help`、`/history` 非法参数） | 本地导航或返回用法，不产生 Agent turn |
| 正在切换会话 | 回复“切换中：此消息未发送，请切换后重发。” |
| 尚未绑定会话 | 发送会话选择卡，原消息不转发 |
| Paseo 未连接 | 回复“Paseo 未连接，消息未发送”，不排队 |
| 已绑定且已连接 | 发给绑定的 agent |

消息按飞书的 `message_id` 去重。通过通道检查的消息在执行本地命令或转发前记录 ID，重投不会再次触发 agent。

发给 agent 后的回复有四种：

| 回复 | 含义 |
| --- | --- |
| Paseo 已受理（非任务完成），进展将在回复卡显示。 | Paseo 已接受这条消息。agent 的回复不在这里，完成时另有通知 |
| 发送结果不确定，请到 Paseo 核对，未自动重发 | 请求已发出但没拿到确认。插件不会重发，避免重复执行 |
| 当前会话不可用（不存在或已归档），消息未发送，请重新选择会话。 | 绑定的 agent 已不存在或已归档 |
| Paseo 拒绝了这条消息，消息未发送。 | Paseo 返回了拒绝 |

## 卡片

| 卡片 | 标题 | 按钮 |
| --- | --- | --- |
| 会话选择 | Paseo · 选择会话 | 每个未绑定的 agent 一个**切换**（当前绑定的位置显示**当前**）；**上一页**、**下一页**；**刷新** |
| 当前会话 | Paseo · 当前会话 | **选择会话**、**历史**、**命令说明** |
| 帮助 | Paseo · 帮助 | 本地导航按钮 |
| 命令说明 | Paseo · 命令说明 | 命令列表，以及**帮助**和其余本地导航 |
| 状态 | Paseo · 状态 | **刷新**、**选择会话**及本地导航 |
| 历史 | Paseo · 会话历史（摘录） | 有更早记录时显示**更早**；**回到最新**及本地导航 |
| 审批请求 / 计划审阅 / 模式切换 | Paseo · 审批请求 / Paseo · 计划审阅 / Paseo · 模式切换 | 对应动作按钮（支持无 `actions` 的默认允许/拒绝，以及 3+ 动作；计划审阅另带截断后的计划正文） |
| 提问 | Paseo · 提问 | 单选按选项渲染按钮（`allowOther` 另加自定义输入框表单）+ 跳过/取消；多选、自由文本或多题渲染 Card 2.0 表单 + 提交回答 + 表单外跳过/取消 |
| 请求已处理 / 过期 | Paseo · 已处理 / Paseo · 请求已过期 | 无 |

按钮每行最多两个、等宽；单按钮铺满一行，文字使用按钮默认居中布局。**拒绝**是普通按钮，不用红色：拒绝是安全退出，强调色留给真正会执行动作的那一边。本地导航不重复指向当前卡片自身：在“当前会话”卡上看不到**状态**，在“命令说明”卡上以**帮助**回到帮助卡。

选择会话分两层：先选 workspace，再选这个 workspace 下的会话。一层列出所有会话会随会话数增长变得难找，而 Paseo 本身就是 project → workspace → agent 的层级，飞书这一侧保持一致。

第一层每行一个 workspace：名称、project 名、会话数，以及运行中和待处理的数量；包含当前绑定的那一行标“当前”。每页 5 个，按最近活动时间从新到旧排列。第二层每行一个会话：加粗标题一行，下一行是 provider、状态、目录和相对活动时间，**切换**按钮和这一行在同一列。当前绑定的会话显示“当前”而不是按钮——点了只会再发一张同样的卡；保留占位是为了让所有标题左边缘对齐。活动时间用相对值（“2 分钟前”）而不是钟点，因为选择卡要回答的是会话有多新，不是几点几分；历史卡里每条消息仍用绝对时间。

第二层有**返回 workspace**。刷新停在当前那一层：在会话列表里点刷新不会把你弹回 workspace 列表。展开 workspace 用最近一次列举的缓存（60 秒内），因为回调只有 3 秒。

回复卡先给会话标题和助手正文，最后一行放最近事件时间。标题配色只标记需要你动手的状态：处理中、正在使用工具为蓝色，等待授权、等待回答为橙色，已完成为绿色，失败为红色，已取消为灰色。运行中但还没有公开正文时，正文显示“等待公开进展…”；已结束但没有正文时显示“暂无公开助手内容”。

通道集中校验回调结构和身份；所有选择卡与请求卡均校验 `chatId === binding.chatId`（拒绝从群聊转发的卡片点击），审批与提问按钮/表单使用进程内 16 位十六进制短 token 绑定当前会话代次与请求。历史翻页只认最新历史卡片的消息 ID。

**状态卡。** `/overview` 回答“Paseo 健康吗、哪里等我处理”，不改绑定。分三段：

- **Paseo daemon**，通过 `daemon.get_status` 读取：版本、pid、运行时长、监听地址、中继端点、各 provider 是否可用。provider 只在不可用时逐个列出并附错误，全部正常时压成一行。插件自身的连接状态单独显示，因为“daemon 活着”和“这个插件能发消息”是两件事。
- **宿主机**，读插件所在机器：主机名、平台、核数、1/5/15 分钟负载、已用与总内存、开机时长，以及插件进程自己的 RSS。
- **会话**，分成待你处理、运行中、空闲。有待处理审批的会话一定全部列出；空闲的最多列 8 个，其余给数量提示。

任一部分异常时卡片标题转橙色：daemon 状态读不到、插件未连接、provider 不可用，或有会话等你处理。daemon 连不上时如实写出原因，不静默省掉这一段。daemon 读取有 5 秒上限，并且单独开一条短连接，状态查询不打扰正在跑的会话。

`daemon.get_status` 只在底层 client 上，公开的 `PaseoApi` 没有，所以这一次读取用了 `@getpaseo/client/internal/daemon-client`。上游把这个路径标为不支持的实现细节；若它消失，状态卡会丢掉 daemon 那一段，其余部分不受影响。

**agent 在跑时又发来一条。** `/behavior` 决定这条怎么处理，默认 `queue`：

| 方式 | 行为 |
| --- | --- |
| `queue` | 存进队列，本轮结束后再发。默认 |
| `steer` | 插进当前轮次继续跑 |
| `interrupt` | 打断当前轮次，然后发这条 |

`queue` 不是上游协议里的概念：`activeTurnBehavior` 只有 `interrupt` 和 `steer`，桌面端的排队是它自己的前端内存状态。所以这里的队列由插件管理，并按 agent 持久化在状态文件里，重启不丢。

推送采取“只读预检（`precheck`）→ 持久化带稳定 `clientMessageId` 的 `inFlight` → 真正派发（`dispatchSend`，将该稳定 ID 作为 `messageId` 传给 Paseo `MessageReceipts` 磁盘幂等去重）”两步串行推进；空闲态 `queue` 直发同样在发送前与 `deliveries="claimed"` 一并落盘带有 `origin: "queue"` 与稳定 `clientMessageId` 的 `inFlight`，因此不论队列出队还是空闲态 `queue` 直发在写盘或发送窗口内关闭/崩溃，重启都会安全放回队首交由 Paseo `MessageReceipts` 幂等重放（不会静默丢失）。`steer` / `interrupt` 直发同样先写 `inFlight`（标记 `origin: "direct_immediate"`），若在写盘或发送期间服务重启，启动阶段不会把它们转入普通队列延迟执行，而是先发送核对提示（“重启前的打断/插话消息可能已发出，也可能没有，请先在 Paseo 核对再决定是否重发”，绝不断言未发出），在提示送达或发送失败后删除 `inFlight` 并将 `deliveries` 转为 `"unknown"`（提示发送失败时日志仅记录 `messageId`、`agentId` 与文本长度，不记录消息原文，并解除阻塞不再卡住后续消息；仅在提示完成前服务关闭才保留记录以便下次启动再提示一次）；运行期内预检失败绝不写出队也不写入 `inFlight`；派发返回 `not_connected` 时确定未发出，清理 `inFlight` 并退回队首（若退回写盘也失败，磁盘保留的 `clientMessageId` 仍保证重启时安全恢复）；派发返回 `unknown` 时清理 `inFlight` 且不本地盲目重发（提示用户到 Paseo 核对）；`rejected` / `archived` / `not_found` 时清理 `inFlight` 并提示用户。每个 agent 队列上限 20 条，满了会拒绝并提示，而不是无限堆积。

入队、`/queue clear`、`/behavior` 切换与绑定切换均在关键状态写盘成功后再向用户确认；若写盘失败则回滚内存状态并明确提示失败，绝不谎报已排队、已清空或已切换。

只要绑定会话还存在未处理的审批或提问请求（即便当前没有活跃轮次，例如 Codex 计划审阅或异步提问），或在批准计划、回答提问后处于短暂的跟进轮启动等待窗口（`followUpWait`），会话即视为“忙”：`queue` 模式下的新文字会入队，并且队列不会在待处理请求结束前出队（因为向 daemon 发送普通消息会自动清掉待处理权限）；当最后一个待处理请求落定、回合空闲且不再阻塞时，队列会自动推进下一条。`steer` 模式将新消息直接并入当前活跃轮次；`interrupt` 模式直接使用 Paseo 原生的 `activeTurnBehavior: "interrupt"`。队列在本轮结束、且该轮通知已去重之后推进——重复的 `turn_ended` 不会重复推进队列。

**在宿主机上跑命令。** `/shell` 走的是插件自己开的进程，不经过 Paseo，也不产生 agent 轮次。用它更新插件、更新系统、重启 Paseo 这类事，不必先找一个会话。

用 daemon 继承来的 `$SHELL`（拿不到才退回 `/bin/sh`），不是写死的 `/bin/sh`。命令放在子 shell 里执行，所以命令自带的 `exit` 不会把记录退出码的那一步一起结束掉；每条命令也各自独立，不污染下一条。stdin 接的是 `/dev/null`：`sudo` 要密码、编辑器这类需要输入的命令会立刻拿到 EOF 失败，而不是挂在那里等一个永远不会来的输入。

默认工作目录是当前绑定会话的 workspace 目录；没有绑定、或 daemon 没给出目录时退回插件进程目录。命令本身不受目录限制，`cd` 到哪都行——只要 daemon 那个用户有权限。

**先落盘，再启动，结果后到。** 在真正 `spawn` 子进程前，插件会先把包含 `jobId`、`cwd`、`command` 与 `logPath` 的 `status: "starting"` 任务记录原子写入状态文件（写盘失败则回滚且绝不 `spawn`）。随后命令以带 `PASEO_FEISHU_JOB=<id>` 环境变量的方式 detach 成独立进程组，子 shell 首行即原子写出 `${id}.pid`（宿主在 `spawn` 后亦原子补写），日志和退出码都写在文件里（`$STATE_FILE` 同级的 `jobs/` 目录），结束时把结果作为卡片发回来。子进程会在 `spawn` 时同步挂载 `exit`/`close` 监听，本进程内启动且确未退出的子进程才保留在内存跟踪中核实身份；重启时，启动阶段会对仍为 `starting` 的记录依次按 `.exit` → `.pid` → `.log` 探测找回（或对未找到日志/PID 的记录标注已结束并提示到宿主机核对）：在 Linux 下读取 `/proc/<pid>/environ` 精确比对 `PASEO_FEISHU_JOB=<id>` 防止 PID 复用误杀（不匹配则拒绝终止并标为已结束；`/proc` 不可读或非 Linux 平台回退为只看日志并提示到宿主机核对）；注意从 OS `exec` 子 shell 到执行首行写出 `${id}.pid` 之间存在极短窗口——若插件恰在此窗口外侧失联、重启时仅找到预先打开的 `.log` 而尚未见 `.pid`，仍可用 `/shell log <id>` 读出日志并在后续轮询补齐 PID，但在此前调用 `/shell kill <id>` 会明确提示“尚未记录到 PID，请到宿主机核对”，绝不谎报已终止；若重启恢复到已结束任务，插件先发送结果卡片（或卡片失败时的文本兜底），确认送达后再持久化 `notified: true`（崩溃/关闭窗口下极少情况下结果卡仍可能漏发或重复，随时可用 `/shell log <id>` 查看）。这条机制是刻意的：`/shell systemctl restart paseo` 会把插件自己一起带走，结果只能在重启后补上。

轮询只在有未结束的任务时进行，每 2 秒一次；没有任务在跑时不占任何定时器。

**危险命令要确认一次。** 命中清单（`rm`、分区与磁盘工具、关机重启、停止服务、杀进程、装系统包、装依赖、动 Paseo 自己、`git reset --hard`/强制推送、递归改权限、`sudo`、覆盖系统文件）时先发一张确认卡，点"执行"才跑。这是**确认**清单，不是禁止清单：`sudo` 一句话就能换个说法做同一件事，它挡不住也不打算挡住——唯一的发送者已经鉴权。它要解决的是手滑，所以宁可多问一次。

输出只回传尾部 3000 字符，完整日志留在文件里，卡片上给出路径。退出码非零时卡片标题转红，没有退出码（被信号终止）转橙。

**旧卡片会失效。** 每次发出新的会话选择卡，版本号加一，并记下这张卡的消息 ID。点击的卡片消息 ID 或版本号与记录不一致时，提示“卡片已过期，请重新打开”。发送 `/sessions` 获取新卡片。

**不会无限等待。** 每一处等待网络调用都有上限，因为一次卡住就会让私聊永久沉默：

| 等待 | 上限 | 恢复方式 |
| --- | --- | --- |
| 观测就绪 | 10 秒 | 拒绝本次提交并告知未发送 |
| 单次写卡（进展、选择、最终） | 10–15 秒 | 下一帧继续写；建卡超时会重试而不是放弃；迟到的旧进展不能重绘已封口的卡 |
| `/history` 的单页读取 | 10 秒 | 下一次 `/history` 能执行，而不是永远排队 |
| 发往飞书的 REST 请求 | 20 秒 | SDK 层；不设上限时卡住的 API 会挂住整个机器人 |
| 动态回复卡的单次读取 | 20 秒 | 释放读取槽并把卡片标为状态待核对；下一拍重新读取 |

最终答复的回读同样是 15 秒上限。超时、报错，或只翻到长轮次尾部时，卡片会说明结果不完整，而不是把读取失败显示成“暂无公开助手内容”。

文本消息在处理中抛错时仍会回一条“未发送”。历史和写卡两处之所以必须有上限，是因为它们跑在同一条串行链上：没有上限时，一次挂起就把之后每个请求排在后面，机器人什么也不回。

卡片点击使用独立队列，不与消息排队。因此一个仍在等待的消息处理不会挡住审批或选择卡点击。

**卡片格式。** 卡片使用 JSON 2.0 结构，需要飞书客户端 7.20 或更高版本；更低版本只显示标题和升级提示。

**更新限制。** 飞书只允许在消息发出后 14 天内更新卡片，同一条消息每秒最多更新 5 次。

**飞书对卡片回调的限制。** 飞书要求在 3 秒内响应卡片点击。处理超过 2.5 秒仍没有结果时，插件返回 loading 提示，保证响应落在限制之内；其他提示类型有 info、warning、error。切换、刷新和审批的实际工作在后台继续，完成后更新卡片或发送文字回复。

## 通知

通知只发给当前绑定的 agent。没有绑定会话时不发送任何通知。

| 事件 | 条件 | 飞书收到的内容 |
| --- | --- | --- |
| agent 一轮对话结束 | 该 agent 当前仍绑定，且事件带轮次 ID | 当前轮更新回复卡并发简短通知；迟到的旧轮另发文字结果 |
| agent 请求权限或提问 | 该 agent 是当前绑定的 agent | 审批/计划/模式/提问交互卡，或“请回 Paseo 处理”的提示卡 |
| 权限请求在别处被处理 | 飞书里有对应的请求卡 | 请求卡更新为“已在 Paseo 处理”（建卡在途时拿到 `messageId` 后也会补更新） |
| agent 被归档 | 该 agent 是当前绑定的 agent | 置过期该 agent 的开放请求卡，清空并逐条告知其排队消息，同时文字提示当前绑定不可用（不自动解绑） |

`<标题>` 取 agent 的标题；没有标题时取 agent ID 的前 8 位。

**动态回复。** 公开助手消息更新在同一张卡上，每秒最多更新一次；最终正文最多 12000 字符。卡片操作失败时用文字通知交付结果。当前绑定 agent 的旧轮结束事件迟到时，另发一条带轮次号的文字结果并去重，不改当前回复卡片。不缓存已退场旧卡片。若结束事件未带轮次 ID（`turnId: null`），当且仅当当前存在活跃且未封口的轮次时，会将其封口并定稿收尾卡片，否则忽略。

结束事件不再携带对话内容（Paseo 0.13 起 `timeline` 恒为空）。最终答复按 `turnId` 通过 `context.paseo.agents.ref(...).timeline.refetch` 向前翻页回读，最多 10 页、每页 100 条；更长的轮次只取到答复的尾部。回读失败时通知照发，只是没有正文。

**审批卡、提问卡与提示卡。** 插件按 Paseo 的 `kind` 映射：

- `tool`、`mode`：渲染请求携带的全部动作按钮（包括 3+ 动作，例如 `Allow once` / `Allow always` / `Deny`）；缺 `actions` 时补默认的“允许”与“拒绝”按钮。
- `plan`：在摘要下方额外展示安全截断后的计划正文（上限 3000 字符），并渲染计划动作按钮。
- `question`：按 `input.questions` 白名单解析。单题单选（有选项）渲染一键选项按钮，含 `allowOther` 时在其下方附一个单输入 Card 2.0 `form`；多选、纯自由文本（无选项）或多题使用 Card 2.0 `form`（含 `multi_select_static` / `select_static` / `input`）。表单外统一提供“取消/跳过”按钮。表单校验未通过时，插件会返回提示 toast，同时换发新短 token 并 `updateCard` 刷新表单（绕过 SDK 去重键不含 `formValue` 的限制）。
- `other`（带有效 `actions`）→ 渲染对应按钮；无 `actions` 的 `other` 或无法解析的 `question` → 发送“请回 Paseo 处理/回答”的只读提示卡。

**不重试。** 通知发送失败时只记录日志，不重试。每条通知在发送前先记录幂等键，所以同一 agent 的同一轮对话、同一权限请求不会重复通知，代价是发送失败的通知也不会补发。

**请求卡的更新与过期。** 本次插件运行期间发出的开放请求卡，会在以下情况更新并失效其短 token：在别处被处理（更新为“已在 Paseo 处理”）、切走会话（置过期“会话已切换”）、会话归档（置过期“会话已归档”）。若通知到达时 `sendCard` 尚在途，插件会在拿到 `messageId` 后立刻补发一次 `updateCard`。插件重启后，重启前发出的旧卡点击未知 token 会提示“卡片已过期”。

## 审批与提问

点击动作按钮、单选按钮，或提交 Card 2.0 表单后：

1. 插件校验卡片所属聊天与当前绑定是否匹配，按短 token 查找开放请求，对表单答案做服务端校验（未通过则换新 token 并通过 `updateCard` 刷新卡片）。
2. 提交前先向 Paseo 查询一次待处理列表；不在列表里则标为 `resolved_elsewhere` 并回复“该请求已处理”。
3. 若 daemon 支持 `ownedSubscriptions` 定向回执，调用 `DaemonClient.respondToPermissionAndWait` 提交 `AgentPermissionResponse`（含 `selectedActionId` 或按 `question.header` 索引的 `updatedInput.answers`）并等待 daemon 定向回发 `agent_permission_resolved`（超时上限 5 秒）；仅收到确认回执时判定明确成功并把卡片写成“已允许”“已拒绝”“已回答：…”。
4. 若 `respondToPermissionAndWait` 超时或连接于不支持 `ownedSubscriptions` 的旧版 daemon（回退为提交后短退避 `refresh()` 核实），请求若已离开 `pendingPermissions`（包括 OpenCode 等仅发送不含详细答案的 `{ behavior: "allow" }` 领域事件时）也不猜测答案，而是统一写入中性终态 `unconfirmed`（“请求已处理，结果待核对”）。
5. 保存 `decidedPermissions`；若属非拒绝的计划审阅或提问应答，武装短暂的 `followUpWait` 以避免在后续跟进轮启动前误出队，待会话真正空闲且无阻塞请求后再推进下一条排队消息。

同一请求的重复点击只提交一次。第 4 步核实发现请求仍处于待处理列表时，回复“审批未成功（failed）…”而不写入 `decidedPermissions`，请核对后再决定是否重试。

## 状态文件

默认路径为 `~/.paseo/plugins-data/paseo-feishu/state.json`，权限 `0600`。写入时先写临时文件，再 `fsync`，最后原子替换。

| 字段 | 内容 | 上限 |
| --- | --- | --- |
| `binding` | 当前绑定的 agent ID、飞书会话 ID、用户 open_id、绑定版本号、选择卡消息 ID/版本号与当前展开的 workspace | 1 条 |
| `deliveries` | 已处理的消息 ID 及状态（`claimed`、`accepted`、`rejected`、`unknown`） | 最近插入的 500 条 |
| `notified` | 已发送通知的幂等键 | 最近插入的 500 条 |
| `decidedPermissions` | 已处理的权限/提问请求 ID 及结果（`allow`、`deny`、`answered`、`resolved_elsewhere`、`unconfirmed`） | 最近插入的 500 条 |
| `queue` | 按 agentId 分组的排队消息 FIFO 队列 | 每个 agent 20 条 |
| `inFlight` | 按 agentId 分组的在途发送（统一覆盖队列出队、空闲 `queue` 直发与 `steer`/`interrupt` 直发，携带稳定 `clientMessageId` 与 `origin` 区分重启策略） | 每个 agent 至多 1 条 |
| `sendBehavior` | 忙时发送方式（`queue`、`steer`、`interrupt`） | 1 项 |
| `shellJobs` | 持久化跟进的后台 `/shell` 任务列表（`spawn` 前先写 `starting` 占位，`spawn` 后补写 `pid` 与 `running`；恢复的已结束任务送达结果后再写 `notified`） | 按需保留任务记录 |
| `shellPending` | 等待二次确认的危险 `/shell` 命令（含创建时 `cwd` 与过期时间） | 至多 1 条 |

状态文件不保存对话内容、密码或 App Secret。

超出上限的旧记录被丢弃。因此插件重启后，若飞书重投一条已落出这 500 条窗口的旧消息，它可能再次被转发。

**状态文件损坏。** 文件不是合法 JSON，或结构不符合预期时，飞书长连接不会启动，日志里报告文件路径，插件不会覆盖原文件。修复或删除该文件后，重新加载插件（`paseo plugin reload paseo-feishu`）。删除后绑定会丢失，需要重新选择会话。

## 日志

用 `paseo plugin logs paseo-feishu` 查看。常见条目：

| 日志 | 含义 |
| --- | --- |
| `Plugin ready` | 插件已加载。不代表飞书或 Paseo 已连接 |
| `missing required env: …` | 列出的必需变量缺失，插件空载 |
| `could not resolve bot identity …` | 飞书拒绝了 App ID 或 App Secret，机器人能力未启用，或域名与账号不符 |
| `startup.session.loading` / `startup.session.ready` | 开始读取状态文件 / 会话已就绪 |
| `feishu.connected` / `paseo.connected` | 对应连接已建立；`startup.ready` 包含当时的 `paseoConnected` 状态 |
| `feishu.event.observed` | SDK 已观察到消息事件，包含消息 ID 和类型；此观察点在 SDK 内建处理之后执行 |
| `feishu.policy.rejected` / `feishu.message.rejected` | SDK 策略 / 插件过滤了消息，`reason` 说明原因，用户 ID 只显示末 6 位 |
| `session.routed` | 消息进入命令或转发分支，例如 `/status` 对应 `action=status` |
| `session.consume.started` / `session.consume.succeeded` | 开始 / 完成保存消息去重状态；只有 started 时可能卡在状态保存 |
| `feishu.send.started` / `feishu.send.succeeded` / `feishu.send.failed` | 回复发送开始 / 成功 / 失败；失败日志仅记耗时、错误类型、HTTP 状态、飞书 `apiCode` 与 `requestId`（不记 `data.msg`），排查权限问题请查看 `apiCode` |
| `feishu.channel.error` / `session.failed` / `startup.failed` | SDK 内部、会话处理或异步启动失败 |
| `feishu.reconnecting` / `feishu.reconnected` | 飞书长连接正在重连 / 已恢复 |

新增日志以 `[paseo-feishu]` 加单行 JSON 输出。处理消息时，`sourceMessageId` 将命令路由和回复发送关联到同一条输入消息。普通错误日志提取错误类型、错误码、原因、HTTP 状态、飞书 `apiCode` 和请求 ID（底层 SDK 提供时），不序列化完整请求、响应或原始事件；所有向飞书发送或更新文字/卡片的失败分支（`feishu.send.failed`、`feishu.card.update.failed` 与 `session.failed` 发送分支）使用元数据模式，刻意省略 `errorMessage`、`causeMessage` 与 `apiMessage`（`data.msg`）以防回显转义/折叠后的用户文本，排查权限等问题请直接查看 `apiCode` 与 `httpStatus`。已知 App Secret、Paseo 密码、Bearer token 和 URL 查询参数会被脱敏。

复现无反馈问题时，私聊发送 `/status`，然后重新运行 `paseo plugin logs paseo-feishu`；此命令返回日志快照，不持续跟随。若有拒绝日志，查看 `reason`；若有 `session.routed`，沿相同 `sourceMessageId` 查看保存状态和发送结果。错误信息来自底层库，分享日志前仍需检查是否含敏感内容。

## 生命周期

- 插件启动时先非阻塞发起 Paseo 连接，随后加载状态文件；进入串行执行器后，以 `startup` 作为队列首事件执行启动门禁（`startupDone` 置位前不处理来信、不出队）：对持久化的 `inFlight` 中 `origin === "direct_immediate"`（`steer`/`interrupt` 直发）不断言未发出，先发送提示请用户到 Paseo 核对后再决定是否重发，在提示送达或发送失败（失败时日志仅记录 `messageId`、`agentId` 与文本长度，不记录消息原文）后删除该在途记录并将 `deliveries` 置为 `"unknown"`，不阻塞后续消息（仅提示结束前关闭才留在磁盘以便下次启动再提示一次），而将 `origin !== "direct_immediate"` 且带稳定 `clientMessageId` 的条目放回队首交由 Paseo `MessageReceipts` 幂等重放（已完成的不再重复执行，服务端处于 `pending` 不确定的返回 `agent_request_outcome_unknown` 清理并提示核对，未到达的正常发出），而对不带 `clientMessageId` 的旧版残留 `inFlight` 条目做清理而不重发并提示用户到 Paseo 核对；同时补发重启前已完成但尚未记 `notified: true` 的 `/shell` 结果卡。完成恢复后再启动飞书长连接。Paseo 连接失败只写日志，飞书照常启动；连接由 SDK 自动重连，连上之前消息会收到“Paseo 未连接，消息未发送”。
- 状态文件读取失败（含文件损坏）时，飞书长连接不会启动，插件保持空载。
- 插件停止时，`index.server.ts` 同步返回遵循 `PluginCleanup` 的 `() => Promise<void>` 清理 Promise 给 Paseo 宿主（`plugin-process.ts` 在停机时等待该 Promise，并受宿主软停机超时约束）；清理期间并行执行 `channel.stop()` 与严格串行的后端收尾：即使此时仍处于启动加载阶段，也会等待会话创建就绪后再顺序调用 `session.close()` 与 `paseo.close()`（先 `api.dispose()` 后 `daemonClient.close()`）。`session.close()` 本身不等待任何外部 I/O（包括 `shell.start`），立即释放定时器并结清所有未完成文字与卡片回调。
- 插件不会创建、归档、分离或停止任何 agent，停止插件也不影响正在运行的 agent。

## 已知限制

- 依赖目标 Paseo daemon 版本 **`>= 0.8.0`**（`paseo-plugin.json` 已声明该下限）所提供的持久化 `MessageReceipts` 磁盘回执去重；因上游 `ServerInfo.features` 无单独能力位，插件不做运行时版本探测，不应将 `PASEO_URL` 指向低于 `0.8.0` 的旧版 daemon（否则在途发送断线重启重放可能重复执行）。
- 仅支持一个 daemon、一个飞书机器人、一个授权用户，仅私聊。
- 仅支持文字消息输入。
- Paseo 断开期间新发的消息不自动入队、不补发（断线前已持久化在 `queue` / `inFlight` 中的消息仍保留，重连后恢复推进）。
- `/shell` 任务虽然在 `spawn` 前先落盘 `starting` 记录且子 shell 首行原子写 `${id}.pid`，但在 OS `exec` 至首行写出 `${id}.pid` 的极短窗口内若宿主侧同时故障，重启时可能暂时只找回 `.log`；此外重启恢复任务通过 Linux `/proc/<pid>/environ` 校验 `PASEO_FEISHU_JOB=<id>` 防止 PID 复用误杀——未取得 `.pid`、PID 校验不匹配、`/proc` 不可读或非 Linux 平台时，`/shell kill` 一律拒绝终止并提示到宿主机核对；此外，对重启后恢复的任务，在读取 `/proc/<pid>/environ` 核验与调用 `kill(-pid)` 发送信号之间仍存在极窄的 PID 复用 TOCTOU 窗口（Node.js 无 `pidfd` 原子发信号接口）。
- 极少情况下（如后台轮询在保存 `notified: true` 后崩溃/关闭，或自动结果通知与 `/shell log` / `/shell kill` 并发交错时），`/shell` 结果卡可能漏发或重复发送，可用 `/shell log <id>` 查看任务输出。
- 通知发送失败不重试。
- 去重与幂等记录各保留最近插入的 500 条。
- 上游边界一（跨端竞争，无原子空闲直发）：Paseo 没有“仅当空闲时才发送”的原子发送接口，`precheck` 看到空闲后到 `handle.send()` 落到 daemon 之间，其他客户端（例如桌面端）可能同时开启新轮次，插件只能做最大努力预检而无法跨端互斥。
- 上游边界二（`unknown` 发送结果不可消除）：`handle.send()` 或定向权限应答在断线或超时后落入 `unknown` 时，插件无法事后区分请求究竟已送达 daemon 还是在半途丢失，只能清掉 `inFlight` 并提示用户到 Paseo 核对，绝不盲目重发，避免重复执行。
- 上游边界三（计划/提问批准后的慢启动跟进）：上游不会对批准计划或外部回答后“是否以及何时启动 follow-up 回合”给出原子承诺，桌面端应答也只有领域事件通知而无定向回执；插件使用有界的 `followUpWait` 等待窗口吸收常见启动延迟，但极端慢启动超出窗口后仍可能与 queued 消息的自动推进竞争。
- 上游边界四（残缺领域事件）：部分 provider（如 OpenCode）的权限解决领域事件只携带 `{ behavior: "allow" }` 而缺失动作 ID 或表单答案，缺乏定向回执时只能落定为中性 `unconfirmed`；此外带稳定 `clientMessageId` 的在途发送若在 Paseo 侧停留在已入账未完成的 `pending` 状态且本插件重启，服务端回执拒绝重放（`agent_request_outcome_unknown`）后由插件清理 `inFlight` 并提醒到 Paseo 核对。
- 依赖版本不锁定。上游的破坏性更新会让插件在加载或运行时失败，此时需要更新插件。
- 以下环节尚未用真实飞书应用验证：长连接、卡片渲染（含 Card 2.0 `form` / `select_static` / `multi_select_static` / `input` 控件）与按钮/表单回传、3 秒回调时限、真实消息收发。以下环节尚未在真实 daemon 上验证：`turn_ended` 与全量审批/提问/归档 hook 触发、向 agent 发送消息、通过 `respondToPermissionAndWait` 定向回执与表单提交应答、带密码的连接。
