/** Business archives and separately protected disaster-recovery assets. */
export const BACKUP_SCOPE = {
  included: ['Manager 数据库一致性快照（账号、配置、台账、审计）', '全部已登记实例的普通文件、目录、节点依赖及受控相对链接'],
  separate: ['原主密钥文件或原 MASTER_KEY', '断网缓存 spool（含 index.db 与全部分段，停写后完整复制）',
    'Compose、环境配置、证书及所用镜像', '网络隔离与 Docker 策略状态卷，恢复后按原部署核对'],
  consistency: '数据库使用一致性快照；运行实例的文件变化会使备份失败，但不保证跨文件业务一致性。需要一致备份时，先停止相关实例及其他文件写入程序。',
  retention: '服务器保留最近一次校验成功的备份，新任务成功后替换。下载并在独立存储中保管，避免与源数据同盘故障。',
  restore: ['核对原主密钥指纹、目标版本、磁盘空间和数据布局', '停止 Manager、全部目标实例及其他数据写入者，保留策略服务',
    '先离线校验备份，再执行恢复；恢复中断使用 restore --recover', '恢复后核对实例、节点、采集、积压补传及隔离状态'],
} as const;
