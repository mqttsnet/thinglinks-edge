import type { UserRecord } from '../../api/types';

/**
 * 是否给这一行“重置两步验证”。
 *
 * 只对已开启的**其他**用户：自己的两步验证在设置页关闭，那里要口令和验证码；
 * 管理员页的重置不校验这些，用在手机丢了、恢复码也用光的同事身上。
 * 旧版 Manager 不返回状态时按未开启处理，不显示入口。
 */
export function canResetTwoFactor(user: Pick<UserRecord, 'username' | 'totpEnabled'>, currentUsername: string): boolean {
  return user.totpEnabled === true && user.username !== currentUsername;
}
