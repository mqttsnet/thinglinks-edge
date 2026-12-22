# 备份与离线恢复

新备份使用 `.tle-backup` 文件，完整 TAR（包括清单）由 AES-256-GCM 认证加密。
恢复必须使用备份时的密钥；`--force` 无法跳过加密认证。Compose 默认将密钥保存到
`<EDGE_DATA_ROOT>/.master.key`（0600），恢复 CLI 通过 `MASTER_KEY_FILE` 读取同一文件；
旧部署的 `MASTER_KEY` 环境变量仍然可用。密钥文件不包含在业务备份中，应单独安全保管；
异机恢复时先准备原密钥文件，恢复命令不会自动生成替代密钥。
备份读取已声明实例或其子目录失败时，整个请求失败，不返回缺失这些文件的成功备份。

## 大容量备份任务

“备份与恢复”页的清点仅读取文件元数据和数据库页数，显示估算数量与大小，不生成归档。
点击“创建备份”后，任务依次清点、创建数据库快照、流式加密、完整认证及结构校验；
同一 Manager 同时只运行一个任务。离开页面不取消任务，重新进入可查看当前进度与最近成功结果。
只有校验成功的文件可下载，下载前再次核对 SHA-256；浏览器直接下载文件流，不通过页面 Blob 聚合整包。

备份、认证检查和正式 CLI 恢复均按固定大小分块处理文件内容。清单和文件元数据仍随文件数量占用内存；
当前单个 TAR 文件上限约 8 GiB、条目与目录合计上限 20 万，清单上限 4 MiB。
备份前在 Manager 数据盘检查空间，至少需要估算内容大小三倍加 32 MiB 余量；
生成的新加密文件、数据库快照和认证校验暂存均位于私有任务目录。
正式恢复在数据根内使用私有认证暂存及原有恢复事务，需要为解密暂存与新数据留出足够空间。
文件内容采用分块处理并不意味着磁盘空间无限；空间不足或源文件变化时任务失败，不能下载半份备份。
数据库快照中的实例清单必须与本次声明的实例一致；清点期间创建、删除或修改实例导致不一致时，任务失败并提示重新生成。

任务与最近成功备份保存在 `manager/backups`，该目录仅 Manager 可读写。服务中断的任务重启后标记失败，
不会把部分文件当作成功备份。新的任务成功后替换服务器上原来的成功备份；失败则保留上一份。
应及时下载到独立存储，服务器同盘副本不能替代灾备。主密钥不写入任务记录或备份文件。

API：`POST /api/backup/inspect` 返回元数据估算；`POST /api/backup/jobs` 创建任务，
`GET /api/backup/status` 查询进度和最近成功结果，`GET /api/backup/jobs/:id/download` 下载已校验文件。
接口沿用 `backup:run` 权限；写接口要求 CSRF。原有 `POST /api/backup` 仍可用，响应改为文件流。

## 灾备清单与只读预检

除业务备份外，另行保管原主密钥、Compose/环境配置、镜像及证书、停写后的完整 spool 目录
（`index.db` 和全部分段作为整体），以及网络控制和 Docker 策略状态卷的恢复资料。
本备份不会隐式打包或改写这些独立数据，也不会重新生成原主密钥。

把备份以只读挂载交给原部署的维护容器，先执行：

```sh
docker compose run --rm --no-deps \
  --volume "/absolute/backup.tle-backup:/restore/input.tle-backup:ro" \
  --entrypoint node manager \
  dist/index.js restore /restore/input.tle-backup --check
```

预检认证并扫描整个归档，输出内容摘要、SHA-256、密钥匹配、数据库版本、写入者和空间检查。
它只在私有临时目录校验，不切换数据库或实例目录；有阻断项返回非零退出码。
实例仍运行或策略代理不可达时会明确报告无法恢复，不会自动停机。
预检通过后仍需核对业务停机窗口、原密钥和独立数据清单，再去掉 `--check` 执行正式恢复。
预检不是恢复证明，正式恢复会重新认证并在暂存前后检查写入者。

备份包含实例内的普通文件、目录及受控相对符号链接，支持 npm 的 `.bin` 与 pnpm
依赖目录链接。链接目标必须能在同一实例的备份内容中解析；绝对链接、跨实例链接、
越界、循环和缺失目标都会使备份或恢复失败。恢复先写普通文件与目录，最后创建链接，
保留普通文件的读写与可执行权限，不恢复 setuid/setgid 或任意属主。

## 恢复前提和范围

