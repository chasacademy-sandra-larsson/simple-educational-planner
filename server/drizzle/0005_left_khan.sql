CREATE TABLE "generation_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"schedule_id" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"name" text,
	"academic_year" text NOT NULL,
	"term_type" text NOT NULL,
	"specific_term" text NOT NULL,
	"timeout_seconds" integer,
	"message" text,
	"queued_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"finished_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "generation_jobs" ADD CONSTRAINT "generation_jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_jobs" ADD CONSTRAINT "generation_jobs_schedule_id_generated_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."generated_schedules"("id") ON DELETE set null ON UPDATE no action;