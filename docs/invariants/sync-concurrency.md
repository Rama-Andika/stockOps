# Sync Load, History Queries and the Login Throttle

Many PDTs push at the same moment, the receiving history of the company only grows, and the login is open to anyone who can reach the server. This page explains what keeps those three from hurting, and what breaks if a number changes. Figures were measured on a development machine with MariaDB 10.4, 200 thousand receiving documents and 600 thousand receipt lines (`npm run perf:probe` makes the same data); the real database will differ, so measure it before deciding anything.

## The session queue and the pool

A receiving session pins THREE database connections while it runs: one for the lock on the session id, one for the lock on the document number, and one for the transaction (`CONNECTIONS_PER_SESSION` in `src/server/services/sync-service.ts`; a MySQL named lock belongs to the connection that took it). The pool has `DB_POOL_LIMIT` = 15 connections (`src/server/db/client.ts`). At most `SYNC_MAX_CONCURRENT_SESSIONS` = 3 sessions run at the same time in a process, across ALL pushes; the others wait in line (`src/server/db/limiter.ts`, first come first served), which makes them slower but never makes them fail. Three sessions hold 9 connections and leave 6 for downloads and logins, which need one for a moment.

Without the queue, 8 pushes at once took 20 seconds and half of them failed with `SERVER_ERROR`, and 12 at once failed completely: every connection belonged to a session that was waiting for one more, and nothing moved until a lock timed out (10 seconds). `tests/server/sync-concurrency.test.ts` pushes 12 sessions at once and fails on the old code; `tests/unit/pool-limits.test.ts` fails when the running sessions would leave fewer than 4 connections free. If you raise `SYNC_MAX_CONCURRENT_SESSIONS` or add a connection to a session, raise the pool with it. The queue is per process because each process has its own pool. One MariaDB server may serve several tenants, each with its own pool: keep `max_connections` above tenants times 15.

The log line `push selesai` carries `durationMs` (the whole push) and `waitedMs` (the time its sessions stood in the queue). The device sends up to 200 sessions per push and nginx waits 120 seconds; the size stays 200 until these two numbers from real pushes show that it should come down.

## Finding sessions that are already stored

A device whose answer never arrived sends the same session again, and the server must answer with the document that exists, not make a second one. The marker is in `pos_receive.note`, which has no index, so every lookup reads all PDT documents. `syncPush` therefore asks ONCE for all sessions of the push (`findExistingReceives`: one query with one pattern per session, exact match made again in JS) instead of twice per session. What the lookup cannot see is a session stored by ANOTHER push after the lookup; the check inside the transaction finds it by looking only at documents whose id is newer than the start of the push minus 5 minutes (`IDEMPOTENCY_WINDOW_MS`; receive ids hold the time, so that is a scan of the newest few). A failing lookup fails the whole push on purpose, because going on without it would store a session twice. `tests/server/sync-replay-lookup.test.ts` covers replays, two simultaneous pushes of one session, and one push that carries a session twice.

What is left is one scan of the PDT documents per push, whatever the number of sessions: about 3 seconds for one session on 200 thousand documents. Only an index on `note` would remove it, and an index cannot serve a pattern with a "%" in front, which is what makes the lookup tolerant of text that admin appends to a note.

## What was already received

Two queries sum the receipt lines of PO lines: the check of a session in `planSession`, and the download in `getReceivedAggregate` (`src/server/services/pull-service.ts`). Both also filter on `item_master_id`, because `pos_receive_item` has an index on that column and none on `purchase_item_id`: for three PO lines the sum went from 4 seconds to 12 milliseconds. The download only sums the lines of POs with status CHECKED, the ones it sends, which keeps the result at the size of the open POs (10 thousand entries instead of 200 thousand and about 125 MB in this Map); its time barely changes: without the new indexes 1.8 seconds for the whole history against 2.3 for the open POs, and with them 3.6 against 2.3.

Both queries rest on one assumption: a receipt line carries the item of its PO line. Every document this app writes does, because `planSession` refuses a line whose item differs from its PO line. For documents of the admin system it must be checked once: the last query of `scripts/sql/stockops-indexes-check.sql` counts the receipt lines that break it and must answer 0. A line that breaks it is not counted, so the received qty would be too low and an over-receive could be missed. `tests/server/sync-replay-lookup.test.ts` and `tests/server/pull-aggregate.test.ts` each hold a test that documents this.

## The two indexes

`scripts/sql/stockops-indexes.sql` creates `idx_stockops_receive_item_purchase_item` on `pos_receive_item (purchase_item_id)` and `idx_stockops_receive_prefix_counter` on `pos_receive (prefix_number, counter)`. Measured: the sum for three PO lines 4 s to 4 ms, and the "last document number of the month" (read while the numbering lock is held, so it serializes every push of that month) 0.4 s to 1 ms. They are the only exception to "never alter the admin schema": they are made by hand by the owner or the ERP's DBA, never by the application, and the application must stay correct without them. The test schema gets them from the same file (`scripts/lib/test-db.mjs`), and `tests/server/stockops-indexes.test.ts` ties the file to the schema. The files are written for MySQL 5.7, MySQL 8 and MariaDB (no `IF NOT EXISTS`) and ask for an online build (`ALGORITHM=INPLACE, LOCK=NONE`) so that they fail instead of locking a table that cannot be built online.

