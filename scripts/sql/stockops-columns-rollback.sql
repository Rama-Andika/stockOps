-- Removes what stockops-columns.sql (or the application at start-up) added. Run by hand, only when
-- StockOps is being taken off this database, and STOP STOCKOPS FIRST: a running server does not
-- add them again, so every send and every transfer download fails until it is restarted. A start
-- adds them back. Without them a re-sent document can no longer be told apart from a new one.

ALTER TABLE pos_receive DROP INDEX uq_stockops_receive_session, DROP COLUMN pdt_session_id;

ALTER TABLE pos_transfer DROP INDEX uq_stockops_transfer_session, DROP COLUMN pdt_session_id, DROP COLUMN pdt_doc_type;
