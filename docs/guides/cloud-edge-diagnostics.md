# 云边联动诊断与命令关联

## 子设备状态诊断

`GET /api/cloud/presence` 返回只读的逐设备证据：现场希望状态、Cloud 已确认状态、归属来源、有效采样次数、失败次数、下次重试时间以及来源冲突。接口需要 `field:view`；指定 `instanceId` 时改用该实例的 `instance:view` 权限。

这条接口不会触发拓扑查询、不会重发状态、不会改绑设备。现场在线、Cloud 归属成功和 Cloud 状态确认是三个独立结果；来源不完整时保持待确认并提示人工核对。

## 命令结果关联

Cloud 下发命令时在 `dataBody` 带上它为这条命令生成的 `commandIdentification`（与信封 `head.mid` 是两个不同的 ID）。Edge 接受并保存这个字段（数据库 v31 的 `cloud_command.command_identification`），回执的信封继续使用原 MQTT `mid`，`dataBody.commandIdentification` 原样带回 Cloud 下发的值；老版本 Cloud 不发这个字段时，回执退回填同值的 `mid`。除 `commandIdentification` 外，`dataBody` 里未声明的字段仍会被拒绝。Edge 本地命令记录仍以 `mid` 为唯一关联键，未知结果不会自动重执行，回执发布失败会持久重试。

Edge 拒绝的命令（字段不合规、`mid` 无效、去重账本已满等）不入队、不下发设备，审计里记一条「拒绝 Cloud 命令」（`command-rejected`，含网关标识、`mid` 与原因）；`mid` 和网关标识可用时同时回一条 `errCode: 1` 的失败回执，`errMsg` 写明原因，`commandIdentification` 不合规时退回填 `mid`。

Cloud 消费 `commandResponse` 时读取 `dataBody.commandIdentification`，另存一条命令类型为「命令响应」的记录，与下发记录共用这个标识；`errCode` 为 0 记成功，其余记失败。下发记录保持派发结果，不随回执改写，查一条命令的结局要按命令标识把两条记录放在一起看。网关替子设备回执时，Cloud 按 `dataBody.deviceIdentification` 把响应记到子设备名下，只认挂在该网关下、同租户的子设备；Cloud 没有这项处理时，响应记在网关名下，要到网关的命令记录里按命令标识查找。

本地 Cloud 未启动时不把 MQTT 发布确认当作 Cloud 数据库落库确认。
