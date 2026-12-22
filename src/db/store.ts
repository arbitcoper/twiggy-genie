import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, getCityInfo } from "../config.js";
import { hashPassword } from "../lib/auth.js";
import type {
  Cart,
  Dish,
  Order,
  OrderConfirmation,
  Restaurant,
  UserProfile,
} from "../types.js";
import { loadSeedDataset } from "./seed.js";

const RUNTIME_STATE_PATH = path.join(DATA_DIR, "runtime-state.json");

interface PersistedState {
  users: UserProfile[];
  carts: Cart[];
  orders: Order[];
}

export class DataStore {
  public readonly restaurants: Map<string, Restaurant> = new Map();
  public readonly dishes: Map<string, Dish> = new Map();
  public readonly dishesByRestaurant: Map<string, Dish[]> = new Map();
  public readonly users: Map<string, UserProfile> = new Map();
  public readonly usersByEmail: Map<string, string> = new Map();
  public readonly carts: Map<string, Cart> = new Map();
  public readonly orders: Map<string, Order> = new Map();
  public readonly confirmations: Map<string, OrderConfirmation> = new Map();

  private persistEnabled: boolean;

  constructor(options?: { persist?: boolean }) {
    this.persistEnabled = options?.persist ?? true;
    this.seedCatalog();
    if (this.persistEnabled) {
      this.loadRuntimeState();
    }
    this.ensureDemoUsers();
  }

  private seedCatalog(): void {
    const { restaurants, dishes } = loadSeedDataset();
    for (const r of restaurants) {
      this.restaurants.set(r.id, r);
      this.dishesByRestaurant.set(r.id, []);
    }
    for (const d of dishes) {
      this.dishes.set(d.id, d);
      const list = this.dishesByRestaurant.get(d.restaurant_id);
      if (list) {
        list.push(d);
      } else {
        this.dishesByRestaurant.set(d.restaurant_id, [d]);
      }
    }
  }

  private loadRuntimeState(): void {
    try {
      if (!fs.existsSync(RUNTIME_STATE_PATH)) return;
      const raw = JSON.parse(fs.readFileSync(RUNTIME_STATE_PATH, "utf8")) as PersistedState;
      for (const u of raw.users ?? []) {
        this.users.set(u.id, u);
        this.usersByEmail.set(u.email.toLowerCase(), u.id);
      }
      for (const c of raw.carts ?? []) {
        this.carts.set(c.userId, c);
      }
      for (const o of raw.orders ?? []) {
        this.orders.set(o.orderId, o);
      }
    } catch {
      // Ignore corrupt runtime state and start fresh
    }
  }

  public persist(): void {
    if (!this.persistEnabled) return;
    try {
      const payload: PersistedState = {
        users: [...this.users.values()].filter((u) => !u.isEvalUser),
        carts: [...this.carts.values()].filter((c) => {
          const user = this.users.get(c.userId);
          return user && !user.isEvalUser;
        }),
        orders: [...this.orders.values()].filter((o) => {
          const user = this.users.get(o.userId);
          return user && !user.isEvalUser;
        }),
      };
      fs.writeFileSync(RUNTIME_STATE_PATH, JSON.stringify(payload, null, 2), "utf8");
    } catch {
      // Best-effort persistence on ephemeral disks
    }
  }

  private ensureDemoUsers(): void {
    const demoAccounts: Array<{
      email: string;
      name: string;
      password: string;
      diet: UserProfile["diet"];
      allergens: string[];
      city: string;
      budget: number;
    }> = [
      {
        email: "demo.veg@twiggy.app",
        name: "Aarav (Veg Demo)",
        password: "Password123!",
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      },
      {
        email: "demo.jain@twiggy.app",
        name: "Meera (Jain Demo)",
        password: "Password123!",
        diet: "jain",
        allergens: ["gluten"],
        city: "Mumbai",
        budget: 600,
      },
    ];

    for (const acc of demoAccounts) {
      if (!this.usersByEmail.has(acc.email)) {
        const cityInfo = getCityInfo(acc.city);
        const user: UserProfile = {
          id: `usr_demo_${crypto.randomBytes(4).toString("hex")}`,
          email: acc.email,
          name: acc.name,
          passwordHash: hashPassword(acc.password),
          diet: acc.diet,
          allergens: acc.allergens,
          city: cityInfo.name,
          address: cityInfo.defaultAddress,
          lat: cityInfo.lat,
          lng: cityInfo.lng,
          budget: acc.budget,
          pastOrderDishIds: [],
          createdAt: new Date().toISOString(),
        };
        this.users.set(user.id, user);
        this.usersByEmail.set(acc.email, user.id);
      }
    }
  }

  public getOrCreateCart(userId: string): Cart {
    let cart = this.carts.get(userId);
    if (!cart) {
      cart = {
        userId,
        restaurantId: null,
        restaurantName: null,
        items: [],
        subtotal: 0,
        tax: 0,
        deliveryFee: 0,
        total: 0,
        estimatedEtaMinutes: null,
        updatedAt: new Date().toISOString(),
      };
      this.carts.set(userId, cart);
    }
    return cart;
  }

  public getUserByEmail(email: string): UserProfile | undefined {
    const id = this.usersByEmail.get(email.trim().toLowerCase());
    return id ? this.users.get(id) : undefined;
  }

  public createUser(user: UserProfile): UserProfile {
    this.users.set(user.id, user);
    this.usersByEmail.set(user.email.toLowerCase(), user.id);
    this.persist();
    return user;
  }
}

export const store = new DataStore();
