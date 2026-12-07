CREATE TABLE "cs2_autoplayer" (
	"wallet_address" text PRIMARY KEY NOT NULL,
	"sealed_seed" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
