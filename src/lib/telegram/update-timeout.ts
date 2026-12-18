import logger from '@lib/logger.js'
import type { TelegramContext } from './types.js'

export function requestExpired(ctx: TelegramContext): boolean {
  return ctx.requestState === 'expired'
}

export async function handleUpdateError(error: unknown, ctx: TelegramContext) {
  if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error

  const details = {
    updateId: ctx.update.update_id,
    messageId: ctx.message?.message_id,
    chatScope: ctx.chatScope,
    requestState: ctx.requestState,
  }
  logger.error({ ...details, err: error }, 'Telegram update timed out')
  if (ctx.requestState !== 'pending' || !ctx.message) return

  // Telegraf's timeout ends the wait, but the handler can still finish later.
  ctx.requestState = 'expired'
  try {
    await ctx.reply(
      'Sorry, that request took too long. Please try a narrower request.',
      ctx.chatType === 'group'
        ? {
            message_thread_id:
              'message_thread_id' in ctx.message
                ? ctx.message.message_thread_id
                : undefined,
            reply_parameters: { message_id: ctx.message.message_id },
          }
        : undefined
    )
  } catch (err) {
    logger.error({ ...details, err }, 'Failed to send timeout reply')
  }
}
