import { Relay } from 'nostr-tools/relay'
import { finalizeEvent } from 'nostr-tools/pure'
import type { VerifiedEvent } from 'nostr-tools/pure'
import { KIND_DELETION } from '../types.js'
import { hexToBytes } from '../utils.js'

const RELAY_TIMEOUT_MS = 10_000
const MAX_DIALS_PER_SESSION = 2
const MAX_REASON_LENGTH = 120

export interface PublishFailure {
  relay: string
  reason: string
}

export interface PublishResult {
  accepted: number
  failed: number
  failures: PublishFailure[]
}

/**
 * Reduce a rejection to one short printable line. nostr-tools rejects with
 * plain strings as well as errors, and refusal text comes from the relay.
 */
function reasonText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, MAX_REASON_LENGTH) || 'unknown error'
}

/**
 * Format the failures of a publish for appending to a log line.
 * Returns an empty string when every relay accepted the event.
 */
export function describeFailures(result: PublishResult): string {
  if (result.failures.length === 0) return ''
  return ` [${result.failures.map(f => `${f.relay}: ${f.reason}`).join('; ')}]`
}

/** Connect with a deadline, closing the socket if it opens too late to use. */
async function dial(url: string): Promise<Relay> {
  const connecting = Relay.connect(url)
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  connecting.then(relay => { if (timedOut) relay.close() }, () => {})
  try {
    return await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error('connection timed out'))
        }, RELAY_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Publishes a run of events over one connection per relay.
 *
 * Relays limit how often an address may connect, so a run must not open a
 * connection per event. Connections open on first use. A relay that refuses the
 * connection is left alone for the rest of the session, and one that drops it is
 * redialled once. Call close() when the run ends.
 */
export class RelaySession {
  private readonly connections = new Map<string, { relay: Promise<Relay>; dials: number }>()
  private lastPublishAt = -Infinity

  /**
   * @param relayUrls relays to publish to
   * @param gapMs minimum time between events, to stay within relay rate limits
   */
  constructor(private readonly relayUrls: string[], private readonly gapMs = 0) {}

  /** Publish a signed event to every relay. Failures are non-fatal. */
  async publish(event: VerifiedEvent): Promise<PublishResult> {
    const wait = this.lastPublishAt + this.gapMs - Date.now()
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    this.lastPublishAt = Date.now()

    const results = await Promise.allSettled(
      this.relayUrls.map(async (url) => {
        const relay = await this.connection(url)
        await relay.publish(event)
      }),
    )

    const failures = results.flatMap((result, i) =>
      result.status === 'rejected'
        ? [{ relay: this.relayUrls[i], reason: reasonText(result.reason) }]
        : [],
    )
    return { accepted: results.length - failures.length, failed: failures.length, failures }
  }

  /** Close every open connection. */
  async close(): Promise<void> {
    const open = [...this.connections.values()]
    this.connections.clear()
    await Promise.allSettled(open.map(async ({ relay }) => (await relay).close()))
  }

  private async connection(url: string): Promise<Relay> {
    const existing = this.connections.get(url)
    if (existing) {
      const relay = await existing.relay
      if (relay.connected !== false) return relay
      if (existing.dials >= MAX_DIALS_PER_SESSION) throw new Error('connection dropped')
    }
    const relay = dial(url)
    this.connections.set(url, { relay, dials: (existing?.dials ?? 0) + 1 })
    return relay
  }
}

/**
 * Publish one signed event to a set of relays, then disconnect.
 * Use a RelaySession to publish several events.
 */
export async function publishEvent(
  event: VerifiedEvent,
  relayUrls: string[],
): Promise<PublishResult> {
  const session = new RelaySession(relayUrls)
  try {
    return await session.publish(event)
  } finally {
    await session.close()
  }
}

/**
 * Publish a NIP-09 deletion event to remove a previously published event.
 * An open session passed as the target is left open.
 */
export async function deleteEvent(
  secretKeyHex: string,
  eventIdToDelete: string,
  target: string[] | RelaySession,
): Promise<PublishResult> {
  const skBytes = hexToBytes(secretKeyHex)
  try {
    const deletion = finalizeEvent({
      kind: KIND_DELETION,
      tags: [['e', eventIdToDelete]],
      content: 'Service now self-announced by operator',
      created_at: Math.floor(Date.now() / 1000),
    }, skBytes)

    return await (target instanceof RelaySession ? target.publish(deletion) : publishEvent(deletion, target))
  } finally {
    skBytes.fill(0)
  }
}
