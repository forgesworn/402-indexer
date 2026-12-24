#!/usr/bin/env node
import { loadConfig } from './config.js'
import { probeUrls } from './channels/active-prober.js'
import { aggregateFromRelays, findSupersededIndexerEvents } from './channels/nostr-aggregator.js'
import { runGitHubScan } from './channels/github-scanner.js'
import { runNpmScan } from './channels/npm-scanner.js'
import { runRegistryScan } from './channels/registry-scanner.js'
import { parseSuggestionEvent } from './channels/community-listener.js'
import { StateStore } from './health/state-store.js'
import { runHealthChecks } from './health/health-checker.js'
import { determineStatus, shouldDelist } from './health/lifecycle.js'
import { buildServiceEvent } from './publisher/event-builder.js'
import { RelaySession, deleteEvent, describeFailures } from './publisher/relay-publisher.js'
import { KIND_COMMUNITY_SUGGESTION } from './types.js'
import type { DiscoveredService } from './types.js'
import { Relay } from 'nostr-tools/relay'
import { verifyEvent, getPublicKey } from 'nostr-tools/pure'
import type { NostrEvent } from 'nostr-tools/pure'
import { hexToBytes } from './utils.js'
import { parseServiceEvent } from './event-parser.js'

// Minimum time between events sent to the same relays in one run.
const PUBLISH_GAP_MS = 1_000

/**
 * Schedule a task to run immediately, then at a fixed interval.
 * Returns a stop function.
 */
export function scheduleTask(
  name: string,
  fn: () => Promise<void>,
  intervalMs: number,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined

  const run = async () => {
    try {
      await fn()
    } catch (err) {
      console.error(`[${name}] error:`, err)
    }
  }

  // Run immediately
  run()
  timer = setInterval(run, intervalMs)

  return () => {
    if (timer) clearInterval(timer)
  }
}

/**
 * Derive a unique identifier from a URL, incorporating the path.
 */
