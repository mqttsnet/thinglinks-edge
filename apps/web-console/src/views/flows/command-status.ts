import type { EdgeCommandRecord } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';
interface CommandLabel { label: string; type: 'default' | 'info' | 'success' | 'warning' | 'error'; hint: string }
export function commandStatus(status: EdgeCommandRecord['status']): CommandLabel {
  switch (status) {
    case 'queued': return { label: t('templates.commands.status.queued'), type: 'default', hint: t('templates.commands.status.queuedHint') };
    case 'leased': return { label: t('templates.commands.status.leased'), type: 'info', hint: t('templates.commands.status.leasedHint') };
    case 'succeeded': return { label: t('templates.commands.status.succeeded'), type: 'success', hint: t('templates.commands.status.succeededHint') };
    case 'failed': return { label: t('templates.commands.status.failed'), type: 'error', hint: t('templates.commands.status.failedHint') };
    case 'rejected': return { label: t('templates.commands.status.rejected'), type: 'warning', hint: t('templates.commands.status.rejectedHint') };
    case 'unknown': return { label: t('templates.commands.status.unknown'), type: 'warning', hint: t('templates.commands.status.unknownHint') };
  }
}
export function commandReplyStatus(command: EdgeCommandRecord): CommandLabel {
  if (command.status === 'queued' || command.status === 'leased') return { label: t('templates.commands.reply.awaitingResult'), type: 'default', hint: '' };
  if (command.replyPending) return command.replyError
    ? { label: t('templates.commands.reply.retrying'), type: 'warning', hint: command.replyError }
    : { label: t('templates.commands.reply.pending'), type: 'default', hint: t('templates.commands.reply.pendingHint') };
  return { label: t('templates.commands.reply.published'), type: 'info', hint: t('templates.commands.reply.publishedHint') };
}
