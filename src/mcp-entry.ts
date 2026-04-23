import dotenv from 'dotenv';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { RageMCPServer } from "./bridge/rageMcp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

// Keep the MCP process alive for stdio clients
setInterval(() => undefined, 60_000);
process.stdin.resume();

const server = new RageMCPServer();
server.run().catch((error) => {
  console.error("Fatal error running MCP server:", error);
  process.exit(1);
});
