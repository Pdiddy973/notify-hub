CREATE TABLE `posted_states` (
	`source_id` text NOT NULL,
	`key` text NOT NULL,
	`channel_id` text NOT NULL,
	`severity` text NOT NULL,
	`posted_at` text NOT NULL,
	`delivery_id` integer NOT NULL,
	PRIMARY KEY(`source_id`, `key`, `channel_id`),
	FOREIGN KEY (`source_id`,`key`) REFERENCES `states`(`source_id`,`key`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `posted_states_delivery_idx` ON `posted_states` (`delivery_id`);--> statement-breakpoint
CREATE TABLE `states` (
	`source_id` text NOT NULL,
	`key` text NOT NULL,
	`severity` text NOT NULL,
	`since` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`source_id`, `key`),
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `deliveries` ADD `state_key` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `state_severity` text;--> statement-breakpoint
ALTER TABLE `sources` ADD `only_changes` integer;--> statement-breakpoint
ALTER TABLE `sources` ADD `remind_minutes` integer;