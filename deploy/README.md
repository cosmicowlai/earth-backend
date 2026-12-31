# Earth deployments from GitHub

Set up the VPS once from the Hostinger terminal and configure GitHub in the browser. After that, merging a PR deploys the affected repository. No workstation deployment commands are needed.

| Branch | GitHub environment | Frontend                 | Backend                      | API / web loopback ports |
| ------ | ------------------ | ------------------------ | ---------------------------- | ------------------------ |
| dev    | dev                | dev.earth.cosmicowl.in   | api.dev.earth.cosmicowl.in   | 3101 / 3201              |
| stage  | stage              | stage.earth.cosmicowl.in | api.stage.earth.cosmicowl.in | 3102 / 3202              |
| master | prod               | earth.cosmicowl.in       | api.earth.cosmicowl.in       | 3103 / 3203              |

Use the API hostname as the base URL without an /api suffix. For example, https://api.dev.earth.cosmicowl.in/health/ready reaches NestJS at /api/health/ready. Both the bare API hostname and the frontend’s `/api` or `/api/` serve the same health response. API hosts return 404 for `/api` and `/api/...`. Update direct clients and webhook registrations to drop this prefix before applying the change. The web app keeps same-origin /api calls and its existing OAuth callbacks.

### Existing VPS installations

New installations use the updated Nginx template automatically. For an existing installation, after merging the template and updater to dev, run these commands once **on the VPS** from the original bootstrap checkout. Verify the fetched commit before running the script as root.

```bash
cd ~/earth-bootstrap
git -c credential.helper= fetch origin dev
git log -1 --oneline FETCH_HEAD
git restore --source=FETCH_HEAD -- deploy/site.template deploy/update-nginx.sh deploy/release.sh
bash -n deploy/release.sh && sudo install -o root -g root -m 755 deploy/release.sh /usr/local/sbin/earth-release
sudo bash deploy/update-nginx.sh
```

The updater backs up and updates the generated Earth sites only. It skips absent sites, stops before writing if a site was customized, and restores backups on validation or reload failure. For a customized site, merge the API server block manually using the displayed diff, then run `sudo nginx -t && sudo systemctl reload nginx`. The installed release script must probe `/health/ready` on API hosts and `/api/health/ready` on frontend hosts. No DNS or certificate changes are needed.

```bash
for domain in dev.earth.cosmicowl.in stage.earth.cosmicowl.in earth.cosmicowl.in; do
  host=api.$domain
  curl -fsS "https://$domain/api/health/ready"
  echo
  curl -fsS "https://$host/health/ready"
  echo
  curl -sS -o /dev/null -w "Expected 404, got %{http_code}\n" "https://$host/api/health/ready"
done
```

## 1. Install the workflows in GitHub

1. Include the modified .github/workflows/checks.yml, .dockerignore and deploy directory in each repo's PR. Push and merge them into dev in both repositories. Keep EARTH_CD unset until setup is complete. Promote the same changes to stage and master when ready to release. The workflow in each target branch controls that branch.
2. In each repo under **Settings → Actions → General**, enable Actions and permit actions/checkout and actions/setup-node. Allow package publishing under your organization policy. The publish job declares packages: write and uses the automatic GitHub token. For pre-existing GHCR packages, grant the corresponding repo Actions write access.
3. In each repo create [GitHub environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) under **Settings → Environments**. Create dev, stage and prod. Under Deployment branches and tags choose Selected branches and tags and add one branch rule per environment matching the table. Leave deployment approvals and wait timers off for automatic releases. Private repo environment features depend on your GitHub plan. If unavailable, keep EARTH_CD off until you can isolate environment credentials.
4. Under **Settings → Rules → Rulesets**, add an active branch ruleset targeting dev, stage and master. Require a pull request before merging, block force pushes and deletions, and require the verify check after it has run. Keep bypasses restricted. For production consider PR review before merging. Do not require publish or deploy as PR checks. The workflows listen to push, so allowing direct pushes would also allow direct deployments. See [branch protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).

## 2. One-time server setup

Use the Hostinger browser terminal for srv965367.hstgr.cloud. All six DNS names must reach 31.97.235.248. Remove incorrect AAAA records. Ports 80 and 443 must be accessible for Certbot and HTTPS. GitHub-hosted runners need SSH access on port 22. If using an SSH allowlist, use a runner with permitted egress. Leave the six application ports closed publicly.

The script assumes new Earth domains in Nginx, an unused earth-ci account and fresh SQLite data. If you already configured Earth server blocks or certificates, reconcile them before running. If migrating existing users, restore their data and original authentication secrets **before** the first backend deployment.

Run these commands on the VPS as sicario. Use a reviewed dev commit. For a private backend repository, enter your GitHub username and a short-lived read-only token for repository contents at the Git password prompt. Keep tokens out of URLs and shell history. Only the deployment files from the backend are needed on the server.

```bash
git -c credential.helper= clone --depth 1 --branch dev https://github.com/cosmicowlai/earth-backend.git ~/earth-bootstrap
cd ~/earth-bootstrap
git log -1 --oneline
sudo nginx -t
sudo docker compose version
```

