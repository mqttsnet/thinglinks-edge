# 自动诊断

「远程诊断」页顶部的「自动诊断」用一套离线规则库检查网关的实时状态，按可能性排序给出根因、依据和处理步骤。
它不需要模型，也不需要联网；只读，不改任何配置。

规则库只认得这里列出的问题。没有结论不等于一定没有问题：报告里「未能检查」的项目没有参与判断，现场仍有异常时请导出诊断包交给支持人员。

## 怎么用

- **控制台**：「远程诊断」页打开时自动运行一次；可以选一个实例只看它，也可以随时点「运行诊断」重来。结论按当前界面语言显示。
- **接口**：`POST /api/diag/diagnose`，正文 `{ "locale": "zh-CN" | "en-US", "instanceId"?: "…" }`。
- **Agent（MCP）**：工具 `diagnose`，参数 `instanceId`、`language`，见 [Agent 接入](agent-mcp.md)。

## 权限与数据边界

| 入口 | 需要 | 范围 | 日志与错误原文 |
| --- | --- | --- | --- |
| 控制台 / 接口 | `diag:run`（管理员、运维） | 本人能看到的实例；Manager 级项目全部检查 | 有，按运行时持有的凭据逐值脱敏 |
| MCP `diagnose` | 令牌范围 `health:read` | 令牌的实例；Manager 级项目另需 `alerts:read` | 没有，只给结论和计数 |

每次运行都进审计（控制台 / 接口为 `diag-diagnose`，MCP 为 `mcp.tools/call`），只记结论条数和第一条的规则编号。

## 检查什么

一次诊断读取的事实：实例台账与三层健康（含容器退出码和是否因内存被杀）、每个实例最近 500 行日志、节点迁移记录、
现场设备在线状态、Manager 自己的出网代理（NO_PROXY 与代理端点能否连上）、数据盘与宿主内存、时钟偏差（配置了 `NTP_SERVER` 时）、
云链路状态与最近错误、断网缓存、运维告警、设备编码冲突。读不到的项目列在「未能检查」里，不当成正常。

## 怎么排序

- 严重 > 警告 > 提示；同级按把握大小；再按规则库顺序（根因在前，症状在后）。
- **根因吸收症状**：根因命中时，它能解释的症状不再单独列出，而是挂在根因下面的「由此引起」里。
  例如实例被内存杀掉，会吸收「反复重启」「实例停止」「设备离线」；Manager 级根因（如 NO_PROXY 漏写）吸收所有实例上对应的症状。
  有的根因只吸收带特定迹象的症状：磁盘快满只吸收日志里有 `ENOSPC` 的失败，不会把一个无关的崩溃算到磁盘头上。
- 容器日志跨重启保留，读到的 500 行里常有上一次运行的错误。凭据与网络保护只看最近一次启动，端口冲突只看最近一次整体启动流程，
  已经改好并重启或重新部署的问题不再报。
- 节点安装失败与缺节点类型：缺的类型来自安装失败的包时（Node-RED 指明了来源，或类型名与包名对得上，如 `OpcUa-Client` 与 `node-red-contrib-opcua`），
  安装失败是根因，缺节点挂在它下面；来自别的包时两条分开列。

## 规则清单

### Manager 与云链路

