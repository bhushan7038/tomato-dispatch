export function buildOpenApiSpec(baseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Tomato Dispatch API",
      version: "1.0.0",
      description:
        "Real-time food delivery backend featuring strict order state machine, idempotent order creation, HMAC-signed payment webhooks, high-frequency spatial rider location ingestion, queue-driven atomic dispatch with 30s offer timeout, live SSE & WebSocket tracking with dynamic ETA, route batching (2 orders), surge-aware assignment, rate limiting, and grounded AI support."
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT"
        }
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                details: {},
                request_id: { type: "string" }
              },
              required: ["code", "message"]
            }
          }
        },
        LatLng: {
          type: "object",
          required: ["lat", "lng"],
          properties: {
            lat: { type: "number", minimum: -90, maximum: 90 },
            lng: { type: "number", minimum: -180, maximum: 180 }
          }
        },
        Order: {
          type: "object",
          required: ["id", "status", "total"],
          properties: {
            id: { type: "string" },
            customer_id: { type: "string" },
            restaurant_id: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  price: { type: "number" },
                  qty: { type: "integer" }
                }
              }
            },
            total: { type: "number" },
            status: {
              type: "string",
              enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]
            },
            payment_status: { type: "string", enum: ["PENDING", "PAID", "FAILED"] },
            paid: { type: "boolean" },
            dispatch_status: {
              type: "string",
              enum: ["NOT_READY", "QUEUED", "OFFERED", "WAITING_RIDER", "ASSIGNED", "EXHAUSTED", "CANCELLED"]
            },
            assigned_rider_id: { type: ["string", "null"] },
            rider_id: { type: ["string", "null"] },
            batch_order_id: { type: ["string", "null"] },
            surge_multiplier: { type: "number" },
            eta_seconds: { type: ["integer", "null"] },
            pickup: { $ref: "#/components/schemas/LatLng" },
            dropoff: { $ref: "#/components/schemas/LatLng" }
          }
        }
      }
    },
    paths: {
      "/health": {
        get: {
          tags: ["System"],
          summary: "Health check",
          responses: { "200": { description: "Service healthy" } }
        }
      },
      "/api/auth/register": {
        post: {
          tags: ["Auth"],
          summary: "Register a customer, restaurant, rider, or admin",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["role", "name", "email", "password"],
                  properties: {
                    role: { type: "string", enum: ["customer", "restaurant", "rider", "admin"] },
                    name: { type: "string" },
                    email: { type: "string", format: "email" },
                    password: { type: "string", minLength: 6 },
                    lat: { type: "number" },
                    lng: { type: "number" },
                    capacity: { type: "integer", minimum: 1, maximum: 5 }
                  }
                }
              }
            }
          },
          responses: {
            "201": { description: "Account created with JWT token" },
            "409": { description: "Email already exists" }
          }
        }
      },
      "/api/auth/login": {
        post: {
          tags: ["Auth"],
          summary: "Sign in and receive a JWT",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["email", "password"],
                  properties: {
                    email: { type: "string", format: "email" },
                    password: { type: "string" }
                  }
                }
              }
            }
          },
          responses: {
            "200": { description: "Authenticated" },
            "401": { description: "Invalid credentials" }
          }
        }
      },
      "/api/auth/me": {
        get: {
          tags: ["Auth"],
          security: [{ bearerAuth: [] }],
          summary: "Get current authenticated actor",
          responses: { "200": { description: "Current user" } }
        }
      },
      "/api/eval/actors": {
        post: {
          tags: ["Eval"],
          summary: "Seed riders, restaurants, and customers near coordinates (gated by ENABLE_EVAL_ACTORS=true)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["riders", "restaurants", "customers", "near"],
                  properties: {
                    riders: { type: "integer", minimum: 0, maximum: 200 },
                    restaurants: { type: "integer", minimum: 0, maximum: 50 },
                    customers: { type: "integer", minimum: 0, maximum: 200 },
                    near: { $ref: "#/components/schemas/LatLng" },
                    rider_capacity: { type: "integer", minimum: 1, maximum: 10, default: 2 }
                  }
                }
              }
            }
          },
          responses: {
            "200": { description: "Seeded actors with JWT tokens" },
            "404": { description: "Eval hook disabled" }
          }
        }
      },
      "/api/orders": {
        get: {
          tags: ["Orders"],
          security: [{ bearerAuth: [] }],
          summary: "List orders scoped to caller role",
          parameters: [
            { name: "status", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 50 } }
          ],
          responses: { "200": { description: "Orders list" } }
        },
        post: {
          tags: ["Orders"],
          security: [{ bearerAuth: [] }],
          summary: "Create an order (idempotent via Idempotency-Key header)",
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: true,
              schema: { type: "string" },
              description: "Unique key ensuring duplicate submissions never create duplicate orders"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["restaurant_id"],
                  properties: {
                    restaurant_id: { type: "string" },
                    items: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["name", "price", "qty"],
                        properties: {
                          name: { type: "string" },
                          price: { type: "number" },
                          qty: { type: "integer", minimum: 1 }
                        }
                      }
                    },
                    total: { type: "number" },
                    pickup: { $ref: "#/components/schemas/LatLng" },
                    dropoff: { $ref: "#/components/schemas/LatLng" },
                    notes: { type: "string" }
                  }
                }
              }
            }
          },
          responses: {
            "201": { description: "Order created" },
            "200": { description: "Idempotent replay returned existing order" },
            "409": { description: "Idempotency key reused with different payload" }
          }
        }
      },
      "/api/orders/{id}": {
        get: {
          tags: ["Orders"],
          security: [{ bearerAuth: [] }],
          summary: "Get order details including id, status, total, rider_location, and dynamic ETA",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Order details",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } }
            },
            "404": { description: "Order not found" }
          }
        }
      },
      "/api/orders/{id}/status": {
        post: {
          tags: ["Orders"],
          security: [{ bearerAuth: [] }],
          summary: "Transition order status (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, or CANCELLED)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: {
                    status: {
                      type: "string",
                      enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]
                    },
                    reason: { type: "string" }
                  }
                }
              }
            }
          },
          responses: {
            "200": { description: "Order updated (when READY, async dispatch job is enqueued)" },
            "403": { description: "Role not allowed for this transition" },
            "409": { description: "Illegal transition or unpaid order" }
          }
        }
      },
      "/api/orders/{id}/track": {
        get: {
          tags: ["Realtime"],
          security: [{ bearerAuth: [] }],
          summary: "Subscribe to live order tracking via Server-Sent Events (SSE)",
          description: "Emits snapshot, status, location, offer, payment, and heartbeat events. Supports Authorization header or ?token= query param.",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "token", in: "query", schema: { type: "string" } }
          ],
          responses: { "200": { description: "text/event-stream" } }
        }
      },
      "/api/orders/{id}/ws": {
        get: {
          tags: ["Realtime"],
          security: [{ bearerAuth: [] }],
          summary: "Subscribe to live order tracking via WebSocket (Hibernation API)",
          description: "Connect with wss://.../api/orders/:id/ws?token=<JWT>. Receives JSON TrackingEvent messages identical to SSE.",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "token", in: "query", schema: { type: "string" } }
          ],
          responses: { "101": { description: "Switching Protocols" } }
        }
      },
      "/api/riders/{id}/location": {
        post: {
          tags: ["Riders"],
          security: [{ bearerAuth: [] }],
          summary: "Ingest rider GPS ping (every 5s). Updates spatial grid + broadcasts live ETA.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["lat", "lng"],
                  properties: {
                    lat: { type: "number" },
                    lng: { type: "number" },
                    heading: { type: "number" },
                    speed_kmh: { type: "number" },
                    online: { type: "boolean" }
                  }
                }
              }
            }
          },
          responses: { "200": { description: "Location accepted" } }
        }
      },
      "/api/riders/{id}/offers": {
        get: {
          tags: ["Riders"],
          security: [{ bearerAuth: [] }],
          summary: "List active unexpired dispatch offers for rider",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Pending offers",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      offers: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            offer_id: { type: "string" },
                            order_id: { type: "string" },
                            expires_at: { type: "integer" },
                            distance_km: { type: "number" },
                            is_batched: { type: "boolean" },
                            surge_multiplier: { type: "number" }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      "/api/riders/{id}/offers/{offerId}/accept": {
        post: {
          tags: ["Riders"],
          security: [{ bearerAuth: [] }],
          summary: "Atomically accept a dispatch offer (guards timeout, double-assignment, and capacity)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "offerId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: {
            "200": { description: "Offer accepted and order assigned" },
            "409": { description: "Offer expired, already assigned, or rider at capacity" }
          }
        }
      },
      "/api/riders/nearby": {
        get: {
          tags: ["Riders"],
          security: [{ bearerAuth: [] }],
          summary: "Query nearest online riders around coordinates",
          parameters: [
            { name: "lat", in: "query", required: true, schema: { type: "number" } },
            { name: "lng", in: "query", required: true, schema: { type: "number" } },
            { name: "radius_km", in: "query", schema: { type: "number", default: 5 } }
          ],
          responses: { "200": { description: "Nearby riders sorted by distance" } }
        }
      },
      "/api/payments/webhook": {
        post: {
          tags: ["Payments"],
          summary: "Signed payment provider webhook (HMAC-SHA256)",
          parameters: [
            {
              name: "X-Signature",
              in: "header",
              required: true,
              schema: { type: "string" },
              description: "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, '<t>.<raw body>')>"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["id", "type", "data"],
                  properties: {
                    id: { type: "string" },
                    type: { type: "string", example: "payment.succeeded" },
                    data: {
                      type: "object",
                      required: ["order_id", "amount"],
                      properties: {
                        order_id: { type: "string" },
                        amount: { type: "number" }
                      }
                    }
                  }
                }
              }
            }
          },
          responses: {
            "200": { description: "Webhook processed (or deduplicated idempotently)" },
            "401": { description: "Missing, forged, or expired signature" },
            "422": { description: "Payment amount mismatch" }
          }
        }
      },
      "/api/support/ask": {
        post: {
          tags: ["AI Support"],
          security: [{ bearerAuth: [] }],
          summary: "Grounded AI order support with tool calls & delay reason classification",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["order_id", "question"],
                  properties: {
                    order_id: { type: "string" },
                    question: { type: "string", example: "Where is my order and why is it late?" }
                  }
                }
              }
            }
          },
          responses: { "200": { description: "Grounded answer with tool_calls trace and delay_classification" } }
        }
      },
      "/api/ops/surge": {
        get: {
          tags: ["Ops"],
          summary: "Current city surge multiplier & supply/demand",
          responses: { "200": { description: "Surge snapshot" } }
        }
      },
      "/api/ops/metrics": {
        get: {
          tags: ["Ops"],
          security: [{ bearerAuth: [] }],
          summary: "Admin operational metrics",
          responses: { "200": { description: "Metrics snapshot" } }
        }
      },
      "/api/ops/delays": {
        get: {
          tags: ["Ops"],
          security: [{ bearerAuth: [] }],
          summary: "Admin delay reason classification report",
          responses: { "200": { description: "Delay classification breakdown" } }
        }
      }
    }
  };
}

export function renderDocsHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tomato Dispatch API Docs</title>
</head>
<body>
  <script id="api-reference" data-url="/openapi.json"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
</body>
</html>`;
}
