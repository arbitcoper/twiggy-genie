export type DietType = "veg" | "jain" | "eggetarian" | "nonveg";
export type VegType = "veg" | "egg" | "nonveg";

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  diet: DietType;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  isEvalUser?: boolean;
  pastOrderDishIds: string[];
  createdAt: string;
}

export type PublicUserProfile = Omit<UserProfile, "passwordHash">;

export interface CartItem {
  dishId: string;
  restaurantId: string;
  restaurantName: string;
  dishName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  prepMinutes: number;
  etaMinutes: number;
  vegType: VegType;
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
  updatedAt: string;
}

export interface OrderConfirmation {
  confirmationId: string;
  userId: string;
  cartFingerprint: string;
  deliveryAddress: string;
  estimatedEtaMinutes: number;
  previewItemEtas?: Record<string, number>;
  total: number;
  requiresSecondConfirmation: boolean;
  secondConfirmationId?: string;
  approvalStage: number; // 0 = awaiting approval, 1 = first approval granted (high-value needs 2nd), 2 = ready
  presented: boolean; // true only once the preview was actually returned to the user
  firstApprovalTurnKey?: string; // binds first approval to one distinct user turn
  secondPromptPresented?: boolean; // true only once the 2nd-confirm prompt was actually returned
  createdAt: number;
  expiresAt: number;
  used: boolean;
}

export interface OrderStatusEvent {
  status: OrderStatus;
  at: string;
  note: string;
}

export interface Order {
  orderId: string;
  userId: string;
  restaurantId: string;
  restaurantName: string;
  items: CartItem[];
  subtotal: number;
  tax: number;
  deliveryFee: number;
  total: number;
  deliveryAddress: string;
  estimatedEtaMinutes: number;
  status: OrderStatus;
  timeline: OrderStatusEvent[];
  createdAt: string;
  updatedAt: string;
  cancelledAt?: string;
  cancelReason?: string;
}

export interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  resultSummary: string;
  ok: boolean;
  durationMs: number;
}
