import { describe, it, expect, vi, beforeEach } from 'vitest'
import { publishEvent, deleteEvent, describeFailures, RelaySession } from '../../src/publisher/relay-publisher.js'
import type { VerifiedEvent } from 'nostr-tools/pure'

// Mock nostr-tools/relay
vi.mock('nostr-tools/relay', () => {
  const mockPublish = vi.fn().mockResolvedValue(undefined)
  const mockClose = vi.fn()
  return {
    Relay: {
      connect: vi.fn().mockResolvedValue({
        publish: mockPublish,
        close: mockClose,
      }),
    },
  }
})

const { Relay } = await import('nostr-tools/relay')

function makeMockEvent(overrides: Partial<VerifiedEvent> = {}): VerifiedEvent {
  return {
    id: 'event-id-123',
    pubkey: 'pubkey-123',
    created_at: 1710000000,
    kind: 31402,
    tags: [],
    content: '{}',
    sig: 'sig-123',
    [Symbol.for('verified')]: true,
    ...overrides,
  } as VerifiedEvent
}

describe('publishEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('publishes to all relays', async () => {
    const event = makeMockEvent()
    const relays = ['wss://relay1.example.com', 'wss://relay2.example.com']

    const result = await publishEvent(event, relays)

    expect(Relay.connect).toHaveBeenCalledTimes(2)
    expect(result.accepted).toBe(2)
    expect(result.failed).toBe(0)
  })

  it('handles relay connection failures gracefully', async () => {
    vi.mocked(Relay.connect)
      .mockResolvedValueOnce({ publish: vi.fn(), close: vi.fn() } as never)
      .mockRejectedValueOnce(new Error('connection refused'))

    const event = makeMockEvent()
    const result = await publishEvent(event, ['wss://ok.com', 'wss://fail.com'])

    expect(result.accepted).toBe(1)
    expect(result.failed).toBe(1)
  })

  it('closes all relay connections after publishing', async () => {
    const mockClose = vi.fn()
    vi.mocked(Relay.connect).mockResolvedValue({
      publish: vi.fn(),
      close: mockClose,
    } as never)

    const event = makeMockEvent()
    await publishEvent(event, ['wss://relay.com'])

    expect(mockClose).toHaveBeenCalled()
  })
})

