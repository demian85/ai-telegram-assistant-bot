import { Telegraf, Telegram } from 'telegraf'
import { afterEach, expect, test, vi } from 'vitest'
import { Bot } from '../src/lib/telegram/index.js'
import type { TelegramContext, Update } from '../src/lib/telegram/types.js'
import { InMemoryRedis } from './test-helpers.js'

const listeners = {
  uncaughtException: new Set(process.listeners('uncaughtException')),
  unhandledRejection: new Set(process.listeners('unhandledRejection')),
  SIGINT: new Set(process.listeners('SIGINT')),
  SIGTERM: new Set(process.listeners('SIGTERM')),
}
afterEach(() => {
  for (const listener of process.listeners('uncaughtException'))
    if (!listeners.uncaughtException.has(listener))
      process.removeListener('uncaughtException', listener)
  for (const listener of process.listeners('unhandledRejection'))
    if (!listeners.unhandledRejection.has(listener))
      process.removeListener('unhandledRejection', listener)
  for (const listener of process.listeners('SIGINT'))
    if (!listeners.SIGINT.has(listener))
      process.removeListener('SIGINT', listener)
  for (const listener of process.listeners('SIGTERM'))
    if (!listeners.SIGTERM.has(listener))
      process.removeListener('SIGTERM', listener)
  vi.restoreAllMocks()
})

function setup(chatType: 'private' | 'group') {
  const telegraf = new Telegraf<TelegramContext>('offline', {
    handlerTimeout: 20,
  })
  telegraf.botInfo = {
    id: 42,
    is_bot: true,
    first_name: 'Bot',
    username: 'bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  }
  const reply = vi.fn().mockResolvedValue({})
  telegraf.context.reply = reply
  telegraf.context.sendChatAction = vi.fn().mockResolvedValue(true)
  const never = new Promise<string>(() => {})
  const invokeLive = vi.fn().mockResolvedValue('Still running')
  const persistUserMessage = vi.fn().mockResolvedValue(undefined)
  const sendRichMessage = vi.fn().mockResolvedValue({})
  new Bot(
    {
      telegram: {
        botUsername: 'bot',
        whitelistedUsers: [],
        allowedGroupIds: ['-100'],
      },
      news: { defaultFilter: 'AI', relevanceThreshold: 70 },
    },
    {
      agentModel: {} as never,
      summarizerModel: {} as never,
      supportsVision: false,
      chatSystemPrompts: { private: 'private', group: 'group' },
      summarizerSystemPrompt: '{{period}}',
    },
    {
      telegraf,
      redis: new InMemoryRedis().asRedis(),
      richMessageApi: { sendRichMessage },
      agentService: { invokeLive, persistUserMessage } as never,
    }
  )
  const update: Update.MessageUpdate = {
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: 1, is_bot: false, first_name: 'Dem', username: 'dem' },
      chat:
        chatType === 'private'
          ? { id: 1, type: 'private', first_name: 'Dem', username: 'dem' }
          : { id: -100, type: 'group', title: 'Group' },
      date: 0,
      text: 'show me top trending news from x',
    },
  }
  return {
    telegraf,
    reply,
    invokeLive,
    persistUserMessage,
    sendRichMessage,
    update,
    never,
  }
}

test.each(['private', 'group'] as const)(
  'handles a real Telegraf %s timeout without unsolicited replies and processes the next update',
  async (chatType) => {
    const {
      telegraf,
      reply,
      invokeLive,
      persistUserMessage,
      sendRichMessage,
      update,
      never,
    } = setup(chatType)
    if (chatType === 'private') invokeLive.mockReturnValueOnce(never)
    else persistUserMessage.mockReturnValueOnce(never)

    await expect(telegraf.handleUpdate(update)).resolves.toBeUndefined()
    if (chatType === 'private')
      expect(reply).toHaveBeenCalledWith(
        expect.stringContaining('took too long'),
        undefined
      )
    else expect(reply).not.toHaveBeenCalled()
    await telegraf.handleUpdate({
      ...update,
      update_id: 2,
      message: {
        ...update.message,
        chat: { id: 1, type: 'private', first_name: 'Dem', username: 'dem' },
        message_id: 2,
        text: 'hello',
      },
    })

    expect(invokeLive).toHaveBeenCalledTimes(chatType === 'private' ? 2 : 1)
    expect(sendRichMessage).toHaveBeenCalledOnce()
  }
)

test.each(['agent', 'update', 'update with late success'] as const)(
  'ties a delayed %s timeout to the original mention once, even after normal group chat',
  async (phase) => {
    const {
      telegraf,
      reply,
      invokeLive,
      persistUserMessage,
      sendRichMessage,
      update,
    } = setup('group')
    const pending = Promise.withResolvers<string>()
    const started = Promise.withResolvers<void>()
    invokeLive.mockImplementationOnce(() => {
      started.resolve()
      return pending.promise
    })
    const request = telegraf.handleUpdate({
      ...update,
      message: {
        ...update.message,
        chat: { id: -100, type: 'supergroup', title: 'Group' },
        message_thread_id: 17,
        message_id: 123,
        text: '@bot help me',
        entities: [{ type: 'mention', offset: 0, length: 4 }],
      },
    })
    await started.promise
    await telegraf.handleUpdate({ ...update, update_id: 2 })
    expect(persistUserMessage).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
    if (phase !== 'agent') await request
    if (phase === 'update with late success') pending.resolve('Too late')
    else pending.reject(new DOMException('Deadline exceeded', 'TimeoutError'))
    await request
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(reply).toHaveBeenCalledOnce()
    expect(reply).toHaveBeenCalledWith(
      expect.stringContaining('took too long'),
      {
        message_thread_id: 17,
        reply_parameters: { message_id: 123 },
      }
    )
    expect(sendRichMessage).not.toHaveBeenCalled()
    expect(invokeLive).toHaveBeenCalledOnce()
  }
)

test('a passive photo caption that looks like a command cannot trigger a timeout reply', async () => {
  const { telegraf, reply, invokeLive, update } = setup('group')
  const { message_id, chat, from, date } = update.message
  const getFileLink = vi
    .spyOn(Telegram.prototype, 'getFileLink')
    .mockRejectedValue(new DOMException('Deadline exceeded', 'TimeoutError'))
  await telegraf.handleUpdate({
    update_id: 3,
    message: {
      message_id,
      chat,
      from,
      date,
      photo: [{ file_id: 'img', file_unique_id: 'img', width: 1, height: 1 }],
      caption: '/help@otherbot',
      caption_entities: [{ type: 'bot_command', offset: 0, length: 14 }],
    },
  })
  expect(getFileLink).toHaveBeenCalledOnce()
  expect(invokeLive).not.toHaveBeenCalled()
  expect(reply).not.toHaveBeenCalled()
})
