CREATE TABLE `failures` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	`message` text NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`http_status` integer,
	`request_id` text,
	`outcome` text NOT NULL,
	`author_id` text,
	`job_id` text,
	`action` text,
	`provider_name` text NOT NULL,
	`model_label` text,
	FOREIGN KEY (`author_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `failures_time` ON `failures` (`created_at`);