恢复和中断恢复均为离线操作：停止 Manager、所有目标 Node-RED 实例及其他数据写入者，
并确保只运行一个恢复进程。实例是兄弟容器，`docker compose stop manager` 不会停止实例。
保留已停止的 Manager 容器作为维护身份依据，保持 `docker-proxy` 与 `network-isolation` 服务运行；
不要使用 `docker compose down` 替代停止。CLI 通过策略代理核查本部署的数据写入容器，
运行、暂停、重启中或状态不明时均拒绝恢复。维护容器只获准查询写入者状态，不能调用 Docker 修改接口。
停止宿主上的其他文件写入程序、确保恢复期间无人重新启动服务，仍由运维负责。

CLI 要求标准布局：`DATA_DIR=<EDGE_DATA_ROOT>/manager`、
`INSTANCE_DATA_ROOT=<EDGE_DATA_ROOT>/instances`。非标准布局会在读取归档前拒绝。
数据根可以是 Docker bind mount，必须支持根内的同文件系统 rename 和文件/目录 fsync。
恢复进程需要读写、切换和清理这几个目标的权限：

- `manager/edge.db`：替换为备份快照。
- `manager/edge.db-wal`、`manager/edge.db-shm`：删除旧 WAL/SHM，与数据库一起参与回滚。
- `instances`：整体替换；备份中不存在的旧实例、文件、迁移/探针目录会移除。

`manager/npm`、`manager/npm-seed`、`manager/spool` 及其他非恢复目标内容保留。
因此这不是所有 Manager 配置、缓存和运行数据的完整机器镜像。

```sh
docker compose run --rm --no-deps --entrypoint node manager \
  dist/index.js restore /path/to/backup.tle-backup
```

该命令使用原部署的 Compose 项目、Manager 镜像及数据挂载；备份文件路径必须在维护容器内可读。
维护进程需使用 Compose 提供的 `DOCKER_HOST` 策略代理地址；直接连接宿主 Docker socket 的恢复方式
不再支持，不能用它跳过写入者检查。策略代理不可达、镜像或部署身份不一致时会拒绝恢复。

## 恢复后启动

恢复会整体替换 `instances` 目录，而恢复前就在运行的 `docker-proxy` 仍挂载着旧目录，看不到恢复后的实例。先重启它，再启动 Manager：

```sh
docker compose restart docker-proxy
docker compose start manager
```

恢复到新主机时，实例列表会显示“容器缺失”，这是正常的：备份里有实例记录和数据，没有容器。处理方式有两种：

- 点击“启动”：按记录用原来的 Node-RED 镜像重建容器，流程、账号和端口不变。本机没有这个镜像时会提示镜像名称，先执行 `docker pull`，或在有网的机器上 `docker save` 后拷到现场 `docker load`。
- 点击“升级”：直接换成本机已有的、允许使用的版本。失败时不会留下新容器，数据目录不变，处理后可以重试。

提示被 Docker 策略代理拒绝时，通常是漏了上面重启 `docker-proxy` 这一步。

## 中断恢复

恢复先认证并检查所有待恢复普通文件的目的路径，在数据根内的私有暂存目录写入新快照。
完成暂存和持久化日志后，用 rename 切换固定目标；提交前报错会回滚。
多个目标不是一次系统调用切换：切换期间不得有读写者，也不得启动旧版本 Manager。
当前 Manager 在打开数据库之前检测 `.restore-transaction`，发现事务则拒绝启动。

断电、进程终止或回滚失败后，保留现场与事务日志，继续保持 Manager 和实例停止，执行：

```sh
docker compose run --rm --no-deps --entrypoint node manager \
  dist/index.js restore --recover
```

未提交事务恢复旧快照，已提交事务保留新快照并完成清理。该命令可以重试。
不要手工删除事务目录来绕过门禁。若恢复命令失败，应排查权限、空间或文件系统错误，
修复后再重试。成功回滚后，可重新执行正常恢复；成功恢复后按[恢复后启动](#恢复后启动)启动 Manager 和实例。

## 尚未覆盖的边界

当前恢复机制仍有以下限制：历史 v1 明文 TAR 没有任何认证，文件式 CLI 只在显式加
`--allow-legacy-plaintext` 时才恢复，且不能与 `--force` 同时使用；完整 manifest
字段校验在历史 Buffer API 中仍有限；文件式 CLI 已校验结束块、大小、基本清单字段和恢复命名空间。
历史 Buffer 辅助 API 仍全包驻留内存，生产 HTTP 备份和 CLI 恢复使用文件流。
SQLite 使用一致性快照，但运行中实例的跨文件
一致性尚无保证；ACL、扩展属性和文件属主不做完整保真。需要跨文件一致的备份时，
先停止实例和其他实例文件写入者，再由 Manager 下载备份。
