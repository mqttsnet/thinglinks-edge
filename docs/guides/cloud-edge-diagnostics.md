# 云边联动诊断与命令关联

## 子设备状态诊断

`GET /api/cloud/presence` 返回只读的逐设备证据：现场希望状态、Cloud 已确认状态、归属来源、有效采样次数、失败次数、下次重试时间以及来源冲突。接口需要 `field:view`；指定 `instanceId` 时改用该实例的 `instance:view` 权限。

这条接口不会触发拓扑查询、不会重发状态、不会改绑设备。现场在线、Cloud 归属成功和 Cloud 状态确认是三个独立结果；来源不完整时保持待确认并提示人工核对。

## 命令结果关联

Cloud 下发命令时在 `dataBody` 带上它为这条命令生成的 `commandIdentification`（与信封 `head.mid` 是两个不同的 ID）。Edge 接受并保存这个字段（数据库 v31 的 `cloud_command.command_identification`），回执的信封继续使用原 MQTT `mid`，`dataBody.commandIdentification` 原样带回 Cloud 下发的值；老版本 Cloud 不发这个字段时，回执退回填同值的 `mid`。除 `commandIdentification` 外，`dataBody` 里未声明的字段仍会被拒绝。Edge 本地命令记录仍以 `mid` 为唯一关联键，未知结果不会自动重执行，回执发布失败会持久重试。

Cloud 消费 `commandResponse` 时必须读取 `dataBody.commandIdentification`，用它更新原命令记录的成功/失败终态；不得为回执新建一条无关联的命令记录，也不能把非零 `errCode` 统一保存为成功。重复回执按原命令幂等处理，未知结果保持未知。

当前 Edge 仓库已完成下发与回执两侧的关联字段和本地侧测试；Cloud Java 仓库需要同步实现 `DeviceCommandSaveVO.commandIdentification` 的透传、原命令更新和 `errCode` 状态映射后，才算完成跨云闭环。本地 Cloud 未启动时不把 MQTT 发布确认当作 Cloud 数据库落库确认。
