-- Read-only checks to run BEFORE stockops-indexes.sql, in the StockOps database. Nothing here
-- changes data or structure. Send the result of all four queries with the request.

-- 1) The server version. MySQL 5.7, MySQL 8 and MariaDB all run stockops-indexes.sql.
SELECT VERSION() AS server_version;

-- 2) The engine and the size of the two tables. The index is built online only for InnoDB; a
--    MyISAM table makes the CREATE INDEX fail (on purpose) instead of locking the table.
SELECT table_name, engine, table_rows
FROM information_schema.tables
WHERE table_schema = DATABASE() AND table_name IN ('pos_receive_item', 'pos_receive');

-- 3) The indexes these tables have now. If idx_stockops_receive_item_purchase_item or
--    idx_stockops_receive_prefix_counter is already listed, skip its CREATE INDEX statement.
SELECT table_name, index_name, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS index_columns
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name IN ('pos_receive_item', 'pos_receive')
GROUP BY table_name, index_name
ORDER BY table_name, index_name;

-- 4) The assumption behind two StockOps queries: a receipt line carries the item of its PO
--    line. The answer must be 0. Any other number: send the result and do not rely on the
--    "qty already received" figure until it is explained. This query reads the whole of
--    pos_receive_item once, so run it outside busy hours.
SELECT COUNT(*) AS receipt_lines_with_another_item
FROM pos_receive_item r
JOIN pos_purchase_item pi ON pi.purchase_item_id = r.purchase_item_id
WHERE r.item_master_id <> pi.item_master_id;
