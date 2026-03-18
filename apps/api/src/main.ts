import { createApp } from "./app.js";
import { createLogger, loadApiConfig } from "@revio/shared";

const config = loadApiConfig(process.env);
const logger = createLogger({ service: "api", host: config.host, port: config.port });
const app = createApp(config);

try {
  await app.listen({
    host: config.host,
    port: config.port
  });
  logger.info("api started");
} catch (error) {
  logger.error("api failed to start", {
    error: error instanceof Error ? error.message : String(error)
  });
  process.exitCode = 1;
}
