# wisesatoshi.com / MSTR MODLer — Recovery Runbook

*Last updated: December 22, 2026 (moved hosting from Netlify to Cloudflare). Anything marked **[FILL IN]** or **[CONFIRM]** still needs your input.*

This document describes every piece of the system, how the pieces connect, and the order to rebuild them in. It deliberately contains **no secret values**. Secrets live only in your password manager (see "Secrets inventory"). This repo is **public**, so keep it that way.

---

## 1. Architecture at a glance

```
Visitor's browser ──> index.html / learn.html (front end, Cloudflare Pages)
      │
      ├── live MSTR price / Treasury fallback / closing-mNAV check ──> Cloudflare Worker `wisesatoshi-api`
      │
      ├── reads data/*.json (from the repo / raw.githubusercontent.com)
      │       ▲
      │       ├── GitHub Actions (prices, Treasury rate, mNAV close, reminders, billing housekeeping)
      │       └── Cloudflare Workers (daily IV, options activity + picker chain; 4 PM closing mNAV)
      │                 └── MarketData.app API
      │
      ├── Supabase Auth (login/signup) + profiles table (Pro access)
      │       └── Edge Functions ── Stripe (checkout, portal, webhook)
      │                          ── Mailtrap SMTP (emails)
      │                          ── Kit (tags / automations)
      │
      └── Contact form ──> Supabase Edge Function ──> Mailtrap ──> help@ (ImprovMX) ──> Gmail
```

**Rebuild order** (each step depends on the ones before it):
1. Domain (registered at Namecheap) + DNS (Cloudflare)
2. GitHub repo + front-end hosting (Cloudflare Pages)
3. Supabase (database, auth, SMTP, Edge Functions)
4. Stripe (products, prices, webhook → Supabase)
5. Kit, Mailtrap, ImprovMX
6. MarketData.app, then the Cloudflare Workers
7. GitHub Actions secrets, then re-enable workflows
8. End-to-end tests (section 11)

---

## 2. Domain, DNS, and email routing

| Item | Service | Notes |
|---|---|---|
| Domain `wisesatoshi.com` | Namecheap (registrar only) | Name servers point to Cloudflare: `carla.ns.cloudflare.com`, `rommy.ns.cloudflare.com` (switched Dec 22, 2026). Turn on Domain Lock at Namecheap. |
| DNS | Cloudflare (Free plan) | All records below live in Cloudflare → wisesatoshi.com → DNS → Records |
| Site records | Cloudflare | `wisesatoshi.com` and `www` → CNAME `wisesatoshi-com.pages.dev` (Proxied), created by the Pages custom-domain setup |
| MX + SPF + DMARC | Cloudflare → ImprovMX | MX `mx1.improvmx.com` (10) / `mx2.improvmx.com` (20); TXT `v=spf1 include:spf.improvmx.com ~all`; `_dmarc` TXT `v=DMARC1; p=none;` |
| Kit sending domain | Cloudflare | CNAMEs `cka._domainkey`, `cka2._domainkey`, `ckespa` → convertkit.com targets (DNS only) |
| Mailtrap sending domain | Cloudflare | CNAMEs `mt14`, `mt-link`, `rwmt1._domainkey`, `rwmt2._domainkey` → mailtrap.live targets (DNS only) |
| `help@wisesatoshi.com` (and wildcard) | ImprovMX | Forwards to the site's Gmail inbox |

All email records must stay **DNS only** (gray cloud). **To rebuild:** recreate the records in Cloudflare (Export/Import is under DNS → Records), then re-verify the domain in Kit, Mailtrap and ImprovMX.

---

## 3. Front end and hosting

