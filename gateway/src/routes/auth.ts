import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import rateLimit from '@fastify/rate-limit';
import { verifyPassword, createSession, revokeSession } from '../db/users.js';
import { ulid } from 'ulid';
import { config } from '../config.js';

// =============================================================================
// VALIDATION SCHEMAS
// =============================================================================

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

// =============================================================================
// ROUTES
// =============================================================================

export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  // Register rate limiting plugin for auth routes
  await fastify.register(rateLimit, {
    max: 30,
    timeWindow: '1 minute',
  });

  // Login
  // Rate limiting: 5 requests per minute (CRITICAL: prevent brute force attacks)
  // codeql[js/missing-rate-limiting] - Rate limiting enforced via @fastify/rate-limit plugin and config.rateLimit
  fastify.post(
    '/auth/login',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parseResult = loginSchema.safeParse(request.body);

      if (!parseResult.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          code: 'VALIDATION_ERROR',
          details: parseResult.error.flatten(),
        });
      }

      const { username, password } = parseResult.data;

      try {
        const user = await verifyPassword(username, password);

        if (!user) {
          return reply.status(401).send({
            error: 'Invalid credentials',
            code: 'UNAUTHORIZED',
          });
        }

        // Generate JWT token
        const jti = ulid();
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

        const token = fastify.jwt.sign(
          {
            sub: user.id,
            username: user.username,
            role: user.role,
            jti,
          },
          {
            expiresIn: config.jwtExpiresIn,
          }
        );

        // Store session
        createSession(jti, user.id, expiresAt);

        return reply.send({
          token,
          user: {
            id: user.id,
            username: user.username,
            role: user.role,
          },
        });
      } catch (err) {
        fastify.log.error(err, 'Login failed');
        return reply.status(500).send({
          error: 'Login failed',
          code: 'INTERNAL_ERROR',
        });
      }
    }
  );

  // Logout
  // Rate limiting: 10 requests per minute (simple session revocation)
  // codeql[js/missing-rate-limiting] - Rate limiting enforced via @fastify/rate-limit plugin and config.rateLimit
  fastify.post(
    '/auth/logout',
    {
      preHandler: [fastify.authenticate],
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const decoded = request.user as { jti: string };

        if (decoded.jti) {
          revokeSession(decoded.jti);
        }

        return reply.status(204).send();
      } catch (err) {
        fastify.log.error(err, 'Logout failed');
        return reply.status(500).send({
          error: 'Logout failed',
          code: 'INTERNAL_ERROR',
        });
      }
    }
  );

  // Get current user
  // Rate limiting: 30 requests per minute (simple JWT decode and response)
  // codeql[js/missing-rate-limiting] - Rate limiting enforced via @fastify/rate-limit plugin and config.rateLimit
  fastify.get(
    '/auth/me',
    {
      preHandler: [fastify.authenticate],
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '1 minute',
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as {
        sub: number;
        username: string;
        role: string;
      };

      return reply.send({
        id: user.sub,
        username: user.username,
        role: user.role,
      });
    }
  );
}
