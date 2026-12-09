ALTER TABLE "orders" ADD COLUMN "shipping_quotes" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_quoted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "distribution_company_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_carrier" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_cost" numeric(10, 2);