- **Repo:** `github.com/smcushen/wisesatoshi.com` (public, branch `main`)
- **Hosting:** **Cloudflare Pages**, project `wisesatoshi-com` (temporary address `wisesatoshi-com.pages.dev`), connected to this repo through the "Cloudflare Workers and Pages" GitHub app (access limited to this repo). Build settings: framework None, no build command, output = repo root. **Every commit to `main` publishes automatically** (free plan: 500 builds/month; the repo makes ~200 commits/month). Custom domains `wisesatoshi.com` and `www.wisesatoshi.com` are attached under Pages → wisesatoshi-com → Custom domains. Anything in the repo can be reached as a web address (`wisesatoshi.com/<path>`), so never commit secrets.
- **Server functions:** the Cloudflare Worker **`wisesatoshi-api`** (section 5c). `index.html` calls `https://wisesatoshi-api.shawncushen.workers.dev/<endpoint>`.
- **Netlify (legacy, being retired Dec 2026–Jan 2027):** the site and functions used to run on Netlify (`netlify/`, `netlify.toml`, `CNAME` are leftovers). `netlify/functions/historical-mnav.mjs` was a one-time tool that produced `data/historical-mnav.json`; keep it in the repo for reference. Once Netlify is deleted, its env vars (`GITHUB_TOKEN`, `FINNHUB_API_KEY`) go with it.
- **Docs:** `docs/strategy-historical-fundamentals.md` (historical Strategy fundamentals reference)
- **Pages:**
  - `index.html`: the calculator plus all Pro features (login modal, Saved Positions, picker, share card, zoom toggle)
  - `learn.html`: the Options Primer
  - `pro.html`: private test sandbox only, not part of the user flow
- **Assets:** `og-image.png` (1200×630 social card), mascot/wordmark files **[FILL IN paths]**, OBS assets (orange ring PNG, rainbow HTML animation) **[FILL IN paths, or note if stored outside the repo]**

### Data files the site reads (`data/`)

| File | Written by | Purpose |
|---|---|---|
| `mstr-options-chain.json` | Cloudflare `mstr-options-activity` (daily) | Pro picker: expirations + strikes |
| `mstr-options-iv.json` | Cloudflare `mstr-options-activity` (daily, as of last close) | IV per contract for the picker's expirations |
| `options-activity/YYYY-MM.json` | Cloudflare `mstr-options-activity` | Monthly top-20 LEAPS by volume and by open interest (Morning MODL source) |
| `strategy-fundamentals.json` | Claude scheduled task every Monday (see section 4, "Weekly Strategy update") | BTC held, shares, FDSO, convertible debt, preferred, USD Reserve, USD Cash, cost of capital |
| `btc-holdings-history.json` | Monday scheduled task (and `update-btc-holdings-pine.yml` as backup) | Every disclosed BTC holdings change since Aug 2020 |
| `treasury-rate.json` | `capture-treasury-rate.yml` | Risk-free rate (Treasury XML feed) |
| `mnav-close-snapshot.json` | Cloudflare `wisesatoshi-api` (4 PM ET cron + on-visit check) | Prior-close MSTR price + mNAV, used after hours |
| `mstr-price.json` | `capture-mstr-live.yml` | Live MSTR price (Finnhub) |
| `historical-mnav.json` | One-time output of `netlify/functions/historical-mnav.mjs` | Historical mNAV series |
| **[FILL IN]** fallback defaults file | `sync-fallback-defaults.yml` | Fallback values if live fetches fail |

**Access logic, for reference** (in `onLoggedIn()` in `index.html`):
`hasAccess = comp_access === true OR subscription_status === 'active' OR now < trial_ends_at OR (status === 'past_due' AND now < grace_period_ends_at)`.
If the profile row can't be loaded, the code deliberately denies access (fails safe).

---

## 4. GitHub Actions (`.github/workflows/`)

| Workflow | What it does | Schedule |
|---|---|---|
| `capture-mstr-live.yml` | Fetches the MSTR price from Finnhub, commits it | Every ~5 min **[CONFIRM]** |
| `capture-treasury-rate.yml` | Fetches the Treasury par yield XML, commits `treasury-rate.json` | 4× daily |
| `check-mnav-close-captured.yml` | Files a `data-freshness` issue if today's closing snapshot is missing (skips NYSE holidays; has its own `HOLIDAYS_<year>` lists) | `0 22 * * 1-5` = 6 PM ET during EDT (5 PM ET in winter; still after the close) |
| `expire-past-due.yml` | Ends Pro for `past_due` accounts after the grace period | **[FILL IN]** |
| `fetch-options-iv.yml` | **Disabled.** Replaced by the Cloudflare `mstr-option-iv` worker; kept for reference | — |
| `sync-fallback-defaults.yml` | Keeps fallback defaults current | **[FILL IN]** |
| `trial-followup-check.yml` | Sends the "Still thinking about Pro?" email after the trial ends | **[FILL IN]** |
| `update-btc-holdings-pine.yml` ("Update TradingView Indicators") | When `strategy-fundamentals.json` changes: appends to `btc-holdings-history.json` if holdings moved, and regenerates both TradingView scripts (section 5c) | On push of that file; also manual |
| `weekly-strategy-check.yml` | Opens the weekly fundamentals reminder issue (labels `maintenance`, `data-update`) and checks that next year's NYSE holiday list exists | `0 4 * * 2` = Tuesday 04:00 UTC (Monday ~midnight ET) |

