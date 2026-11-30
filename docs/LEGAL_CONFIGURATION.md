# Legal and customer-policy configuration

Do not publish legal pages until the following values have been supplied and
approved by the business or qualified legal counsel. This project deliberately
does not invent any of these values.

## Required configuration

- Legal entity name and trading name
- Registered/business address
- Support email, support hours, and escalation contact
- Governing law and dispute-resolution jurisdiction
- Privacy contact and data-protection contact, where applicable
- Refund eligibility, processing period, and exclusions
- Cancellation timing and whether any partial-period refund exists
- Data-retention period after an account is closed
- Invoice/GST identity and any regional tax disclosures

## Pages to publish before charging customers

1. Privacy policy
2. Terms of service
3. Refund and cancellation policy
4. Support/contact page
5. Data-retention and deletion policy

The policy pages should be versioned. Record the version, effective date, and
the customer acceptance timestamp before enforcing a revised policy. Any legal
copy needs final review for the jurisdictions where iCanBill is offered.

## Product behaviors that the published policies must match

- A business subscription is independent from other businesses accessible by
  the same login.
- Customers receive 30 days of read-only access after subscription expiry.
- Customer business data is retained after that period; it is not deleted
  automatically.
- Uploaded invoice PDFs, attachments, images, and documents count toward the
  business file-storage quota. Database storage is measured separately.
- AI credits reset on the billing-cycle allocation window and do not roll over.
- Payment activation and renewal occur only from verified provider webhooks.
