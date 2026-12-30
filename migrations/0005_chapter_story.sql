CREATE TABLE `chapter_story` (
	`chapter_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`changes` text NOT NULL,
	FOREIGN KEY (`chapter_id`) REFERENCES `chapters`(`id`) ON UPDATE no action ON DELETE cascade
);