Review deploy/setup.sh and replace the email with your monitored certificate contact. Running setup accepts the Let's Encrypt subscriber agreement. The command configures all three environments, creates SSH keys on the server, installs the restricted release and backup commands, adds Earth Nginx sites, obtains a certificate for each frontend/API pair and reloads Nginx after validation.

```bash
sudo bash deploy/setup.sh YOUR_EMAIL
```

Save the printed public host key line starting with 31.97.235.248 ssh-ed25519. You can reproduce it from the trusted VPS console:

```bash
sudo awk '{print "31.97.235.248", $1, $2}' /etc/ssh/ssh_host_ed25519_key.pub
```

If DNS is ready for only one pair, use `sudo bash deploy/setup.sh dev YOUR_EMAIL` and repeat with stage and prod later. Re-running the setup preserves existing keys and API settings. Nginx may return 502 until the first successful deployments. Dev and stage are publicly reachable by default. Use synthetic data and restrict tester access before exposing private data.

### Check SSH access for earth-ci

Keep the current administrator session open. Check the active SSH policy before the first deployment.

```bash
sudo sshd -T | grep '^allowusers '
sudo grep -inE '^[[:space:]]*(AllowUsers|Match)[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf
```

If the server logs say earth-ci is missing from AllowUsers, use sudoedit on the file containing the applicable directive. Append earth-ci to its existing list, preserving all administrator accounts and restrictions. Do not introduce an allowlist on an unrestricted host. Check any Match blocks separately. Validate before reloading and verify a second administrator login before closing the first session.

```bash
sudo sshd -t && sudo systemctl reload ssh
sudo sshd -T | grep '^allowusers '
```

Re-run the failed deploy job in GitHub Actions. Check `sudo journalctl -u ssh --since "5 minutes ago" | grep earth-ci` for the authentication result.

### GHCR access

For private packages, use a dedicated GitHub account with read access to both packages and a [classic token with read:packages](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry). Authorize organization SSO if applicable. On the VPS sign in once as root, the user that pulls images through sudo. Enter the token at the password prompt. Protect the root Docker credential file.

```bash
sudo -H docker login ghcr.io -u YOUR_GITHUB_USERNAME
```

## 3. Put backend settings on the VPS

```bash
sudoedit /etc/earth/dev/api.env
sudoedit /etc/earth/stage/api.env
sudoedit /etc/earth/prod/api.env
```

Use raw KEY=value lines without quotes, one per line. Never commit these files.

| Variables                                                                    | What to do                                                                                                    |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| BREVO_API_KEY, AUTH_FROM_EMAIL                                               | Fill in the API key and verified sender for each environment.                                                 |
| MSG91_AUTH_KEY, MSG91_AUTH_TEMPLATE_ID                                       | Supply SMS credentials and a valid template. All hosted deployments use production mode and real delivery.    |
| BETTER_AUTH_SECRET, AUTH_PHONE_IDENTITY_SECRET                               | Already randomly generated per environment. Back up securely and keep stable.                                 |
| GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, APPLE_CLIENT_ID, APPLE_CLIENT_SECRET | Optional web OAuth credentials. Enable the matching frontend switch after configuration.                      |
| POSTGIS_URL, AUTH_SMS_COUNTRIES, billing and moderation settings             | Optional. See [backend example](../.env.example). Keep PAYWALL_ENABLED=false until provider testing succeeds. |

Compose supplies NODE_ENV, PORT, FRONTEND_ORIGIN, BETTER_AUTH_URL, TRUST_PROXY, TRIPS_DATABASE_PATH and EARTH_REQUIRE_EXISTING_DB. Leave /etc/earth/<environment>/.env to the deployment scripts. Both auth and frontend origin use the **frontend** HTTPS hostname. For each environment register the frontend URL followed by /api/auth/callback/google or /api/auth/callback/apple. Example: https://earth.cosmicowl.in/api/auth/callback/google.

## 4. GitHub secrets and variables

### Both repositories

- **Settings → Secrets and variables → Actions → Variables → New repository variable**. Set EARTH_KNOWN_HOSTS to the complete public host key line from step 2. Use the same line in both repos. Add EARTH_CD=true only at step 5.
- **Settings → Environments → select the environment → Environment secrets → Add secret**. Name it EARTH_SSH_KEY each time. Use the corresponding private key below, including the BEGIN and END lines. Read one file at a time with sudo cat in a private VPS session. Never paste these keys into chat, PRs or Actions logs.

| Environment | earth-backend secret source | earth-frontend secret source |
| ----------- | --------------------------- | ---------------------------- |
| dev         | /etc/earth/dev/backend      | /etc/earth/dev/frontend      |
| stage       | /etc/earth/stage/backend    | /etc/earth/stage/frontend    |
| prod        | /etc/earth/prod/backend     | /etc/earth/prod/frontend     |

