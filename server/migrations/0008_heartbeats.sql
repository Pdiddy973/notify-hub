CREATE TABLE `heartbeats` (
	`source_id` text NOT NULL,
	`key` text NOT NULL,
	`last_seen` text NOT NULL,
	`late_since` text,
	PRIMARY KEY(`source_id`, `key`),
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `sources` ADD `heartbeat_minutes` integer;