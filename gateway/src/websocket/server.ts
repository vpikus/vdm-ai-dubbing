import { Server as SocketIOServer, Socket } from 'socket.io';
import { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { subscribeToAllEvents } from '../queue/client.js';
import { updateJobStatus, updateJobResumeAt, logJobEvent, updateMedia } from '../db/jobs.js';
import { config } from '../config.js';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  EventMessage,
  ProgressPayload,
  StateChangePayload,
  LogPayload,
  ErrorPayload,
  JobStatus,
} from '../../types/index.js';

let io: SocketIOServer<ClientToServerEvents, ServerToClientEvents> | null = null;

// Track which sockets are subscribed to which jobs
const socketJobSubscriptions = new Map<string, Set<string>>();
const jobSocketSubscriptions = new Map<string, Set<string>>();
// Track authenticated sockets
const authenticatedSockets = new Set<string>();

export function initializeWebSocket(httpServer: HttpServer): SocketIOServer {
  io = new SocketIOServer<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    path: '/socket.io',
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
    pingTimeout: 60000,
    pingInterval: 25000,
  });

  io.on('connection', (socket: Socket<ClientToServerEvents, ServerToClientEvents>) => {
    console.log(`Client connected: ${socket.id}`);

    // Initialize subscription tracking
    socketJobSubscriptions.set(socket.id, new Set());

    // Handle subscribe to job updates (requires authentication)
    socket.on('subscribe', (jobIds: string[]) => {
      // Require authentication before allowing subscriptions
      if (!authenticatedSockets.has(socket.id)) {
        socket.emit('error', {
          jobId: '',
          type: 'error',
          timestamp: new Date().toISOString(),
          payload: { code: 'AUTH_REQUIRED', message: 'Authentication required', retryable: false },
        });
        return;
      }

      const socketJobs = socketJobSubscriptions.get(socket.id);
      if (!socketJobs) return;

      for (const jobId of jobIds) {
        socketJobs.add(jobId);

        if (!jobSocketSubscriptions.has(jobId)) {
          jobSocketSubscriptions.set(jobId, new Set());
        }
        jobSocketSubscriptions.get(jobId)!.add(socket.id);

        // Join a room for this job
        socket.join(`job:${jobId}`);
      }

      console.log(`Socket ${socket.id} subscribed to jobs:`, jobIds);
    });

    // Handle unsubscribe from job updates
    socket.on('unsubscribe', (jobIds: string[]) => {
      const socketJobs = socketJobSubscriptions.get(socket.id);
      if (!socketJobs) return;

      for (const jobId of jobIds) {
        socketJobs.delete(jobId);

        const jobSockets = jobSocketSubscriptions.get(jobId);
        if (jobSockets) {
          jobSockets.delete(socket.id);
          if (jobSockets.size === 0) {
            jobSocketSubscriptions.delete(jobId);
          }
        }

        socket.leave(`job:${jobId}`);
      }

      console.log(`Socket ${socket.id} unsubscribed from jobs:`, jobIds);
    });

    // Handle authentication
    socket.on('authenticate', (token: string) => {
      try {
        const payload = jwt.verify(token, config.jwtSecret);
        // Validate JWT payload has required fields
        if (typeof payload !== 'object' || payload === null || !('sub' in payload)) {
          throw new Error('Invalid token payload');
        }
        authenticatedSockets.add(socket.id);
        socket.emit('authenticated', { success: true });
        console.log(`Socket ${socket.id} authenticated`);
      } catch {
        socket.emit('authenticated', { success: false });
        console.log(`Socket ${socket.id} authentication failed`);
      }
    });

    // Handle disconnection
    socket.on('disconnect', () => {
      console.log(`Client disconnected: ${socket.id}`);

      // Clean up subscriptions and authentication
      const socketJobs = socketJobSubscriptions.get(socket.id);
      if (socketJobs) {
        for (const jobId of socketJobs) {
          const jobSockets = jobSocketSubscriptions.get(jobId);
          if (jobSockets) {
            jobSockets.delete(socket.id);
            if (jobSockets.size === 0) {
              jobSocketSubscriptions.delete(jobId);
            }
          }
        }
        socketJobSubscriptions.delete(socket.id);
      }
      authenticatedSockets.delete(socket.id);
    });
  });

  return io;
}

// Subscribe to Redis events - can be called before WebSocket initialization
// Database updates will still happen, WebSocket emissions will be queued until io is available
export function subscribeToRedisEvents(): void {
  subscribeToAllEvents(handleRedisEvent);
}

