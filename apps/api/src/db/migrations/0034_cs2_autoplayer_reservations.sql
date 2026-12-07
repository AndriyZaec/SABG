ALTER TABLE "cs2_opponent_entry" DROP CONSTRAINT "cs2_opponent_entry_pkey";--> statement-breakpoint
ALTER TABLE "cs2_opponent_entry" ADD CONSTRAINT "cs2_opponent_entry_arena_id_wallet_address_pk" PRIMARY KEY("arena_id","wallet_address");--> statement-breakpoint
ALTER TABLE "cs2_autoplayer" ADD COLUMN "reserved_arena_id" uuid;--> statement-breakpoint
ALTER TABLE "cs2_autoplayer" ADD CONSTRAINT "cs2_autoplayer_reserved_arena_id_arena_id_fk" FOREIGN KEY ("reserved_arena_id") REFERENCES "public"."arena"("id") ON DELETE set null ON UPDATE no action;
