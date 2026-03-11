import 'dotenv/config';
import { fetchUnenriched, lookupBrandsFromTable } from './fetchUnenriched';
import { enrichRows, getApiCallCount } from './aiEnricher';
import { ensureCacheTable, getCacheStats } from './cacheLayer';
import { writeResults, writeLookupMatches } from './writeResults';
import { getSupabase } from './supabaseClient';

// ──── Configuration ────────────────────────────────────────
// Change these values directly to control behaviour without CLI flags.
// CLI flags (--dry-run, --limit N) will override these defaults.
const DRY_RUN = false;
const ROW_LIMIT: number | undefined = 10; // set to e.g. 50 for testing
const SOURCE_TABLE: 'flyer_deals' | 'test_flyer_deals_duplicate' | 'test_edge_cases' = 'test_edge_cases';
// ────────────────────────────────────────────────────────────

function parseArgs(): { dryRun: boolean; limit?: number; sourceTable: string } {
  const args = process.argv.slice(2);
  let dryRun = DRY_RUN;
  let limit: number | undefined = ROW_LIMIT;
  let sourceTable: string = SOURCE_TABLE;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') {
      dryRun = true;
    } else if (args[i] === '--limit' && args[i + 1]) {
      limit = parseInt(args[i + 1], 10);
      if (isNaN(limit) || limit <= 0) {
        console.error('--limit must be a positive number');
        process.exit(1);
      }
      i++;
    } else if (args[i] === '--source' && args[i + 1]) {
      sourceTable = args[i + 1];
      i++;
    }
  }

  return { dryRun, limit, sourceTable };
}

async function ensureIsBrandColumn(): Promise<void> {
  const supabase = getSupabase();

  // Check if the is_brand column already exists on brands_test
  const { error: checkError } = await supabase
    .from('brands_test')
    .select('is_brand')
    .limit(1);

  if (!checkError) {
    // Backfill any existing brands that have is_brand = NULL → true
    const { data: backfilled } = await supabase
      .from('brands_test')
      .update({ is_brand: true })
      .is('is_brand', null)
      .select('brand_name');

    if (backfilled && backfilled.length > 0) {
      console.log(`Backfilled is_brand=true on ${backfilled.length} existing brands in brands_test`);
    }
    console.log('is_brand column exists on brands_test');
    return;
  }

  // Column doesn't exist — try to create it via exec_sql RPC
  const { error: rpcError } = await supabase.rpc('exec_sql', {
    query: `ALTER TABLE brands_test ADD COLUMN IF NOT EXISTS is_brand BOOLEAN DEFAULT true;`,
  });

  if (rpcError) {
    console.error(
      '\n=== MISSING COLUMN ===\n' +
      'The is_brand column does not exist on brands_test and could not be created automatically.\n' +
      'Please run this SQL in the Supabase SQL Editor:\n\n' +
      '  ALTER TABLE brands_test ADD COLUMN IF NOT EXISTS is_brand BOOLEAN DEFAULT true;\n\n' +
      `RPC error: ${rpcError.message}\n` +
      '======================\n'
    );
    process.exit(1);
  }

  console.log('Created is_brand column on brands_test');
}

async function main(): Promise<void> {
  const startTime = Date.now();
  const { dryRun, limit, sourceTable } = parseArgs();

  if (dryRun) {
    console.log('=== DRY RUN MODE — no database writes will be made ===\n');
  }
  console.log(`Source table: ${sourceTable}\n`);

  // Ensure is_brand column exists on brands_test and cache table exists
  await ensureIsBrandColumn();
  await ensureCacheTable();

  // Fetch rows from source table
  const { sourceRows, dealRows } = await fetchUnenriched(sourceTable, limit);

  if (dealRows.length === 0) {
    console.log('No rows to process. Exiting.');
    return;
  }

  // Step 1: Try to match brands from brands_test table first
  console.log('\nChecking brands_test for known brand matches...');
  const { matched: brandMatched, unmatched: needsAi } = await lookupBrandsFromTable(dealRows);

  // Write brand lookup matches to test_flyer_deals_duplicate
  await writeLookupMatches(brandMatched, sourceRows, dryRun);

  // Step 2: Send remaining rows to AI
  console.log(`\nStarting AI enrichment for ${needsAi.length} rows (${brandMatched.length} already matched via lookup)...\n`);

  // Run AI enrichment with caching
  const enrichedRows = await enrichRows(needsAi);

  // Write results to test_flyer_deals_duplicate
  const stats = await writeResults(enrichedRows, sourceRows, dryRun);

  // Print summary
  const { cacheHits, cacheMisses } = getCacheStats();
  const totalCacheLookups = cacheHits + cacheMisses;
  const cacheHitRate = totalCacheLookups > 0 ? ((cacheHits / totalCacheLookups) * 100).toFixed(1) : '0.0';
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log('\n========== ENRICHMENT SUMMARY ==========');
  console.log(`Source: ${sourceTable} → Target: test_flyer_deals_duplicate`);
  console.log(`Total rows fetched:         ${dealRows.length}`);
  console.log(`Brands matched via lookup:  ${brandMatched.length}`);
  console.log(`Rows sent to AI:            ${enrichedRows.length}`);
  console.log(`Brand enrichment needed:    ${stats.brandUpdates} (${stats.brandUpdates > 0 ? ((stats.brandSuccesses / stats.brandUpdates) * 100).toFixed(1) : '0.0'}% success)`);
  console.log(`Category enrichment needed: ${stats.categoryUpdates} (${stats.categoryUpdates > 0 ? ((stats.categorySuccesses / stats.categoryUpdates) * 100).toFixed(1) : '0.0'}% success)`);
  console.log(`Real brands (is_brand=true):  ${stats.realBrandCount + brandMatched.length}`);
  console.log(`Canonical names (is_brand=false): ${stats.canonicalNameCount}`);
  console.log(`Avg brand confidence:       ${stats.avgBrandConfidence.toFixed(3)}`);
  console.log(`Avg category confidence:    ${stats.avgCategoryConfidence.toFixed(3)}`);
  console.log(`Cache hit rate:             ${cacheHitRate}% (${cacheHits}/${totalCacheLookups})`);
  console.log(`Total OpenAI API calls:     ${getApiCallCount()}`);

  if (stats.newBrands.length > 0) {
    console.log(`New brands added:           ${stats.newBrands.length}`);
    for (const brand of stats.newBrands) {
      console.log(`  - ${brand}`);
    }
  } else {
    console.log(`New brands added:           0`);
  }

  if (stats.newCanonicalNames.length > 0) {
    console.log(`\nNew unbranded entries:      ${stats.newCanonicalNames.length}`);
    for (const name of stats.newCanonicalNames.slice(0, 10)) {
      console.log(`  - ${name}`);
    }
    if (stats.newCanonicalNames.length > 10) {
      console.log(`  ... and ${stats.newCanonicalNames.length - 10} more`);
    }
  } else {
    console.log(`New unbranded entries:      0`);
  }

  if (stats.canonicalExamples.length > 0) {
    console.log(`\n--- Canonical Product Name Samples ---`);
    for (const ex of stats.canonicalExamples) {
      console.log(`  "${ex.original}" → "${ex.canonical}"`);
    }
    console.log(`--- End Samples ---`);
  }

  console.log(`Total runtime:              ${elapsed}s`);
  console.log('=========================================');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
