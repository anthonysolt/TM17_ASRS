# Instructions

If you have already downloaded and set up the 1.20 version, please follow these steps to update your installation
- `git init`
- `git remote add origin https://github.com/anthonysolt/TM17_ASRS.git`
- `git fetch origin`
- `git checkout -f TM171-1.20`
- `git reset --hard origin/TM17-1.20`

To do a fresh download of 1.20, follow these steps:
- Launch Linux VM
  - Install the ZIP folder of the 1.20 branch from the GitHub repo (Move zip to the desktop and extract it to the desktop)
  - Open the `TM17_ASRS-TM17_1.20` folder on your desktop and open the nested `TM17_ASRS-TM17_1.20` folder
  - Right-click in the folder and select "Open in Terminal"

Run the following commands:

- `npm install`
- `npm audit fix --force`
- `sudo -u postgres psql -c 'CREATE DATABASE "asrs_1.20" WITH TEMPLATE asrs OWNER asrs;'`
- `vim .env.local`
  - Hit the "I" key
  - Left click and paste `DATABASE_URL=postgresql://asrs:change-me@localhost:5432/asrs_1.20` into the `.env` file
    - Type `:wq` to write and exit
- `npm run db:schema`
- `npm run db:migrate`
- Go back to the TM17 folder and Open the `scripts` folder. Right-click and select "Open Terminal." In the new terminal window, run the command `./upgrade-legacy-data.sh`. Close the newly created terminal window and return to the original terminal window
- `npm run dev`
- Open http://localhost:3000/ in Firefox and have fun using the app!

> **Note:** Since there are significant changes in this 1.20 version, I thought it would be best to preserve the old 1.10 version and build the new 1.20 version from scratch just to be safe.

# Production deployment (AWS: EC2 + RDS)

One EC2 server runs Docker Compose (`docker-compose.yml`): three app containers behind Caddy, which handles HTTPS certificates and load balancing (`Caddyfile`). The database is Amazon RDS for PostgreSQL. Each app process holds one database connection and waits while its query runs, which is why there are several app containers. The same image runs on ECS or App Runner if you outgrow one server; there, set `TRUSTED_PROXY_COUNT` to the number of proxies in front of the app.

**Never run `db:seed` or `db:setup` against production**: `database/seed.sql` creates a test admin account with a published password. Production uses `database/seed-reference.sql` (initiatives, roles and permissions, no accounts), loaded by the bootstrap step below.

## First deployment
1. **RDS:** create a PostgreSQL database, not publicly accessible, whose security group allows port 5432 only from the EC2 server's security group. Then, as the master user, create the two roles and the database:
   ```sql
   CREATE ROLE asrs_migrator LOGIN PASSWORD '...';  -- owns the schema, runs migrations
   CREATE ROLE asrs_app LOGIN PASSWORD '...';       -- what the app uses: data access only
   GRANT asrs_migrator TO CURRENT_USER;             -- RDS's master user isn't a superuser; needed for OWNER below
   CREATE DATABASE asrs OWNER asrs_migrator;
   ```
2. **EC2:** a `t3.small` (2 GB) with Docker, the Compose plugin and git; add a 2 GB swap file (the image build needs it). Open ports 80 and 443, and point the domain's DNS A record at the server's Elastic IP.
3. **SES:** verify the sending domain (DKIM records) and request production access, which can take a day, then create SMTP credentials.
4. **Configuration:** on the server, copy `.env.example` to `.env`, `.env.app.example` to `.env.app` and `.env.migrate.example` to `.env.migrate`, then fill them in and `chmod 600` them. The app never sees the migration role's password.
5. **Build and set up the database:**
   ```bash
   docker compose build
   docker compose run --rm bootstrap   # empty database only: tables, reference data, migrations, app-role grants
   docker compose up -d
   curl https://<your domain>/api/health
   ```
   `bootstrap` runs `scripts/db-bootstrap.sh` and refuses to touch a database that already has tables.
6. **First administrator:** sign up on the site with your address and verify it, then promote the account (as `asrs_migrator`):
   ```sql
   UPDATE "user" SET user_type_id = (SELECT user_type_id FROM user_type WHERE type = 'admin') WHERE email = 'you@yourschool.org';
   ```

## Updates
Take an RDS snapshot, then:
```bash
git pull
docker compose build
docker compose run --rm migrate
docker compose up -d
```
Expect a few seconds of interruption while the containers restart.

## Environment variables
`.env.app.example` lists what the app needs; the full reference:

