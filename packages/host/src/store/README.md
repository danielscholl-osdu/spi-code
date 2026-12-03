# Store

The host calls `openStore(path)` once and owns the migrated connection; the
`create*Store` factories borrow it and never migrate, close or configure it.
`openRunStore(path)` is the owning wrapper for other processes, such as the desktop
smoke and the crash tests.

The connection uses WAL and `synchronous=FULL`, and opening fails if WAL cannot be
enabled. That is what keeps committed rows across a `SIGKILL`. It does not protect
against a second host process or manual database changes.

On Windows, a killed host's `-shm` mapping can outlast its reported exit, and then an open
fails with SQLite error 1546. There, `openStore` retries that error while it opens the
connection and enters WAL, for up to `SHM_RELEASE_WAIT_MS`, and then migrates once
(`shm.ts`, and `docs/notes/spicode-rj5b-windows-shm.md`).

A store read error propagates. It never proves an empty record, a successful read
or lease ownership.

The crash tests run the compiled store in a child process: build the host
(`pnpm --filter @spi-code/host build`) before running one alone.
