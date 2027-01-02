import { loadLocalEnvironmentFile, ownerEnrollmentStatusMessage, readRuntimeConfig } from './config/runtimeConfig.js';

/** One line for the startup log: which model chat uses, or that JARVIS runs in degraded mode. */
async function describeModelStatus(): Promise<string> {
  const { getAgentModelConfigStatus } = await import('./conversation/agentModelAdapter.js');
  const status = getAgentModelConfigStatus();
  if (status.status === 'ready') return `${status.provider} ${status.model} (${status.mode})`;
  if (status.reason === 'not_configured') return 'none configured (degraded mode: chat replies explain how to enable a model; device control, approvals and memory still work)';
  return `unavailable (${status.reason}); chat replies explain the cause`;
}

/** Message the desktop Companion's supervisor (scripts/core-supervisor.mjs) sends over IPC to stop the core. */
const SHUTDOWN_MESSAGE = 'jarvis:shutdown';

/**
 * Clean stop on Ctrl+C, SIGTERM, or a shutdown request from the process that started this one (the Companion).
 * When that parent goes away without asking (it crashed), the core stops too instead of staying behind as an orphan.
 * Each step is awaited in order; a hard timeout guarantees the process ends.
 */
function installShutdownHandlers(steps: Array<() => Promise<unknown> | unknown>): void {
  let stopping = false;
  const shutdown = (reason: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[JARVIS] Shutting down (${reason})`);
    setTimeout(() => process.exit(0), 10_000).unref();
    void (async () => {
      for (const step of steps) {
        try { await step(); } catch (error) { console.error('[JARVIS] Shutdown step failed:', error instanceof Error ? error.message : 'unknown error'); }
      }
    })().finally(() => process.exit(0));
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  if (typeof process.send === 'function') {
    process.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && (message as { type?: unknown }).type === SHUTDOWN_MESSAGE) shutdown('requested by the Companion');
    });
    process.once('disconnect', () => shutdown('the Companion that started JARVIS has exited'));
  }
}

async function main() {
  loadLocalEnvironmentFile();
  const config = readRuntimeConfig();
  const { settleRotation } = await import('./ops/rotationMarker.js');
  settleRotation(config.deviceStatePath, config.ownerControlToken);
  // Database persistence (PostgreSQL/MySQL + MongoDB, optional): rebuild any state file missing locally BEFORE the
  // server opens its stores. Local files stay the working copy and the fallback if a database is down.
  const { readPersistenceConfig } = await import('./persistence/config.js');
  const persistenceConfig = readPersistenceConfig();
  const persistenceLog = (message: string) => console.log(`[persistence] ${message}`);
  if ((persistenceConfig.postgresUrl || persistenceConfig.mysqlUrl || persistenceConfig.mongoUri) && config.ownerControlToken) {
    const { restoreMissingStateFiles } = await import('./persistence/mirror.js');
    await restoreMissingStateFiles({ config: persistenceConfig, ownerControlToken: config.ownerControlToken, statePath: config.deviceStatePath, auditPath: config.auditPath, log: persistenceLog });
  }
  const { JarvisServer } = await import('./server/server.js');
  const server = new JarvisServer(config.port, config.auditPath, config.deviceStatePath);

  if (config.ownerTokenStatus !== 'configured') {
    console.warn(`${ownerEnrollmentStatusMessage(config.ownerTokenStatus)} Run node scripts/configure-owner-token.mjs after copying .env.example to .env.`);
  }

  console.log('----------------------------------------------------');
  console.log('🤖 Starting JARVIS Secure Personal AI Assistant POC');
  console.log('----------------------------------------------------');
  console.log(`- Architecture: Modular Monolith`);
  console.log(`- Security: Default-Deny Policy Gateway & Tamper-Evident Audit`);
  console.log(`- Host: ${process.platform}/${process.arch}`);
  console.log(`- Companion Endpoint: http://127.0.0.1:${config.port}`);
  if (process.env.JARVIS_PUBLIC_URL) console.log(`- Public URL: ${process.env.JARVIS_PUBLIC_URL} (through the HTTPS proxy)`);
  console.log(`- Model: ${await describeModelStatus()}`);
  console.log('----------------------------------------------------');

  await server.start();
  console.log(`✅ JARVIS Core service is listening on http://127.0.0.1:${config.port}`);
  const stopSteps: Array<() => Promise<unknown> | unknown> = [() => server.stop()];
  installShutdownHandlers(stopSteps);

  // The password Studio is a separate loopback service for the laptop; a headless server (container) turns it off.
  if (process.env.JARVIS_STANDALONE_STUDIO !== 'false') {
    const { StandaloneStudioServer } = await import('./studio/standaloneServer.js');
    const studio = new StandaloneStudioServer();
    await studio.start();
    stopSteps.push(() => studio.stop());
  }

  if ((persistenceConfig.postgresUrl || persistenceConfig.mysqlUrl || persistenceConfig.mongoUri) && config.ownerControlToken) {
    const { PersistenceMirror } = await import('./persistence/mirror.js');
    const mirror = new PersistenceMirror({
      config: persistenceConfig, ownerControlToken: config.ownerControlToken, statePath: config.deviceStatePath, auditPath: config.auditPath,
      sources: server.getPersistenceSources(), log: persistenceLog,
    });
    await mirror.start();
    const status = mirror.getStatus();
    persistenceLog(`PostgreSQL ${status.postgres}, MySQL ${status.mysql}, MongoDB ${status.mongo} (local files remain the fallback)`);
    // The mirror flushes first, while the server is still up.
    stopSteps.unshift(() => mirror.stop());
  } else if (persistenceConfig.postgresUrl || persistenceConfig.mysqlUrl || persistenceConfig.mongoUri) {
    persistenceLog('Database persistence needs JARVIS_OWNER_CONTROL_TOKEN; it is disabled');
  }

  // Adaptive resource profiles (US-061): sample CPU/RAM/battery and let the
  // profile defer recurring background jobs when the laptop is constrained.
  const { resourceManager } = await import('./resources/resourceManager.js');
  resourceManager.start();
  server.getService().scheduler.setBackgroundGate(() => !resourceManager.limits().recurringJobsAllowed);

  // Optional personal AI gateway for websites (OpenAI-compatible /v1 on its own port).
  const gatewayPort = process.env.JARVIS_SITE_GATEWAY_PORT;
  if (gatewayPort) {
    const port = Number(gatewayPort);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || port === config.port) {
      throw new Error('JARVIS_SITE_GATEWAY_PORT must be a free TCP port different from PORT');
    }
    const [{ SiteAiGateway }, { SiteClientStore }, { getModelEndpoint }] = await Promise.all([
      import('./gateway/siteAiGateway.js'),
      import('./gateway/siteClientStore.js'),
      import('./conversation/agentModelAdapter.js'),
    ]);
    const { providerRouter } = await import('./ai/providerRouter.js');
    // Bind to loopback by default: a Cloudflare Tunnel connects locally, so the gateway
    // never needs to listen on the LAN. A non-loopback host requires an explicit opt-in.
    const requestedHost = process.env.JARVIS_SITE_GATEWAY_HOST || '127.0.0.1';
    const loopback = ['127.0.0.1', '::1', 'localhost'].includes(requestedHost);
    if (!loopback && process.env.JARVIS_SITE_GATEWAY_ALLOW_NON_LOOPBACK !== 'true') {
      throw new Error('JARVIS_SITE_GATEWAY_HOST must be a loopback address unless JARVIS_SITE_GATEWAY_ALLOW_NON_LOOPBACK=true');
    }
    const gateway = new SiteAiGateway({
      host: requestedHost,
      store: new SiteClientStore(process.env.JARVIS_SITE_CLIENTS_PATH || './data/site-clients.json'),
      audit: server.getService().audit,
      modelEndpoint: getModelEndpoint,
      concurrency: () => {
        const limits = resourceManager.limits();
        return { perClient: limits.gatewayMaxConcurrentPerClient, total: limits.gatewayMaxConcurrentTotal };
      },
      registerHeavyWork: (label, cancel) => resourceManager.registerHeavyWork('model_inference', label, cancel),
      reportOutcome: (endpoint, ok) => {
        const id = endpoint.id;
        if (id !== 'local' && id !== 'openai' && id !== 'anthropic') return;
        if (ok) providerRouter.reportSuccess(id);
        else providerRouter.reportFailure(id);
      },
    });
    await gateway.start(port);
    stopSteps.splice(1, 0, () => gateway.stop());
    server.setAiGatewayRunning(true);
    console.log(`✅ JARVIS site AI gateway is listening on http://${requestedHost}:${port}/v1 (site keys: npm run site-key -- list)`);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : 'Unknown startup error';
  console.error('Fatal initialization error:', message);
  process.exit(1);
});