For example, run `sudo cat /etc/earth/dev/backend` on the VPS for the dev backend secret. Use six distinct keys. The .pub and .key files are for server access control. Keep them on the server. After verifying access, private copies may be removed from the VPS if securely backed up. Never use the sicario or root login keys for Actions.

### Frontend only

Under **Settings → Environments → select environment → Environment variables**, add the following public Vite values for each environment. These are embedded in the JavaScript build. No VITE_API_URL is required.

| Name                    | Value                       |
| ----------------------- | --------------------------- |
| VITE_SUPPORT_EMAIL      | Your support inbox          |
| VITE_CHILD_SAFETY_EMAIL | Your monitored safety inbox |
| VITE_GOOGLE_LOGIN       | false until configured      |
| VITE_APPLE_LOGIN        | false until configured      |

### Backend only, optional browser tests

Set repository variable EARTH_FRONTEND_REPOSITORY to cosmicowlai/earth-frontend and repository secret EARTH_FRONTEND_READ_TOKEN to a read-only frontend contents token for private repos. The backend browser matrix checks the corresponding frontend branch. It is skipped if the variable is absent.

## 5. Enable CI/CD and verify

1. Set **repository variable** EARTH_CD to true in both repositories. This enables all three target branches. It does not retroactively trigger a release.
2. Merge the next PR into dev in each repo. For an immediate first release of already merged code, select Actions → Checks → Run workflow → dev in each repository if the workflow exists on the default branch. The same GitHub button can reapply configuration changes without a code change. No server deployment command is needed.
3. Watch verify → publish → deploy. The backend also waits for the optional browser checks. Each repo deploys only its own component. GitHub builds Linux amd64 images. The VPS pulls the published digest, waits for container health and checks the HTTPS route locally through Nginx.
4. Open https://dev.earth.cosmicowl.in and https://api.dev.earth.cosmicowl.in/health/ready externally. Verify login, refresh on a nested route, uploads and persistence. Promote dev → stage → master through PRs in the affected repos. Every merge, including master, deploys automatically when checks pass. Coordinate breaking changes with backward-compatible migrations.

## Recovery and maintenance

- EARTH_CD=false pauses new deployments. For rollback revert the relevant change through a PR if the schema remains compatible. Failed health checks need operator review. No automatic schema rollback is attempted.
- Each environment has a separate Docker SQLite volume. Backend upgrades briefly stop writes for a verified backup. On backup failure the previous container is restarted. Daily and pre-release snapshots in /var/backups/earth/<environment> are kept for about a week. Check cron, configure encrypted off-site copies and verify restores before production. See [operations](../OPERATIONS.md).
- For diagnostics use `sudo docker logs --tail 60 earth-dev-backend-1` and `sudo cat /etc/earth/dev/releases`. Never run compose down -v or global Docker prune. Host setup code changes require explicit review and reinstallation. Normal application releases are automatic.

## Seed hosted dev from GitHub Actions

This optional job adds demo content to dev only. It refreshes existing sample Quickies. It does not run during deployments. Regular users keep their accounts. Use your own test login because hosted demo profiles have no password credentials, sessions or moderator roles. Keep the API in production mode with SEED_DEMO_DATA=false.

1. Merge the backend seed changes into dev. Wait for Checks → deploy to succeed. Confirm https://api.dev.earth.cosmicowl.in/health/ready responds. The image must include dist/demo/hosted-seed.js.
2. Ensure .github/workflows/seed-dev.yml is on both dev and the [repository default branch](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow). If master is the default, use a PR containing only the workflow file to avoid promoting unrelated features. Remember that merging to master also runs production CI/CD.
3. Once on the VPS, update only the installed release command. Use the original bootstrap checkout. Confirm the fetched commit matches the reviewed dev release before installing. Private repositories may prompt for read-only GitHub credentials.

```bash
cd ~/earth-bootstrap
git -c credential.helper= fetch origin dev
git log -1 --oneline FETCH_HEAD
git show FETCH_HEAD:deploy/release.sh > release-reviewed.sh
bash -n release-reviewed.sh && sudo install -o root -g root -m 755 release-reviewed.sh /usr/local/sbin/earth-release
```

4. In earth-backend → Actions → Seed hosted dev → Run workflow, select **dev**, type **seed-dev** and submit. The job reuses the dev environment EARTH_SSH_KEY and repository EARTH_KNOWN_HOSTS. No new secrets or frontend changes are required.
5. Allow a brief dev API outage. The job locks deployments, checks the dev volume, stops the API, makes a verified snapshot and seeds a copy offline without provider secrets. Only a verified copy replaces the live database. Check for “Verified and installed dev demo content” and a ready response, then sign in at https://dev.earth.cosmicowl.in. Use the same workflow to refresh later.

If the job is skipped, check the branch and confirmation. If it fails before the backup starts, verify the installed release command and deployed image. If interrupted, inspect the dev container and latest backup before retrying. Older backend versions without support for the hosted marker reject seeded databases. Restore the pre-seed snapshot before rolling back to such a version, accounting for later writes. Never copy dev data into stage or prod.
