# iCanBill

This is iCanBill, a subscription-based billing app. Supabase provides authentication, subscription enforcement, tenant isolation, and cloud storage for workspace records and files.

## Workspace modes

Choose **Retail Mode** or **Business Mode** in Settings. Both modes use the same cloud product catalog, invoices, clients, PDF generator, reports, and billing logic. Switching modes does not clear or separate data.

- Retail Mode provides barcode/manual product lookup, bill discounts, invoice checkout, and stock tracking. USB barcode scanners that type a code and submit Enter are supported.
- Business Mode provides customer/order workflows, invoice generation, purchase-order management, and the existing AI purchase-order extraction flow.
- Common dashboard, clients, billing, payments, and reporting screens remain available in both modes.

Retail discounts are applied to line prices before the existing GST calculation. Checkout records an invoice and its line items, stores its PDF, then deducts stock.

## Run locally

```sh
npm install
npm run dev
```

Run the automated calculation tests with `npm test`. GitHub Actions also runs
lint, tests, and the production build on pushes to `main` and pull requests.

## Subscriptions and account access

Paid subscription checkout is initiated by the signed-in business owner or an authorized billing admin. Indian prices use Razorpay; international prices use Stripe. The browser receives only a hosted checkout URL. Provider credentials, price identifiers, webhook signatures, and payment verification remain in Supabase Edge Function secrets. Never activate a subscription from a browser redirect; the signed webhook is authoritative.

After applying all migrations, issue a code from the Supabase SQL Editor as an administrator:

```sql
select public.issue_subscription_code('customer@example.com');
```

The legacy activation-code workflow remains available for existing accounts and administrator-issued access. Do not expose administrative database functions to customers or put service-role credentials in the browser.

The app shows an expiry reminder when five days or fewer remain; subscription expiry reminders are not emailed. The current database migration set limits an account to one registered browser and one active tab. Browser profiles are the practical device identifier; two browsers on the same computer count separately, and a web app cannot reliably verify physical hardware. Business owners can assign Owner, Admin, Manager, and Staff access to existing iCanBill accounts. Email invitations are not enabled yet.

## Cloud workspace data

Invoices, clients, products, settings, and other workspace records are stored in Supabase and are isolated by selected business. Reads remain available for 30 days after subscription expiry; writes are blocked during that period. Business data is retained after the read-only period and is not automatically deleted. Private invoice PDFs and purchase-order attachments are stored in Supabase Storage and counted against the business file-storage limit. Existing browser-local records and referenced files are copied to the first signed-in account when that cloud workspace is empty; if it already contains data, local records are left in the browser and are not merged automatically.

Purchase-order extraction uses the Supabase Edge Function in `supabase/functions/extract-purchase-order`. The function verifies the caller's signed-in session and active subscription, reserves a monthly AI credit, and returns that credit if extraction fails. Configure `GEMINI_API_KEY` and keep `SUPABASE_SERVICE_ROLE_KEY` available to the function for trusted credit refunds; users do not enter or store these keys in their browser.

Deploy the function with the Supabase CLI after linking this project, and set the Gemini key as a project secret (Supabase Dashboard → Edge Functions → Secrets):

```sh
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase functions deploy extract-purchase-order
npx supabase functions deploy send-payment-reminders
```

Do not put the Gemini key in `.env.local` or share it in chat. Keep JWT verification enabled when deploying the function.

## Supabase authentication

The app is gated by Supabase email/password authentication. Browser configuration is stored in `.env.local`:

```text
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-browser-safe-publishable-key
```

Apply every migration in timestamp order from the Supabase SQL Editor (or with the Supabase CLI):

1. `supabase/migrations/20261126000000_multi_tenant_foundation.sql`
2. `supabase/migrations/20261126003000_subscription_and_remote_workspace.sql`
3. `supabase/migrations/20261126003100_pgcrypto_search_path.sql`
4. `supabase/migrations/20261126003200_single_active_auth_session.sql`
5. `supabase/migrations/20261126003300_two_registered_devices.sql`
6. `supabase/migrations/20261129000000_subscription_pricing_and_trial.sql`
7. `supabase/migrations/20261130000000_single_active_browser.sql`
8. `supabase/migrations/20261201000000_business_context_and_access.sql`
9. `supabase/migrations/20261202000000_entitlements_ai_and_storage.sql`
10. `supabase/migrations/20261203000000_team_roles_and_seat_limits.sql`
11. `supabase/migrations/20261204000000_billing_foundation.sql`
12. `supabase/migrations/20261205000000_atomic_invoice_numbers.sql`
13. `supabase/migrations/20261206000000_create_independent_businesses.sql`
14. `supabase/migrations/20261207000000_records_tax_rules_and_audit.sql`
15. `supabase/migrations/20261208000000_client_project_payments.sql`

The second migration creates subscription/code tables, the paid-account signup trigger, server-side workspace snapshots, private storage buckets, and access policies. Later migrations add plan/trial metadata, registered-device/session rules, selected-business context, expiry read-only access, plan entitlements, AI credit accounting, file-storage quotas, role assignments, seat enforcement, server-priced checkout orders, webhook event/payment records, independent business creation, tenant-scoped effective-dated tax rules, financial audit history, reminder delivery tracking, and client project/expense/payment-allocation storage. If Supabase email confirmation is enabled, customers must confirm their email before signing in. Apply all migrations in order before publishing the updated app.

### Billing configuration (server-side only)

Configure these Supabase Edge Function secrets before enabling paid checkout:

- `APP_BASE_URL` (the production HTTPS origin)
- `RESEND_API_KEY` and `REMINDER_FROM_EMAIL` for scheduled payment reminders
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PRICE_STARTER_USD_MONTHLY`, `STRIPE_PRICE_STARTER_USD_ANNUAL`, `STRIPE_PRICE_PROFESSIONAL_USD_MONTHLY`, `STRIPE_PRICE_PROFESSIONAL_USD_ANNUAL`, `STRIPE_PRICE_BUSINESS_USD_MONTHLY`, `STRIPE_PRICE_BUSINESS_USD_ANNUAL`
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and corresponding `RAZORPAY_PLAN_{STARTER|PROFESSIONAL|BUSINESS}_INR_{MONTHLY|ANNUAL}` identifiers

Provider catalog amounts, currency, and billing intervals are checked against the server price table at checkout. Configure provider webhooks to the `stripe-webhook` and `razorpay-webhook` Edge Function URLs. Test using provider test credentials and signed test events before switching to live credentials. Never send secrets through chat or commit them to the repository.

Deploy `send-payment-reminders` and schedule it daily through Supabase Cron after storing the function URL and Supabase service-role key in Supabase Vault. The function sends a reminder on the due date, then no more than one reminder per overdue week. Set `RESEND_API_KEY` and a verified `REMINDER_FROM_EMAIL` as Edge Function secrets. See the production runbook for the required schedule and headers.

Use [the production runbook](docs/PRODUCTION_RUNBOOK.md) for the required migration, provider, backup, restore, monitoring, and incident-response checks before launch.
Use [the legal configuration checklist](docs/LEGAL_CONFIGURATION.md) before publishing policy pages or collecting production payments.
