import type { Database } from '@/db/client.ts';

export type MediaTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type MediaOwner =
  | 'products'
  | 'categories'
  | 'articles'
  | 'clients'
  | 'brands'
  | 'campaigns'
  | 'portfolios'
  | 'reviews'
  | 'uploads';
