import { getSupabase } from './supabaseClient';
import { DealRow, SourceRow } from './types';

const BATCH_SIZE = 500;

export async function lookupBrandsFromTable(rows: DealRow[]): Promise<{ matched: DealRow[]; unmatched: DealRow[] }> {
  const supabase = getSupabase();

  // Fetch all known brands (real brands only — exclude canonical names marked is_brand=false)
  const { data: brandRows, error } = await supabase
    .from('brands_test')
    .select('brand_name')
    .or('is_brand.eq.true,is_brand.is.null');

  if (error || !brandRows) {
    console.warn(`Warning: Could not fetch brands_test: ${error?.message}`);
    return { matched: [], unmatched: rows };
  }

  const knownBrands = brandRows.map((b: { brand_name: string }) => b.brand_name);
  // Sort longest first so we match the most specific brand
  knownBrands.sort((a, b) => b.length - a.length);

  const matched: DealRow[] = [];
  const unmatched: DealRow[] = [];

  for (const row of rows) {
    const needsBrand = !row.brand || row.brand.trim() === '';
    if (!needsBrand) {
      unmatched.push(row);
      continue;
    }

    const nameLower = row.product_name.toLowerCase();
    const found = knownBrands.find((b) => nameLower.includes(b.toLowerCase()));

    if (found) {
      row.brand = found;
      row.brand_source = 'lookup';
      row.brand_confidence = 1.0;
      console.log(`  [${row.id}] "${row.product_name}" → brand: ${found} (lookup from brands_test)`);
      matched.push(row);
    } else {
      unmatched.push(row);
    }
  }

  if (matched.length > 0) {
    console.log(`Brand lookup matched ${matched.length} rows from brands_test`);
  }

  return { matched, unmatched };
}

export async function fetchUnenriched(sourceTable: string = 'flyer_deals', limit?: number): Promise<{ sourceRows: SourceRow[]; dealRows: DealRow[] }> {
  const supabase = getSupabase();
  const allRows: SourceRow[] = [];
  let offset = 0;
  const maxRows = limit ?? Infinity;

  while (allRows.length < maxRows) {
    const batchLimit = Math.min(BATCH_SIZE, maxRows - allRows.length);

    const { data, error } = await supabase
      .from(sourceTable)
      .select('*')
      .range(offset, offset + batchLimit - 1);

    if (error) {
      throw new Error(`Failed to fetch rows from ${sourceTable}: ${error.message}`);
    }

    if (!data || data.length === 0) break;

    allRows.push(...(data as SourceRow[]));
    offset += data.length;

    if (data.length < batchLimit) break;
  }

  console.log(`Fetched ${allRows.length} rows from ${sourceTable}`);

  // Convert source rows to DealRows (no enrichment data yet)
  const dealRows: DealRow[] = allRows.map((row) => ({
    id: row.id,
    product_name: row.product_name,
    brand: null,
    category: null,
    brand_source: null,
    category_source: null,
    brand_confidence: null,
    category_confidence: null,
  }));

  return { sourceRows: allRows, dealRows };
}
