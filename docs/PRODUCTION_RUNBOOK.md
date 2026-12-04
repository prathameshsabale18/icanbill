# iCanBill production runbook

This runbook is intentionally provider-neutral where an account or a legal
decision is still required. Keep all production credentials in the deployment
platform or Supabase secrets; never place them in browser variables, commits,
support tickets, or chat messages.

## Before the first production deployment

1. Create a separate Supabase production project. Do not use the development
   project as production.
2. Enable email confirmation, CAPTCHA or a comparable anti-abuse control, and
   a verified SMTP sender in Supabase Auth.
3. Apply every migration in `supabase/migrations` in timestamp order to a
   restored production-like database first, then to production during a
   planned maintenance window.
4. Set the browser-safe deployment variables only:
   `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`.
5. Set Edge Function secrets: `APP_BASE_URL`, `GEMINI_API_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`, `RESEND_API_KEY`, `REMINDER_FROM_EMAIL`, and
   the Razorpay/Stripe values listed in the README. Verify that
   `APP_BASE_URL` is the final HTTPS origin and the reminder sender is verified.
6. Deploy `extract-purchase-order`, `create-subscription-checkout`,
   `stripe-webhook`, `razorpay-webhook`, and `send-payment-reminders` from the
   linked production project. Keep JWT verification enabled for the
   customer-facing functions; webhook signatures and the reminder worker's
   service-role bearer check protect the functions with JWT verification
   disabled.
7. Configure Stripe and Razorpay with their production webhook endpoints and
   webhook signing secrets. Send signed test events for successful payment,
   failed payment, renewal, cancellation, and duplicate delivery.
8. Confirm provider prices and plans exactly match the server price table:
   INR values are in paise and USD values are in cents.
9. Use an independent browser profile and test all three subscription plans,
   storage limits, seat limits, AI-credit consumption/refund, role boundaries,
   expiry read-only behavior, business switching, and a concurrent invoice
   number allocation.
10. Schedule `send-payment-reminders` to run daily through Supabase Cron. Store
    the function URL and service-role key in Supabase Vault and send both the
    `apikey` and `Authorization: Bearer <service-role-key>` headers. Confirm a
    due invoice sends once on its due date and overdue invoices receive no more
    than one reminder each week. Keep the Resend API key and verified sender in
    Edge Function secrets only.

    Example schedule (replace the placeholders before running in the production
    SQL Editor):

    ```sql
    select vault.create_secret('https://<project-ref>.supabase.co', 'icanbill_project_url');
    select vault.create_secret('<service-role-key>', 'icanbill_service_role_key');

    select cron.schedule(
      'icanbill-payment-reminders',
      '0 6 * * *',
      $$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'icanbill_project_url')
          || '/functions/v1/send-payment-reminders',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'icanbill_service_role_key'),
          'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'icanbill_service_role_key')
        ),
        body := '{}'::jsonb
      );
      $$
    );
    ```

    This runs at 06:00 UTC each day. Confirm `pg_cron`, `pg_net`, and Vault
    are enabled in the project. Supabase documents this Cron-to-Edge-Function
    pattern in its [scheduling guide](https://supabase.com/docs/guides/functions/schedule-functions).

## Backup and restore

Configure daily PostgreSQL backups with point-in-time recovery according to
the Supabase production plan. Retain backups for the period required by the
business retention policy. Also back up private Storage buckets (`documents`
and `invoice-pdfs`) on the same schedule; database backups do not replace
file backups.

Every quarter, restore a recent backup into an isolated project and verify:

- tenant records remain scoped by `organization_id`;
- a sampled invoice has its items and PDF attachment;
- RLS is enabled on all public business tables and billing/credit tables;
- webhook and AI-credit ledgers remain internally consistent;
- no production credentials appear in the restored application artifacts.

Record the restore time, recovery point, verifier, and any defects in the
operational change log.

## Monitoring and alerts

Create alerts for these signals in Supabase, the hosting provider, and both
payment gateways:

- Edge Function 5xx errors or elevated latency for checkout, webhooks, and AI
  extraction.
- webhook verification failures, duplicate event spikes, and events that fail
  database processing.
- unsuccessful subscription payments, past-due businesses, and unexpected
  cancellation spikes.
- PostgreSQL CPU, memory, connection count, disk use, failed backups, and
  Storage quota usage.
- authentication failures, rate-limit events, and RLS permission-denied spikes.
- AI extraction errors and credit refunds that exceed normal traffic levels.

Route alerts to the configured support/on-call contact. That contact remains
a launch configuration item until the business supplies it.

## Incident handling

For a suspected secret, payment, or tenant-isolation incident:

1. Preserve logs and provider event identifiers before making changes.
2. Rotate affected API keys, webhook secrets, or service-role keys.
3. Disable the affected Edge Function or webhook endpoint if misuse is active.
4. Determine the affected organizations from immutable webhook, payment, and
   AI-credit transaction records.
5. Restore only after identifying the cause and validating RLS, billing event
   verification, and data integrity in an isolated environment.
6. Notify affected customers using the approved support and privacy process.

## Launch configuration still required

- Legal business identity, support email/address, governing jurisdiction,
  privacy terms, terms of service, and refund policy.
- Razorpay and Stripe production account configuration and secrets.
- AI-credit pack catalog and prices.
- Subscription cancellation timing and refund rules.
- Production support/on-call destination and customer communication templates.
