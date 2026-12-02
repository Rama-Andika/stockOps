-- Undoes stockops-indexes.sql. Run by hand, as the database administrator, against the same
-- StockOps database. Dropping an index is quick and does not change any row; StockOps then
-- goes back to the slower lookups it was written to survive. If an index does not exist, that
-- statement fails and the next one can still be run.

DROP INDEX idx_stockops_receive_item_purchase_item ON pos_receive_item;

DROP INDEX idx_stockops_receive_prefix_counter ON pos_receive;
