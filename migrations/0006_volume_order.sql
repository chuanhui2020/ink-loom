ALTER TABLE `volumes` ADD `order_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `volumes` ADD `summary_order_version` integer DEFAULT 0 NOT NULL;