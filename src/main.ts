import { mkdir } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { loadLocalAuth } from './auth.js';
import { TranslationCache } from './cache.js';
import { CodexAppServerClient } from './app-server-client.js';
import { SafeImageInputResolver } from './image-input.js';
import { TranslationService } from './translation-service.js';
import { GenerationService } from './generation-service.js';
import { createHttpServer, shutdownServer } from './http-server.js';
import { redactSensitiveText } from './sanitize.js';

let loadedToken: string | null = null;

async function main(): Promise<void> {
  const config = loadConfig();
  await mkdir(config.runtimeDirectory, { recursive: true });

  const localAuth = await loadLocalAuth(config.tokenFile, config.noAuth);
  loadedToken = localAuth.token;
  const cache = new TranslationCache(
    config.cacheFile,
    config.cacheMaxEntries,
    config.cachePersistent,
  );
  await cache.initialize();

  const client = new CodexAppServerClient(config);
  const imageResolver = new SafeImageInputResolver({
    timeoutMs: Math.min(config.requestTimeoutMs, 15_000),
  });
  const translations = new TranslationService(config, client, cache);
  const generations = new GenerationService(config, client, imageResolver);
  const server = createHttpServer(config, localAuth.token, client, translations, generations);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const displayHost = config.host.includes(':') ? '[' + config.host + ']' : config.host;
  console.log('Codex Bridge listening on http://' + displayHost + ':' + config.port);
  if (localAuth.token === null) {
    console.log('Local bearer token check is disabled.');
  } else {
    console.log('Local bearer token file: ' + localAuth.tokenFile);
  }
  console.log('Translation cache entries: ' + cache.size);
  if (localAuth.created) {
    console.log('A new local bearer token was created for OpenAI-compatible clients.');
  }

  let shuttingDown: Promise<void> | null = null;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return shuttingDown;
    }
    console.log('Stopping after ' + signal);
    shuttingDown = shutdownServer(server, () => client.stop());
    return shuttingDown;
  };

  void client
    .getStatus()
    .then((status) => {
      if (shuttingDown) {
        return;
      }
      if (status.ready) {
        console.log(
          'Codex ready (auth=' +
            (status.authMode ?? 'none') +
            ', plan=' +
            (status.planType ?? 'unknown') +
            ')',
        );
      } else {
        console.error(
          'Codex unavailable: ' +
            redactSensitiveText(status.error ?? 'unknown error', loadedToken ? [loadedToken] : []),
        );
      }
    })
    .catch((error) => {
      if (shuttingDown) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      console.error(
        'Codex unavailable: ' + redactSensitiveText(msg, loadedToken ? [loadedToken] : []),
      );
    });

  process.once('SIGINT', () => {
    void shutdown('SIGINT')
      .catch((error) => {
        const msg = error instanceof Error ? error.stack ?? error.message : String(error);
        console.error(
          redactSensitiveText(msg, loadedToken ? [loadedToken] : [], {
            preserveNewlines: true,
          }),
        );
        process.exitCode = 1;
      })
      .finally(() => process.exit(process.exitCode ?? 0));
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM')
      .catch((error) => {
        const msg = error instanceof Error ? error.stack ?? error.message : String(error);
        console.error(
          redactSensitiveText(msg, loadedToken ? [loadedToken] : [], {
            preserveNewlines: true,
          }),
        );
        process.exitCode = 1;
      })
      .finally(() => process.exit(process.exitCode ?? 0));
  });
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(
    redactSensitiveText(message, loadedToken ? [loadedToken] : [], {
      preserveNewlines: true,
    }),
  );
  process.exitCode = 1;
});
