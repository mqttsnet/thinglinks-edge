# ThingLinks Edge 文档

首次部署请从 [中文快速开始](../README.zh-CN.md#快速开始) 或 [English quick start](../README.md#quick-start) 进入。
本目录保留可复用的产品、部署、运维和架构说明。

## 使用与运维

| 文档 | 内容 |
| --- | --- |
| [部署说明](architecture/deployment.md) | 在线启动、不同现场的部署方式、数据与交付边界 |
| [首页仪表盘](guides/dashboard.md) | 实例、设备、资源、云连接、缓存和告警总览及指标口径 |
| [协议组件与采集控制](guides/protocol-components.md) | 组件准备、设备点位配置、物模型映射与控制限制 |
| [单设备采集维护](guides/acquisition-updates.md) | 定向更新参数、差异预览、人工修改保护及恢复上一版 |
| [现场设备状态](guides/field-device-presence.md) | 多采集来源、在线判断、流程失联与云端状态同步 |
| [云平台统一租户](guides/cloud-tenant.md) | 固定租户归属、连接一致性校验、升级隔离及联动取值约定 |
| [自动诊断](guides/diagnosis.md) | 离线规则库：实例、节点安装、代理、磁盘、时钟、云链路、缓存与现场设备的已知问题，给出根因与处理步骤 |
| [云边联动诊断](guides/cloud-edge-diagnostics.md) | 子设备状态证据、命令回执关联和跨云闭环边界 |
| [系统设置](guides/system-settings.md) | 会话与两步验证、设置保存保护、数据空间策略及运维事件云端联动 |
| [界面语言与时区](guides/localization.md) | 中英文切换、显示时区、开发者添加文案与语言、术语表 |
| [审计日志](guides/audit-log.md) | 管理操作追溯、字段差异、导出、权限与保留边界 |
| [Agent 接入（MCP）](guides/agent-mcp.md) | AI 助手只读访问、工具与提示词模板、令牌签发与吊销、协议版本、审计范围 |
| [点位告警](guides/point-alarms.md) | 本地阈值 / 变化率 / 失联规则、免阈值的异常检测（突变、卡死、时段偏离）、确认与抑制、签名 Webhook、权限边界 |
| [设备 HTTP 接入](guides/device-http-ingress.md) | 固定流程入口、设备签名、重放防护与转发边界 |
| [备份与恢复](guides/backup-restore.md) | 密钥保管、恢复范围、停机前提与中断恢复 |
| [升级与回退](guides/upgrade.md) | 升级前检查、自动快照与版本保护、升级后验证、回退步骤 |
| [缓存损坏保护](guides/spool-recovery.md) | 坏段阻断、写满保护、故障定位及离线恢复边界 |
| [实例隔离与编辑器访问](guides/instance-isolation.md) | 宿主隔离、独立编辑器口令与端口、升级维护和当前边界 |
| [品牌与关于页配置](guides/product-branding.md) | 产品名称、Logo、版权、社区与更新记录配置 |
| [离线安装](../scripts/offline/README.md) | 离线交付包安装与运行要求 |

## 架构与开发

| 文档 | 内容 |
| --- | --- |
| [技术架构](architecture/README.md) | Manager、Node-RED、云端与持久化的分工 |
| [功能架构](architecture/features.md) | 功能分组和协议能力边界 |
| [协议模板扩展](../apps/manager/src/core/flows/templates/README.md) | 模板模块职责、参数校验、数据与控制链路 |
| [离线协议组件](../scripts/protocol-seed/README.md) | 固定版本、完整依赖和组件包准备 |
| [贡献指南](../CONTRIBUTING.md) | 开发约定与验证入口 |

## 目录约定

```text
docs/
├── README.md                 文档导航与维护约定
├── guides/                   使用、配置和运维说明
├── architecture/             架构与能力边界说明
├── images/
│   ├── README.md             图片清单与使用范围
│   ├── brand/                品牌图片
│   ├── screenshots/          真实产品截图
│   ├── architecture/         架构 SVG
│   └── sources/              可编辑图源
└── dockerhub-overview.md      Docker Hub 长描述源稿
```

源码旁的扩展说明和脚本使用说明保留在所属模块，通过本页导航。
任务执行计划、草稿、按日期记录的验证报告和本机环境信息放在已忽略的 `tasks/`，不提交到公共文档。
实际测试代码、验证脚本和发布变更记录继续放在各自的源码、`scripts/` 和 `changelogs/` 目录。

## 文档维护

- 中英文 README 同步维护产品能力、启动步骤与截图；首次部署只突出必填项，高级设置通过专题链接查看。
- 图片统一放在 [images/](images/README.md)，按用途选择子目录；SVG 使用原生文字与图形，配套源文件放 `sources/`。移动图片时同步修改所有语言 README 和 Docker Hub 源稿中的引用。
- 截图来自真实运行页面，标明必要的演示范围。节点入库、批准、加载和现场验收分别说明；截图中不展示密码、令牌或生产敏感配置。
- [Docker Hub 源稿](dockerhub-overview.md) 由 [Release 工作流](../.github/workflows/release.yml) 在每次发版的最后一步同步。镜像只由该工作流发布，不在本机手动推送；图片须先公开发布，再同步使用其绝对地址的长描述。
- 提交前检查本地链接、图片和折叠区，核对版本、配置默认值和能力边界。历史测试次数、临时容器编号和本机操作日志不写入通用说明。
