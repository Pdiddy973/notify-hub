CREATE TABLE `states` (
	`source_id` text NOT NULL,
	`key` text NOT NULL,
	`severity` text NOT NULL,
	`since` text NOT NULL,
	`updated_at` text NOT NULL,
	`posted_severity` text,
	`posted_at` text,
	PRIMARY KEY(`source_id`, `key`),
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `sources` ADD `only_changes` integer;--> statement-breakpoint
ALTER TABLE `sources` ADD `remind_minutes` integer;