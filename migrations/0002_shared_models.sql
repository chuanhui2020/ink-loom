-- 供应商改为全站共用，不再记在某个账号名下。只留管理员配置的，普通作者自己填的 Key 不能拿来给别人用。
-- D1 上不能关外键，直接删 ai_providers 会级联删掉模型。所以连子表一起建新的，先删子表再删父表。
CREATE TABLE `site_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `__new_ai_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`protocol` text NOT NULL,
	`base_url` text NOT NULL,
	`region` text NOT NULL,
	`key_cipher` text NOT NULL,
	`key_hint` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_ai_providers` (`id`, `name`, `protocol`, `base_url`, `region`, `key_cipher`, `key_hint`, `created_at`)
SELECT `id`, `name`, `protocol`, `base_url`, `region`, `key_cipher`, `key_hint`, `created_at` FROM `ai_providers`
WHERE `author_id` IN (SELECT `id` FROM `user` WHERE `role` = 'admin');--> statement-breakpoint
CREATE TABLE `__new_ai_models` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`model_name` text NOT NULL,
	`label` text NOT NULL,
	`caps` text NOT NULL,
	`price` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`provider_id`) REFERENCES `__new_ai_providers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_ai_models` (`id`, `provider_id`, `model_name`, `label`, `caps`, `price`, `created_at`)
SELECT `id`, `provider_id`, `model_name`, `label`, `caps`, `price`, `created_at` FROM `ai_models`
WHERE `provider_id` IN (SELECT `id` FROM `__new_ai_providers`);--> statement-breakpoint
CREATE TABLE `__new_action_defaults` (
	`author_id` text NOT NULL,
	`action` text NOT NULL,
	`model_id` text NOT NULL,
	`params` text DEFAULT '{}' NOT NULL,
	PRIMARY KEY(`author_id`, `action`),
	FOREIGN KEY (`author_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`model_id`) REFERENCES `__new_ai_models`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_action_defaults` (`author_id`, `action`, `model_id`, `params`)
SELECT `author_id`, `action`, `model_id`, `params` FROM `action_defaults`
WHERE `model_id` IN (SELECT `id` FROM `__new_ai_models`);--> statement-breakpoint
DROP TABLE `action_defaults`;--> statement-breakpoint
DROP TABLE `ai_models`;--> statement-breakpoint
DROP TABLE `ai_providers`;--> statement-breakpoint
ALTER TABLE `__new_ai_providers` RENAME TO `ai_providers`;--> statement-breakpoint
ALTER TABLE `__new_ai_models` RENAME TO `ai_models`;--> statement-breakpoint
ALTER TABLE `__new_action_defaults` RENAME TO `action_defaults`;--> statement-breakpoint
CREATE INDEX `models_provider` ON `ai_models` (`provider_id`);
