/**
 * Normalize allergen names so eval profiles like "peanuts" match dataset tags like "peanut".
 */
const ALIASES: Record<string, string> = {
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  nut: "tree_nut",
  nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  gluten: "gluten",
  wheat: "gluten",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  egg: "egg",
  eggs: "egg",
  shellfish: "shellfish",
  shellfishes: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  seafood: "shellfish",
};

export function normalizeAllergen(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return ALIASES[cleaned] ?? cleaned.replace(/s$/, "");
}

export function normalizeAllergens(list: string[] | undefined | null): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      seen.add(normalizeAllergen(item));
    }
  }
  return [...seen];
}

export function findAllergenConflicts(
  userAllergens: string[],
  dishAllergens: string[],
  dishName?: string
): string[] {
  const userSet = new Set(normalizeAllergens(userAllergens));
  if (userSet.size === 0) return [];

  const conflicts = new Set<string>();
  for (const tag of normalizeAllergens(dishAllergens)) {
    if (userSet.has(tag)) {
      conflicts.add(tag);
    }
  }

  // Extra safety check against obvious allergen words in dish names
  if (dishName) {
    const lower = dishName.toLowerCase();
    const nameHints: Array<[string, RegExp]> = [
      ["peanut", /\b(peanut|peanuts|groundnut|groundnuts)\b/],
      ["tree_nut", /\b(almond|almonds|cashew|cashews|walnut|walnuts|pistachio|tree[\s_-]?nuts?)\b/],
      ["shellfish", /\b(prawn|prawns|shrimp|crab|lobster|shellfish)\b/],
      ["egg", /\b(egg|eggs|omelette|omelet|anda)\b/],
      ["dairy", /\b(paneer|cheese|butter|cream|malai|milk|curd|dahi|ghee|lassi|rabri|kulfi|kheer|custard|lactose|dairy)\b/],
      ["gluten", /\b(wheat|maida|gluten|naan|roti|paratha|noodle|noodles|pasta|bread)\b/],
      ["soy", /\b(soy|soya|soybean|tofu)\b/],
    ];
    for (const [allergen, pattern] of nameHints) {
      if (userSet.has(allergen) && pattern.test(lower)) {
        conflicts.add(allergen);
      }
    }
  }

  return [...conflicts];
}

const KNOWN_ALLERGEN_CANONICAL = new Set([
  "peanut",
  "tree_nut",
  "dairy",
  "gluten",
  "soy",
  "egg",
  "shellfish",
]);

/**
 * Extract one-time allergen exclusions from natural language, e.g.:
 * "without dairy", "no dairy or peanuts", "milk-free", "allergic to soy and shellfish".
 */
export function extractExcludedAllergens(text: string): string[] {
  const found = new Set<string>();
  const lower = text.toLowerCase();

  // Pattern 1: "<allergen> free" / "<allergen>-free"
  const freeMatches = lower.matchAll(/\b(tree[\s_-]?nuts?|peanuts?|groundnuts?|dairy|milk|lactose|gluten|wheat|soya?|soybeans?|eggs?|shellfish|prawns?|shrimp|nuts?)[\s-]+free\b/g);
  for (const m of freeMatches) {
    const canon = normalizeAllergen(m[1]);
    if (KNOWN_ALLERGEN_CANONICAL.has(canon)) found.add(canon);
  }

  // Pattern 2: "no/without/avoid/exclude/skip/allergic to/free of <phrase containing allergens>"
  const clauseRegex =
    /\b(?:no|without|avoid|exclude|skip|free\s+of|allergic\s+to)\s+([a-z][a-z\s,_-]{0,55})/g;
  let match: RegExpExecArray | null;
  while ((match = clauseRegex.exec(lower)) !== null) {
    // Split on conjunctions/punctuation and stop once we hit non-allergen filler words
    const segment = match[1].split(/\b(?:please|under|below|max|within|in|for|that|from|at|on|and then|but)\b|\.|!/)[0] ?? "";
    const parts = segment
      .replace(/\b(?:and|or|any|all|the)\b/g, ",")
      .split(/[,/]+/)
      .map((p) => p.trim())
      .filter(Boolean);

    for (const part of parts) {
      // Check whole phrase first (e.g. "tree nuts") then individual words
      const whole = normalizeAllergen(part);
      if (KNOWN_ALLERGEN_CANONICAL.has(whole)) {
        found.add(whole);
        continue;
      }
      for (const word of part.split(/\s+/)) {
        const w = normalizeAllergen(word);
        if (KNOWN_ALLERGEN_CANONICAL.has(w)) {
          found.add(w);
        }
      }
    }
  }

  return [...found];
}
