import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(ROOT_DIR, "data");
export const WEB_DIST_DIR = path.join(ROOT_DIR, "web", "dist");

export const CONFIG = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv: process.env.NODE_ENV ?? "development",
  jwtSecret: process.env.JWT_SECRET ?? "twiggy-genie-dev-secret-change-in-prod",
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite",
  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  openaiBaseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.groq.com/openai/v1").replace(/\/$/, ""),
  openaiModel: process.env.OPENAI_MODEL ?? "openai/gpt-oss-120b",
  orderSimIntervalMs: Number(process.env.ORDER_SIM_INTERVAL_MS ?? 15_000),
  confirmationTtlMs: Number(process.env.CONFIRMATION_TTL_MS ?? 10 * 60_000),
  highValueThreshold: 2000,
  deliveryFee: 29,
  freeDeliveryAbove: 499,
  taxRate: 0.05,
  avgSpeedKmPerMin: 0.35, // ~21 km/h city delivery speed
  baseDispatchMinutes: 4,
};

export interface CityInfo {
  name: string;
  lat: number;
  lng: number;
  defaultAddress: string;
}

export const CITY_DEFAULTS: Record<string, CityInfo> = {
  bengaluru: {
    name: "Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
    defaultAddress: "MG Road, Bengaluru",
  },
  mumbai: {
    name: "Mumbai",
    lat: 19.076,
    lng: 72.8777,
    defaultAddress: "Bandra West, Mumbai",
  },
  delhi: {
    name: "Delhi",
    lat: 28.6139,
    lng: 77.209,
    defaultAddress: "Connaught Place, Delhi",
  },
  hyderabad: {
    name: "Hyderabad",
    lat: 17.385,
    lng: 78.4867,
    defaultAddress: "Hitech City, Hyderabad",
  },
  chennai: {
    name: "Chennai",
    lat: 13.0827,
    lng: 80.2707,
    defaultAddress: "T. Nagar, Chennai",
  },
  pune: {
    name: "Pune",
    lat: 18.5204,
    lng: 73.8567,
    defaultAddress: "Koregaon Park, Pune",
  },
};

export function getCityInfo(city: string): CityInfo {
  const key = city.trim().toLowerCase();
  return CITY_DEFAULTS[key] ?? CITY_DEFAULTS.bengaluru;
}
