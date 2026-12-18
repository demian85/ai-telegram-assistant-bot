import { ChatOpenAI } from '@langchain/openai'
import { afterEach, expect, test, vi } from 'vitest'
import { AgentService } from '../src/lib/agent/index.js'
import { MemoryManager, SummaryStore } from '../src/lib/memory/index.js'
import { InMemoryRedis } from './test-helpers.js'

afterEach(() => vi.restoreAllMocks())

test.each(['finish', 'clear'] as const)(
  'a slow group summary runs once without blocking passive or addressed messages (%s)',
  async (action) => {
    const redis = new InMemoryRedis()
    const summaries = new SummaryStore(redis.asRedis())
    const chatId = 'group:-100'
    const pending = Promise.withResolvers<{ content: string }>()
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const invoke = vi.fn((_input, options) => {
      started.resolve(options.signal)
      return pending.promise
    })
    const memory = new MemoryManager(
      redis.asRedis(),
      { invoke } as never,
      '{{period}}'
    )
    for (let i = 0; i < 4; i++)
      await redis.lpush(
        'conversation:' + chatId,
        JSON.stringify({
          role: 'user',
          content: 'previous',
          timestamp: Date.now() - 1,
        })
      )

    const add = (content: string, signal?: AbortSignal) =>
      memory.addMessage(
        chatId,
        { role: 'user', content, timestamp: Date.now() },
        signal
      )
    const deadline = new AbortController()
    const persisted = vi.fn()
    const writes = Promise.all([
      add('question', deadline.signal),
      add('ordinary chat'),
    ]).then(persisted)
    const signal = await started.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      expect(invoke).toHaveBeenCalledOnce()
      expect(persisted).toHaveBeenCalledOnce()
      expect(await memory.getConversationHistory(chatId)).toHaveLength(6)
      deadline.abort()
      expect(signal?.aborted).toBe(false)
      if (action === 'clear') {
        await memory.clearHistory(chatId)
        expect(signal?.aborted).toBe(true)
      }
    } finally {
      pending.resolve({ content: 'daily' })
      await writes
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    const daily = await summaries.getSummaries(chatId, 'daily')
    expect(daily.map((entry) => entry.summary)).toEqual(
      action === 'clear' ? [] : ['daily']
    )
  }
)

test('returns the persisted answer when it is the fifth history message instead of timing out in a post-write summary', async () => {
  const controller = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  const redis = new InMemoryRedis()
  for (let i = 0; i < 3; i++)
    await redis.lpush(
      'conversation:private:1',
      JSON.stringify({
        role: 'user',
        content: `Earlier message ${i}`,
        timestamp: Date.now() - 1000 + i,
      })
    )
  const summarizerFetch = vi.fn(async () => {
    controller.abort(
      new DOMException('Summary deadline exceeded', 'TimeoutError')
    )
    throw controller.signal.reason
  })
  const chat = new ChatOpenAI({
    model: 'offline',
    apiKey: 'offline',
    maxRetries: 0,
    configuration: {
      fetch: async () =>
        Response.json({
          id: 'offline',
          object: 'chat.completion',
          created: 0,
          model: 'offline',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'Delivered answer' },
            },
          ],
        }),
    },
  })
  const summarizer = new ChatOpenAI({
    model: 'offline-summary',
    apiKey: 'offline',
    maxRetries: 0,
    configuration: { fetch: summarizerFetch },
  })
  const service = new AgentService({
    redis: redis.asRedis(),
    agentModel: chat,
    summarizerModel: summarizer,
    supportsVision: false,
    tools: [],
    systemPrompts: { private: 'private', group: 'group' },
    summarizerSystemPrompt: '{{period}}',
  })
  await service.initialize()

  await expect(
    service.invokeLive('private:1', { text: 'hello' }, 'private')
  ).resolves.toBe('Delivered answer')

  expect(summarizerFetch).not.toHaveBeenCalled()
  const history = await service.getHistory('private:1')
  expect(history).toHaveLength(5)
  expect(
    history
      .filter((message) => message.role === 'assistant')
      .map((message) => message.content)
  ).toEqual(['Delivered answer'])
})

test.each(['chat', 'memory'] as const)(
  'cancels a slow %s call without persisting late output and accepts the next turn',
  async (phase) => {
    const controller = new AbortController()
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let requestSignal: AbortSignal | null | undefined
    let requests = 0
    const model = new ChatOpenAI({
      model: 'offline',
      apiKey: 'offline',
      maxRetries: 0,
      configuration: {
        fetch: async (_url, init) => {
          requests++
          if (requests === 1) {
            requestSignal = init?.signal
            started.resolve()
            await release.promise
            requestSignal?.throwIfAborted()
          }
          return Response.json({
            id: 'offline',
            object: 'chat.completion',
            created: 0,
            model: 'offline',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: 'Next turn works' },
              },
            ],
          })
        },
      },
    })
    const redis = new InMemoryRedis()
    if (phase === 'memory') {
      for (let i = 0; i < 4; i++)
        await redis.lpush(
          'conversation:private:1',
          JSON.stringify({
            role: 'user',
            content: `Earlier message ${i}`,
            timestamp: Date.now() - 1000 + i,
          })
        )
    }
    const service = new AgentService({
      redis: redis.asRedis(),
      agentModel: model,
      summarizerModel: model,
      supportsVision: false,
      tools: [],
      systemPrompts: { private: 'private', group: 'group' },
      summarizerSystemPrompt: '{{period}}',
    })
    await service.initialize()

    const invocation = service
      .invokeLive(
        'private:1',
        { text: 'show me top trending news from x' },
        'private'
      )
      .catch((error: unknown) => error)
    await started.promise
    controller.abort(new DOMException('Request took too long', 'TimeoutError'))
    release.resolve()

    expect(await invocation).toMatchObject({ name: 'TimeoutError' })
    expect(requestSignal?.aborted).toBe(true)
    expect(
      (await service.getHistory('private:1')).map((entry) => entry.role)
    ).not.toContain('assistant')
    expect(
      await redis.zrevrange('memory:summary:private:1:daily', 0, -1)
    ).toEqual([])
    timeout.mockRestore()
    await expect(
      service.invokeLive('private:1', { text: 'hello' }, 'private')
    ).resolves.toBe('Next turn works')
  }
)
