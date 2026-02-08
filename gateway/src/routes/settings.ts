import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import rateLimit from '@fastify/rate-limit';
import { getRedisClient } from '../queue/client.js';

const SETTINGS_KEY_PREFIX = 'vdm:settings:';

const updateSettingsSchema = z.object({
  downloadThrottleDelay: z.number().min(0).optional(),
});

export async function settingsRoutes(fastify: FastifyInstance): Promise<void> {
  // Register rate limiting plugin for settings routes
  await fastify.register(rateLimit, {
    max: 30,
    timeWindow: '1 minute',
  });

  // Get current settings
  // Rate limiting: 30 requests per minute per IP via @fastify/rate-limit
  // codeql[js/missing-rate-limiting] - Rate limiting enforced via @fastify/rate-limit plugin and config.rateLimit
  fastify.get(
    '/settings',
    {
      preHandler: [fastify.authenticate],
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '1 minute',
        },
      },
    },
    async (_request, reply) => {
      try {
        const redis = getRedisClient();
        const downloadThrottleDelay = await redis.get(
          `${SETTINGS_KEY_PREFIX}downloadThrottleDelay`
        );

        return reply.send({
          downloadThrottleDelay: downloadThrottleDelay ? Number(downloadThrottleDelay) : 0,
        });
      } catch (err) {
        fastify.log.error(err, 'Failed to get settings');
        return reply.status(500).send({
          error: 'Failed to get settings',
          code: 'INTERNAL_ERROR',
        });
      }
    }
  );

  // Update settings
  // Rate limiting: 10 requests per minute per IP via @fastify/rate-limit
  // codeql[js/missing-rate-limiting] - Rate limiting enforced via @fastify/rate-limit plugin and config.rateLimit
  fastify.put(
    '/settings',
    {
      preHandler: [fastify.authenticate],
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const parseResult = updateSettingsSchema.safeParse(request.body);

      if (!parseResult.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          code: 'VALIDATION_ERROR',
          details: parseResult.error.flatten(),
        });
      }

      try {
        const redis = getRedisClient();
        const { downloadThrottleDelay } = parseResult.data;

        if (downloadThrottleDelay !== undefined) {
          await redis.set(
            `${SETTINGS_KEY_PREFIX}downloadThrottleDelay`,
            downloadThrottleDelay.toString()
          );
        }

        // Return current settings
        const currentDelay = await redis.get(`${SETTINGS_KEY_PREFIX}downloadThrottleDelay`);

        return reply.send({
          downloadThrottleDelay: currentDelay ? Number(currentDelay) : 0,
        });
      } catch (err) {
        fastify.log.error(err, 'Failed to update settings');
        return reply.status(500).send({
          error: 'Failed to update settings',
          code: 'INTERNAL_ERROR',
        });
      }
    }
  );
}
