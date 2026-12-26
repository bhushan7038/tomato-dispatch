import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id?: string;
  };
}

export class AppError extends Error {
  public readonly status: ContentfulStatusCode;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    details?: unknown
  ) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorBody(
  code: string,
  message: string,
  requestId?: string,
  details?: unknown
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(requestId ? { request_id: requestId } : {})
    }
  };
}

export function errorResponse(
  c: Context,
  err: unknown,
  requestId?: string
): Response {
  if (err instanceof AppError) {
    return c.json(
      formatErrorBody(err.code, err.message, requestId, err.details),
      err.status
    );
  }
  if (err instanceof ZodError) {
    return c.json(
      formatErrorBody(
        "VALIDATION_ERROR",
        "Request validation failed",
        requestId,
        err.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
          code: i.code
        }))
      ),
      400
    );
  }
  // Durable Object RPC errors may serialize AppError properties into message
  if (err instanceof Error && err.message.startsWith("APP_ERROR:")) {
    try {
      const parsed = JSON.parse(err.message.slice("APP_ERROR:".length)) as {
        status: ContentfulStatusCode;
        code: string;
        message: string;
        details?: unknown;
      };
      return c.json(
        formatErrorBody(parsed.code, parsed.message, requestId, parsed.details),
        parsed.status
      );
    } catch {
      // fall through
    }
  }
  console.error(
    JSON.stringify({
      level: "error",
      request_id: requestId,
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined
    })
  );
  return c.json(
    formatErrorBody("INTERNAL_ERROR", "An unexpected error occurred", requestId),
    500
  );
}

/**
 * Helper to throw an error across Durable Object RPC boundaries while preserving
 * HTTP status code, machine-readable code, and details.
 */
export function throwRpcError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: unknown
): never {
  throw new Error(
    `APP_ERROR:${JSON.stringify({ status, code, message, details })}`
  );
}
