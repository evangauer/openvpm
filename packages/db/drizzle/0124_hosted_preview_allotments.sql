CREATE TABLE "preview_reservations" (
	"practice_id" uuid NOT NULL,
	"resource" varchar(16) NOT NULL,
	"source_key" varchar(200) NOT NULL,
	"quantity" integer NOT NULL,
	CONSTRAINT "preview_reservations_practice_id_resource_source_key_pk" PRIMARY KEY("practice_id","resource","source_key"),
	CONSTRAINT "preview_reservation_quantity" CHECK ("preview_reservations"."quantity" > 0),
	CONSTRAINT "preview_reservation_resource" CHECK ("preview_reservations"."resource" in ('ai', 'forms', 'email', 'uploadBytes'))
);
--> statement-breakpoint
ALTER TABLE "preview_reservations" ADD CONSTRAINT "preview_reservations_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;