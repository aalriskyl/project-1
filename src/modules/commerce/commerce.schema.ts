import { z } from '@hono/zod-openapi';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';

const CartLineSchema = z.object({
  productId: z.uuid(),
  slug: z.string(),
  name: z.string(),
  sku: z.string().nullable(),
  priceIdr: z.number().int(),
  quantity: z.number().int().positive(),
  stock: z.number().int().nonnegative(),
  requiresQuote: z.boolean(),
  weightKg: z.string().nullable(),
}).openapi('CartLine');

export const CartViewSchema = z.object({
  lines: z.array(CartLineSchema),
  subtotalIdr: z.number().int(),
  totalWeightKg: z.number(),
}).openapi('CartView');

export const CartViewEnvelopeSchema = createSuccessEnvelopeSchema(CartViewSchema, 'CartViewEnvelope');

export const AddCartItemBodySchema = z.strictObject({
  productId: z.uuid(),
  quantity: z.number().int().positive(),
}).openapi('AddCartItemBody');

export const UpdateCartItemBodySchema = z.strictObject({
  quantity: z.number().int().positive(),
}).openapi('UpdateCartItemBody');

export const CheckoutBodySchema = z.strictObject({
  provinceCode: z.string().trim().min(1).max(10),
  shippingRecipient: z.string().trim().min(2).max(120),
  shippingPhone: z.string().trim().min(3).max(40),
  shippingAddress: z.string().trim().min(5).max(500),
  taxNpwp: z.string().trim().max(40).optional(),
  customerNotes: z.string().trim().max(2000).optional(),
  customerEmail: z.email().optional(),
  customerName: z.string().trim().max(120).optional(),
}).openapi('CheckoutBody');

export const IdempotencyKeyHeaderSchema = z.object({
  'Idempotency-Key': z.string().trim().min(8).max(128),
}).openapi('CommerceIdempotencyHeaders');

export const CheckoutResultSchema = z.object({
  order: z.any(),
  payment: z.any().nullable(),
  retryable: z.boolean(),
}).openapi('CheckoutResult');

export const CheckoutResultEnvelopeSchema = createSuccessEnvelopeSchema(CheckoutResultSchema, 'CheckoutResultEnvelope');

export const OrderSchema = z.any().openapi('Order');
export const OrderEnvelopeSchema = createSuccessEnvelopeSchema(OrderSchema, 'OrderEnvelope');

export const OrderListEnvelopeSchema = createSuccessEnvelopeSchema(z.array(z.any()), 'OrderListEnvelope');

export const ApproveQuoteBodySchema = z.strictObject({
  shippingIdr: z.number().int().nonnegative(),
  discountIdr: z.number().int().nonnegative(),
  notes: z.string().trim().max(2000).optional(),
}).openapi('ApproveQuoteBody');

export const WebhookBodySchema = z.any().openapi('PaymentWebhookBody');