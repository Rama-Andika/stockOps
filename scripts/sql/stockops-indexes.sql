-- StockOps: two indexes on tables of the admin (ERP) database.
--
-- WHY. Both tables hold the whole receiving history of the company, and neither has an index for
-- the two lookups StockOps makes on every pushed document (measured on 200 thousand documents
-- and 600 thousand receipt lines):
--   pos_receive_item.purchase_item_id   "qty already received for this PO line"   4 s  -> 4 ms
--   pos_receive (prefix_number,counter) "last document number of the month"      0.4 s -> 1 ms
-- The application works without them, only slower; docs/invariants/sync-concurrency.md explains
-- the numbers and the trade-off (every INSERT into these tables writes one more index entry).
--
-- HOW TO RUN. By hand, as the database administrator, once per StockOps database, NEVER by the
-- application. Run stockops-indexes-check.sql first: it shows the server version, the table
-- engine, and which of these indexes exist already (skip a statement whose index exists).
-- ALGORITHM=INPLACE, LOCK=NONE asks for an online build that does not block the admin system
-- writing to the table. If the server cannot do that (for example the table is MyISAM) the
-- statement FAILS instead of locking the table, and nothing is changed: decide then when to run it.
-- To undo: stockops-indexes-rollback.sql.
--
-- Written for MySQL 5.7, MySQL 8 and MariaDB: no IF NOT EXISTS (MySQL 5.7 does not know it).

CREATE INDEX idx_stockops_receive_item_purchase_item ON pos_receive_item (purchase_item_id) ALGORITHM=INPLACE LOCK=NONE;

CREATE INDEX idx_stockops_receive_prefix_counter ON pos_receive (prefix_number, counter) ALGORITHM=INPLACE LOCK=NONE;
