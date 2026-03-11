import { getSupabase } from './supabaseClient';
import { EnrichedRow, SourceRow } from './types';

const UPSERT_BATCH_SIZE = 100;

// Regex fallback: strip sizes, weights, packaging from product name
const SIZE_WEIGHT_RE = /\b\d+(\.\d+)?\s*(oz|fl\s*oz|lb|lbs|ct|count|pk|pack|gal|gallon|ml|l|kg|g)\b/gi;
const PACKAGING_RE = /\b(bag|box|can|bottle|pouch|tub|carton|container|jar|each|pack|bundle)\b/gi;
const EXTRA_WHITESPACE_RE = /\s{2,}/g;
const LEADING_TRAILING_PUNCT_RE = /^[\s,\-–—]+|[\s,\-–—]+$/g;

function fallbackCanonicalName(productName: string): string {
  let cleaned = productName
    .replace(SIZE_WEIGHT_RE, '')
    .replace(PACKAGING_RE, '')
    .replace(EXTRA_WHITESPACE_RE, ' ')
    .replace(LEADING_TRAILING_PUNCT_RE, '')
    .trim();

  if (!cleaned) cleaned = productName.trim();

  // Title case
  return cleaned.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

function toTitleCase(str: string): string {
  return str.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

export interface WriteStats {
  brandUpdates: number;
  categoryUpdates: number;
  brandSuccesses: number;
  categorySuccesses: number;
  newBrands: string[];
  avgBrandConfidence: number;
  avgCategoryConfidence: number;
  realBrandCount: number;
  canonicalNameCount: number;
  canonicalExamples: { original: string; canonical: string }[];
  newCanonicalNames: string[];
}

export async function writeResults(
  enrichedRows: EnrichedRow[],
  sourceRows: SourceRow[],
  dryRun: boolean,
): Promise<WriteStats> {
  const supabase = getSupabase();

  // Build a lookup from id -> source row for the extra columns
  const sourceMap = new Map<number, SourceRow>();
  for (const sr of sourceRows) {
    sourceMap.set(sr.id, sr);
  }

  let brandUpdates = 0;
  let categoryUpdates = 0;
  let brandSuccesses = 0;
  let categorySuccesses = 0;
  let totalBrandConf = 0;
  let totalCatConf = 0;
  let brandConfCount = 0;
  let catConfCount = 0;
  let realBrandCount = 0;
  let canonicalNameCount = 0;
  const canonicalExamples: { original: string; canonical: string }[] = [];
  const newBrands: string[] = [];
  const newCanonicalNames: string[] = [];

  // Build upsert payloads
  const upserts: Record<string, unknown>[] = [];

  // Collect brands/canonical names to insert into brands_test
  const brandsForTable = new Map<string, boolean>(); // brand_name -> is_brand

  console.log('\n--- Row Details ---');
  for (const { row, result, fromCache } of enrichedRows) {
    const source = fromCache ? 'cache' : 'ai';

    // Brand resolution logic:
    // 1. If row already has a deterministic brand (lookup/heuristic), keep it
    // 2. If AI returned a real brand, use it
    // 3. Otherwise, use canonical_product_name as the brand field value
    let finalBrand: string | null;
    let finalIsBrand: boolean;
    let finalBrandSource: string;
    let finalBrandConfidence: number;

    const hasDeterministicBrand =
      row.brand !== null &&
      row.brand.trim() !== '' &&
      (row.brand_source === 'lookup' || row.brand_source === 'heuristic');

    if (hasDeterministicBrand) {
      // Priority 1: Keep deterministic brand
      finalBrand = row.brand;
      finalIsBrand = true;
      finalBrandSource = row.brand_source!;
      finalBrandConfidence = row.brand_confidence ?? 1.0;
    } else if (result.brand !== null) {
      // Priority 2: AI found a real brand
      finalBrand = result.brand;
      finalIsBrand = true;
      finalBrandSource = source;
      finalBrandConfidence = result.brand_confidence;
      realBrandCount++;
      // Queue for brands_test insert with is_brand = true
      if (result.brand_confidence >= 0.7) {
        brandsForTable.set(result.brand, true);
      }
    } else {
      // Priority 3: No real brand — use canonical product name
      let canonical = result.canonical_product_name;
      if (!canonical || canonical.trim() === '') {
        canonical = fallbackCanonicalName(row.product_name);
      } else {
        canonical = toTitleCase(canonical);
      }
      finalBrand = canonical;
      finalIsBrand = false;
      finalBrandSource = source;
      finalBrandConfidence = result.brand_confidence;
      canonicalNameCount++;
      newCanonicalNames.push(canonical);
      if (canonicalExamples.length < 10) {
        canonicalExamples.push({ original: row.product_name, canonical });
      }
      // Queue for brands_test insert with is_brand = false
      // Don't overwrite a real brand entry if one was already queued
      if (!brandsForTable.has(canonical)) {
        brandsForTable.set(canonical, false);
      }
    }

    const brandDisplay = finalIsBrand ? finalBrand : `${finalBrand} (canonical)`;
    const categoryDisplay = result.category;

    console.log(
      `  [${row.id}] "${row.product_name}" → brand: ${brandDisplay} (${finalBrandSource}, conf: ${finalBrandConfidence.toFixed(2)}, is_brand: ${finalIsBrand}) | category: ${categoryDisplay} (${source}, conf: ${result.category_confidence.toFixed(2)})`
    );

    brandUpdates++;
    if (finalBrand !== null) brandSuccesses++;
    totalBrandConf += finalBrandConfidence;
    brandConfCount++;

    categoryUpdates++;
    categorySuccesses++;
    totalCatConf += result.category_confidence;
    catConfCount++;

    // Merge source row data with enrichment data
    const sourceRow = sourceMap.get(row.id) ?? {};
    upserts.push({
      ...sourceRow,
      id: row.id,
      brand: finalBrand,
      brand_source: finalBrandSource,
      brand_confidence: finalBrandConfidence,
      category: result.category,
      category_source: 'ai',
      category_confidence: result.category_confidence,
    });
  }
  console.log('--- End Row Details ---\n');

  if (dryRun) {
    console.log(`[DRY RUN] Would upsert ${upserts.length} rows into test_flyer_deals_duplicate`);
    for (const u of upserts.slice(0, 10)) {
      console.log(`  Row ${u.id}: brand=${u.brand}, category=${u.category}`);
    }
    if (upserts.length > 10) {
      console.log(`  ... and ${upserts.length - 10} more`);
    }
  } else {
    // Batch upsert to test_flyer_deals_duplicate
    for (let i = 0; i < upserts.length; i += UPSERT_BATCH_SIZE) {
      const batch = upserts.slice(i, i + UPSERT_BATCH_SIZE);
      const { error } = await supabase
        .from('test_flyer_deals_duplicate')
        .upsert(batch, { onConflict: 'id' });

      if (error) {
        console.warn(`Upsert error (batch ${Math.floor(i / UPSERT_BATCH_SIZE) + 1}): ${error.message}`);
      }
    }

    console.log(`Upserted ${upserts.length} rows into test_flyer_deals_duplicate`);
  }

  // Insert brands and canonical names into brands_test with is_brand flag
  if (brandsForTable.size > 0) {
    const { data: existingBrands } = await supabase
      .from('brands_test')
      .select('brand_name');

    const existingSet = new Set(
      (existingBrands ?? []).map((b: { brand_name: string }) => b.brand_name.toLowerCase())
    );

    for (const [name, isBrand] of brandsForTable) {
      if (existingSet.has(name.toLowerCase())) {
        console.log(`  Already in brands_test: "${name}" — skipping insert`);
        continue;
      }

      const label = isBrand ? 'brand' : 'canonical name';

      if (dryRun) {
        console.log(`[DRY RUN] Would insert ${label}: "${name}" (is_brand=${isBrand})`);
        if (isBrand) {
          newBrands.push(name);
        }
      } else {
        const { error } = await supabase
          .from('brands_test')
          .insert({ brand_name: name, is_brand: isBrand });

        if (error) {
          console.warn(`Failed to insert ${label} "${name}": ${error.message}`);
        } else {
          if (isBrand) {
            newBrands.push(name);
          }
          console.log(`  Inserted ${label} into brands_test: "${name}" (is_brand=${isBrand})`);
        }
      }
    }

    const totalInserted = newBrands.length + newCanonicalNames.filter(n => !existingSet.has(n.toLowerCase())).length;
    if (totalInserted > 0) {
      console.log(`${dryRun ? '[DRY RUN] Would add' : 'Added'} ${totalInserted} entries to brands_test`);
    }
  }

  return {
    brandUpdates,
    categoryUpdates,
    brandSuccesses,
    categorySuccesses,
    newBrands,
    avgBrandConfidence: brandConfCount > 0 ? totalBrandConf / brandConfCount : 0,
    avgCategoryConfidence: catConfCount > 0 ? totalCatConf / catConfCount : 0,
    realBrandCount,
    canonicalNameCount,
    canonicalExamples,
    newCanonicalNames,
  };
}

export async function writeLookupMatches(
  rows: { id: number; brand: string | null; brand_source: string | null; brand_confidence: number | null }[],
  sourceRows: SourceRow[],
  dryRun: boolean,
): Promise<void> {
  if (rows.length === 0) return;

  const supabase = getSupabase();
  const sourceMap = new Map<number, SourceRow>();
  for (const sr of sourceRows) {
    sourceMap.set(sr.id, sr);
  }

  if (dryRun) {
    console.log(`[DRY RUN] Would upsert ${rows.length} rows with brand lookup matches`);
    return;
  }

  const upserts = rows.map((row) => {
    const sourceRow = sourceMap.get(row.id) ?? {};
    return {
      ...sourceRow,
      id: row.id,
      brand: row.brand,
      brand_source: row.brand_source,
      brand_confidence: row.brand_confidence,
    };
  });

  for (let i = 0; i < upserts.length; i += UPSERT_BATCH_SIZE) {
    const batch = upserts.slice(i, i + UPSERT_BATCH_SIZE);
    const { error } = await supabase
      .from('test_flyer_deals_duplicate')
      .upsert(batch, { onConflict: 'id' });

    if (error) {
      console.warn(`Lookup upsert error: ${error.message}`);
    }
  }

  console.log(`Upserted ${rows.length} rows with brand lookup matches into test_flyer_deals_duplicate`);
}
