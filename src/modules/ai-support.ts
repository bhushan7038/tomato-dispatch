import type { DelayClassification, Env, OrderDTO, OrderEventRecord } from "../types";

export interface SupportContext {
  order: OrderDTO;
  events: OrderEventRecord[];
  offers: Array<{
    offer_id: string;
    rider_id: string;
    status: string;
    distance_km: number;
    is_batched: boolean;
    attempt: number;
    created_at: number;
    expires_at: number;
  }>;
  delay: DelayClassification;
}

export interface ExecutedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  result: unknown;
}

export interface SupportAnswer {
  order_id: string;
  question: string;
  answer: string;
  grounded: true;
  model_used: string;
  order_status: string;
  eta_seconds: number | null;
  delay_classification: DelayClassification;
  tool_calls: ExecutedToolCall[];
}

const SUPPORT_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_order",
      description:
        "Fetch the authoritative current order status, payment status, assigned rider, total, and timestamps.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_rider_eta",
      description:
        "Fetch live rider location, online status, and dynamically calculated ETA in seconds for this order.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_dispatch_state",
      description:
        "Fetch dispatch status, active/expired rider offers, batching status, and surge multiplier.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "classify_delay_reason",
      description:
        "Classify the real root cause of any delay based strictly on timestamps, offers, and rider telemetry.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"]
      }
    }
  }
];