function identifierFromUrl(url: string): string {
  const parsed = new URL(url)
  const path = parsed.pathname.replace(/^\/|\/$/g, '').replace(/\//g, '-')
  const host = parsed.hostname.replace(/\./g, '-')
  return path ? `${host}-${path}` : host
}

async function main(): Promise<void> {
  const config = loadConfig()
  const store = new StateStore(config.healthStatePath)
  const indexedServices: Map<string, DiscoveredService> = new Map()
  const storageServices: Map<string, DiscoveredService> = new Map()
  // Track indexer event IDs for NIP-09 deletion
  const indexerEventIds: Map<string, string> = new Map()
  // Derive indexer pubkey from secret key for NIP-09 dedup
  const indexerPubkey = getPublicKey(hexToBytes(config.secretKey))

  console.log('402-indexer starting...')
  console.log(`  Seed URLs: ${config.seedUrls.length}`)
  console.log(`  Subscribe relays: ${config.subscribeRelays.length}`)
  console.log(`  Publish relays: ${config.publishRelays.length}`)

  // Active probing: seed URLs + discovered URLs
  const probeList = new Set(config.seedUrls)

  // --- Initial scan: populate probe list before first probe ---
  console.log('[startup] running initial GitHub/npm scan to populate probe list...')
  try {
    const githubUrls = await runGitHubScan(config.githubToken)
    const npmUrls = await runNpmScan()
    for (const url of [...githubUrls, ...npmUrls]) {
      probeList.add(url)
    }
    console.log(`[startup] probe list populated: ${probeList.size} URLs`)
  } catch (err) {
    console.error('[startup] initial scan failed, continuing with seed URLs:', err)
  }

  console.log('[startup] running registry scan...')
  try {
    const registryUrls = await runRegistryScan()
    for (const url of registryUrls) probeList.add(url)
    console.log(`[startup] probe list after registry scan: ${probeList.size} URLs`)
  } catch (err) {
    console.error('[startup] registry scan failed:', err)
  }

  // --- Channel 1: Active Probing ---
  const stopProbe = scheduleTask('active-prober', async () => {
    console.log(`[active-prober] probing ${probeList.size} URLs...`)
    const results = await probeUrls([...probeList], config.userAgent)

    const session = new RelaySession(config.publishRelays, PUBLISH_GAP_MS)
    try {
      for (const result of results) {
        if (!result.is402) continue

        const identifier = identifierFromUrl(result.url)
        const service: DiscoveredService = {
          identifier,
          name: new URL(result.url).hostname,
          about: `402 service discovered at ${result.url}`,
          urls: [result.url],
          paymentMethods: result.paymentMethods,
          pricing: result.pricing,
          source: 'crawl',
          verified: new Date().toISOString(),
          status: 'active',
        }

        const event = buildServiceEvent(config.secretKey, service)
        const pubResult = await session.publish(event)
        console.log(`[active-prober] published ${identifier} (${result.detectionMethod ?? 'unknown'}): ${pubResult.accepted} accepted, ${pubResult.failed} failed${describeFailures(pubResult)}`)

        indexedServices.set(identifier, service)
        indexerEventIds.set(identifier, event.id)
        store.recordSuccess(identifier)
      }
    } finally {
      await session.close()
    }

    store.save()
  }, config.probeIntervalMs)

  // --- Channel 2: GitHub + npm + registry scanning (periodic refresh) ---
  const stopScan = scheduleTask('github-npm-scan', async () => {
    console.log('[github-npm-scan] scanning...')
    const githubUrls = await runGitHubScan(config.githubToken)
    const npmUrls = await runNpmScan()

    for (const url of [...githubUrls, ...npmUrls]) {
      probeList.add(url)
    }

    console.log(`[github-npm-scan] probe list now has ${probeList.size} URLs`)

    console.log('[registry-scan] scanning...')
    try {
      const registryUrls = await runRegistryScan()
      for (const url of registryUrls) probeList.add(url)
      console.log(`[registry-scan] probe list now has ${probeList.size} URLs`)
    } catch (err) {
      console.error('[registry-scan] failed:', err)
    }
  }, config.scanIntervalMs)

  // --- Channel 3: Nostr aggregation ---
  const stopAggregator = scheduleTask('nostr-aggregator', async () => {
    console.log(`[nostr-aggregator] subscribing to ${config.subscribeRelays.length} relays...`)
    const events = await aggregateFromRelays(config.subscribeRelays)
    console.log(`[nostr-aggregator] received ${events.length} events`)
    // Preserve the operator's signature. Never convert a storage listing to a crawl event.
    for (const event of events) {
      const service = parseServiceEvent(event)
      if (service?.storage) storageServices.set(`${event.pubkey}:${service.identifier}`,service)
    }

    // Check for indexer events superseded by operator self-announcements
    const superseded = findSupersededIndexerEvents(events, indexerPubkey)
    const session = new RelaySession(config.publishRelays, PUBLISH_GAP_MS)
    try {
      for (const sup of superseded) {
        const delResult = await deleteEvent(config.secretKey, sup.id, session)
        console.log(`[nostr-aggregator] deleted superseded indexer event ${sup.id}: ${delResult.accepted} accepted, ${delResult.failed} failed${describeFailures(delResult)}`)
      }
    } finally {
      await session.close()
    }
  }, config.probeIntervalMs)

  // --- Channel 4: Community suggestions (kind 1402) ---
  // Subscribe persistently to kind 1402 events
  const communityCleanup: (() => void)[] = []
  for (const url of config.subscribeRelays.slice(0, 5)) {
    try {
      const relay = await Relay.connect(url)
      const sub = relay.subscribe(
        [{ kinds: [KIND_COMMUNITY_SUGGESTION] }],
        {
          onevent: async (event: NostrEvent) => {
            if (!verifyEvent(event)) return
            const suggestion = parseSuggestionEvent(event)
            if (!suggestion) return
            console.log(`[community] suggestion received: ${suggestion.url}`)
            probeList.add(suggestion.url)
          },
        },
      )
      communityCleanup.push(() => { sub.close(); relay.close() })
    } catch (err) {
      console.error(`[community] failed to connect to ${url}:`, err)
    }
  }

  // --- Channel 5: Health checks + lifecycle ---
  const stopHealth = scheduleTask('health-checker', async () => {
    // Direct HTTPS inspection is a separate operator opt-in. Onion services never use direct DNS/HTTP.
    if (process.env.INDEXER_STORAGE_HEALTH === 'true')
      await runHealthChecks([...storageServices.values()],store,config.userAgent)
    const services = [...indexedServices.values()]
    if (services.length === 0) return

    console.log(`[health-checker] checking ${services.length} services...`)
    await runHealthChecks(services, store, config.userAgent)

    // Apply lifecycle transitions
    const session = new RelaySession(config.publishRelays, PUBLISH_GAP_MS)
    try {
      for (const [id, service] of indexedServices) {
        const entry = store.get(id)
        if (!entry) continue

        const newStatus = determineStatus(entry)
        if (newStatus !== service.status) {
          console.log(`[health-checker] ${id}: ${service.status} → ${newStatus}`)
          service.status = newStatus
          // Republish with updated status
          const event = buildServiceEvent(config.secretKey, service)
          const pubResult = await session.publish(event)
          console.log(`[health-checker] republished ${id}: ${pubResult.accepted} accepted, ${pubResult.failed} failed${describeFailures(pubResult)}`)
          indexerEventIds.set(id, event.id)
        }

        if (shouldDelist(entry)) {
          console.log(`[health-checker] delisting ${id} (unreachable for 30+ days)`)
          const eventId = indexerEventIds.get(id)
          if (eventId) {
            const delResult = await deleteEvent(config.secretKey, eventId, session)
            console.log(`[health-checker] deleted ${id}: ${delResult.accepted} accepted, ${delResult.failed} failed${describeFailures(delResult)}`)
          }
          indexedServices.delete(id)
          indexerEventIds.delete(id)
          store.remove(id)
        }
      }
    } finally {
      await session.close()
    }

    store.save()
  }, config.healthCheckIntervalMs)

  // Handle shutdown
  const shutdown = () => {
    console.log('402-indexer shutting down...')
    stopProbe()
    stopScan()
    stopAggregator()
    stopHealth()
    for (const cleanup of communityCleanup) cleanup()
    store.save()
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

// Only run main when executed directly (not imported in tests)
const isDirectRun = process.argv[1]?.endsWith('orchestrator.js')
if (isDirectRun) {
  main().catch(err => {
    console.error('Fatal error:', err)
    process.exit(1)
  })
}
