ALTER TABLE `updates` ADD `action` text DEFAULT 'update' NOT NULL;--> statement-breakpoint
ALTER TABLE `updates` ADD `trigger` text;--> statement-breakpoint
ALTER TABLE `updates` ADD `from_version` text;--> statement-breakpoint
ALTER TABLE `updates` ADD `to_version` text;--> statement-breakpoint
ALTER TABLE `updates` ADD `backup_path` text;--> statement-breakpoint
ALTER TABLE `updates` ADD `error` text;--> statement-breakpoint
ALTER TABLE `updates` ADD `finished_at` text;