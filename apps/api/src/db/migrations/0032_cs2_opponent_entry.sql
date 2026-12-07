CREATE TABLE "cs2_opponent_entry" (
	"arena_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"wallet_address" text NOT NULL,
	"signature" text NOT NULL,
	"entry_fee_lamports" bigint NOT NULL,
	"tx_fee_lamports" bigint,
	"entry_rent_lamports" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cs2_opponent_entry_signature_unique" UNIQUE("signature")
);
--> statement-breakpoint
ALTER TABLE "cs2_opponent_entry" ADD CONSTRAINT "cs2_opponent_entry_arena_id_arena_id_fk" FOREIGN KEY ("arena_id") REFERENCES "public"."arena"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cs2_opponent_entry" ADD CONSTRAINT "cs2_opponent_entry_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;