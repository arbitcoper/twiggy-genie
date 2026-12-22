import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../config.js";
import type { Dish, Restaurant } from "../types.js";

export interface SeedDataset {
  restaurants: Restaurant[];
  dishes: Dish[];
}

export function loadSeedDataset(): SeedDataset {
  const restaurantsPath = path.join(DATA_DIR, "restaurants.json");
  const dishesPath = path.join(DATA_DIR, "dishes.json");

  const restaurants = JSON.parse(fs.readFileSync(restaurantsPath, "utf8")) as Restaurant[];
  const dishes = JSON.parse(fs.readFileSync(dishesPath, "utf8")) as Dish[];

  return { restaurants, dishes };
}
