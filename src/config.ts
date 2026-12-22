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

export const SUPPORTED_CITIES = Object.values(CITY_DEFAULTS).map((c) => c.name);

export function isSupportedCity(city: string): boolean {
  return city.trim().toLowerCase() in CITY_DEFAULTS;
}

export function getCityInfo(city: string): CityInfo {
  const key = city.trim().toLowerCase();
  return CITY_DEFAULTS[key] ?? CITY_DEFAULTS.bengaluru;
}

const LOCALITY_COORDS: Record<string, Record<string, { lat: number; lng: number }>> = {
  bengaluru: {
    "mg road": { lat: 12.9716, lng: 77.5946 },
    "indiranagar": { lat: 12.9784, lng: 77.6408 },
    "koramangala": { lat: 12.9352, lng: 77.6245 },
    "electronic city": { lat: 12.8456, lng: 77.6603 },
    "whitefield": { lat: 12.9698, lng: 77.75 },
    "jayanagar": { lat: 12.925, lng: 77.5938 },
    "hebbal": { lat: 13.0358, lng: 77.597 },
    "hsr": { lat: 12.9121, lng: 77.6446 },
  },
  mumbai: {
    "bandra": { lat: 19.0596, lng: 72.8295 },
    "andheri": { lat: 19.1136, lng: 72.8697 },
    "colaba": { lat: 18.9067, lng: 72.8147 },
    "powai": { lat: 19.1176, lng: 72.906 },
    "dadar": { lat: 19.0178, lng: 72.8478 },
    "juhu": { lat: 19.0988, lng: 72.8264 },
  },
  delhi: {
    "connaught place": { lat: 28.6315, lng: 77.2167 },
    "saket": { lat: 28.5245, lng: 77.2066 },
    "dwarka": { lat: 28.5921, lng: 77.046 },
    "rohini": { lat: 28.7495, lng: 77.0565 },
    "hauz khas": { lat: 28.5494, lng: 77.2001 },
  },
  hyderabad: {
    "hitech city": { lat: 17.4435, lng: 78.3772 },
    "banjara hills": { lat: 17.4156, lng: 78.4347 },
    "gachibowli": { lat: 17.4401, lng: 78.3489 },
    "secunderabad": { lat: 17.4399, lng: 78.4983 },
    "charminar": { lat: 17.3616, lng: 78.4747 },
  },
  chennai: {
    "t. nagar": { lat: 13.0418, lng: 80.2341 },
    "t nagar": { lat: 13.0418, lng: 80.2341 },
    "adyar": { lat: 13.0012, lng: 80.2565 },
    "anna nagar": { lat: 13.085, lng: 80.2101 },
    "velachery": { lat: 12.9815, lng: 80.218 },
  },
  pune: {
    "koregaon park": { lat: 18.5362, lng: 73.894 },
    "hinjewadi": { lat: 18.5913, lng: 73.7389 },
    "kothrud": { lat: 18.5074, lng: 73.8077 },
    "viman nagar": { lat: 18.5679, lng: 73.9143 },
    "baner": { lat: 18.559, lng: 73.7868 },
  },
};

/**
 * Derive realistic coordinates inside a city when the user updates their address.
 * Known localities use exact coords; unknown street strings produce a deterministic offset.
 */
export function resolveAddressCoordinates(
  city: string,
  address: string
): { lat: number; lng: number } {
  const cityInfo = getCityInfo(city);
  const cityKey = city.trim().toLowerCase();
  const addrLower = address.trim().toLowerCase();
  const known = LOCALITY_COORDS[cityKey];
  if (known) {
    for (const [label, coords] of Object.entries(known)) {
      if (addrLower.includes(label)) {
        return coords;
      }
    }
  }
  if (!addrLower || addrLower === cityInfo.defaultAddress.toLowerCase()) {
    return { lat: cityInfo.lat, lng: cityInfo.lng };
  }
  // Deterministic offset (±0.08 deg, ~9 km) so distinct addresses produce distinct ETAs
  let hash = 0;
  for (let i = 0; i < addrLower.length; i++) {
    hash = (hash * 31 + addrLower.charCodeAt(i)) | 0;
  }
  const latOff = ((Math.abs(hash) % 160) - 80) / 1000;
  const lngOff = ((Math.abs(hash >> 8) % 160) - 80) / 1000;
  return {
    lat: Number((cityInfo.lat + latOff).toFixed(5)),
    lng: Number((cityInfo.lng + lngOff).toFixed(5)),
  };
}
