ALTER TABLE `chapters` ADD `summary_edited` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `chapters` ADD `summary_at` integer;--> statement-breakpoint
ALTER TABLE `volumes` ADD `summary_edited` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `volumes` ADD `summary_at` integer;--> statement-breakpoint
-- 旧摘要没记过是谁写的。和某次生成结果一字不差的算模型写的，其余都当作者改过，宁可少自动更新，也不盖掉作者的字
UPDATE `chapters` SET `summary_edited` = 1 WHERE trim(`summary`) <> '' AND NOT EXISTS (
	SELECT 1 FROM `generation_jobs` j WHERE j.`chapter_id` = `chapters`.`id` AND j.`action` = 'summarize' AND j.`text` = `chapters`.`summary`
);--> statement-breakpoint
UPDATE `volumes` SET `summary_edited` = 1 WHERE trim(`summary`) <> '' AND NOT EXISTS (
	SELECT 1 FROM `generation_jobs` j WHERE j.`volume_id` = `volumes`.`id` AND j.`action` = 'summarizeVolume' AND j.`text` = `volumes`.`summary`
);