Draft of the request to the DBA, per StockOps database (Bahasa Indonesia):

- Jalankan `scripts/sql/stockops-indexes-check.sql` (hanya membaca) dan kirimkan hasil keempat kueri: versi server, engine dan ukuran tabel, indeks yang sudah ada, dan jumlah baris penerimaan yang itemnya berbeda dari item baris PO-nya. Angka terakhir harus 0.
- Bila engine tabel InnoDB dan angka terakhir 0, jalankan `scripts/sql/stockops-indexes.sql` (dua `CREATE INDEX`, online, tanpa mengunci tabel). Bila perintah gagal karena tidak bisa online, jangan dipaksa: tentukan jendela perawatan lebih dulu.
- Periksa hasilnya dengan `EXPLAIN SELECT purchase_item_id, SUM(qty) FROM pos_receive_item WHERE purchase_item_id IN (1, 2) GROUP BY purchase_item_id` (kolom `key` harus memuat `idx_stockops_receive_item_purchase_item`) dan `EXPLAIN SELECT MAX(counter) FROM pos_receive WHERE prefix_number = 'IN1025'` (kolom `key` harus memuat `idx_stockops_receive_prefix_counter`).
- Setiap INSERT ke dua tabel itu kini menulis satu entri indeks tambahan; ini harga yang diterima. Untuk membatalkan: `scripts/sql/stockops-indexes-rollback.sql`.

## Writing the lines of a document

The lines of a document are inserted 500 per statement (`RECEIVE_ITEM_INSERT_CHUNK`), not one by one: a session may hold 5000 lines, and one statement per line is one trip to the database per line while the numbering lock is held. The ids are handed out in the order of the lines and a replay pairs stored rows with the lines of the payload by that order, so the chunks must keep it (`tests/server/sync-many-lines.test.ts` stores 1203 lines and replays them).

## The login throttle

`loginOnline` slows down guessing of passwords (`src/server/services/login-throttle.ts`). The count is per login ID, in the memory of one process: the first 3 failures of an ID cost nothing, each failure after that makes the next attempt wait 1, 2, 4 ... seconds up to 60, and during the wait even the right password is refused (otherwise a guesser could keep trying while "waiting"). A success clears the count, a count is forgotten after 15 minutes without a failure, and at most 5000 IDs are remembered so that random IDs cannot grow the memory. The answer is `RATE_LIMITED` with the seconds left; the device only shows the `message` of a failed login, so older devices cope.

The ID is normalized before it is counted (lower case, no accents, no outer spaces), because `sysuser.login_id` is compared with the case-insensitive, accent-insensitive collation `latin1_swedish_ci` that ignores spaces at the end: "Admin", "ADMIN", " admin " and "admín" are the same user, and a count per exact text would start again at zero with every change of a capital letter. An ID that does not exist is counted too, so nobody can tell which IDs are real. A database failure is not counted: it is not the user's mistake. One warning line is logged per counted failure from the 4th on (never the password), and refused attempts are not logged, so an attack cannot flood the log.

It is deliberately NOT per IP address. The app is deployed with and without Docker, behind a proxy and straight on the LAN, and a header with the client address can only be trusted in some of those setups. The price: someone outside can make one ID wait, up to 60 seconds at a time, by failing on purpose. Restarting the server clears every count, which is the way out if that happens to a real user. The throttle is off under Vitest, because the existing tests fail logins on purpose and many times with the same ID; `tests/server/login-throttle.test.ts` passes its own throttle with the real numbers.

## On the device

The device reads the master data of all lines of a PO with one `bulkGet` (`getPurchaseDetail`, which a live query runs again at every change of a table it touched) and reads the PO lines once. `markSynced` and `deleteSyncedSessions` write in bulk. `tests/integration/local-repo-bulk.test.ts` counts the reads and keeps the results the same.

## Measuring

`npm run perf:probe` fills the DEVELOPMENT database with made-up history and prints how long a push of one session, the download aggregate and 12 simultaneous pushes take, before and after the filling; `npm run perf:probe -- --clean` removes exactly the rows it made (rows marked `PERF`, and the documents of its own pushes, whose sessions start with `perf-probe-`). It reads `.env` only, and it refuses to run unless `DB_HOST` is this computer and the environment is not staging or production (`scripts/lib/perf-guard.mjs`). It needs the demo data first (`npm run db:seed`). It is not part of `npm test`: `vitest.perf.config.ts` and files ending in `.perf.ts` keep it apart, and it has no pass or fail limit, because a limit that is right on one machine is wrong on another. The made-up ids sit in the PDT range but at a time long past, so they never meet an id the app mints now.

On the data above, with both indexes in place: one session 52 ms before the filling and 3.1 seconds after (the lookup of stored sessions is the biggest part of it: that query alone took 3 to 5 seconds on this data), and 12 simultaneous pushes 122 ms before and 4.9 seconds after, none failing.
