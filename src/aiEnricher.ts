import { AzureOpenAI } from 'openai';
import { DealRow, EnrichedRow, EnrichmentResult, VALID_CATEGORIES } from './types';
import { lookupCacheBatch, writeCache, normalizeKey } from './cacheLayer';

const AI_BATCH_SIZE = 30;
const CONCURRENCY = 5;
const DELAY_BETWEEN_BATCHES_MS = 200;

let totalApiCalls = 0;

export function getApiCallCount(): number {
  return totalApiCalls;
}

const SYSTEM_PROMPT = `You are a grocery product classifier. Given a list of grocery product names, return a JSON array with one object per product in the same order.

Each object must have:
- "brand": string or null if the product is truly unbranded (like loose produce or generic grocery items)
- "brand_confidence": number between 0 and 1
- "canonical_product_name": a clean, normalized product name — the core product identity stripped of unnecessary descriptors. This is used to group and compare products across retailers when no brand exists.
- "category": exactly one of these values: ${VALID_CATEGORIES.join(', ')}
- "category_confidence": number between 0 and 1

Rules for canonical_product_name:
- REMOVE: size/weight ("2 lb", "10 oz", "64 fl oz", "12 ct", "4-pack"), packaging ("bag", "box", "can", "bottle", "pouch", "tub", "carton", "container", "jar", "each"), vague marketing qualifiers ("fresh", "premium", "quality", "select", "choice", "best", "great", "value", "fancy", "natural"), quantity words ("large", "small", "mini", "jumbo", "family size", "king size"), and punctuation artifacts (leading/trailing commas, dashes, extra whitespace).
- KEEP: "organic" (meaningful differentiator), protein cut/type descriptors that identify the product ("Chicken Breast", "Ground Beef", "Pork Loin", "Salmon Fillet"), and prep descriptors only when essential to product identity ("Ground" in "Ground Beef", but drop "Fresh" from "Fresh Ground Beef").
- REMOVE: store-level descriptors like "Kroger Brand" or "Store Made".
- The result should be Title Cased and concise — what a person would naturally call the product.
- If a real brand exists, strip the brand name from the canonical product name.

Examples:
- "Fresh Organic Lemons, 2 lb Bag" → brand: null, canonical_product_name: "Organic Lemons"
- "Boneless Skinless Chicken Breast 3 lb" → brand: null, canonical_product_name: "Chicken Breast"
- "Lay's Classic Potato Chips 10 oz" → brand: "Lay's", canonical_product_name: "Classic Potato Chips"
- "Large Hass Avocados, 4 ct" → brand: null, canonical_product_name: "Hass Avocados"
- "Tide Original Laundry Detergent 92 oz" → brand: "Tide", canonical_product_name: "Original Laundry Detergent"
- "Whole Seedless Watermelon Each" → brand: null, canonical_product_name: "Seedless Watermelon"
- "Premium Atlantic Salmon Fillet 12 oz" → brand: null, canonical_product_name: "Atlantic Salmon Fillet"
- "Oatly Oat Milk Original 64 fl oz" → brand: "Oatly", canonical_product_name: "Oat Milk Original"

Return ONLY the JSON array. No markdown fences, no explanation, no commentary.`;

function buildUserPrompt(productNames: string[]): string {
  const items = productNames.map((name, i) => `${i + 1}. ${name}`);
  return `Classify these products:\n${items.join('\n')}`;
}

function parseResponse(raw: string, expectedCount: number): EnrichmentResult[] | null {
  try {
    // Strip markdown fences if model includes them despite instructions
    let cleaned = raw.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
    }

    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed) || parsed.length !== expectedCount) {
      console.warn(`Expected ${expectedCount} results, got ${Array.isArray(parsed) ? parsed.length : 'non-array'}`);
      return null;
    }

    return parsed.map((item: Record<string, unknown>) => ({
      brand: typeof item.brand === 'string' ? item.brand : null,
      brand_confidence: typeof item.brand_confidence === 'number' ? item.brand_confidence : 0,
      canonical_product_name: typeof item.canonical_product_name === 'string' ? item.canonical_product_name : null,
      category: VALID_CATEGORIES.includes(item.category as typeof VALID_CATEGORIES[number])
        ? (item.category as string)
        : 'PANTRY', // fallback
      category_confidence: typeof item.category_confidence === 'number' ? item.category_confidence : 0,
    }));
  } catch {
    return null;
  }
}

