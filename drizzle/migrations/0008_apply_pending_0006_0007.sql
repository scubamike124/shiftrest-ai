-- Carrier only: runs the already tracked pending migrations 0006_ai_reservations and
-- 0007_store_server_sync, which the migrator applies first in this same transaction.
-- This file itself changes no table, function, policy or permission.
NOTIFY pgrst, 'reload schema';