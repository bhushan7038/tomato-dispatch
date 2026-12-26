import { DurableObject } from "cloudflare:workers";
import type { Env, TrackingEvent } from "../types";

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  heartbeatTimer: ReturnType<typeof setInterval>;
  closed: boolean;
}

/**
 * Per-order realtime tracking room supporting BOTH SSE (`GET /api/orders/:id/track`)
 * and hibernatable WebSockets (`GET /api/orders/:id/ws`).
 */
export class OrderRoomDO extends DurableObject<Env> {
  private sseClients = new Set<SseClient>();
  private lastSnapshot: TrackingEvent | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async publish(event: TrackingEvent): Promise<void> {
    if (event.type === "snapshot" || event.type === "status" || event.type === "location") {
      // Maintain latest merged snapshot in memory for fast reconnects
      if (event.type === "snapshot") {
        this.lastSnapshot = event;
      } else if (this.lastSnapshot) {
        this.lastSnapshot = {
          ...this.lastSnapshot,
          timestamp: event.timestamp,
          data: {
            ...this.lastSnapshot.data,
            ...(event.type === "status"
              ? {
                  status: event.data.status,
                  dispatch_status: event.data.dispatch_status,
                  assigned_rider_id: event.data.assigned_rider_id,
                  rider_id: event.data.assigned_rider_id,
                  eta_seconds: event.data.eta_seconds
                }
              : {}),
            ...(event.type === "location"
              ? {
                  rider_location: event.data.rider_location,
                  eta_seconds: event.data.eta_seconds
                }
              : {})
          }
        };
      }
    }

    const json = JSON.stringify(event);

    // 1. Broadcast to all hibernatable WebSockets
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(json);
      } catch {
        try {
          ws.close(1011, "Send failed");
        } catch {
          // ignore
        }
      }
    }

    // 2. Broadcast to all connected SSE streams
    const ssePayload = `event: ${event.type}\ndata: ${json}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      if (client.closed) {
        this.cleanupSseClient(client);
        continue;
      }
      try {
        client.controller.enqueue(client.encoder.encode(ssePayload));
      } catch {
        this.cleanupSseClient(client);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const orderId = url.searchParams.get("order_id") ?? "unknown";
    const mode = url.searchParams.get("mode") ?? "sse";

    // Optional initial snapshot passed via header from Worker router
    const snapshotHeader = request.headers.get("X-Initial-Snapshot");
    let initialSnapshot: TrackingEvent | null = this.lastSnapshot;
    if (snapshotHeader) {
      try {
        initialSnapshot = JSON.parse(snapshotHeader) as TrackingEvent;
        this.lastSnapshot = initialSnapshot;
      } catch {
        // ignore malformed header
      }
    }

    if (mode === "ws" || request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [`order:${orderId}`]);
      if (initialSnapshot) {
        try {
          server.send(JSON.stringify(initialSnapshot));
        } catch {
          // ignore
        }
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // SSE stream mode
    const encoder = new TextEncoder();
    let activeClient: SseClient | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const heartbeatTimer = setInterval(() => {
          if (!activeClient || activeClient.closed) return;
          try {
            const hb: TrackingEvent = {
              type: "heartbeat",
              order_id: orderId,
              timestamp: Date.now(),
              data: { ok: true }
            };
            controller.enqueue(
              encoder.encode(`event: heartbeat\ndata: ${JSON.stringify(hb)}\n\n`)
            );
          } catch {
            if (activeClient) this.cleanupSseClient(activeClient);
          }
        }, 15_000);

        activeClient = { controller, encoder, heartbeatTimer, closed: false };
        this.sseClients.add(activeClient);

        // Immediately send connected comment + initial snapshot
        controller.enqueue(encoder.encode(`retry: 3000\n\n`));
        if (initialSnapshot) {
          controller.enqueue(
            encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`
            )
          );
        } else {
          controller.enqueue(
            encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify({
                type: "snapshot",
                order_id: orderId,
                timestamp: Date.now(),
                data: { order_id: orderId, status: "WAITING_SNAPSHOT" }
              })}\n\n`
            )
          );
        }
      },
      cancel: () => {
        if (activeClient) {
          this.cleanupSseClient(activeClient);
        }
      }
    });

    request.signal.addEventListener("abort", () => {
      if (activeClient) {
        this.cleanupSseClient(activeClient);
      }
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*"
      }
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string" && message.trim().toLowerCase() === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
      } catch {
        // ignore
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
  }

  private cleanupSseClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeatTimer);
    this.sseClients.delete(client);
    try {
      client.controller.close();
    } catch {
      // ignore
    }
  }
}
