ALTER TABLE `invites` ADD `role` text DEFAULT 'author' NOT NULL;--> statement-breakpoint
ALTER TABLE `novels` ADD `blocked_at` integer;--> statement-breakpoint
ALTER TABLE `user` ADD `role` text DEFAULT 'author' NOT NULL;--> statement-breakpoint
ALTER TABLE `user` ADD `disabled_at` integer;