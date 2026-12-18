import logger from '../logger.js'

interface SummaryJob {
  controller: AbortController
  recheck: boolean
}

export class GroupSummaries {
  private readonly active = new Map<string, SummaryJob>()

  async schedule(
    chatId: string,
    check: (signal: AbortSignal) => Promise<void>
  ): Promise<void> {
    const current = this.active.get(chatId)
    if (current) {
      current.recheck = true
      return
    }

    const job = { controller: new AbortController(), recheck: false }
    this.active.set(chatId, job)
    const signal = AbortSignal.any([
      job.controller.signal,
      AbortSignal.timeout(75_000),
    ])
    try {
      do {
        job.recheck = false
        await check(signal)
      } while (job.recheck && !signal.aborted)
    } catch (err) {
      if (!job.controller.signal.aborted)
        logger.error({ err, chatScope: chatId }, 'Group memory summary failed')
    } finally {
      if (this.active.get(chatId) === job) this.active.delete(chatId)
    }
  }

  cancel(chatId: string): void {
    this.active.get(chatId)?.controller.abort()
    this.active.delete(chatId)
  }
}