function handleRedisEvent(message: EventMessage): void {
  const { jobId, type, payload } = message;

  // Process different event types
  // Database updates happen regardless of WebSocket availability
  // WebSocket emissions only happen when io is available
  switch (type) {
    case 'progress':
      if (io) {
        io.to(`job:${jobId}`).emit('progress', message as EventMessage<ProgressPayload>);
      }
      break;

    case 'state_change': {
      const statePayload = payload as StateChangePayload;

      // Update database (always)
      if (statePayload.to === 'DELAYED') {
        // Virtual status: don't write DELAYED to DB (would fail CHECK constraint).
        // Instead set resume_at column; the mapper derives DELAYED from QUEUED + resume_at.
        const resumeAt = (statePayload as StateChangePayload & { resumeAt?: string }).resumeAt;
        if (resumeAt) {
          updateJobResumeAt(jobId, resumeAt);
        }
      } else {
        if (statePayload.from === 'DELAYED') {
          // Clear resume_at when leaving DELAYED state
          updateJobResumeAt(jobId, null);
        }
        updateJobStatus(jobId, statePayload.to as JobStatus);
      }
      logJobEvent(jobId, 'state_change', statePayload as unknown as Record<string, unknown>);

      // Forward to WebSocket clients (only if io available)
      if (io) {
        io.to(`job:${jobId}`).emit('state_change', message as EventMessage<StateChangePayload>);
        // Also broadcast to all clients for queue updates
        io.emit('state_change', message as EventMessage<StateChangePayload>);
      }
      break;
    }

    case 'log':
      // Update database (always)
      logJobEvent(jobId, 'log', payload as unknown as Record<string, unknown>);

      // Forward to WebSocket clients (only if io available)
      if (io) {
        io.to(`job:${jobId}`).emit('log', message as EventMessage<LogPayload>);
      }
      break;

    case 'error': {
      const errorPayload = payload as ErrorPayload;

      // Update database (always)
      logJobEvent(jobId, 'error', errorPayload as unknown as Record<string, unknown>);
      if (!errorPayload.retryable) {
        updateJobStatus(jobId, 'FAILED', errorPayload.message);
      }

      // Forward to WebSocket clients (only if io available)
      if (io) {
        io.to(`job:${jobId}`).emit('error', message as EventMessage<ErrorPayload>);
      }
      break;
    }

    case 'metadata': {
      // Update media table with metadata from downloader (always)
      const metadataPayload = payload as Record<string, unknown>;
      updateMedia(jobId, {
        sourceId: metadataPayload.sourceId as string | undefined,
        sourceTitle: metadataPayload.sourceTitle as string | undefined,
        sourceUploader: metadataPayload.sourceUploader as string | undefined,
        sourceUploadDate: metadataPayload.sourceUploadDate as string | undefined,
        sourceDescription: metadataPayload.sourceDescription as string | undefined,
        sourceThumbnailUrl: metadataPayload.sourceThumbnailUrl as string | undefined,
        durationSec: metadataPayload.durationSec as number | undefined,
        width: metadataPayload.width as number | undefined,
        height: metadataPayload.height as number | undefined,
        fps: metadataPayload.fps as number | undefined,
        videoCodec: metadataPayload.videoCodec as string | undefined,
        audioCodec: metadataPayload.audioCodec as string | undefined,
        fileSizeBytes: metadataPayload.fileSizeBytes as number | undefined,
        videoPath: metadataPayload.filePath as string | undefined,
      });
      break;
    }
  }
}

// =============================================================================
// BROADCAST HELPERS
// =============================================================================

export function broadcastJobAdded(jobId: string, url: string, status: JobStatus): void {
  if (!io) return;
  io.emit('job_added', { jobId, url, status });
}

export function broadcastJobRemoved(jobId: string): void {
  if (!io) return;
  io.emit('job_removed', { jobId });
}

export function broadcastNotification(
  type: 'info' | 'success' | 'warning' | 'error',
  title: string,
  message: string,
  jobId?: string
): void {
  if (!io) return;

  if (jobId) {
    io.to(`job:${jobId}`).emit('notification', { type, title, message, jobId });
  } else {
    io.emit('notification', { type, title, message });
  }
}

export function getSocketIO(): SocketIOServer | null {
  return io;
}

export function closeWebSocket(): void {
  if (io) {
    io.close();
    io = null;
  }
}
