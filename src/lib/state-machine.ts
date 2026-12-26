import type { OrderStatus, Role } from "../types";

export const ORDER_STATUSES: readonly OrderStatus[] = [
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED"
] as const;

export const LEGAL_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: []
};

export const TRANSITION_ROLES: Record<string, readonly Role[]> = {
  "PLACED->ACCEPTED": ["restaurant", "admin"],
  "ACCEPTED->READY": ["restaurant", "admin"],
  "READY->PICKED_UP": ["rider", "admin"],
  "PICKED_UP->DELIVERED": ["rider", "admin"],
  "PLACED->CANCELLED": ["customer", "restaurant", "admin"],
  "ACCEPTED->CANCELLED": ["customer", "restaurant", "admin"],
  "READY->CANCELLED": ["restaurant", "admin"]
};

export interface TransitionCheck {
  allowed: boolean;
  code?: "INVALID_TRANSITION" | "FORBIDDEN" | "PAYMENT_REQUIRED";
  message?: string;
}

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function checkTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  role: Role;
  paymentStatus: string;
}): TransitionCheck {
  const { from, to, role, paymentStatus } = params;

  if (!isLegalTransition(from, to)) {
    return {
      allowed: false,
      code: "INVALID_TRANSITION",
      message: `Cannot transition order from ${from} to ${to}. Legal next states: ${
        LEGAL_TRANSITIONS[from].length > 0
          ? LEGAL_TRANSITIONS[from].join(", ")
          : "none (terminal state)"
      }`
    };
  }

  const key = `${from}->${to}`;
  const allowedRoles = TRANSITION_ROLES[key] ?? [];
  if (!allowedRoles.includes(role)) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      message: `Role '${role}' is not permitted to transition order from ${from} to ${to}`
    };
  }

  if (to === "ACCEPTED" && paymentStatus !== "PAID") {
    return {
      allowed: false,
      code: "PAYMENT_REQUIRED",
      message: "Order cannot be accepted before payment succeeds"
    };
  }

  return { allowed: true };
}
