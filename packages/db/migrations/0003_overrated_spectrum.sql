CREATE INDEX "activity_log_entity_id_created_at_index" ON "activity_log" USING btree ("entity_id","created_at");--> statement-breakpoint
CREATE INDEX "contacts_last_inbound_at_index" ON "contacts" USING btree ("last_inbound_at" desc nulls last);--> statement-breakpoint
CREATE INDEX "conversations_last_message_at_index" ON "conversations" USING btree ("last_message_at" desc nulls last);