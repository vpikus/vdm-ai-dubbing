/**
 * WebSocket Client for Real-time Updates
 */

import { io, Socket } from 'socket.io-client';
import type { ProgressPayload, JobStatus } from '../types';
import { useAuthStore } from '../store/authStore';

export interface ProgressEvent {
  jobId: string;
  progress: ProgressPayload;
}

export interface StateEvent {
  jobId: string;
  status: JobStatus;
  error?: string;
  resumeAt?: string;
}

export interface LogEvent {
  jobId: string;
  level: string;
  message: string;
  timestamp: string;
}

export interface ErrorEvent {
  jobId: string;
  error: string;
  code?: string;
}

type EventHandler<T> = (data: T) => void;

class SocketClient {
  private socket: Socket | null = null;
  private subscribedJobs: Set<string> = new Set();
  // Reference counting for subscriptions - track how many components subscribed to each job
  private subscriptionCounts: Map<string, number> = new Map();
  private authenticated: boolean = false;
  private pendingSubscriptions: string[] = [];
  private handlers: {
    progress: EventHandler<ProgressEvent>[];
    state: EventHandler<StateEvent>[];
    log: EventHandler<LogEvent>[];
    error: EventHandler<ErrorEvent>[];
  } = {
    progress: [],
    state: [],
    log: [],
    error: [],
  };

  connect(): void {
    // Prevent creating multiple sockets - check if socket exists, not just if connected
    if (this.socket) {
      if (this.socket.connected) {
        console.log('WebSocket already connected');
      } else {
        console.log('WebSocket connection in progress');
      }
      return;
    }

    // Get token directly from authStore state
    const token = useAuthStore.getState().token;
    console.log('WebSocket connecting with token:', token ? 'present' : 'missing');

    this.socket = io('/', {
      path: '/socket.io',
      auth: { token },
      transports: ['websocket', 'polling'],
    });

    this.socket.on('connect', () => {
      console.log('WebSocket connected, socket ID:', this.socket?.id);
      this.authenticated = false;

      // Authenticate with JWT token
      if (token) {
        console.log('Sending authentication...');
        this.socket?.emit('authenticate', token);
      } else {
        console.warn('No token available for WebSocket authentication');
      }
    });

    this.socket.on('authenticated', (data: { success: boolean }) => {
      if (data.success) {
        console.log('WebSocket authenticated');
        this.authenticated = true;

        // Re-subscribe to jobs after authentication
        if (this.subscribedJobs.size > 0) {
          console.log('Re-subscribing to existing jobs:', Array.from(this.subscribedJobs));
          this.socket?.emit('subscribe', Array.from(this.subscribedJobs));
        }

        // Process any pending subscriptions
        if (this.pendingSubscriptions.length > 0) {
          console.log('Processing pending subscriptions:', this.pendingSubscriptions);
          this.socket?.emit('subscribe', this.pendingSubscriptions);
          this.pendingSubscriptions = [];
        }
      } else {
        console.error('WebSocket authentication failed');
        useAuthStore.getState().logout();
      }
    });

    this.socket.on('disconnect', () => {
      console.log('WebSocket disconnected');
    });

    this.socket.on('connect_error', (error) => {
      console.error('WebSocket connection error:', error.message);
      // Handle authentication errors
      if (
        error.message?.includes('401') ||
        error.message?.includes('unauthorized') ||
        error.message?.includes('Unauthorized')
      ) {
        useAuthStore.getState().logout();
      }
    });

    this.socket.on('progress', (data: { jobId: string; payload: ProgressPayload }) => {
      this.handlers.progress.forEach((handler) =>
        handler({
          jobId: data.jobId,
          progress: data.payload,
        })
      );
    });

    this.socket.on(
      'state_change',
      (data: {
        jobId: string;
        payload: { from: string; to: JobStatus; error?: string; resumeAt?: string };
      }) => {
        this.handlers.state.forEach((handler) =>
          handler({
            jobId: data.jobId,
            status: data.payload.to,
            error: data.payload.error,
            resumeAt: data.payload.resumeAt,
          })
        );
      }
    );

    this.socket.on('log', (data: LogEvent) => {
      this.handlers.log.forEach((handler) => handler(data));
    });

    this.socket.on('error', (data: ErrorEvent) => {
      this.handlers.error.forEach((handler) => handler(data));
    });
  }

  disconnect(): void {
    this.socket?.disconnect();
    this.socket = null;
    this.subscribedJobs.clear();
    this.subscriptionCounts.clear();
    this.authenticated = false;
    this.pendingSubscriptions = [];
  }

  subscribe(jobId: string): void {
    // Increment reference count
    const currentCount = this.subscriptionCounts.get(jobId) || 0;
    this.subscriptionCounts.set(jobId, currentCount + 1);

    // Only actually subscribe to server if this is the first subscription
    if (!this.subscribedJobs.has(jobId)) {
      this.subscribedJobs.add(jobId);

      // Queue subscription if not authenticated yet
      if (!this.authenticated) {
        console.log(`Queueing subscription for job ${jobId} (not authenticated yet)`);
        this.pendingSubscriptions.push(jobId);
      } else {
        console.log(`Subscribing to job ${jobId}`);
        this.socket?.emit('subscribe', [jobId]);
      }
    }
  }

  unsubscribe(jobId: string): void {
    // Decrement reference count
    const currentCount = this.subscriptionCounts.get(jobId) || 0;
    if (currentCount <= 1) {
      // Last subscriber - actually unsubscribe from server
      this.subscriptionCounts.delete(jobId);
      if (this.subscribedJobs.has(jobId)) {
        this.subscribedJobs.delete(jobId);
        this.socket?.emit('unsubscribe', [jobId]);
      }
      // Also remove from pending subscriptions to prevent resubscription after auth
      const pendingIndex = this.pendingSubscriptions.indexOf(jobId);
      if (pendingIndex !== -1) {
        this.pendingSubscriptions.splice(pendingIndex, 1);
      }
    } else {
      // Still have other subscribers - just decrement count
      this.subscriptionCounts.set(jobId, currentCount - 1);
    }
  }

  onProgress(handler: EventHandler<ProgressEvent>): () => void {
    this.handlers.progress.push(handler);
    return () => {
      this.handlers.progress = this.handlers.progress.filter((h) => h !== handler);
    };
  }

  onState(handler: EventHandler<StateEvent>): () => void {
    this.handlers.state.push(handler);
    return () => {
      this.handlers.state = this.handlers.state.filter((h) => h !== handler);
    };
  }

  onLog(handler: EventHandler<LogEvent>): () => void {
    this.handlers.log.push(handler);
    return () => {
      this.handlers.log = this.handlers.log.filter((h) => h !== handler);
    };
  }

  onError(handler: EventHandler<ErrorEvent>): () => void {
    this.handlers.error.push(handler);
    return () => {
      this.handlers.error = this.handlers.error.filter((h) => h !== handler);
    };
  }
}

export const socketClient = new SocketClient();
