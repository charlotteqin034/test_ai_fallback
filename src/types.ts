export interface SourceRow {
  id: number;
  product_name: string;
  product_price: number | null;
  product_size: string | null;
  product_description: string | null;
  [key: string]: unknown; // other columns from flyer_deals
}

export interface DealRow {
  id: number;
  product_name: string;
  brand: string | null;
  category: string | null;
  brand_source: string | null;
  category_source: string | null;
  brand_confidence: number | null;
  category_confidence: number | null;
}

export interface EnrichmentResult {
  brand: string | null;
  brand_confidence: number;
  canonical_product_name: string | null;
  category: string;
  category_confidence: number;
}

export interface EnrichedRow {
  row: DealRow;
  result: EnrichmentResult;
  fromCache: boolean;
}

export const VALID_CATEGORIES = [
  'PRODUCE', 'MEAT', 'SEAFOOD', 'DELI', 'BAKERY', 'DAIRY',
  'FROZEN', 'PANTRY', 'SNACKS', 'BEVERAGES', 'ALCOHOL',
  'HOUSEHOLD', 'HEALTH_BEAUTY', 'BABY', 'PET',
  'PREPARED_FOODS', 'ORGANIC_NATURAL', 'SEASONAL',
] as const;

export type ValidCategory = typeof VALID_CATEGORIES[number];
