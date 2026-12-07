CREATE TABLE "cs2_autoplayer_withdrawal" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wallet_address" text NOT NULL,
	"treasury_address" text NOT NULL,
	"lamports" bigint NOT NULL,
	"fee_lamports" bigint NOT NULL,
	"signature" text NOT NULL,
	"signed_transaction" text NOT NULL,
	"last_valid_block_height" bigint NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cs2_autoplayer_withdrawal_signature_unique" UNIQUE("signature")
);
--> statement-breakpoint
ALTER TABLE "cs2_autoplayer_withdrawal" ADD CONSTRAINT "cs2_autoplayer_withdrawal_wallet_address_cs2_autoplayer_wallet_address_fk" FOREIGN KEY ("wallet_address") REFERENCES "public"."cs2_autoplayer"("wallet_address") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cs2_autoplayer_pending_withdrawal_idx" ON "cs2_autoplayer_withdrawal" USING btree ("wallet_address") WHERE "cs2_autoplayer_withdrawal"."status" = 'pending';