- **Closing-mNAV capture** runs on the Cloudflare Worker `wisesatoshi-api` (section 5c), not GitHub Actions.
- **Race-condition fix:** every workflow that commits runs `git pull --rebase origin main` before `git push`. Keep this in any new workflow.
- **Weekly Strategy update (automated Dec 2026):** a Claude **scheduled task**, "Weekly Strategy fundamentals update", runs every **Monday 12:53 PM ET** in the cloud. It reads every Strategy 8-K since `lastUpdated`, updates `strategy-fundamentals.json` (`lastUpdated` = the 8-K's date) and `btc-holdings-history.json`, commits them (or sends the two files to paste if Claude has no GitHub write access), and sends a phone notification with the changes plus a **data-health check** (✅/⚠️ for options IV, activity, chain, closing mNAV, MSTR price, Treasury rate). Manage it in Claude → scheduled tasks. The GitHub reminder issue from `weekly-strategy-check.yml` can simply be closed.
- **Holiday lists live in two places,** and both need next year's NYSE dates each year: `check-mnav-close-captured.yml` (`HOLIDAYS_<year>`) and the `HOLIDAYS` list in the `wisesatoshi-api` Worker (backup copy `rebuild/cloudflare/wisesatoshi-api.js`; edit in Cloudflare and redeploy). The weekly reminder checks the first and warns when next year is missing.
- **Retired (Sept 2026):** the Daily Breakdown X bot (`daily-breakdown.yml`, `update-content-from-issue.yml`, the `daily-content` issue form, `post_daily_breakdown.py`, `parse_issue_to_content.py`, `daily_content.txt`) and its X API secrets were deleted. They remain in git history if ever needed.
- **Repository secrets:** see section 10.

---

## 5. Cloudflare Workers

Account subdomain: `shawncushen.workers.dev`. Free plan, which allows only 5 cron triggers per account.

> ⚠️ Cloudflare cron numbers days differently from standard cron (1 = Sunday). Use day names: `MON-FRI`.

### 5a. `mstr-option-iv` (retired Nov 2026)
- Used to fetch live IV every 30 min, which needed the paid MarketData plan. Its cron was removed when MarketData moved to the Free plan; the daily `mstr-options-activity` run now writes `mstr-options-iv.json`. The worker can be deleted in Cloudflare. (`rebuild/cloudflare/mstr-option-iv.js` actually holds an old copy of the activity worker and can be deleted.)

### 5b. `mstr-options-activity`
- **Does, daily after the close:**
  1. Pulls the full MSTR chain (1 credit; columns `optionSymbol,volume,openInterest,iv,updated`, no price columns).
  2. Updates the monthly LEAPS activity file (`data/options-activity/YYYY-MM.json`) with two top-20 lists: `topVolume` (monthly total volume) and `topOpenInterest` (latest snapshot).
  3. Writes `data/mstr-options-iv.json` (IV per strike for the picker's expirations, as of the last close).
  4. Rebuilds `data/mstr-options-chain.json`. New expirations join once they're `MIN_DAYS`+ out and stay until they expire. Strikes are those with call open interest above 25, plus already-listed strikes while they still trade. It only commits when something changes.
- **Cron:** `30 21 * * MON-FRI` (5:30 PM EDT / 4:30 PM EST)
- **Secrets:** `GITHUB_TOKEN`, `MARKETDATA_API_KEY`, `RUN_KEY`
- **Variables:** `GITHUB_OWNER=smcushen`, `GITHUB_REPO=wisesatoshi.com`, `MIN_DAYS=210`
- **Manual test:** `https://mstr-options-activity.shawncushen.workers.dev/?key=<RUN_KEY>` (dry run); add `&write=1` to save.
- **Backfill mode** (added Sept 2026, used once to fill Sept 1–23, 2026): `?key=<RUN_KEY>&backfill_from=YYYY-MM-DD&backfill_to=YYYY-MM-DD` (add `&write=1` to save). Pulls MarketData's historical end-of-day chains (about 4 credits per day). One calendar month per request; a week at a time is safest. Skips weekends, holidays, and already-recorded days, and never overwrites newer open interest. If you get a GitHub `409` error, wait a minute and rerun the same link.
- **Monthly files:** each month's data goes in its own `data/options-activity/YYYY-MM.json`, by the date the options were traded. The data lags about one trading day, so each evening's run records the previous trading day. Morning MODL uses the **previous** month's file, which is complete.
- **GitHub token:** fine-grained, scoped to this repo only, Contents read/write. **Expires ~Sept 2027. Calendar reminder set? [CONFIRM]**
- **Notes:**
  - MarketData's volume and OI data lags about one trading day. The worker dates each run by the data's own timestamp, so nothing is double-counted.
  - Historical chains (for backfills) cost 1 credit per 1,000 symbols.
- **Code backup:** `rebuild/cloudflare/mstr-options-activity.js`

### 5c. `wisesatoshi-api` (added Dec 2026; replaces the Netlify functions)
- **Endpoints:** `/mstr-price` (live MSTR quote from Finnhub, 5-min cache), `/treasury-rate` (10-year fallback from yieldwatch.io, 1-hour cache), `/capture-mnav-close-check` (on-visit closing-mNAV capture; `?force=true` to test).
- **Cron:** `0,1,15,16 20,21 * * MON-FRI`. Fires in both UTC hours; a guard lets only the 4 PM New York hour through, so no DST edits are needed.
- **Writes:** `data/mnav-close-snapshot.json` via the GitHub API (commit message "Capture mNAV at market close (via Cloudflare)").
- **Secrets:** `GITHUB_TOKEN`, `FINNHUB_API_KEY` (type Secret)
- **Holds its own NYSE `HOLIDAYS` list** (2026–2027) and the mNAV formula.
- **Test:** open `https://wisesatoshi-api.shawncushen.workers.dev/mstr-price` (should show a price) and `/capture-mnav-close-check` (after the close: `already_captured` or `captured`).
- **Code backup:** `rebuild/cloudflare/wisesatoshi-api.js`

---

### 5d. TradingView indicators (retired Dec 2026)
The TradingView plan lapsed and scripts became read-only, so the indicators were removed from the chart; the site itself shows mNAV and holdings. The scripts are still regenerated automatically and kept here in case of re-subscribing.
Two Pine Script v5 indicators, both **generated** by `update-btc-holdings-pine.yml` via `scripts/update_btc_holdings_pine.py`:

| Indicator | Generated file | Data source |
|---|---|---|
| MSTR BTC Holdings (WiseSatoshi) | `tradingview/mstr-btc-holdings.pine` | `data/btc-holdings-history.json` (stairstep, green after buys, red after sales) |
| MSTR mNAV (WiseSatoshi) | `tradingview/mstr-mnav.pine` | this week's `strategy-fundamentals.json` + live `BTCUSD` / `NASDAQ:MSTR` prices; same formula as the site's `calcNetValuePerShare()` |

> The net-value-per-share formula exists in places that must be kept in sync by hand: `index.html` (`calcNetValuePerShare()`), the `wisesatoshi-api` Worker (`rebuild/cloudflare/wisesatoshi-api.js`), and `scripts/update_btc_holdings_pine.py` (mNAV Pine template). The legacy `netlify/functions/lib/mnav-close-core.mjs` no longer runs.

- **If re-subscribed, to update TradingView:** open each `.pine` file in GitHub → copy → Pine Editor → select all → paste → **Save** (and **Update** if published). TradingView can't pull outside data or be updated by an API, so this paste is the one manual step.
- **Never hand-edit the `.pine` files;** edit `btc-holdings-history.json` or `strategy-fundamentals.json` instead.
- **Known limitation:** the mNAV indicator applies current fundamentals to the whole chart, so older history is approximate. `docs/strategy-historical-fundamentals.md` could later make it historically accurate.

---

## 6. MarketData.app

- **Plan:** Free (since Nov 2026): **100 credits/day**, data delayed ~24 hours, credits reset at **9:30 AM ET**
- **Billing rule:** a request is charged per contract **only** if it includes bid/ask/mid/last columns. Otherwise it costs 1 credit. Historical (backfill) chains cost about 4 credits per day of data.
- **Typical daily use:** a few credits (the daily `mstr-options-activity` run). Check usage at marketdata.app → Dashboard.
- **Licensing:** non-Commercial plans are "internal use only". Fine while the site is free and small; review MarketData's terms (or the Commercial plan) before charging money or growing large.

---

## 7. Supabase

- **Project:** "Wise Satoshi", ref `oqtjogdgisbwsvgcmfos`, **Free plan**, branch `main`
- **Auth:**
  - Email + password, with email confirmation and password recovery
  - Custom SMTP through **Mailtrap** (avoids Supabase's default 2 emails/hour cap)
  - **[FILL IN]** the site URL and redirect URLs set under Auth → URL Configuration

### Tables
**`profiles`**, one row per user, created automatically at signup by a Postgres trigger and never written by the browser:

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | = auth user id |
| `email`, `normalized_email` | text | ⚠️ inconsistently filled across rows; match on `coalesce(email, normalized_email)` |
| `trial_ends_at` | timestamptz | 7-day trial end |
| `stripe_customer_id` | text | set by the webhook |
| `subscription_status` | text | `trialing` / `active` / `past_due` / `canceled` |
| `cancel_at_period_end` | bool | |
| `current_period_end` | timestamptz | |
| `payment_failed_at`, `grace_period_ends_at` | timestamptz | failed-payment grace logic |
| `subscription_event_at` | timestamptz | last Stripe event |
| `trial_followup_sent_at` | timestamptz | prevents duplicate follow-up emails |
| `comp_access` | bool, default false | free permanent Pro |
| `created_at` | timestamptz | |

**`saved_contracts`**: saved positions/scenarios per user:

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | default `gen_random_uuid()` |
| `user_id` | uuid | default `auth.uid()` |
| `strike` | numeric | required |
| `expiration_date` | date | required |
| `notes` | text | optional |
| `contract_data` | jsonb | optional; full saved scenario |
| `created_at` | timestamptz | default `now()` |

**`disposable_email_domains`**: a list of throwaway-email domains used to block trial abuse (column `domain`). Back it up as `rebuild/supabase/disposable_email_domains.csv`; without it, the trial protection below stops working.

### Signup logic (`handle_new_user` trigger function)
On every new signup it:
1. normalizes the email (`normalize_email()`),
2. checks whether that normalized email has signed up before,
3. checks whether the email's domain is in `disposable_email_domains`,
4. inserts the `profiles` row with a **7-day** trial, or a **0-day** trial if either check hits.

It fills `normalized_email` but **not** `email`. That's why newer rows have `email` empty (older rows were created before this logic).

### Security
- **RLS is on for `profiles`.** It has exactly one policy, "Users can view their own profile" (SELECT). There are **no** UPDATE or INSERT policies, so users can't grant themselves access. Keep it that way.
- **`profiles` uses column-level grants** ("custom Data API permissions"). Any new column the browser needs requires `grant select (<column>) on public.profiles to authenticated;`
- **`saved_contracts`** has RLS so users see only their own rows. **[FILL IN policies]**
- **Session cap:** a trigger on `auth.sessions` runs `enforce_session_limit()`, which keeps each user's 2 newest sessions and deletes older ones.
- **`rls_auto_enable()`:** an event-trigger function that turns RLS on automatically for new tables.
- **Function code backups:** `rebuild/supabase/functions-sql/` holds `handle_new_user.sql`, `normalize_email.sql`, `enforce_session_limit.sql`, and `rls_auto_enable.sql`.

### Edge Functions (6)
| Function | Purpose |
|---|---|
| `create-checkout-session` | Starts Stripe Checkout |
| `create-portal-session` | Opens the Stripe billing portal ("Manage billing" / "Update payment method") |
| `stripe-webhook` | Receives Stripe events and updates `profiles` |
| `send-contact-email` | Footer contact form → Mailtrap → help@ |
| `send-trial-followup` | Post-trial email |
| `tag-kit-signup` | Tags new signups in Kit |

- **Function secrets:** see section 10.
- **Code backup:** `rebuild/supabase/functions/<name>/index.ts` **[CONFIRM whether this code is already in the repo; if not, download each one]**
- **Schema backup:** `rebuild/supabase/schema-snapshot.md` (tables, policies, triggers, column grants) plus the function files above.

### Comping an account (free permanent Pro)
```sql
update public.profiles
  set comp_access = true,
      trial_followup_sent_at = coalesce(trial_followup_sent_at, now())
  where lower(coalesce(email, normalized_email)) = '<email>';
```
The second line stops the trial follow-up email from being sent to a comped account.

**Current comp accounts:** `demo@wisesatoshi.com`. Personal account: set to comp **after** the Oct/Nov 2026 billing tests (see section 11).

---

## 8. Stripe

- **Account:** a separate Wise Satoshi Stripe account (individual / sole proprietor), **live mode**, with **Managed Payments** on (Stripe handles sales tax/VAT for an extra 3.5% per transaction)
- **Product / price:** MSTR MODLer Pro, monthly. **[FILL IN product ID, price ID, amount]** (First live charge: $16.19 including tax.)
- **Webhook endpoint:** points to the Supabase `stripe-webhook` function. **[FILL IN URL]** It listens to exactly these 5 events:
  - `checkout.session.completed`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `invoice.payment_succeeded`
  - `invoice.payment_failed`
- **Customer portal:** enabled (used by `create-portal-session`)
- **Revenue recovery settings:** retries, customer emails for failed payments, and the action after the final failure. **[FILL IN what's set]**
- **Branding:** applying Wise Satoshi colors to Stripe's hosted pages is still to do.

---

## 9. Kit (email marketing)

- **Account:** shared with Krypto Logos (cost decision). Confirm that WS emails use **Wise Satoshi** branding.
- **Forms:** WS Pro Waitlist **[FILL IN form ID]**
- **Tags:** `ws-pro-waitlist`, `ws-pro-active`, trial-started **[CONFIRM exact tag names]**
- **Automations:** "WS Pro Welcome" (triggered by `ws-pro-active`) **[FILL IN any others]**
- **Templates:** keep a copy of each hand-coded HTML email template in `rebuild/kit/`. **[FILL IN]**

---

## 10. Secrets inventory (names and locations only, never values)

Store the actual values in your password manager under matching names.

| Secret | Used by | Where it's set |
|---|---|---|
| `GITHUB_TOKEN` (fine-grained, repo-scoped) | Cloudflare workers `mstr-options-activity` and `wisesatoshi-api` | Cloudflare → each worker → Settings → Variables and Secrets |
| `FINNHUB_API_KEY` | `wisesatoshi-api` | Cloudflare |
| `MARKETDATA_API_KEY` | `mstr-options-activity` | Cloudflare |
| `RUN_KEY` | `mstr-options-activity` test link | Cloudflare |
| Stripe secret key (live) | Supabase Edge Functions | Supabase → Edge Functions → Secrets **[CONFIRM names]** |
| Stripe webhook signing secret | `stripe-webhook` | Supabase **[CONFIRM name]** |
| Kit API key | `tag-kit-signup` | Supabase Edge Function secrets **[CONFIRM name]** |
| Mailtrap SMTP credentials | Supabase Auth + email functions | Supabase Auth SMTP settings + function secrets |
| Supabase URL + anon key | `index.html` (public by design) | In the code |
| `GITHUB_TOKEN`, `FINNHUB_API_KEY` | Legacy Netlify functions (until Netlify is deleted; then create fresh tokens and update Cloudflare) | Netlify → Site configuration → Environment variables |

**GitHub Actions repository secrets** (GitHub → Settings → Secrets and variables → Actions), confirmed Sept 28, 2026:

| Secret | Used by |
|---|---|
| `FINNHUB_API_KEY` | `capture-mstr-live.yml` |
| `KIT_API_KEY` | a workflow that talks to Kit **[CONFIRM which]** |
| `MARKETDATA_API_KEY` | `fetch-options-iv.yml` (disabled backup; the Cloudflare workers have their own copy) |
| `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID` | probably `sync-fallback-defaults.yml` **[CONFIRM]** |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` | `expire-past-due.yml`, `trial-followup-check.yml` |
| `TRIAL_FOLLOWUP_CRON_SECRET` | `trial-followup-check.yml` → `send-trial-followup` Edge Function (must match the function's copy) |

GitHub also provides its own `GITHUB_TOKEN` automatically to every workflow run; there's nothing to store for it.

**Password-manager convention** (Apple Passwords): Website = the service's real domain (Apple Passwords requires one), User = the exact variable name, Notes = start with `WS-<service>`, then where it's used + where to regenerate. Secrets that can't be viewed again are saved when next regenerated; unrecoverable ones are noted `LOST – regenerate if needed`.

**Account logins:** the list of accounts and how to sign in to each is kept privately in your password manager, not in this public repo.

---

## 11. Verification checklist (after any rebuild)

- [ ] Site loads over HTTPS at `wisesatoshi.com` from Cloudflare (response header `server: cloudflare`); BTC price, MSTR price, and mNAV are live
- [ ] IV shows "as of last close" with a recent date on a picker contract
- [ ] `wisesatoshi-api` endpoints respond (section 5c)
- [ ] After hours: mNAV is frozen at the close, while Derived Price tracks live BTC
- [ ] Signup → confirmation email → 7-day trial banner appears
- [ ] Checkout → webhook sets `active`; "Manage billing" opens the portal
- [ ] Comp account shows Pro with no banner
- [ ] Contact form email arrives in Gmail
- [ ] Pro picker lists the current expirations (including the newest LEAPS)
- [ ] Activity worker dry run shows `creditsConsumed: 1`
- [ ] The Monday scheduled task's message shows all ✅ in "Data health"

**Scheduled live billing tests (2026):**
- **Oct 5, ~7:34 PM CDT:** renewal charge. Confirm the webhook deliveries in Stripe, and that `current_period_end` moves to about Nov 5.
- **Before Nov 5:** remove the card. Confirm `past_due`, the grace banner, Stripe's emails, and then expiration. Keep `comp_access` **false** on the personal account until this finishes.

---

## 12. Capturing the database schema

Run each query in **Supabase → SQL Editor**. For the first three and the last, use **Export → Copy as Markdown** and paste under its own heading in `rebuild/supabase/schema-snapshot.md`. For the function query, open each function's cell, copy its code from the details panel, and save it as `rebuild/supabase/functions-sql/<function_name>.sql`.

```sql
-- Tables and columns
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
order by table_name, ordinal_position;

-- RLS policies
select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public';

-- Triggers (public + auth)
select event_object_schema, event_object_table, trigger_name, action_timing, event_manipulation, action_statement
from information_schema.triggers
where event_object_schema in ('public', 'auth');

-- Function definitions used by triggers
select p.proname, pg_get_functiondef(p.oid)
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public';

-- Column-level grants on profiles
select grantee, column_name, privilege_type
from information_schema.column_privileges
where table_schema = 'public' and table_name = 'profiles';
```

---

## 13. Routine maintenance

| When | Task |
|---|---|
| Weekly (Monday) | Automatic. Read the scheduled task's summary; if it sent files, paste them into GitHub. Act on any ⚠️ |
| Monthly | Export `profiles` + `saved_contracts` to CSV and store them **outside** GitHub (they contain customer emails) |
| After any Cloudflare code change | Copy the worker code into `rebuild/cloudflare/` |
| After any Supabase change | Re-run section 12 and update `schema-snapshot.md` / `functions-sql/` |
| Occasionally | Re-export `disposable_email_domains` to CSV if you've added domains |
| ~Aug 2027 | Renew the Cloudflare workers' GitHub token (expires ~Sept 2027) |
| Each December | Add next year's NYSE holidays to **both** `check-mnav-close-captured.yml` and the `wisesatoshi-api` Worker (Cloudflare editor → Deploy; then update `rebuild/cloudflare/wisesatoshi-api.js`) |
| Each year | Renew the domain at Namecheap (keep auto-renew on) |
| Yearly | Review this runbook top to bottom |
