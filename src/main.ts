import { pathToFileURL } from 'node:url';
import { createApifySanctionsCache } from './adapters/apify-sanctions-cache.js';
import { runActorBatch, type KybBillingEvent } from './adapters/apify-actor.js';
import { KybHttpClient } from './adapters/kyb-http-client.js';
import { createConfiguredMcpServer, createKybMcpHttpServer } from './adapters/mcp-server.js';
import { SanctionsHttpProvider } from './adapters/sanctions-http-provider.js';
import { runDualModeActor } from './shared/actor-runner.js';
import { createApifyBillingMeter } from './shared/billing-meter.js';

export async function main(): Promise<void> {
  const source = new KybHttpClient();
  const billing = createApifyBillingMeter<KybBillingEvent>();
  // Lists are downloaded lazily (only when screening is requested). The key-value store cache
  // is used on the Apify platform (batch and Standby); local stdio runs download each time.
  const sanctions = new SanctionsHttpProvider({ cache: createApifySanctionsCache() });
  const stdioSanctions = new SanctionsHttpProvider();

  await runDualModeActor({
    runBatch: () => runActorBatch(source, billing, sanctions),
    createMcpServer: () => createKybMcpHttpServer({ source, billing, sanctions }),
    createStdioMcpServer: () =>
      createConfiguredMcpServer({ source, billing, sanctions: stdioSanctions }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
