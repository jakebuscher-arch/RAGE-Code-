import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');

// Load the repo-root .env no matter whether we are running from VS Code or the MCP server.
dotenv.config({ path: envPath, quiet: true });
