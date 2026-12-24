export type DietType = "veg" | "jain" | "eggetarian" | "nonveg";

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  diet: DietType;
  allergens: string[];
  city: string;
  address: string;
  budget: number;
}

export interface CartItem {
  dishId: string;
  restaurantId: string;
  restaurantName: string;
  dishName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  etaMinutes: number;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
}

export interface Cart {
  userId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  items: CartItem[];
  subtotal: number;
  tax: number;
  deliveryFee: number;
  total: number;
  estimatedEtaMinutes: number | null;
}

export interface Order {
  orderId: string;
  restaurantName: string;
  items: CartItem[];
  total: number;
  deliveryAddress: string;
  estimatedEtaMinutes: number;
  status: string;
  timeline: Array<{ status: string; at: string; note: string }>;
  createdAt: string;
  updatedAt?: string;
}

export interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  resultSummary: string;
  ok: boolean;
  durationMs: number;
}

export interface PendingConfirmation {
  confirmationId: string;
  secondConfirmationId?: string | null;
  requiresSecondConfirmation: boolean;
  total: number;
  approvalStage?: number;
  secondConfirmationAckRequired?: boolean;
}

export interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolTrace?: ToolTraceEntry[];
  pendingConfirmation?: PendingConfirmation | null;
}
