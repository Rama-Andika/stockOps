-- StockOps: three columns and two unique indexes on tables of the admin (ERP) database.
--
-- The application adds these by itself when the server starts. Run this file by hand only when the
-- application's database user has no ALTER right. Skip a statement whose column or index exists.
-- ALGORITHM=INPLACE, LOCK=NONE asks for an online change that does not block the admin system.
-- To undo: stockops-columns-rollback.sql.

ALTER TABLE pos_receive ADD COLUMN pdt_session_id VARCHAR(64) NULL, ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE pos_receive ADD UNIQUE KEY uq_stockops_receive_session (pdt_session_id), ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE pos_transfer ADD COLUMN pdt_session_id VARCHAR(64) NULL, ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE pos_transfer ADD COLUMN pdt_doc_type VARCHAR(3) NULL, ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE pos_transfer ADD UNIQUE KEY uq_stockops_transfer_session (pdt_session_id), ALGORITHM=INPLACE, LOCK=NONE;
