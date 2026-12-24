import type { Client } from 'discord.js';
import type { FastifyInstance } from 'fastify';

export function registerHealthRoutes(server: FastifyInstance, discordClient: Client): void {
  // Health check endpoint
  server.get('/health', async () => {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      discord: discordClient.isReady() ? 'connected' : 'disconnected',
    };
  });
}
