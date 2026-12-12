import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createStudioServer } from './server.js';

try {
  const server = await createStudioServer();
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error('AI Image Studio could not start:', error);
  process.exitCode = 1;
}
