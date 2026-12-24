import { buildModelMessages } from "./orderTracking";
import type { Cart, ChatMsg, Order, PendingConfirmation, ToolTraceEntry, UserProfile } from "./types";

const TOKEN_KEY = "twiggy_token";

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(path, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  login: (email: string, password: string) =>
    apiFetch<{ token: string; user: UserProfile }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  signup: (payload: {
    email: string;
    password: string;
    name: string;
    diet: string;
    allergens: string[];
    city: string;
    address: string;
    budget: number;
  }) =>
    apiFetch<{ token: string; user: UserProfile }>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  me: () => apiFetch<{ user: UserProfile }>("/api/auth/me"),
  updateProfile: (payload: Partial<UserProfile>) =>
    apiFetch<{ user: UserProfile }>("/api/auth/profile", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  getCart: () => apiFetch<{ cart: Cart }>("/api/cart"),
  updateCartItem: (dishId: string, quantity: number) =>
    apiFetch<{ cart: Cart }>(`/api/cart/items/${dishId}`, {
      method: "PATCH",
      body: JSON.stringify({ quantity }),
    }),
  clearCart: () => apiFetch<{ cart: Cart }>("/api/cart", { method: "DELETE" }),
  previewOrder: () =>
    apiFetch<{
      confirmation_id: string;
      second_confirmation_id: string | null;
      requires_second_confirmation: boolean;
      total: number;
      estimated_eta_minutes: number;
      delivery_address: string;
    }>("/api/orders/preview", { method: "POST", body: JSON.stringify({}) }),
  ackSecondConfirmation: (confirmationId: string, approvalStage = 1) =>
    apiFetch<{ ok: boolean; confirmation_id: string; approval_stage: number; second_prompt_presented: boolean }>(
      `/api/orders/confirmations/${encodeURIComponent(confirmationId)}/ack`,
      {
        method: "POST",
        body: JSON.stringify({ approval_stage: approvalStage }),
      }
    ),
  placeOrder: (confirmation_id: string, second_confirmation_id?: string | null) =>
    apiFetch<{ message: string; order: Order }>("/api/orders", {
      method: "POST",
      body: JSON.stringify({
        confirmation_id,
        ...(second_confirmation_id ? { second_confirmation_id } : {}),
      }),
    }),
  listOrders: () => apiFetch<{ orders: Order[] }>("/api/orders"),
  cancelOrder: (orderId: string) =>
    apiFetch<{ order: Order }>(`/api/orders/${orderId}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason: "Cancelled by user from web UI" }),
    }),
};

export async function streamChat(
  history: ChatMsg[],
  handlers: {
    onTool: (trace: ToolTraceEntry) => void;
    onToken: (text: string) => void;
    onDone: (payload: {
      reply: string;
      toolTrace: ToolTraceEntry[];
      cart: Cart;
      pendingConfirmation?: PendingConfirmation | null;
    }) => void;
    onError: (message: string) => void;
  }
): Promise<void> {
  const token = getToken();
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      stream: true,
      messages: buildModelMessages(history),
    }),
  });

  if (!res.ok || !res.body) {
    handlers.onError(`Chat failed (${res.status})`);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";

    for (const block of blocks) {
      let event = "message";
      let dataStr = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      try {
        const data = JSON.parse(dataStr);
        if (event === "tool") handlers.onTool(data);
        else if (event === "token") handlers.onToken(data.text ?? "");
        else if (event === "done") handlers.onDone(data);
        else if (event === "error") handlers.onError(data.error ?? "Stream error");
      } catch {
        // Ignore malformed SSE chunk
      }
    }
  }
}