| 规则 | 认出方式 | 根因与处理 |
| --- | --- | --- |
| `proxy-no-proxy-internal` | 配了 HTTP(S)_PROXY，Manager 没有启用内部直连分流，且 NO_PROXY 缺 Manager 容器名、`tle-nr-`、实例网络名或 `localhost` | Manager 连 Docker、反代编辑器、健康探测都被送去代理。按镜像启动的 Manager 配了代理就会把实例、Docker 端点和自身分流为直连，这条只在没走这条启动路径时出现。在 compose 的 NO_PROXY 补上后重启 Manager |
| `proxy-unreachable` | 配了代理，但 TCP 连不上代理端点 | 节点商店搜索与公共源安装、升级检查、经代理的告警 Webhook 都会失败，多报 `fetch failed` 或超时；实例、编辑器、本地采集不受影响，云连接是 MQTT 也不受影响。填了 `127.0.0.1` 这类回环地址时，容器里指的是 Manager 自己，宿主上的代理要改填宿主内网 IP 或 `host.docker.internal`。只测 TCP，代理放不放行 CONNECT 测不出来 |
| `disk-full` | 数据盘占用 ≥ 90% 或剩余 < 5 GB | 缓存写不进、节点装不上、升级前快照失败。清理历史、备份与快照或扩容；不要手工删缓存段文件 |
| `clock-skew` | 与 `NTP_SERVER` 相差 ≥ 30 秒 | 云侧验签失败，表现与签名密钥填错一样；证书可能被判为未生效。宿主启用时间同步。`NTP_SERVER` 在 `.env` 里配置（留空不检查），时钟源不应答时列入「未能检查」 |
| `cloud-auth-rejected` | 云链路错误是 MQTT 拒绝连接（口令、客户端标识、未授权） | 核对「云平台对接」的设备标识、密钥、客户端 ID，确认云端网关设备已启用 |
| `cloud-tls-failed` | 证书、TLS、`wrong version number` 等错误 | CA 不对、证书与私钥不成对、证书过期或域名不符；`wrong version number` 是 TLS 打到了明文端口。不要关闭证书校验 |
| `cloud-dns-failed` | `ENOTFOUND` / `EAI_AGAIN` | 容器里解析不出 broker 域名。给 Docker 配可用 DNS 或改用 IP |
| `cloud-unreachable` | `ECONNREFUSED`、`ETIMEDOUT`、不可达、connack 超时、握手前连接被关闭（`closed before CONNACK`） | 地址端口不对或防火墙没放行。TCP 连得上而 broker 不回 MQTT 握手时，多是端口后面不是 MQTT 服务，或中间设备接了连接又断开。云连接是 MQTT，不走 HTTP 代理 |
| `cloud-offline` | 不在线且错误不属于以上几类 | 用「连通性探测」和「云平台对接」页继续排查 |
| `spool-corrupt` | 断网缓存发现损坏记录 | 所有满载策略都拒绝新写入。按 [缓存损坏保护](spool-recovery.md) 离线备份后恢复 |
| `spool-write-failed` | 缓存写入健康为失败，且记录到了追加或刷盘错误（只有损坏时由 `spool-corrupt` 报，损坏后追加仍能成功） | `ENOSPC` 是磁盘满、`EROFS` 是文件系统只读、`EACCES` 是权限；其余视为存储 I/O 故障 |
| `spool-dropping` | 缓存写满或已丢弃 / 拒收 | 通常由云链路长时间断开引起；先恢复链路，长断网现场调大缓存或改策略 |
| `device-id-not-granted` | 有被拒的设备编码上报 | 设备编码归属其他实例，数据只记本地。确需共用就在「设备编码归属」授权，误复制就改编码。见 [实例隔离](instance-isolation.md#设备编码归属) |
| `host-memory-high` | 宿主内存 ≥ 90%（读数可信时） | 不能再建实例，实例更易被杀。删除不用的实例或调低内存上限 |

### 实例

| 规则 | 认出方式 | 根因与处理 |
| --- | --- | --- |
| `instance-oom` | 容器 `OOMKilled`、退出码 137，或日志有堆内存耗尽 | 调高实例内存上限；运行中慢慢涨的要查流程里无限累积的缓存与上下文 |
| `network-guard-blocked` | 退出码 78，或最后一次 Node-RED 启动之后网络保护报告隔离不可用（每次启动都有的等待行不算） | 网络保护组件没确认隔离规则，Node-RED 为安全不启动。检查该组件，不要绕过 |
| `image-arch-mismatch` | 日志有 `exec format error` | 镜像与 CPU 架构不一致，换成本机架构的离线包后重建实例 |
| `node-migration-manual` | 节点迁移停在 `manual_required` / `rolled_back_dirty` | 先备份实例数据，按 [升级与回退](upgrade.md) 的人工处理步骤操作 |
| `missing-node-types` | `Waiting for missing types to be registered` 且流程没启动 | 流程用到的节点没装，整个流程不运行。在「节点管理」批准并下发提供它们的包，或删掉这些节点；包装不上时以对应的安装规则为准 |
| `credentials-decrypt-failed` | 最近一次启动的日志里有 `Error loading credentials` / `Failed to decrypt credentials`（流程照常启动，但凭据全丢） | 凭据文件用另一把密钥加密（拷了别的实例的数据或恢复时没带设置）。用同一实例的完整备份恢复，或重新填写凭据 |
| `npm-install-killed` | 安装失败输出里有 `Killed` / `SIGKILL` / 137，或容器带 `OOMKilled` 标记（npm 被内核杀掉时容器本身仍在运行，安装输出是空的） | 大包（如 node-red-contrib-opcua）npm 峰值超过 300 MiB。内存上限调到至少 512 MiB 再装 |
| `npm-package-missing` | 安装失败输出里有 404 / `E404` / `ETARGET` / module not found | 私有源没有这个包或版本。导入离线包或配置可达的上游源 |
| `npm-registry-unreachable` | 安装失败输出里是连接拒绝、超时或解析失败 | 实例只能用 Manager 私有源的容器内地址；配了代理时确认 NO_PROXY 覆盖 Manager 容器名 |
| `npm-install-failed` | 其它安装失败 | 看 npm 错误码；常见是需要编译的原生依赖与网关架构、系统库不一致 |
| `port-in-use` | 最近一次整体启动流程（启动或全量部署）之后的日志有 `EADDRINUSE`；只重启改过的节点不算重新开始 | 流程里有节点监听的端口被占用；改端口并同步实例端口映射 |
| `instance-restart-loop` | 运维告警「实例反复重启」或近 15 分钟内重启 ≥ 3 次 | 没匹配到已知原因时给出；看每次退出前的日志，回退最近的改动 |
| `instance-down` | 容器不在运行 | 退出码 0 是被停止（提示）；非 0 且无已知原因时给出最后几行日志 |
| `instance-app-unreachable` | 容器运行超过 1 分钟但编辑器入口不应答 | Node-RED 卡住或还在启动，或 Manager 的请求被送去代理 |
| `flows-not-started` | 启动 2 分钟后日志仍无 `Started flows`（日志被截断时不判断） | 没匹配到已知原因时给出 |

### 现场设备

| 规则 | 认出方式 | 根因与处理 |
| --- | --- | --- |
| `field-devices-unreachable` | 实例下有离线设备；按日志里采集错误的主类给原因 | 超时（含 HTTP 请求节点的 `no response from server`）：地址、站号或帧格式（TCP / RTU over TCP）不对；拒绝连接：端口不对或服务未开；不可达：路由；Modbus 异常 1–3：功能码或地址不对；S7 拒绝访问：没开 PUT/GET 或优化块访问；OPC UA 证书：服务器未信任网关证书。见 [协议组件](protocol-components.md) |
| `flow-errors` | 其它未被认出的 `[error]` 日志 | 只列最常见的几类供排查（提示级） |

## 评测

规则库带一套评测集（`apps/manager/src/core/diagnosis/eval.test.ts`，随 `pnpm test` 运行）：每个场景是一份带标注的事实快照，
在根因之外叠加它引起的症状和无关噪声，检验第一条结论是否命中标注的根因（出口门槛 ≥ 70%）；另有健康对照，不允许出现警告或严重结论。
场景里的日志按真实实例的格式书写（包括启动时网络保护的等待行）；在真实容器上复现过的故障，按当时的日志与容器状态写成场景保留下来。
新增规则时请同时加场景。

## 当前边界

- 只覆盖上面列出的问题；时钟偏差需要配置 `NTP_SERVER` 才检查。
- 不执行任何修复动作，也不保存历史诊断结果。
- 开放式提问（用模型解释日志）尚未提供。
