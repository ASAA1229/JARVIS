import { loadLocalEnvironmentFile } from '../config/runtimeConfig.js';

async function main(): Promise<void> {
  loadLocalEnvironmentFile();
  const { StandaloneStudioServer } = await import('./standaloneServer.js');
  const studio = new StandaloneStudioServer();
  await studio.start();

  const stop = () => {
    void studio.stop().then(() => process.exit(0)).catch((error: unknown) => {
      console.error('JARVIS Studio shutdown failed:', error instanceof Error ? error.message : 'unknown error');
      process.exit(1);
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error('JARVIS Studio could not start:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
