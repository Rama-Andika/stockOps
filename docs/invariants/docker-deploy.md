# Docker deploy

`docker-compose.yml` ships in the root of every release package (`PAYLOAD` in `scripts/deploy/package-release.mjs`, and `tests/unit/docker-compose.test.ts` locks its shape). There is deliberately NO Dockerfile: the app is built on the build computer, because the tenant's base path is baked into `dist/`, so the container only runs the stock `node:22-slim` image against the release folder, which is bind-mounted at `/app`. One compose project is one deployment (one tenant, one environment); the plain `npm run serve:<env>` route in `scripts/deploy/package-flow.mjs` stays valid for servers without Docker and is not replaced by this.

Variables come from two places. `stockops.env`, two folders above the release folder (`<deploy folder>/stockops.env`, never inside a package), holds `PORT`, `TZ`, `DB_*`, `CREDENTIAL_HMAC_SECRET` and `APP_ENV` (`staging` or `production`), and is read twice: `--env-file` fills `${PORT}` and `${APP_ENV}` inside the compose file, and `env_file:` puts every key into the container. `APP_UID` and `APP_GID` come from the shell (`$(id -u)`, `$(id -g)`), so the container writes files as the person who started it, not as root. `NODE_ENV=production` is forced in the compose file for staging as well: `src/server/env.ts` only runs its secret checks when `NODE_ENV === 'production'`, and `environment:` wins over `env_file:`, so a stray `NODE_ENV=staging` in `stockops.env` cannot switch them off. Env values are read when the container is CREATED, so any change to `stockops.env` needs `up -d --force-recreate`, not `restart`.

Logs. The app always writes JSON lines to standard output, which Docker keeps (`docker compose -p <project> logs app`, capped by the `logging:` block of the compose file). With `LOG_TO_FILE=1` in `stockops.env` it also writes a daily file `app.<yyyy-MM-dd>.<n>.log` into `LOG_DIR`, which the compose file fixes at `/logs`, the bind mount of `<deploy folder>/logs`; the app itself removes files older than `LOG_RETENTION_DAYS` (default 30). Create that folder once, as the user who runs compose, before the first `up` (`mkdir <deploy folder>/logs`): the mount refuses to create it, because Docker would make it root-owned. The day of a file follows the `TZ` of the container, so keep `TZ` in `stockops.env`.

Run everything from inside the release folder, and keep `-p <project>` identical for every release of one deployment (for example `stockops-staging-5005`): Compose names the project after the folder by default, and a different project per release would start a second container next to the old one instead of replacing it.

```bash
cd <deploy folder>/releases/<release>
# once per release, only when node_modules is not there yet
APP_UID=$(id -u) APP_GID=$(id -g) docker compose -p <project> --env-file ../../stockops.env run --rm install
# start this release, replacing the running one
APP_UID=$(id -u) APP_GID=$(id -g) docker compose -p <project> --env-file ../../stockops.env up -d --force-recreate
docker compose -p <project> logs --tail 50 app
```

A healthy start prints the `StockOps [<mode>] berjalan di ...` banner and no log line (scope `env`) whose `reason` starts with `Konfigurasi produksi tidak aman`. That message is the production secret check refusing a weak `CREDENTIAL_HMAC_SECRET` or an empty `DB_USER`, `DB_PASSWORD` or `DB_NAME`; it is raised lazily, on the first database request, so a container can look healthy and still fail every login until one request arrives. Rolling back is the same command run from the PREVIOUS release folder, which is why a release folder is never deleted before the next one has proved healthy. The `current` symlink is not read by Docker any more; keep it pointing at the active release if people use it as a marker.

Moving from a container that was made by hand with `docker run`: stop it, do not remove it (`docker stop <old-name>`), then start the compose project. Its restart policy is `unless-stopped`, so a manual stop survives a reboot. To go back, `docker compose -p <project> down` and `docker start <old-name>`. Remove the old container only after the new one has run for some days.