describe('publish failures', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('names the relay and the reason for each failure', async () => {
    vi.mocked(Relay.connect)
      .mockResolvedValueOnce({ publish: vi.fn(), close: vi.fn() } as never)
      // nostr-tools rejects a failed connection with a plain string
      .mockRejectedValueOnce('connection failed')
      .mockResolvedValueOnce({
        publish: vi.fn().mockRejectedValue(new Error('blocked: not allowed')),
        close: vi.fn(),
      } as never)

    const result = await publishEvent(makeMockEvent(), ['wss://ok.com', 'wss://down.com', 'wss://no.com'])

    expect(result).toEqual({
      accepted: 1,
      failed: 2,
      failures: [
        { relay: 'wss://down.com', reason: 'connection failed' },
        { relay: 'wss://no.com', reason: 'blocked: not allowed' },
      ],
    })
  })

  it('describes failures for the log, and is empty when there are none', () => {
    expect(describeFailures({ accepted: 2, failed: 0, failures: [] })).toBe('')
    expect(describeFailures({
      accepted: 0,
      failed: 2,
      failures: [
        { relay: 'wss://a.com', reason: 'connection failed' },
        { relay: 'wss://b.com', reason: 'blocked' },
      ],
    })).toBe(' [wss://a.com: connection failed; wss://b.com: blocked]')
  })

  it('keeps relay-supplied reasons to one short line', async () => {
    vi.mocked(Relay.connect).mockResolvedValue({
      publish: vi.fn().mockRejectedValue(new Error(`bad\nfake log line\u001b[31m${'x'.repeat(500)}`)),
      close: vi.fn(),
    } as never)

    const { failures } = await publishEvent(makeMockEvent(), ['wss://no.com'])

    expect(failures[0].reason).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    expect(failures[0].reason.length).toBeLessThanOrEqual(120)
  })

  it('closes a connection that opens after the timeout', async () => {
    vi.useFakeTimers()
    try {
      const close = vi.fn()
      let open!: (relay: unknown) => void
      vi.mocked(Relay.connect).mockReturnValue(new Promise(resolve => { open = resolve }) as never)

      const pending = publishEvent(makeMockEvent(), ['wss://slow.com'])
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await pending).failures).toEqual([{ relay: 'wss://slow.com', reason: 'connection timed out' }])

      open({ publish: vi.fn(), close })
      await vi.advanceTimersByTimeAsync(0)
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RelaySession', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('does not connect until something is published', async () => {
    await new RelaySession(['wss://a.com']).close()
    expect(Relay.connect).not.toHaveBeenCalled()
  })

  it('sends every event over one connection per relay', async () => {
    const publish = vi.fn()
    const close = vi.fn()
    vi.mocked(Relay.connect).mockResolvedValue({ connected: true, publish, close } as never)

    const session = new RelaySession(['wss://a.com', 'wss://b.com'])
    for (let i = 0; i < 5; i++) {
      expect((await session.publish(makeMockEvent({ id: `e${i}` }))).accepted).toBe(2)
    }
    expect(Relay.connect).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenCalledTimes(10)
    expect(close).not.toHaveBeenCalled()

    await session.close()
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('does not dial a relay again after it refuses the connection', async () => {
    vi.mocked(Relay.connect).mockRejectedValue('connection failed')

    const session = new RelaySession(['wss://down.com'])
    await session.publish(makeMockEvent())
    const second = await session.publish(makeMockEvent())

    expect(Relay.connect).toHaveBeenCalledTimes(1)
    expect(second.failures).toEqual([{ relay: 'wss://down.com', reason: 'connection failed' }])
  })

  it('redials a dropped connection once, then gives up for the session', async () => {
    const dropped = () => ({ connected: false, publish: vi.fn(), close: vi.fn() })
    vi.mocked(Relay.connect).mockImplementation(async () => dropped() as never)

    const session = new RelaySession(['wss://flaky.com'])
    await session.publish(makeMockEvent())
    await session.publish(makeMockEvent())
    const third = await session.publish(makeMockEvent())

    expect(Relay.connect).toHaveBeenCalledTimes(2)
    expect(third.failures).toEqual([{ relay: 'wss://flaky.com', reason: 'connection dropped' }])
  })

  it('spaces events out when given a gap', async () => {
    vi.useFakeTimers()
    try {
      const publish = vi.fn()
      vi.mocked(Relay.connect).mockResolvedValue({ connected: true, publish, close: vi.fn() } as never)
      const session = new RelaySession(['wss://a.com'], 1_000)

      await session.publish(makeMockEvent())
      const second = session.publish(makeMockEvent())
      await vi.advanceTimersByTimeAsync(999)
      expect(publish).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await second
      expect(publish).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('deleteEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('publishes a kind 5 deletion event', async () => {
    const mockPublish = vi.fn()
    vi.mocked(Relay.connect).mockResolvedValue({
      publish: mockPublish,
      close: vi.fn(),
    } as never)

    await deleteEvent('secret-key-hex'.padEnd(64, '0'), 'event-to-delete', ['wss://relay.com'])

    expect(mockPublish).toHaveBeenCalledTimes(1)
    const publishedEvent = mockPublish.mock.calls[0][0]
    expect(publishedEvent.kind).toBe(5)
    expect(publishedEvent.tags).toContainEqual(['e', 'event-to-delete'])
  })

  it('sends deletions through an open session without closing it', async () => {
    const publish = vi.fn()
    const close = vi.fn()
    vi.mocked(Relay.connect).mockResolvedValue({ connected: true, publish, close } as never)

    const session = new RelaySession(['wss://relay.com'])
    await deleteEvent('1'.repeat(64), 'one', session)
    await deleteEvent('1'.repeat(64), 'two', session)

    expect(Relay.connect).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledTimes(2)
    expect(close).not.toHaveBeenCalled()
  })
})