function executeTool(name: string, ctx: SupportContext): unknown {
  switch (name) {
    case "get_order":
      return {
        id: ctx.order.id,
        status: ctx.order.status,
        payment_status: ctx.order.payment_status,
        total: ctx.order.total,
        dispatch_status: ctx.order.dispatch_status,
        assigned_rider_id: ctx.order.assigned_rider_id,
        created_at: new Date(ctx.order.created_at).toISOString(),
        paid_at: ctx.order.paid_at ? new Date(ctx.order.paid_at).toISOString() : null,
        accepted_at: ctx.order.accepted_at ? new Date(ctx.order.accepted_at).toISOString() : null,
        ready_at: ctx.order.ready_at ? new Date(ctx.order.ready_at).toISOString() : null,
        assigned_at: ctx.order.assigned_at ? new Date(ctx.order.assigned_at).toISOString() : null,
        picked_up_at: ctx.order.picked_up_at ? new Date(ctx.order.picked_up_at).toISOString() : null,
        delivered_at: ctx.order.delivered_at ? new Date(ctx.order.delivered_at).toISOString() : null,
        recent_events: ctx.events.slice(-6).map((e) => ({
          event: e.event_type,
          at: new Date(e.created_at).toISOString()
        }))
      };
    case "get_rider_eta":
      return {
        order_id: ctx.order.id,
        rider_id: ctx.order.assigned_rider_id,
        rider_location: ctx.order.rider_location,
        eta_seconds: ctx.order.eta_seconds,
        eta_minutes:
          ctx.order.eta_seconds !== null
            ? Math.max(0, Math.round(ctx.order.eta_seconds / 60))
            : null,
        surge_multiplier: ctx.order.surge_multiplier
      };
    case "get_dispatch_state":
      return {
        order_id: ctx.order.id,
        dispatch_status: ctx.order.dispatch_status,
        batch_order_id: ctx.order.batch_order_id,
        surge_multiplier: ctx.order.surge_multiplier,
        offers_count: ctx.offers.length,
        offers: ctx.offers.slice(-5)
      };
    case "classify_delay_reason":
      return ctx.delay;
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

function buildDeterministicAnswer(question: string, ctx: SupportContext): string {
  const { order, delay } = ctx;
  const q = question.toLowerCase();
  const etaText =
    order.eta_seconds !== null
      ? order.eta_seconds === 0
        ? "0 minutes (delivered)"
        : `approximately ${Math.max(1, Math.round(order.eta_seconds / 60))} minute(s) (${order.eta_seconds}s)`
      : "unavailable";

  const statusPhrase: Record<string, string> = {
    PLACED:
      order.payment_status === "PAID"
        ? "Order is currently PLACED (paid) and waiting for the restaurant to accept."
        : `Order is currently PLACED with payment status ${order.payment_status}.`,
    ACCEPTED: "Order is currently ACCEPTED and being prepared by the restaurant.",
    READY: order.assigned_rider_id
      ? `Order is READY and assigned to rider ${order.assigned_rider_id}, heading to pickup.`
      : `Order is READY and dispatch status is ${order.dispatch_status} while finding a rider.`,
    PICKED_UP: `Order has been PICKED_UP by rider ${order.assigned_rider_id ?? "assigned rider"} and is on the way.`,
    DELIVERED: "Order has been DELIVERED.",
    CANCELLED: "Order has been CANCELLED."
  };

  const lines: string[] = [
    `Order ${order.id} — Status: ${order.status}. ${statusPhrase[order.status] ?? ""}`
  ];

  if (order.status !== "CANCELLED") {
    lines.push(`Current ETA: ${etaText}.`);
  }

  if (order.rider_location) {
    lines.push(
      `Rider telemetry: ${order.rider_location.online ? "online" : "offline (>60s silent)"} at (${order.rider_location.lat.toFixed(4)}, ${order.rider_location.lng.toFixed(4)}).`
    );
  }

  if (q.includes("late") || q.includes("delay") || q.includes("why") || delay.delayed) {
    lines.push(`Delay analysis (${delay.reason_code}): ${delay.summary}`);
  } else {
    lines.push(`Status check (${delay.reason_code}): ${delay.summary}`);
  }

  if (order.batch_order_id) {
    lines.push(`Note: This delivery is batched with order ${order.batch_order_id} along the same route.`);
  }

  if (order.surge_multiplier > 1) {
    lines.push(`Zone surge multiplier is currently ${order.surge_multiplier}x due to high demand.`);
  }

  return lines.join(" ");
}

/**
 * Verify that an LLM answer does not invent a conflicting order status.
 */
function passesGroundingCheck(answer: string, realStatus: string): boolean {
  if (!answer || answer.trim().length < 10) return false;
  const upper = answer.toUpperCase();
  if (!upper.includes(realStatus)) return false;

  // Reject contradictory claims for terminal/early states
  if (realStatus === "PLACED" && /\b(IS DELIVERED|HAS BEEN DELIVERED|ALREADY PICKED UP)\b/.test(upper)) {
    return false;
  }
  if (realStatus === "DELIVERED" && /\b(STILL PREPARING|WAITING FOR PAYMENT|NOT YET PICKED UP)\b/.test(upper)) {
    return false;
  }
  if (realStatus === "CANCELLED" && /\b(ON THE WAY|OUT FOR DELIVERY|HAS BEEN DELIVERED)\b/.test(upper)) {
    return false;
  }
  return true;
}

export async function answerSupportQuestion(
  env: Env,
  question: string,
  ctx: SupportContext
): Promise<SupportAnswer> {
  // Always execute core read-only tools deterministically first so the trace & delay
  // classification are guaranteed grounded and available even if Workers AI fails.
  const executedTools: ExecutedToolCall[] = [
    {
      name: "get_order",
      arguments: { order_id: ctx.order.id },
      result: executeTool("get_order", ctx)
    },
    {
      name: "get_rider_eta",
      arguments: { order_id: ctx.order.id },
      result: executeTool("get_rider_eta", ctx)
    },
    {
      name: "get_dispatch_state",
      arguments: { order_id: ctx.order.id },
      result: executeTool("get_dispatch_state", ctx)
    },
    {
      name: "classify_delay_reason",
      arguments: { order_id: ctx.order.id },
      result: executeTool("classify_delay_reason", ctx)
    }
  ];

  const modelName = env.AI_MODEL ?? "@cf/zai-org/glm-4.7-flash";

  if (env.AI) {
    try {
      const systemPrompt = [
        "You are Tomato's customer support AI assistant.",
        "You MUST answer strictly from the provided tool outputs.",
        "NEVER invent, guess, or contradict an order status, rider location, ETA, or delay reason.",
        `Always explicitly state the exact order status "${ctx.order.status}".`,
        "Keep the answer concise (2-4 sentences), clear, and empathetic."
      ].join(" ");

      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: systemPrompt },
        { role: "user", content: `Order ID: ${ctx.order.id}\nQuestion: ${question}` }
      ];

      // First turn: offer real tools (model may invoke tools)
      const firstRun = (await env.AI.run(
        modelName as Parameters<Ai["run"]>[0],
        {
          messages,
          tools: SUPPORT_TOOLS,
          max_tokens: 256,
          temperature: 0.1
        } as Parameters<Ai["run"]>[1]
      )) as {
        response?: string;
        tool_calls?: Array<{ id?: string; name?: string; function?: { name: string; arguments: string | Record<string, unknown> } }>;
      };

      const requestedCalls = firstRun?.tool_calls ?? [];
      if (requestedCalls.length > 0) {
        const toolResultsSummary = requestedCalls.map((call) => {
          const fnName = call.function?.name ?? call.name ?? "get_order";
          return {
            tool: fnName,
            data: executeTool(fnName, ctx)
          };
        });
        const finalRun = (await env.AI.run(
          modelName as Parameters<Ai["run"]>[0],
          {
            messages: [
              ...messages,
              {
                role: "assistant",
                content: `Tool results: ${JSON.stringify(toolResultsSummary)}\nFull context: ${JSON.stringify(
                  Object.fromEntries(executedTools.map((t) => [t.name, t.result]))
                )}`
              },
              {
                role: "user",
                content: `Using ONLY those tool results, answer: "${question}". Explicitly mention status "${ctx.order.status}".`
              }
            ],
            max_tokens: 256,
            temperature: 0.1
          } as Parameters<Ai["run"]>[1]
        )) as { response?: string };

        const candidateText = finalRun?.response?.trim() ?? "";
        if (passesGroundingCheck(candidateText, ctx.order.status)) {
          return {
            order_id: ctx.order.id,
            question,
            answer: candidateText,
            grounded: true,
            model_used: modelName,
            order_status: ctx.order.status,
            eta_seconds: ctx.order.eta_seconds,
            delay_classification: ctx.delay,
            tool_calls: executedTools
          };
        }
      } else if (firstRun?.response && passesGroundingCheck(firstRun.response.trim(), ctx.order.status)) {
        return {
          order_id: ctx.order.id,
          question,
          answer: firstRun.response.trim(),
          grounded: true,
          model_used: modelName,
          order_status: ctx.order.status,
          eta_seconds: ctx.order.eta_seconds,
          delay_classification: ctx.delay,
          tool_calls: executedTools
        };
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "warn",
          msg: "workers_ai_support_fallback",
          model: modelName,
          error: err instanceof Error ? err.message : String(err)
        })
      );
    }
  }

  return {
    order_id: ctx.order.id,
    question,
    answer: buildDeterministicAnswer(question, ctx),
    grounded: true,
    model_used: "grounded-tool-synthesizer",
    order_status: ctx.order.status,
    eta_seconds: ctx.order.eta_seconds,
    delay_classification: ctx.delay,
    tool_calls: executedTools
  };
}