async function callOpenAI(
  client: AzureOpenAI,
  deployment: string,
  productNames: string[],
): Promise<EnrichmentResult[] | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      totalApiCalls++;
      const response = await client.chat.completions.create({
        model: deployment,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(productNames) },
        ],
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        console.warn('Empty response from OpenAI');
        continue;
      }

      const results = parseResponse(content, productNames.length);
      if (results) return results;

      console.warn(`Failed to parse OpenAI response (attempt ${attempt + 1})`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`OpenAI API error (attempt ${attempt + 1}): ${message}`);
    }
  }

  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function enrichRows(rows: DealRow[]): Promise<EnrichedRow[]> {
  if (rows.length === 0) return [];

  const apiKey = process.env.AZURE_OPENAI_API_KEY;
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const deployment = process.env.AZURE_OPENAI_DEPLOYMENT ?? 'gpt-4o-mini';
  const apiVersion = process.env.OPENAI_API_VERSION ?? process.env.AZURE_OPENAI_API_VERSION ?? '2025-04-01-preview';

  if (!apiKey || !endpoint) {
    throw new Error('Missing AZURE_OPENAI_API_KEY or AZURE_OPENAI_ENDPOINT environment variables');
  }

  const client = new AzureOpenAI({ apiKey, endpoint, apiVersion, deployment });

  // Batch lookup cache for all rows
  const productNames = rows.map((r) => r.product_name);
  const cachedResults = await lookupCacheBatch(productNames);

  const enrichedRows: EnrichedRow[] = [];
  const uncachedRows: DealRow[] = [];

  for (const row of rows) {
    const key = normalizeKey(row.product_name);
    const cached = cachedResults.get(key);
    if (cached) {
      enrichedRows.push({ row, result: cached, fromCache: true });
    } else {
      uncachedRows.push(row);
    }
  }

  console.log(`Cache: ${enrichedRows.length} hits, ${uncachedRows.length} misses (need API calls)`);

  if (uncachedRows.length === 0) return enrichedRows;

  // Split uncached rows into batches
  const batches: DealRow[][] = [];
  for (let i = 0; i < uncachedRows.length; i += AI_BATCH_SIZE) {
    batches.push(uncachedRows.slice(i, i + AI_BATCH_SIZE));
  }

  console.log(`Processing ${uncachedRows.length} products in ${batches.length} batches (concurrency: ${CONCURRENCY})`);

  // Process batches with limited concurrency
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const concurrentBatches = batches.slice(i, i + CONCURRENCY);

    const promises = concurrentBatches.map(async (batch, idx) => {
      if (idx > 0) {
        await sleep(DELAY_BETWEEN_BATCHES_MS * idx);
      }

      const productNames = batch.map((r) => r.product_name);

      const results = await callOpenAI(client, deployment, productNames);

      if (!results) {
        console.warn(`Batch starting at index ${i + idx} failed after retries, skipping ${batch.length} products`);
        return [];
      }

      const batchEnriched: EnrichedRow[] = [];
      for (let j = 0; j < batch.length; j++) {
        const row = batch[j];
        const result = results[j];
        batchEnriched.push({ row, result, fromCache: false });

        // Write to cache
        await writeCache(row.product_name, result);
      }

      return batchEnriched;
    });

    const settled = await Promise.allSettled(promises);
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        enrichedRows.push(...outcome.value);
      } else {
        console.error(`Batch processing error: ${outcome.reason}`);
      }
    }
  }

  return enrichedRows;
}
