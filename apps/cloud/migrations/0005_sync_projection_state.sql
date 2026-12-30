-- 0005_sync_projection_state.sql
-- 记录同步事件的书院投影完成时间（B-01）：
-- 仅当投影全部落库后才写入 projected_at_ms 并返回 ACK；
-- 若投影中途异常，客户端重试同一 client_event_id 会检测到 projected_at_ms IS NULL
-- 并使用库内权威事件内容补跑幂等投影，避免事件已 ACK 但书院投影永久丢失。

ALTER TABLE sync_events ADD COLUMN projected_at_ms INTEGER;

UPDATE sync_events SET projected_at_ms = received_at_ms WHERE projected_at_ms IS NULL;