| Variable | Purpose |
|---|---|
| `NODE_ENV=production` | Required. Enables secure cookies and the production checks below. |
| `DATABASE_URL` | RDS connection string. |
| `DATABASE_SSL_CA` | Path to the RDS CA bundle. The Docker image sets it to `/app/certs/global-bundle.pem`, which it downloads at build time. When set, any TLS parameters in `DATABASE_URL` are ignored. Alternatively put `sslmode=verify-full&sslrootcert=/path/global-bundle.pem` in `DATABASE_URL`. One of the two is required in production. |
| `DATABASE_SSL_DISABLED` | `true` skips the production TLS requirement (only for a database on the same host). |
| `PG_STATEMENT_TIMEOUT_MS` | Longest a query may run before PostgreSQL cancels it (default 15000). |
| `PG_SYNC_TIMEOUT_MS` | How long the app waits for a query. Defaults to the statement timeout plus 5 s and is never set lower than that. |
| `APP_URL` | Public `https://` address, used in email links. Required: without it, signup and invitations answer 503 and `/api/health` reports `emailLinks: misconfigured`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Amazon SES SMTP settings. `SMTP_PORT` defaults to 587 when `SMTP_HOST` is set. `SMTP_FROM` must be a verified SES identity (domain or address). |
| `OPENAI_API_KEY` | Optional. Enables AI insights. A key saved on the profile page takes precedence over it. |
| `SETTINGS_ENCRYPTION_KEY` | A 32-byte key as 64 hex characters (or base64). Needed to save the OpenAI key from the profile page, where it is stored encrypted. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Changing it makes a saved key unreadable: the app then uses `OPENAI_API_KEY` and asks the admin to save the key again. |
| `TRUSTED_PROXY_COUNT` | Proxies in front of the app: `1` for Caddy on EC2 or an ALB (default), `2` for CloudFront + ALB. Used to find the client address for rate limits. Keep it exact, and only let the proxies reach the app (e.g. restrict the ALB to CloudFront). |
| `RATE_LIMIT_DISABLED` | Test use only; ignored in production. |

For bursts of survey submissions (e.g. 200 students at once), three things keep requests fast:
- Survey submissions don't recalculate goals that take their value from survey answers. A background job in each app process recalculates each initiative at most once a minute (`goal_sync_state` table), so those goals can lag new responses by about a minute. The Goals page still recalculates when it is opened.
- Survey takers get survey definitions from a 30-second in-memory cache, cleared when a survey, question or distribution is saved. Other app processes can take up to 30 seconds to see a change. Signed-in staff always read the database.
- The per-address limits are sized for a whole school behind one network address: 600 submissions and 1500 QR scans per 10 minutes.

`/api/health` reports `goalSync: unavailable` until the `20261129_goal_sync_state.sql` migration is applied.

Login, signup, verification, survey submission, QR scans and AI insights are rate limited per client (limits in `src/lib/rate-limit.js`, counters in the `rate_limit` table). `/api/health` reports `rateLimiting: unavailable` when the table is missing. Request bodies are capped per route (`BODY_LIMITS` in `src/lib/api/http.js`, 4 KB to 10 MB). Caddy also caps request bodies at 11 MB. If you later put an ALB in front, add AWS WAF rate-based rules there as an outer layer.

# New Features

## Home Page (Before Login)

- Added publicly viewable report pages for each initiative
  - All public website viewers can view the published reports
  - This page is dynamic and syncs with added and deleted initiatives

## Initiatives:

- Replaced the "Category" column with the "Last Updated" column

## Reports:

- Changed UI layout for the page
- Added option to archive old reports
- File type button for downloads now highlights properly when selected
- Management: Switched section title of "STATUS" to "STATUS FILTER"
- Publish Dates for when a report is archived now update properly
- Add back button to the "view report" page

## Surveys:

- Surveys are now editable and use the same UI as the create survey page, in which a user can
  - Change question titles
  - Change answer fields
  - Remove questions
  - Add questions
  - Change question order
- Saved Initiative/Core Questions keep their original question title
- Edited surveys maintain continuity for report generation and goal measuring
- Display of Core Questions and Initiative Questions now includes their question type
- Manage Surveys: QR codes can be directly generated when on the "QR Code" section of the manage page.
- Distribution: Changed UI for QR Code generation (buttons are now highlighted when selected, and the link to the survey is displayed above the generated QR code).

## Goals & Scoring:

- Goals can now be attached to questions. The goal's current value comes from the survey responses and the selected analysis method.
- Current values can not be set to negative with the increment/decrement buttons
- Added and deleted goals now proportionally affect the weights of the remaining goals for each initiative
- Added progress bar for threshold goals
- Removed "Target Metric Field"
